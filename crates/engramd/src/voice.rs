//! Local voice steering for native RPC sessions. The caller supplies current
//! host grants and must still use live_control's normal dispatch checks.
//!
//! On macOS install whisper-cli/whisper-cpp with a local ggml file
//! (EDITH_WHISPER_MODEL) or mlx_whisper with a local model directory
//! (EDITH_MLX_WHISPER_MODEL). Both overrides must be absolute paths.
//! No automatic downloads, shell, PATH lookup for engines, or remote fallback.

use edith_proto::{ControlCmd, ControlTier, DeviceCaps};
use rand::{RngCore, rngs::OsRng};
use serde::Serialize;
use std::fmt;
use std::fs::{self, DirBuilder, File, OpenOptions};
use std::io::{self, Read, Seek, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt};
use std::os::unix::process::CommandExt;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub const MAX_AUDIO_BYTES: usize = 10 * 1024 * 1024;
pub const MAX_TRANSCRIPT_BYTES: usize = 16 * 1024;
const TRANSCRIPTION_TIMEOUT: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VoiceError {
    Unauthorized,
    InvalidSession,
    InvalidAudio,
    InvalidExtension,
    InvalidPath,
    Unavailable,
    Io,
    Timeout,
    EngineFailed,
    TranscriptTooLong,
    InvalidTranscript,
    EmptyTranscript,
}

impl fmt::Display for VoiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(match self {
            Self::Unauthorized => "voice steering requires STEER and native RPC",
            Self::InvalidSession => "invalid voice session ID",
            Self::InvalidAudio => "audio must contain 1 byte to 10 MiB",
            Self::InvalidExtension => "unsupported audio extension",
            Self::InvalidPath => "invalid local voice path",
            Self::Unavailable => "local speech model not installed",
            Self::Io => "local voice file or process error",
            Self::Timeout => "local transcription timed out",
            Self::EngineFailed => "local transcription failed",
            Self::TranscriptTooLong => "transcript exceeds 16 KiB",
            Self::InvalidTranscript => "invalid UTF-8 transcript",
            Self::EmptyTranscript => "empty transcript",
        })
    }
}

impl std::error::Error for VoiceError {}

impl From<io::Error> for VoiceError {
    fn from(_: io::Error) -> Self {
        Self::Io
    }
}

#[derive(Debug, PartialEq, Eq, Serialize)]
pub struct VoiceTranscriptEvent {
    pub session_id: String,
    pub transcript: String,
    /// Elapsed local transcription time, not a guess at the recording length.
    pub duration_ms: u64,
    pub local_only: bool,
    pub engine: String,
}

fn local_path(path: &Path) -> bool {
    path.is_absolute()
        && !path.components().any(|c| c == Component::ParentDir)
        && path
            .to_str()
            .is_some_and(|s| !s.starts_with("//") && !s.chars().any(char::is_control))
}

struct PrivateDir(PathBuf);

impl PrivateDir {
    fn create() -> Result<Self, VoiceError> {
        let root = std::env::temp_dir();
        if !local_path(&root) {
            return Err(VoiceError::InvalidPath);
        }
        let mut random = [0u8; 16];
        OsRng
            .try_fill_bytes(&mut random)
            .map_err(|_| VoiceError::Io)?;
        let path = root.join(format!("edith-voice-{}", hex::encode(random)));
        // Exclusive creation. Never reuse or clean up a pre-existing directory.
        DirBuilder::new().mode(0o700).create(&path)?;
        Ok(Self(path))
    }
}

impl Drop for PrivateDir {
    fn drop(&mut self) {
        if let Ok(entries) = fs::read_dir(&self.0) {
            for entry in entries.flatten() {
                let path = entry.path();
                if let Ok(meta) = path.symlink_metadata() {
                    if meta.is_file() {
                        if let Ok(mut f) = OpenOptions::new()
                            .write(true)
                            .custom_flags(libc::O_NOFOLLOW)
                            .open(&path)
                        {
                            let zeros = [0u8; 8192];
                            let mut left = meta.len().min((MAX_AUDIO_BYTES + 1) as u64) as usize;
                            while left != 0 {
                                let n = left.min(zeros.len());
                                if f.write_all(&zeros[..n]).is_err() {
                                    break;
                                }
                                left -= n;
                            }
                            let _ = f.sync_data();
                        }
                        let _ = fs::remove_file(&path);
                    } else if meta.is_dir() {
                        let _ = fs::remove_dir_all(&path);
                    } else {
                        let _ = fs::remove_file(&path);
                    }
                }
            }
        }
        let _ = fs::remove_dir(&self.0);
    }
}

struct PrivateFile {
    path: PathBuf,
    file: File,
    limit: usize,
}

impl PrivateFile {
    fn create(path: PathBuf, limit: usize) -> io::Result<Self> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&path)?;
        Ok(Self { path, file, limit })
    }
}

impl Drop for PrivateFile {
    fn drop(&mut self) {
        // Overwrite the original descriptor, even after a partial write. This
        // is best effort on copy-on-write media. Always attempt the unlink.
        if self.file.rewind().is_ok() {
            let zeros = [0; 8192];
            let mut left = self
                .file
                .metadata()
                .map(|m| m.len().min(self.limit as u64) as usize)
                .unwrap_or(self.limit);
            while left != 0 {
                let count = left.min(zeros.len());
                if self.file.write_all(&zeros[..count]).is_err() {
                    break;
                }
                left -= count;
            }
            let _ = self.file.sync_data();
        }
        let _ = fs::remove_file(&self.path);
    }
}

/// Only the pipeline can construct this token. Engines cannot be handed
/// caller-selected input paths. Fields drop in order, file before directory.
pub struct TempAudioGuard {
    audio: PrivateFile,
    directory: PrivateDir,
}

impl TempAudioGuard {
    fn create(bytes: &[u8], ext: &str) -> Result<Self, VoiceError> {
        if bytes.is_empty() || bytes.len() > MAX_AUDIO_BYTES {
            return Err(VoiceError::InvalidAudio);
        }
        if !matches!(
            ext,
            "wav" | "mp3" | "m4a" | "flac" | "ogg" | "aac" | "webm" | "opus" | "caf"
        ) {
            return Err(VoiceError::InvalidExtension);
        }
        let directory = PrivateDir::create()?;
        let mut guard = Self {
            audio: PrivateFile::create(directory.0.join(format!("input.{ext}")), bytes.len())?,
            directory,
        };
        guard.audio.file.write_all(bytes)?;
        Ok(guard)
    }

    pub fn path(&self) -> &Path {
        &self.audio.path
    }
}

/// Implementations must run locally and must not retain audio or its path.
pub trait Transcriber {
    fn engine(&self) -> &'static str;
    fn transcribe(&self, audio: &TempAudioGuard) -> Result<String, VoiceError>;
}

pub struct UnavailableTranscriber;

impl Transcriber for UnavailableTranscriber {
    fn engine(&self) -> &'static str {
        "unavailable"
    }

    fn transcribe(&self, _: &TempAudioGuard) -> Result<String, VoiceError> {
        Err(VoiceError::Unavailable)
    }
}

pub fn transcribe_and_build_steer(
    session_id: &str,
    command_id: [u8; 16],
    audio_bytes: &[u8],
    ext: &str,
    caps: DeviceCaps,
    tier: ControlTier,
    transcriber: &dyn Transcriber,
) -> Result<(VoiceTranscriptEvent, ControlCmd), VoiceError> {
    if !caps.contains(DeviceCaps::STEER) || tier != ControlTier::NativeRpc {
        return Err(VoiceError::Unauthorized);
    }
    if !(1..=96).contains(&session_id.len())
        || !session_id.is_ascii()
        || session_id.trim().is_empty()
        || session_id.chars().any(char::is_control)
        || session_id.contains(['/', '\\'])
        || matches!(session_id, "." | "..")
    {
        return Err(VoiceError::InvalidSession);
    }
    let audio = TempAudioGuard::create(audio_bytes, ext)?;
    let start = Instant::now();
    let mut transcript = transcriber.transcribe(&audio)?;
    let duration_ms = start.elapsed().as_millis() as u64;
    drop(audio);
    if transcript.len() > MAX_TRANSCRIPT_BYTES {
        return Err(VoiceError::TranscriptTooLong);
    }
    // Preserve word boundaries across timestamp-free, multiline engine output.
    transcript = transcript.replace(['\n', '\r', '\t'], " ");
    transcript.retain(|c| {
        !c.is_control()
            && !matches!(c,
                '\u{00ad}' | '\u{034f}' | '\u{061c}' | '\u{200b}'..='\u{200f}'
                | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}'
                | '\u{fff9}'..='\u{fffb}' | '\u{e0000}'..='\u{e007f}'
            )
    });
    let text = transcript.trim();
    if text.is_empty() {
        return Err(VoiceError::EmptyTranscript);
    }
    let event = VoiceTranscriptEvent {
        session_id: session_id.to_owned(),
        transcript: text.to_owned(),
        duration_ms,
        local_only: true,
        engine: transcriber.engine().to_owned(),
    };
    Ok((
        event,
        ControlCmd::Steer {
            command_id,
            text: text.to_owned(),
        },
    ))
}

/// The binary is chosen only from these installations. A model override
/// selects weights, never a program, command line or remote repository.
pub struct LocalBinaryTranscriber {
    binary: PathBuf,
    engine: &'static str,
    model: PathBuf,
}

impl LocalBinaryTranscriber {
    pub fn detect() -> Option<Self> {
        if !cfg!(target_os = "macos") || !Path::new("/usr/bin/sandbox-exec").is_file() {
            return None;
        }
        for prefix in ["/opt/homebrew", "/usr/local", "/usr"] {
            let prefix = Path::new(prefix);
            for engine in ["whisper-cli", "whisper-cpp", "mlx_whisper"] {
                let binary = prefix.join("bin").join(engine);
                let euid = unsafe { libc::geteuid() };
                if !fs::metadata(&binary).is_ok_and(|m| {
                    m.is_file()
                        && (m.uid() == 0 || m.uid() == euid)
                        && m.mode() & 0o111 != 0
                        && m.mode() & 0o022 == 0
                }) {
                    continue;
                }
                let mlx = engine == "mlx_whisper";
                if let Some(model) = local_model(prefix, mlx) {
                    return Some(Self {
                        binary,
                        engine,
                        model,
                    });
                }
            }
        }
        None
    }

    fn command(&self, audio: &TempAudioGuard) -> Command {
        // Launch the absolute executable as argv, under a fixed macOS policy
        // inherited by decoders such as ffmpeg. Never retry without the policy.
        let mut cmd = Command::new("/usr/bin/sandbox-exec");
        cmd.args(["-p", "(version 1)(allow default)(deny network*)"])
            .arg(&self.binary)
            .current_dir(&audio.directory.0)
            .env_clear()
            .env("PATH", "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
            .env("TMPDIR", &audio.directory.0)
            .env("PYTHONNOUSERSITE", "1")
            .env("PYTHONDONTWRITEBYTECODE", "1")
            .env("HF_HUB_OFFLINE", "1")
            .env("HF_HUB_DISABLE_TELEMETRY", "1")
            .env("TRANSFORMERS_OFFLINE", "1");

        // Both engines write transcript.txt. Progress, paths and diagnostics
        // on stdout or stderr must never become steering instructions.
        if self.engine == "mlx_whisper" {
            cmd.arg(audio.path()).arg("--model").arg(&self.model).args([
                "--output-dir",
                ".",
                "--output-name",
                "transcript",
                "--output-format",
                "txt",
                "--verbose",
                "False",
            ]);
        } else {
            cmd.arg("-m")
                .arg(&self.model)
                .arg("-f")
                .arg(audio.path())
                .args(["-nt", "-np", "-otxt", "-of", "transcript"]);
        }
        cmd
    }
}

fn local_model(prefix: &Path, mlx: bool) -> Option<PathBuf> {
    let (key, defaults): (_, &[&str]) = if mlx {
        (
            "EDITH_MLX_WHISPER_MODEL",
            &["share/mlx-whisper/whisper-base"],
        )
    } else {
        (
            "EDITH_WHISPER_MODEL",
            &[
                "share/whisper-cpp/models/ggml-base.en.bin",
                "share/whisper-cpp/models/ggml-base.bin",
                "share/whisper/ggml-base.bin",
            ],
        )
    };
    let installed = |p: &PathBuf| {
        local_path(p)
            && if mlx {
                p.join("config.json").is_file()
                    && ["model.safetensors", "weights.safetensors", "weights.npz"]
                        .iter()
                        .any(|file| p.join(file).is_file())
            } else {
                p.is_file()
            }
    };
    if let Some(path) = std::env::var_os(key) {
        return Some(PathBuf::from(path)).filter(installed);
    }
    defaults
        .iter()
        .map(|path| prefix.join(path))
        .find(installed)
}

impl Transcriber for LocalBinaryTranscriber {
    fn engine(&self) -> &'static str {
        self.engine
    }

    fn transcribe(&self, audio: &TempAudioGuard) -> Result<String, VoiceError> {
        let out_path = audio.directory.0.join("transcript.txt");
        // Keep an RAII guard on the pre-created file, AND re-open post-run with O_NOFOLLOW
        // so atomic-rename writes by the engine are read accurately and zeroized on drop.
        let mut initial = PrivateFile::create(out_path.clone(), MAX_TRANSCRIPT_BYTES + 1)?;
        run_bounded(self.command(audio), TRANSCRIPTION_TIMEOUT)?;
        let post = OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&out_path)
            .map_err(|_| VoiceError::EmptyTranscript)?;
        let meta = post.metadata().map_err(|_| VoiceError::Io)?;
        if !meta.is_file() {
            return Err(VoiceError::EngineFailed);
        }
        let mut guard = PrivateFile {
            path: out_path,
            file: post,
            limit: (MAX_TRANSCRIPT_BYTES + 1) * 4,
        };
        let result = read_transcript(&mut guard.file);
        drop(initial.file.flush());
        result
    }
}

fn run_bounded(mut cmd: Command, timeout: Duration) -> Result<(), VoiceError> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0);
    // Generous disk-fill safety ceiling so Metal shader caches and decoded PCM
    // intermediates are not killed with SIGXFSZ; read_transcript() enforces the
    // exact 16 KiB transcript cap and returns VoiceError::TranscriptTooLong.
    let limit = (64 * 1024 * 1024) as libc::rlim_t;
    let bounds = libc::rlimit {
        rlim_cur: limit,
        rlim_max: limit,
    };
    // SAFETY: in the forked child, set only a process-local resource limit
    // using initialized, captured data. No locks, allocation or logging.
    unsafe {
        cmd.pre_exec(move || {
            if libc::setrlimit(libc::RLIMIT_FSIZE, &bounds) != 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let start = Instant::now();
    let mut child = cmd.spawn()?;
    let outcome = loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break Ok(()),
            Ok(Some(_)) => break Err(VoiceError::EngineFailed),
            Err(_) => break Err(VoiceError::Io),
            Ok(None) => {}
        }
        if start.elapsed() >= timeout {
            break Err(VoiceError::Timeout);
        }
        std::thread::sleep(Duration::from_millis(10));
    };
    // SAFETY: process_group(0) makes the child its group leader. Always clean up
    // lingering decoder grandchildren on every exit path, then reap if needed.
    unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
    if outcome.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    outcome
}

fn read_transcript(file: &mut File) -> Result<String, VoiceError> {
    let mut bytes = Vec::new();
    file.take((MAX_TRANSCRIPT_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > MAX_TRANSCRIPT_BYTES {
        return Err(VoiceError::TranscriptTooLong);
    }
    String::from_utf8(bytes).map_err(|_| VoiceError::InvalidTranscript)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::panic::{AssertUnwindSafe, catch_unwind};

    const AUDIO: &[u8] = b"mock recording";
    const ID: [u8; 16] = [7; 16];

    struct MockTranscriber<F>(F);

    impl<F: Fn(&Path) -> Result<String, VoiceError>> Transcriber for MockTranscriber<F> {
        fn engine(&self) -> &'static str {
            "mock"
        }

        fn transcribe(&self, audio: &TempAudioGuard) -> Result<String, VoiceError> {
            self.0(audio.path())
        }
    }

    fn steer(engine: &dyn Transcriber) -> Result<(VoiceTranscriptEvent, ControlCmd), VoiceError> {
        transcribe_and_build_steer(
            "s7",
            ID,
            AUDIO,
            "wav",
            DeviceCaps::STEER | DeviceCaps::VIEW,
            ControlTier::NativeRpc,
            engine,
        )
    }

    #[test]
    fn private_recording_overwritten_and_removed_on_success_error_and_panic() {
        for mode in ["success", "error", "panic"] {
            let observed = RefCell::new(None);
            let engine = MockTranscriber(|path: &Path| {
                assert_eq!(fs::metadata(path)?.mode() & 0o777, 0o600);
                assert_eq!(fs::metadata(path.parent().unwrap())?.mode() & 0o777, 0o700);
                assert_eq!(fs::read(path)?, AUDIO);
                assert!(PrivateFile::create(path.to_owned(), 1).is_err());
                observed.replace(Some((path.to_owned(), File::open(path)?)));
                match mode {
                    "success" => Ok("go".into()),
                    "error" => Err(VoiceError::EngineFailed),
                    _ => panic!("simulated engine panic"),
                }
            });
            let result = catch_unwind(AssertUnwindSafe(|| steer(&engine)));
            match mode {
                "success" => assert!(result.unwrap().is_ok()),
                "error" => assert_eq!(result.unwrap(), Err(VoiceError::EngineFailed)),
                _ => assert!(result.is_err()),
            }
            let (path, mut original) = observed.into_inner().unwrap();
            assert!(!path.exists());
            assert!(!path.parent().unwrap().exists());
            let mut after = Vec::new();
            original.read_to_end(&mut after).unwrap();
            assert_eq!(after, vec![0; AUDIO.len()]);
        }
    }

    #[test]
    fn audio_and_paths_checked_before_transcription() {
        let never = MockTranscriber(|_: &Path| panic!("must not transcribe"));
        let run = |session, audio: &[u8], ext| {
            transcribe_and_build_steer(
                session,
                ID,
                audio,
                ext,
                DeviceCaps::STEER,
                ControlTier::NativeRpc,
                &never,
            )
        };
        assert_eq!(run("s", b"", "wav"), Err(VoiceError::InvalidAudio));
        assert_eq!(
            run("s", &vec![0; MAX_AUDIO_BYTES + 1], "wav"),
            Err(VoiceError::InvalidAudio)
        );
        for ext in [
            "", "exe", ".wav", "../wav", "mp3/wav", "wav\\..", "wav\0", "wav\n", "wav;ls",
        ] {
            assert_eq!(run("s", AUDIO, ext), Err(VoiceError::InvalidExtension));
        }
        for session in ["", " ", "..", "../s", "s\\x", "s\r", "会", &"x".repeat(97)] {
            assert_eq!(run(session, AUDIO, "wav"), Err(VoiceError::InvalidSession));
        }
        for path in [
            "relative",
            "/tmp/../file",
            "/tmp/\nfile",
            "//server/path",
            "https://example.com",
        ] {
            assert!(!local_path(Path::new(path)));
        }
    }

    #[test]
    fn authorization_precedes_audio_handling_and_engine_invocation() {
        let never = MockTranscriber(|_: &Path| panic!("unauthorized engine invocation"));
        for (caps, tier) in [
            (
                DeviceCaps::all() - DeviceCaps::STEER,
                ControlTier::NativeRpc,
            ),
            (DeviceCaps::all(), ControlTier::LivePty),
            (DeviceCaps::all(), ControlTier::ObservedHook),
        ] {
            for data in [AUDIO, b""] {
                assert_eq!(
                    transcribe_and_build_steer("s", ID, data, "wav", caps, tier, &never),
                    Err(VoiceError::Unauthorized),
                );
            }
        }
    }

    #[test]
    fn produces_matching_clean_event_and_steer_with_supplied_id() {
        let engine = MockTranscriber(|_: &Path| {
            Ok(" \u{061c}re\0\u{1b}view\u{200f}\n文\u{202e}件\u{2066}\u{2069}\t✓\r".into())
        });
        let (event, cmd) = steer(&engine).unwrap();
        assert_eq!(event.session_id, "s7");
        assert_eq!(event.transcript, "review 文件 ✓");
        assert_eq!(event.engine, "mock");
        assert!(event.local_only);
        assert_eq!(
            cmd,
            ControlCmd::Steer {
                command_id: ID,
                text: event.transcript
            }
        );
        assert!(
            crate::live_control::authorize_command(DeviceCaps::STEER, ControlTier::NativeRpc, &cmd)
                .is_ok()
        );
    }

    #[test]
    fn no_command_for_missing_model_empty_or_oversized_transcript() {
        assert_eq!(
            steer(&UnavailableTranscriber).unwrap_err().to_string(),
            "local speech model not installed"
        );
        for empty in ["", " \t\r\n", "\u{2067}\u{feff}\u{202e}\u{7f}"] {
            assert_eq!(
                steer(&MockTranscriber(|_: &Path| Ok(empty.to_owned()))),
                Err(VoiceError::EmptyTranscript)
            );
        }
        let large = MockTranscriber(|_: &Path| Ok("é".repeat(MAX_TRANSCRIPT_BYTES / 2 + 1)));
        assert_eq!(steer(&large), Err(VoiceError::TranscriptTooLong));
    }

    #[test]
    fn engine_output_is_bounded_and_requires_utf8() {
        let directory = PrivateDir::create().unwrap();
        let path = directory.0.join("transcript.txt");
        let read = |bytes: &[u8]| {
            let mut output = PrivateFile::create(path.clone(), MAX_TRANSCRIPT_BYTES + 1).unwrap();
            output.file.write_all(bytes).unwrap();
            output.file.rewind().unwrap();
            read_transcript(&mut output.file)
        };
        assert_eq!(read(&[0xff]), Err(VoiceError::InvalidTranscript));
        assert_eq!(
            read(&vec![b'a'; MAX_TRANSCRIPT_BYTES]).unwrap().len(),
            MAX_TRANSCRIPT_BYTES
        );
        assert_eq!(
            read(&vec![b'a'; MAX_TRANSCRIPT_BYTES + 1]),
            Err(VoiceError::TranscriptTooLong)
        );
        assert!(!path.exists());
    }

    #[test]
    fn engine_uses_fixed_argv_and_offline_policy() {
        let audio = TempAudioGuard::create(AUDIO, "m4a").unwrap();
        for engine in ["whisper-cli", "whisper-cpp", "mlx_whisper"] {
            let transcriber = LocalBinaryTranscriber {
                engine,
                binary: Path::new("/opt/homebrew/bin").join(engine),
                model: "/local model/voice weights".into(),
            };
            let cmd = transcriber.command(&audio);
            assert_eq!(cmd.get_program(), "/usr/bin/sandbox-exec");
            let args: Vec<_> = cmd.get_args().collect();
            assert_eq!(args[1], "(version 1)(allow default)(deny network*)");
            assert_eq!(args[2], transcriber.binary.as_os_str());
            assert!(args.contains(&audio.path().as_os_str()));
            assert!(args.contains(&transcriber.model.as_os_str()));
            assert!(
                cmd.get_envs()
                    .any(|(k, v)| k == "HF_HUB_OFFLINE" && v == Some("1".as_ref()))
            );
        }
    }

    #[test]
    fn process_exit_failure_and_deadline() {
        let timeout = Duration::from_secs(3);
        assert_eq!(run_bounded(Command::new("/usr/bin/true"), timeout), Ok(()));
        assert_eq!(
            run_bounded(Command::new("/usr/bin/false"), timeout),
            Err(VoiceError::EngineFailed)
        );
        let mut slow = Command::new("/bin/sleep");
        slow.arg("30");
        let start = Instant::now();
        assert_eq!(
            run_bounded(slow, Duration::from_millis(30)),
            Err(VoiceError::Timeout)
        );
        assert!(start.elapsed() < timeout);
    }
}

//! Secure Unix domain socket helpers and bounded JSON control framing.

use std::fs::{self, DirBuilder, Permissions};
use std::io::{self, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::grid::{
    MAX_SCROLLBACK_PAGE_LINES, ScrollbackPage, SnapshotChunk, TerminalDiff, validate_dimensions,
};
use crate::{PtyError, Result};

/// Maximum length of a JSON control frame on the local Unix socket (`64 KiB`).
pub const MAX_CONTROL_FRAME_BYTES: usize = 64 * 1024;
/// Maximum raw input payload size per [`ControlMessage::Input`] frame.
pub const MAX_INPUT_BYTES: usize = 4096;
/// Maximum raw PTY byte payload per [`ControlMessage::RawOutput`] frame.
pub const MAX_RAW_OUTPUT_BYTES: usize = 8192;
/// `Error.message` returned when a non-raw client resizes while a local raw
/// terminal controls the size.
pub const SIZE_LOCKED: &str = "size_locked";
/// Number of lowercase hex characters in the socket filename hash prefix.
pub const SOCKET_HASH_HEX_LEN: usize = 16;
/// Conservative macOS/BSD `sun_path` limit including trailing NUL byte.
pub const UNIX_PATH_MAX_PORTABLE: usize = 104;

static UMASK_LOCK: Mutex<()> = Mutex::new(());

/// RAII guard that restores the process `umask` when dropped.
struct UmaskGuard {
    previous: libc::mode_t,
}

impl UmaskGuard {
    fn set(mask: libc::mode_t) -> Self {
        let previous = unsafe { libc::umask(mask) };
        Self { previous }
    }
}

impl Drop for UmaskGuard {
    fn drop(&mut self) {
        unsafe {
            libc::umask(self.previous);
        }
    }
}

/// Control messages exchanged over the UID-verified local Unix socket.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ControlMessage {
    Attach,
    Input { bytes: Vec<u8> },
    Resize { cols: u16, rows: u16 },
    Interrupt,
    Detach,
    RequestSnapshot,
    Output { diff: TerminalDiff },
    SnapshotChunk { chunk: SnapshotChunk },
    Exited { code: Option<i32> },
    Error { message: String },
    /// Local-only: subscribe to the raw PTY byte stream (with ANSI repaint).
    /// Never forwarded to remote viewers.
    AttachRaw,
    /// Local-only: raw PTY output bytes (`<= MAX_RAW_OUTPUT_BYTES`).
    RawOutput { bytes: Vec<u8> },
    /// Request a page of scrollback lines older than `before_seq` (`None` = newest).
    RequestScrollback { before_seq: Option<u64>, limit: u16 },
    /// Reply to [`ControlMessage::RequestScrollback`], sent only to the requester.
    Scrollback { page: ScrollbackPage },
}

impl ControlMessage {
    /// Validate frame payload limits before sending or after receiving.
    pub fn validate(&self) -> Result<()> {
        match self {
            Self::Input { bytes } if bytes.len() > MAX_INPUT_BYTES => {
                Err(PtyError::InvalidFrame(format!(
                    "input payload {} bytes exceeds max {MAX_INPUT_BYTES}",
                    bytes.len()
                )))
            }
            Self::Resize { cols, rows } => validate_dimensions(*cols, *rows),
            Self::RawOutput { bytes } if bytes.len() > MAX_RAW_OUTPUT_BYTES => {
                Err(PtyError::InvalidFrame(format!(
                    "raw output payload {} bytes exceeds max {MAX_RAW_OUTPUT_BYTES}",
                    bytes.len()
                )))
            }
            Self::RequestScrollback { limit, .. }
                if !(1..=MAX_SCROLLBACK_PAGE_LINES).contains(limit) =>
            {
                Err(PtyError::InvalidFrame(format!(
                    "scrollback limit {limit} outside 1..={MAX_SCROLLBACK_PAGE_LINES}"
                )))
            }
            _ => Ok(()),
        }
    }
}

/// Current effective user ID.
pub fn current_euid() -> u32 {
    unsafe { libc::geteuid() }
}

/// Encode bytes as lowercase hex without pulling in an extra crate.
pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Compute the short socket filename: `<16-hex-sha256-prefix>.sock`.
pub fn socket_filename(session_id: &str) -> String {
    let digest = Sha256::digest(session_id.as_bytes());
    let prefix = hex_encode(&digest[..SOCKET_HASH_HEX_LEN / 2]);
    format!("{prefix}.sock")
}

/// Default PTY socket subdirectory inside `state_dir`: `<state_dir>/pty`.
pub fn pty_socket_dir(state_dir: &Path) -> PathBuf {
    state_dir.join("pty")
}

/// Platform `sun_path` capacity (including trailing NUL terminator).
fn sun_path_capacity() -> usize {
    let sun: libc::sockaddr_un = unsafe { std::mem::zeroed() };
    sun.sun_path.len()
}

/// Validate that a Unix socket path fits strictly inside `sockaddr_un::sun_path`.
pub fn validate_socket_path_len(path: &Path) -> Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let bytes = path.as_os_str().as_bytes();
    let cap = sun_path_capacity().min(UNIX_PATH_MAX_PORTABLE);
    if bytes.is_empty() {
        return Err(PtyError::InvalidFrame("socket path is empty".into()));
    }
    // Leave room for the trailing NUL byte.
    if bytes.len() >= cap {
        return Err(PtyError::SocketPathTooLong {
            path: path.to_path_buf(),
            len: bytes.len(),
            max: cap,
        });
    }
    Ok(())
}

/// Build and validate the socket path `<state_dir>/pty/<16-hex>.sock`.
pub fn socket_path(state_dir: &Path, session_id: &str) -> Result<PathBuf> {
    socket_path_in_dir(&pty_socket_dir(state_dir), session_id)
}

/// Build and validate a socket path directly inside `dir`: `<dir>/<16-hex>.sock`.
pub fn socket_path_in_dir(dir: &Path, session_id: &str) -> Result<PathBuf> {
    let path = dir.join(socket_filename(session_id));
    validate_socket_path_len(&path)?;
    Ok(path)
}

/// Set `FD_CLOEXEC` on a file descriptor.
pub fn set_cloexec(fd: std::os::fd::RawFd) -> Result<()> {
    let flags = unsafe { libc::fcntl(fd, libc::F_GETFD) };
    if flags < 0 {
        return Err(PtyError::Io(io::Error::last_os_error()));
    }
    if (flags & libc::FD_CLOEXEC) == 0 {
        let rc = unsafe { libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) };
        if rc < 0 {
            return Err(PtyError::Io(io::Error::last_os_error()));
        }
    }
    Ok(())
}

/// Create `dir` (if missing) with mode `0700` and verify ownership & strict permissions.
pub fn ensure_secure_dir(dir: &Path) -> Result<()> {
    if !dir.exists() {
        DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
    }

    let meta = fs::symlink_metadata(dir)?;
    if meta.file_type().is_symlink() {
        return Err(PtyError::InsecurePath {
            path: dir.to_path_buf(),
            reason: "directory must not be a symlink".to_string(),
        });
    }
    if !meta.file_type().is_dir() {
        return Err(PtyError::InsecurePath {
            path: dir.to_path_buf(),
            reason: "path exists and is not a directory".to_string(),
        });
    }
    let expected_uid = current_euid();
    if meta.uid() != expected_uid {
        return Err(PtyError::InsecurePath {
            path: dir.to_path_buf(),
            reason: format!("owned by uid {} instead of {}", meta.uid(), expected_uid),
        });
    }
    let mode = meta.permissions().mode() & 0o777;
    if (mode & 0o077) != 0 {
        return Err(PtyError::InsecurePath {
            path: dir.to_path_buf(),
            reason: format!("permissions {mode:#o} are group/world accessible (require 0700)"),
        });
    }
    Ok(())
}

/// Verify that the connected peer of `stream` runs as `expected_uid`.
#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
pub fn verify_peer_uid(stream: &UnixStream, expected_uid: u32) -> Result<()> {
    let mut euid: libc::uid_t = 0;
    let mut egid: libc::gid_t = 0;
    let rc = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut euid, &mut egid) };
    if rc != 0 {
        return Err(PtyError::Io(io::Error::last_os_error()));
    }
    if euid != expected_uid {
        return Err(PtyError::UnauthorizedPeer {
            expected: expected_uid,
            actual: euid,
        });
    }
    Ok(())
}

/// Verify that the connected peer of `stream` runs as `expected_uid`.
#[cfg(target_os = "linux")]
pub fn verify_peer_uid(stream: &UnixStream, expected_uid: u32) -> Result<()> {
    let mut cred = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let rc = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut cred as *mut libc::ucred).cast(),
            &mut len,
        )
    };
    if rc != 0 {
        return Err(PtyError::Io(io::Error::last_os_error()));
    }
    if cred.uid != expected_uid {
        return Err(PtyError::UnauthorizedPeer {
            expected: expected_uid,
            actual: cred.uid,
        });
    }
    Ok(())
}

/// Bind a Unix domain socket inside an owner-only `0700` directory with `0600` mode.
///
/// If a file already exists at `path`, we probe it via `connect()` first and unlink
/// it **only** when the connect fails with `ConnectionRefused` (stale socket).
pub fn bind_secure_listener(path: &Path) -> Result<UnixListener> {
    validate_socket_path_len(path)?;
    let parent = path.parent().ok_or_else(|| PtyError::InsecurePath {
        path: path.to_path_buf(),
        reason: "socket path has no parent directory".to_string(),
    })?;
    ensure_secure_dir(parent)?;

    // Safe stale-socket cleanup.
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.file_type().is_socket() {
                return Err(PtyError::InsecurePath {
                    path: path.to_path_buf(),
                    reason: "existing path is not a Unix domain socket".to_string(),
                });
            }
            if meta.uid() != current_euid() {
                return Err(PtyError::InsecurePath {
                    path: path.to_path_buf(),
                    reason: format!("existing socket owned by uid {}", meta.uid()),
                });
            }
            match UnixStream::connect(path) {
                Ok(_live) => return Err(PtyError::SocketInUse(path.to_path_buf())),
                Err(err) if err.kind() == ErrorKind::ConnectionRefused => {
                    fs::remove_file(path)?;
                }
                Err(err) => return Err(PtyError::Io(err)),
            }
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => return Err(PtyError::Io(err)),
    }

    // Parent dir is already verified owner-only 0700; additionally scope umask(077)
    // across bind() and explicitly enforce 0600 permissions.
    let listener = {
        let _lock = UMASK_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let _guard = UmaskGuard::set(0o077);
        let listener = UnixListener::bind(path)?;
        fs::set_permissions(path, Permissions::from_mode(0o600))?;
        listener
    };
    set_cloexec(listener.as_raw_fd())?;
    Ok(listener)
}

/// Write a bounded length-prefixed JSON control frame (`[len: u32 BE][json]`).
pub fn write_frame<W: Write>(writer: &mut W, msg: &ControlMessage) -> Result<()> {
    msg.validate()?;
    let payload = serde_json::to_vec(msg)?;
    if payload.len() > MAX_CONTROL_FRAME_BYTES {
        return Err(PtyError::FrameTooLarge {
            len: payload.len(),
            max: MAX_CONTROL_FRAME_BYTES,
        });
    }
    let len_bytes = (payload.len() as u32).to_be_bytes();
    writer.write_all(&len_bytes)?;
    writer.write_all(&payload)?;
    writer.flush()?;
    Ok(())
}

/// Stateful bounded length-prefixed JSON control frame reader.
/// Preserves partial 4-byte length prefixes and payloads across `TimedOut` /
/// `WouldBlock` errors so callers using short socket read timeouts never lose
/// frame boundaries.
#[derive(Debug, Default)]
pub struct FrameReader {
    len_buf: [u8; 4],
    len_read: usize,
    payload: Vec<u8>,
    payload_read: usize,
}

impl FrameReader {
    pub fn new() -> Self {
        Self::default()
    }

    /// Read the next complete frame. Returns `Ok(None)` on clean EOF at a frame
    /// boundary. On `TimedOut` / `WouldBlock`, any already-read bytes stay
    /// buffered for the next call.
    pub fn read_frame<R: Read>(&mut self, reader: &mut R) -> Result<Option<ControlMessage>> {
        while self.len_read < 4 {
            match reader.read(&mut self.len_buf[self.len_read..]) {
                Ok(0) if self.len_read == 0 => return Ok(None),
                Ok(0) => {
                    self.reset();
                    return Err(PtyError::Io(io::Error::new(
                        ErrorKind::UnexpectedEof,
                        "truncated frame length prefix",
                    )));
                }
                Ok(n) => self.len_read += n,
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) => return Err(PtyError::Io(err)),
            }
        }

        if self.payload.is_empty() {
            let len = u32::from_be_bytes(self.len_buf) as usize;
            if len == 0 {
                self.reset();
                return Err(PtyError::InvalidFrame("zero-length frame".into()));
            }
            if len > MAX_CONTROL_FRAME_BYTES {
                self.reset();
                return Err(PtyError::FrameTooLarge {
                    len,
                    max: MAX_CONTROL_FRAME_BYTES,
                });
            }
            self.payload = vec![0u8; len];
            self.payload_read = 0;
        }

        while self.payload_read < self.payload.len() {
            match reader.read(&mut self.payload[self.payload_read..]) {
                Ok(0) => {
                    self.reset();
                    return Err(PtyError::Io(io::Error::new(
                        ErrorKind::UnexpectedEof,
                        "truncated frame payload",
                    )));
                }
                Ok(n) => self.payload_read += n,
                Err(err) if err.kind() == ErrorKind::Interrupted => continue,
                Err(err) => return Err(PtyError::Io(err)),
            }
        }

        let payload = std::mem::take(&mut self.payload);
        self.len_read = 0;
        self.payload_read = 0;
        let msg: ControlMessage = serde_json::from_slice(&payload)?;
        msg.validate()?;
        Ok(Some(msg))
    }

    fn reset(&mut self) {
        self.len_read = 0;
        self.payload.clear();
        self.payload_read = 0;
    }
}

/// Read a bounded length-prefixed JSON control frame.
///
/// Returns `Ok(None)` on clean EOF at a frame boundary.
pub fn read_frame<R: Read>(reader: &mut R) -> Result<Option<ControlMessage>> {
    FrameReader::new().read_frame(reader)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn unique_temp_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        // Keep path short for macOS 104-byte sun_path limit.
        let dir = PathBuf::from(format!("/tmp/ep-{label}-{}-{nanos}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, Permissions::from_mode(0o700)).unwrap();
        dir
    }

    #[test]
    fn socket_filename_is_16_hex_prefix_under_sun_path_limit() {
        let name = socket_filename("very-long-session-id-".repeat(10).as_str());
        assert_eq!(name.len(), SOCKET_HASH_HEX_LEN + ".sock".len());
        assert!(name.ends_with(".sock"));
        let hex_part = &name[..SOCKET_HASH_HEX_LEN];
        assert!(hex_part.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()));

        let short_state = Path::new("/tmp/es");
        let path = socket_path(short_state, "session-abc").unwrap();
        assert!(path.to_string_lossy().len() < UNIX_PATH_MAX_PORTABLE);

        let too_long = PathBuf::from(format!("/{}", "a".repeat(120)));
        assert!(matches!(
            socket_path(&too_long, "s"),
            Err(PtyError::SocketPathTooLong { .. })
        ));
    }

    #[test]
    fn ensure_secure_dir_creates_0700_and_rejects_loose_perms() {
        let base = unique_temp_dir("dir");
        let pty_dir = base.join("pty");
        ensure_secure_dir(&pty_dir).unwrap();
        let mode = fs::symlink_metadata(&pty_dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o700);

        fs::set_permissions(&pty_dir, Permissions::from_mode(0o755)).unwrap();
        assert!(matches!(
            ensure_secure_dir(&pty_dir),
            Err(PtyError::InsecurePath { .. })
        ));

        fs::set_permissions(&pty_dir, Permissions::from_mode(0o700)).unwrap();
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn peer_uid_check_succeeds_for_self() {
        let base = unique_temp_dir("uid");
        let sock = socket_path(&base, "uid-test").unwrap();
        let listener = bind_secure_listener(&sock).unwrap();
        let mode = fs::symlink_metadata(&sock).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);

        let client = UnixStream::connect(&sock).unwrap();
        let (server, _) = listener.accept().unwrap();
        verify_peer_uid(&server, current_euid()).unwrap();
        verify_peer_uid(&client, current_euid()).unwrap();
        assert!(matches!(
            verify_peer_uid(&server, current_euid().wrapping_add(1)),
            Err(PtyError::UnauthorizedPeer { .. })
        ));

        drop(client);
        drop(server);
        drop(listener);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn stale_socket_cleaned_without_unlinking_live_socket() {
        let base = unique_temp_dir("stale");
        let sock = socket_path(&base, "stale-test").unwrap();

        // Live socket must NOT be unlinked.
        let listener = bind_secure_listener(&sock).unwrap();
        assert!(matches!(
            bind_secure_listener(&sock),
            Err(PtyError::SocketInUse(_))
        ));
        assert!(sock.exists());

        // Drop listener -> stale socket file remains on disk -> rebind succeeds.
        drop(listener);
        assert!(sock.exists());
        let rebound = bind_secure_listener(&sock).unwrap();
        drop(rebound);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn bounded_frame_roundtrip_and_limits() {
        let msg = ControlMessage::Input {
            bytes: b"echo hi\n".to_vec(),
        };
        let mut buf = Vec::new();
        write_frame(&mut buf, &msg).unwrap();
        let decoded = read_frame(&mut Cursor::new(&buf)).unwrap().unwrap();
        assert_eq!(decoded, msg);

        // Input > MAX_INPUT_BYTES rejected.
        let huge_input = ControlMessage::Input {
            bytes: vec![b'a'; MAX_INPUT_BYTES + 1],
        };
        assert!(write_frame(&mut Vec::new(), &huge_input).is_err());

        // Length prefix > MAX_CONTROL_FRAME_BYTES rejected before allocating.
        let bad_len = ((MAX_CONTROL_FRAME_BYTES + 1) as u32).to_be_bytes();
        assert!(matches!(
            read_frame(&mut Cursor::new(bad_len)),
            Err(PtyError::FrameTooLarge { .. })
        ));
    }

    #[test]
    fn raw_and_scrollback_variants_roundtrip_and_validate() {
        use crate::grid::{ScrollLine, StyleRun};
        let page = ScrollbackPage {
            before_seq: 42,
            has_more: true,
            lines: vec![ScrollLine {
                seq: 41,
                text: "hello".into(),
                runs: vec![StyleRun {
                    start: 0,
                    len: 5,
                    fg: 2,
                    bg: 0,
                    attrs: 1,
                }],
            }],
        };
        let msgs = [
            ControlMessage::AttachRaw,
            ControlMessage::RawOutput {
                bytes: vec![0x1b, b'[', b'H', 0xff],
            },
            ControlMessage::RawOutput {
                bytes: vec![0xff; MAX_RAW_OUTPUT_BYTES],
            },
            ControlMessage::RequestScrollback {
                before_seq: None,
                limit: 1,
            },
            ControlMessage::RequestScrollback {
                before_seq: Some(7),
                limit: 200,
            },
            ControlMessage::Scrollback { page },
        ];
        for msg in msgs {
            let mut buf = Vec::new();
            write_frame(&mut buf, &msg).unwrap();
            assert_eq!(read_frame(&mut Cursor::new(&buf)).unwrap().unwrap(), msg);
        }
        assert_eq!(
            serde_json::to_string(&ControlMessage::AttachRaw).unwrap(),
            r#"{"type":"attach_raw"}"#
        );
        assert_eq!(
            serde_json::to_string(&ControlMessage::RequestScrollback {
                before_seq: None,
                limit: 5
            })
            .unwrap(),
            r#"{"type":"request_scrollback","before_seq":null,"limit":5}"#
        );

        for bad in [
            ControlMessage::RawOutput {
                bytes: vec![0; MAX_RAW_OUTPUT_BYTES + 1],
            },
            ControlMessage::RequestScrollback {
                before_seq: None,
                limit: 0,
            },
            ControlMessage::RequestScrollback {
                before_seq: Some(1),
                limit: 201,
            },
        ] {
            assert!(bad.validate().is_err());
            assert!(write_frame(&mut Vec::new(), &bad).is_err());
        }
    }

    #[test]
    fn frame_reader_preserves_partial_header_and_payload_across_timeouts() {
        struct ChunkedTimeoutReader {
            data: Vec<u8>,
            pos: usize,
            yield_timeout: bool,
        }
        impl Read for ChunkedTimeoutReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                if self.pos >= self.data.len() {
                    return Ok(0);
                }
                if self.yield_timeout {
                    self.yield_timeout = false;
                    return Err(io::Error::new(ErrorKind::TimedOut, "simulated timeout"));
                }
                self.yield_timeout = true;
                // Deliver 2 bytes at a time so timeouts hit mid-header and mid-payload.
                let n = buf.len().min(2).min(self.data.len() - self.pos);
                buf[..n].copy_from_slice(&self.data[self.pos..self.pos + n]);
                self.pos += n;
                Ok(n)
            }
        }

        let first = ControlMessage::RawOutput {
            bytes: b"\x1b[32mhello world\x1b[0m".to_vec(),
        };
        let second = ControlMessage::Exited { code: Some(0) };
        let mut wire = Vec::new();
        write_frame(&mut wire, &first).unwrap();
        write_frame(&mut wire, &second).unwrap();

        let mut source = ChunkedTimeoutReader {
            data: wire,
            pos: 0,
            yield_timeout: false,
        };
        let mut reader = FrameReader::new();
        let mut decoded = Vec::new();
        let mut timeouts = 0usize;
        loop {
            match reader.read_frame(&mut source) {
                Ok(Some(msg)) => decoded.push(msg),
                Ok(None) => break,
                Err(PtyError::Io(err))
                    if matches!(err.kind(), ErrorKind::TimedOut | ErrorKind::WouldBlock) =>
                {
                    timeouts += 1;
                }
                Err(err) => panic!("unexpected framing error after {timeouts} timeouts: {err}"),
            }
        }
        assert!(timeouts >= 5, "expected multiple timeouts mid-frame");
        assert_eq!(decoded, vec![first, second]);
    }
}

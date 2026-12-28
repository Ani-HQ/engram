//! Remote spawn policy and the host catalog sent on the reserved `edith-host`
//! channel. Everything here is host-local authority: a controller can only
//! pick an agent id from a fixed table and a directory that passes local
//! rules. Error codes are fixed strings and never carry local paths.

use edith_proto::OperationSpec;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

pub const HOST_CATALOG_PREFIX: &str = "\u{1e}edith-host-catalog:";
pub const SPAWN_RESULT_PREFIX: &str = "\u{1e}edith-spawn-result:";
pub const CATALOG_VERSION: u32 = 1;
pub const MAX_REMOTE_SESSIONS: usize = 8;
pub const MAX_TOTAL_SESSIONS: usize = 32;
pub const MAX_CATALOG_REPOS: usize = 50;
pub const MAX_CWD_BYTES: usize = 1024;
pub const REPOS_FILE: &str = "remote-repos.json";
pub const AUDIT_FILE: &str = "remote-audit.jsonl";
const AUDIT_ROTATE_BYTES: u64 = 1024 * 1024;
/// Written into the first lines of every managed shim. A binary that contains
/// it is a wrapper, never a real agent, so it can never be spawned.
pub const SHIM_MARKER: &str = "edith-shim";

static DAEMON_STARTED: LazyLock<Instant> = LazyLock::new(Instant::now);

/// Eagerly initialize the monotonic daemon start timestamp.
pub fn init_daemon_uptime() {
    let _ = *DAEMON_STARTED;
}

/// Monotonic daemon uptime in seconds.
pub fn daemon_uptime_sec() -> u64 {
    DAEMON_STARTED.elapsed().as_secs()
}

/// Validate `EDITH_HOST_KIND` against the strict allowlist `"mac" | "linux" | "cloud"`,
/// defaulting to `"mac"` on macOS and `"linux"` otherwise.
pub fn resolve_host_kind(env_val: Option<&str>) -> &'static str {
    match env_val.map(|s| s.trim().to_ascii_lowercase()).as_deref() {
        Some("mac") => "mac",
        Some("linux") => "linux",
        Some("cloud") => "cloud",
        _ => {
            if cfg!(target_os = "macos") {
                "mac"
            } else {
                "linux"
            }
        }
    }
}

pub fn host_kind() -> &'static str {
    resolve_host_kind(std::env::var("EDITH_HOST_KIND").ok().as_deref())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SpawnAgent {
    pub id: &'static str,
    pub binary: &'static str,
    pub label: &'static str,
}

/// The complete remote spawn surface. `engramd`, `muse` and `grokbot` are
/// deliberately absent; additions need a security review.
pub const SPAWN_AGENTS: &[SpawnAgent] = &[
    SpawnAgent { id: "claude", binary: "claude", label: "Claude Code" },
    SpawnAgent { id: "codex", binary: "codex", label: "Codex" },
    SpawnAgent { id: "gemini", binary: "gemini", label: "Gemini CLI" },
    SpawnAgent { id: "agy", binary: "agy", label: "Antigravity" },
    SpawnAgent { id: "cursor-agent", binary: "cursor-agent", label: "Cursor Agent" },
    SpawnAgent { id: "opencode", binary: "opencode", label: "OpenCode" },
    SpawnAgent { id: "aider", binary: "aider", label: "Aider" },
];

pub fn spawn_agent(id: &str) -> Option<&'static SpawnAgent> {
    SPAWN_AGENTS.iter().find(|a| a.id == id)
}

/// Fixed wire codes for `\u{1e}edith-spawn-result:`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpawnError {
    RateLimited,
    AgentUnavailable,
    RepoNotAllowed,
    LimitReached,
    SpawnFailed,
    NotPermitted,
}

impl SpawnError {
    pub fn code(self) -> &'static str {
        match self {
            Self::RateLimited => "rate_limited",
            Self::AgentUnavailable => "agent_unavailable",
            Self::RepoNotAllowed => "repo_not_allowed",
            Self::LimitReached => "limit_reached",
            Self::SpawnFailed => "spawn_failed",
            Self::NotPermitted => "not_permitted",
        }
    }
}

impl std::fmt::Display for SpawnError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.code())
    }
}

impl std::error::Error for SpawnError {}

fn has_control(s: &str) -> bool {
    s.contains('\0') || s.chars().any(char::is_control)
}

/// Pure shape check shared by the host channel and the session-tier Spawn.
/// The prompt is never part of argv: `argv == [agent id]` exactly.
pub fn validate_spawn_shape(op: &OperationSpec) -> Result<&'static SpawnAgent, SpawnError> {
    let strings = op
        .argv
        .iter()
        .chain([&op.harness, &op.tool_name])
        .chain(op.repo.iter());
    if strings.into_iter().any(|s| has_control(s)) {
        return Err(SpawnError::NotPermitted);
    }
    if op.tool_name != "Spawn"
        || op.argv.len() != 1
        || op.harness != op.argv[0]
        || !op.env_delta.is_empty()
        || op.target_path.is_some()
        || op.content_sha256.is_some()
    {
        return Err(SpawnError::NotPermitted);
    }
    let agent = spawn_agent(&op.argv[0]).ok_or(SpawnError::AgentUnavailable)?;
    let cwd = op.cwd.as_deref().ok_or(SpawnError::RepoNotAllowed)?;
    if cwd.len() > MAX_CWD_BYTES
        || has_control(cwd)
        || !Path::new(cwd).is_absolute()
        || Path::new(cwd)
            .components()
            .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(SpawnError::RepoNotAllowed);
    }
    if op
        .repo
        .as_deref()
        .is_some_and(|r| r.len() != 16 || !r.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(SpawnError::RepoNotAllowed);
    }
    Ok(agent)
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

pub fn edith_bin_dir(home: &Path) -> PathBuf {
    home.join(".edith").join("bin")
}

fn canonical_or_self(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

fn euid() -> u32 {
    edith_pty::current_euid()
}

fn unsafe_dir_write_mode_gid(mode: u32, gid: u32) -> bool {
    if mode & 0o002 != 0 {
        return true;
    }
    if mode & 0o020 != 0 {
        // macOS Homebrew creates /opt/homebrew/{bin,lib,Cellar,Caskroom} as
        // 0775 owned by <user>:admin (gid 80); wheel is gid 0.
        #[cfg(target_os = "macos")]
        if gid == 0 || gid == 80 {
            return false;
        }
        #[cfg(not(target_os = "macos"))]
        let _ = gid;
        return true;
    }
    false
}

fn unsafe_dir_write(meta: &fs::Metadata) -> bool {
    unsafe_dir_write_mode_gid(meta.mode(), meta.gid())
}

/// Returns true only when `dir` is an absolute directory owned by `uid` or root,
/// not world- or untrusted-group-writable, and every strict ancestor up to `/`
/// is owned by `uid` or root and either safe-write or sticky (e.g. `/tmp`).
pub fn trusted_bin_dir(dir: &Path, uid: u32) -> bool {
    if !dir.is_absolute() {
        return false;
    }
    let Ok(sym) = fs::symlink_metadata(dir) else {
        return false;
    };
    if sym.uid() != uid && sym.uid() != 0 {
        return false;
    }
    if sym.is_dir() && unsafe_dir_write(&sym) {
        return false;
    }
    let Ok(canon) = fs::canonicalize(dir) else {
        return false;
    };
    let Ok(meta) = fs::metadata(&canon) else {
        return false;
    };
    if !meta.is_dir() || (meta.uid() != uid && meta.uid() != 0) || unsafe_dir_write(&meta) {
        return false;
    }
    let mut cur = canon.parent();
    while let Some(ancestor) = cur {
        let Ok(ameta) = fs::metadata(ancestor) else {
            return false;
        };
        if !ameta.is_dir() || (ameta.uid() != uid && ameta.uid() != 0) {
            return false;
        }
        if unsafe_dir_write(&ameta) && ameta.mode() & 0o1000 == 0 {
            return false;
        }
        cur = ancestor.parent();
    }
    true
}

/// Wraps the catalog's binary search but refuses anything a local attacker
/// or a shim could have planted: it must be a canonical, regular, executable
/// file owned by the user or root, in a directory nobody else can write.
pub fn find_trusted_agent_binary_in(bin: &str, home: &Path, dirs: &[PathBuf]) -> Option<PathBuf> {
    if bin.is_empty() || bin.contains('/') || has_control(bin) {
        return None;
    }
    let shim_dir = canonical_or_self(&edith_bin_dir(home));
    let uid = euid();
    for dir in dirs {
        if !trusted_bin_dir(dir, uid) || canonical_or_self(dir) == shim_dir {
            continue;
        }
        let candidate = dir.join(bin);
        let Ok(cand_meta) = fs::symlink_metadata(&candidate) else {
            continue;
        };
        if cand_meta.uid() != uid && cand_meta.uid() != 0 {
            continue;
        }
        if !cand_meta.file_type().is_symlink() && cand_meta.mode() & 0o022 != 0 {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&candidate) else {
            continue;
        };
        if canonical.starts_with(&shim_dir) {
            continue;
        }
        let Ok(meta) = fs::metadata(&canonical) else {
            continue;
        };
        let mode = meta.mode();
        if !meta.is_file()
            || mode & 0o111 == 0
            || mode & 0o022 != 0
            || (meta.uid() != uid && meta.uid() != 0)
        {
            continue;
        }
        let parent_ok = canonical
            .parent()
            .is_some_and(|p| trusted_bin_dir(p, uid));
        if !parent_ok || is_shim_file(&canonical) {
            continue;
        }
        return Some(canonical);
    }
    None
}

pub fn find_trusted_agent_binary(bin: &str, home: &Path) -> Option<PathBuf> {
    find_trusted_agent_binary_in(bin, home, &crate::catalog::binary_search_dirs(home))
}

pub fn is_shim_file(path: &Path) -> bool {
    // Fail closed: an unreadable candidate is never trusted as a real agent.
    let Ok(file) = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NONBLOCK)
        .open(path)
    else {
        return true;
    };
    let mut head = Vec::with_capacity(128);
    if file.take(128).read_to_end(&mut head).is_err() {
        return true;
    }
    head.windows(SHIM_MARKER.len())
        .any(|w| w == SHIM_MARKER.as_bytes())
}

/// Directories a remote spawn may never run in, even inside `$HOME`.
pub fn denied_dirs(home: &Path, data_dir: &Path) -> Vec<PathBuf> {
    let mut dirs = vec![canonical_or_self(data_dir)];
    for rel in [
        ".edith",
        ".ssh",
        ".gnupg",
        ".aws",
        ".config/gcloud",
        "Library",
        ".Trash",
    ] {
        dirs.push(canonical_or_self(&home.join(rel)));
    }
    dirs
}

pub fn repo_id(canonical: &Path) -> String {
    let digest = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
    hex::encode(&digest[..8])
}

/// Canonical directory inside `$HOME` (not equal to it) and outside the
/// denylist, owned by this user. Shared by spawn planning and the catalog.
pub fn check_dir(path: &Path, home: &Path, data_dir: &Path) -> Option<PathBuf> {
    let home = fs::canonicalize(home).ok()?;
    let canonical = fs::canonicalize(path).ok()?;
    let meta = fs::metadata(&canonical).ok()?;
    if !meta.is_dir()
        || meta.uid() != euid()
        || canonical == home
        || !canonical.starts_with(&home)
        || canonical.as_os_str().len() > MAX_CWD_BYTES
        || denied_dirs(&home, data_dir)
            .iter()
            .any(|d| canonical.starts_with(d))
    {
        return None;
    }
    Some(canonical)
}

/// A git work tree whose root is itself inside `$HOME` (so a home-directory
/// dotfiles repository does not make every folder eligible).
pub fn check_repo_dir(path: &Path, home: &Path, data_dir: &Path) -> Option<PathBuf> {
    let canonical = check_dir(path, home, data_dir)?;
    let snapshot = engram_core::git_verify::inspect_git_fast(&canonical)?;
    let root = fs::canonicalize(&snapshot.repo_root).ok()?;
    check_dir(&root, home, data_dir)?;
    Some(canonical)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoEntry {
    pub path: String,
    pub last_active_ms: i64,
}

pub struct SpawnContext<'a> {
    pub home: &'a Path,
    pub data_dir: &'a Path,
    pub repos: &'a [RepoEntry],
    pub search_dirs: Vec<PathBuf>,
}

impl<'a> SpawnContext<'a> {
    pub fn new(home: &'a Path, data_dir: &'a Path, repos: &'a [RepoEntry]) -> Self {
        Self {
            home,
            data_dir,
            repos,
            search_dirs: crate::catalog::binary_search_dirs(home),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnPlan {
    pub agent: &'static SpawnAgent,
    pub binary: PathBuf,
    pub cwd: PathBuf,
    pub repo_id: Option<String>,
}

pub fn plan_remote_spawn(op: &OperationSpec, ctx: &SpawnContext<'_>) -> Result<SpawnPlan, SpawnError> {
    let agent = validate_spawn_shape(op)?;
    let cwd = Path::new(op.cwd.as_deref().ok_or(SpawnError::RepoNotAllowed)?);
    let canonical = match op.repo.as_deref() {
        Some(id) => {
            let canonical =
                check_dir(cwd, ctx.home, ctx.data_dir).ok_or(SpawnError::RepoNotAllowed)?;
            let listed = ctx.repos.iter().any(|r| {
                fs::canonicalize(&r.path).is_ok_and(|p| p == canonical && repo_id(&p) == id)
            });
            if !listed {
                return Err(SpawnError::RepoNotAllowed);
            }
            canonical
        }
        None => check_repo_dir(cwd, ctx.home, ctx.data_dir).ok_or(SpawnError::RepoNotAllowed)?,
    };
    let binary = find_trusted_agent_binary_in(agent.binary, ctx.home, &ctx.search_dirs)
        .ok_or(SpawnError::AgentUnavailable)?;
    Ok(SpawnPlan {
        agent,
        binary,
        repo_id: op.repo.as_ref().map(|_| repo_id(&canonical)),
        cwd: canonical,
    })
}

/// PATH for a remotely spawned agent: the vetted binary's directory first,
/// then trusted search directories, never `~/.edith/bin` or writable dirs.
pub fn sanitized_path(home: &Path, binary: &Path) -> String {
    let shim_dir = canonical_or_self(&edith_bin_dir(home));
    let uid = euid();
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = binary.parent() {
        dirs.push(parent.to_path_buf());
    }
    dirs.extend(crate::catalog::binary_search_dirs(home));
    dirs.extend(["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(PathBuf::from));
    let mut out: Vec<String> = Vec::new();
    for dir in dirs {
        let Some(text) = dir.to_str() else { continue };
        if !dir.is_absolute()
            || text.contains(':')
            || canonical_or_self(&dir) == shim_dir
            || !trusted_bin_dir(&dir, uid)
            || out.iter().any(|d| d == text)
        {
            continue;
        }
        out.push(text.to_string());
    }
    out.join(":")
}

fn read_private(path: &Path, limit: u64) -> Option<Vec<u8>> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.uid() != euid() || meta.mode() & 0o077 != 0 {
        return None;
    }
    let mut buf = Vec::new();
    file.take(limit).read_to_end(&mut buf).ok()?;
    Some(buf)
}

fn write_private_atomic(dir: &Path, name: &str, bytes: &[u8]) -> io::Result<()> {
    let tmp = dir.join(format!(".{name}.{}.tmp", hex::encode(rand::random::<[u8; 8]>())));
    let result = (|| {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, dir.join(name))
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

pub fn load_repo_lru(data_dir: &Path) -> Vec<RepoEntry> {
    read_private(&data_dir.join(REPOS_FILE), 256 * 1024)
        .and_then(|bytes| serde_json::from_slice::<Vec<RepoEntry>>(&bytes).ok())
        .map(|mut v| {
            v.retain(|r| r.path.len() <= MAX_CWD_BYTES && Path::new(&r.path).is_absolute());
            v.truncate(MAX_CATALOG_REPOS);
            v
        })
        .unwrap_or_default()
}

/// Record a directory the hub saw in use (or a successful spawn).
pub fn touch_repo(data_dir: &Path, path: &Path, now_ms: i64) -> io::Result<()> {
    let Some(text) = path.to_str() else {
        return Ok(());
    };
    let mut repos = load_repo_lru(data_dir);
    if repos
        .iter()
        .any(|r| r.path == text && now_ms.saturating_sub(r.last_active_ms) < 60_000)
    {
        return Ok(());
    }
    repos.retain(|r| r.path != text);
    repos.insert(
        0,
        RepoEntry {
            path: text.to_string(),
            last_active_ms: now_ms,
        },
    );
    repos.sort_by(|a, b| b.last_active_ms.cmp(&a.last_active_ms));
    repos.truncate(MAX_CATALOG_REPOS);
    write_private_atomic(data_dir, REPOS_FILE, &serde_json::to_vec(&repos)?)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CatalogRepo {
    pub id: String,
    pub name: String,
    pub path: String,
    pub last_active_ms: i64,
}

/// Union of known directories, filtered by the same rules a spawn must pass.
/// Never crawls the filesystem.
pub fn collect_repos(
    home: &Path,
    data_dir: &Path,
    candidates: impl IntoIterator<Item = (String, i64)>,
) -> Vec<CatalogRepo> {
    let mut best: HashMap<PathBuf, i64> = HashMap::new();
    let lru = load_repo_lru(data_dir)
        .into_iter()
        .map(|r| (r.path, r.last_active_ms));
    for (path, ms) in lru.chain(candidates) {
        if path.is_empty() || path.len() > MAX_CWD_BYTES || has_control(&path) {
            continue;
        }
        let Some(canonical) = check_repo_dir(Path::new(&path), home, data_dir) else {
            continue;
        };
        let entry = best.entry(canonical).or_insert(ms);
        *entry = (*entry).max(ms);
    }
    let mut repos: Vec<CatalogRepo> = best
        .into_iter()
        .filter_map(|(path, ms)| {
            let text = path.to_str()?.to_string();
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&text)
                .chars()
                .take(160)
                .collect();
            Some(CatalogRepo {
                id: repo_id(&path),
                name,
                path: text,
                last_active_ms: ms,
            })
        })
        .collect();
    repos.sort_by(|a, b| {
        b.last_active_ms
            .cmp(&a.last_active_ms)
            .then_with(|| a.path.cmp(&b.path))
    });
    repos.truncate(MAX_CATALOG_REPOS);
    repos
}

pub struct CatalogAgent {
    pub agent: &'static SpawnAgent,
    pub installed: bool,
    pub wrapped: bool,
}

pub fn catalog_agents(home: &Path) -> Vec<CatalogAgent> {
    SPAWN_AGENTS
        .iter()
        .map(|agent| CatalogAgent {
            agent,
            installed: find_trusted_agent_binary(agent.binary, home).is_some(),
            wrapped: crate::wrap::shim_installed(home, agent.id),
        })
        .collect()
}

/// `\u{1e}edith-host-catalog:` record. Drops the oldest repositories until the
/// text fits `max_text_bytes`. Paths are listed (the owner's own phone) but
/// binary locations never are.
pub fn catalog_record(
    host: &str,
    caps: u16,
    agents: &[CatalogAgent],
    mut repos: Vec<CatalogRepo>,
    max_text_bytes: usize,
) -> String {
    let sanitize = |s: &str, n: usize| -> String {
        crate::live_control::sanitize_summary(s).chars().take(n).collect()
    };
    let agents: Vec<_> = agents
        .iter()
        .map(|a| {
            json!({
                "id": a.agent.id,
                "label": a.agent.label,
                "installed": a.installed,
                "wrapped": a.wrapped,
            })
        })
        .collect();
    loop {
        let repo_json: Vec<_> = repos
            .iter()
            .map(|r| {
                json!({
                    "id": r.id,
                    "name": sanitize(&r.name, 160),
                    "path": sanitize(&r.path, MAX_CWD_BYTES),
                    "lastActiveMs": r.last_active_ms,
                })
            })
            .collect();
        let data = json!({
            "v": CATALOG_VERSION,
            "host": sanitize(host, 160),
            "hostKind": host_kind(),
            "hostOs": std::env::consts::OS,
            "hostArch": std::env::consts::ARCH,
            "uptimeSec": daemon_uptime_sec(),
            "caps": caps,
            "features": ["terminal_ext_v1"],
            "limits": { "maxRemoteSessions": MAX_REMOTE_SESSIONS },
            "agents": agents,
            "repos": repo_json,
        });
        let record = format!("{HOST_CATALOG_PREFIX}{data}");
        if record.len() <= max_text_bytes || repos.is_empty() {
            return record;
        }
        repos.pop();
    }
}

pub fn spawn_result_record(command_id: &[u8; 16], result: Result<&str, SpawnError>) -> String {
    let data = match result {
        Ok(session_id) => {
            json!({"commandId": hex::encode(command_id), "ok": true, "sessionId": session_id})
        }
        Err(err) => json!({"commandId": hex::encode(command_id), "ok": false, "error": err.code()}),
    };
    format!("{SPAWN_RESULT_PREFIX}{data}")
}

/// Metadata-only audit line. Never contains argv, env, prompts or paths.
pub fn audit(
    data_dir: &Path,
    device_id: &[u8; 16],
    agent: Option<&str>,
    repo_id: Option<&str>,
    session_id: Option<&str>,
    result: &str,
) {
    let path = data_dir.join(AUDIT_FILE);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.len() > AUDIT_ROTATE_BYTES
    {
        let _ = fs::rename(&path, data_dir.join(format!("{AUDIT_FILE}.1")));
    }
    let line = json!({
        "ts": crate::store::now_ms(),
        "deviceId": hex::encode(device_id),
        "action": "spawn",
        "agent": agent,
        "repoId": repo_id,
        "sessionId": session_id,
        "result": result,
    });
    let file = OpenOptions::new()
        .append(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path);
    if let Ok(mut file) = file
        && file.metadata().is_ok_and(|m| m.is_file() && m.uid() == euid())
    {
        let _ = writeln!(file, "{line}");
    }
}

/// Per-device token bucket.
pub struct DeviceLimiter {
    capacity: f64,
    refill_per_sec: f64,
    buckets: Mutex<HashMap<[u8; 16], (f64, Instant)>>,
}

impl DeviceLimiter {
    pub fn new(capacity: u32, refill_every: Duration) -> Self {
        Self {
            capacity: f64::from(capacity),
            refill_per_sec: 1.0 / refill_every.as_secs_f64(),
            buckets: Mutex::new(HashMap::new()),
        }
    }

    pub fn try_acquire_at(&self, device: [u8; 16], now: Instant) -> bool {
        let mut buckets = self.buckets.lock().unwrap_or_else(|e| e.into_inner());
        if buckets.len() > 4096 {
            buckets.retain(|_, (tokens, _)| *tokens < self.capacity);
        }
        let (tokens, last) = buckets.entry(device).or_insert((self.capacity, now));
        let elapsed = now.saturating_duration_since(*last).as_secs_f64();
        *tokens = (*tokens + elapsed * self.refill_per_sec).min(self.capacity);
        *last = now;
        if *tokens >= 1.0 {
            *tokens -= 1.0;
            true
        } else {
            false
        }
    }

    pub fn try_acquire(&self, device: [u8; 16]) -> bool {
        self.try_acquire_at(device, Instant::now())
    }
}

/// Burst 3, then one spawn per 20 s per device.
pub static SPAWN_LIMITER: LazyLock<DeviceLimiter> =
    LazyLock::new(|| DeviceLimiter::new(3, Duration::from_secs(20)));
/// At most 4 remote resizes per second per device.
pub static RESIZE_LIMITER: LazyLock<DeviceLimiter> =
    LazyLock::new(|| DeviceLimiter::new(4, Duration::from_millis(250)));
/// At most 4 scrollback pages per second per device.
pub static SCROLLBACK_LIMITER: LazyLock<DeviceLimiter> =
    LazyLock::new(|| DeviceLimiter::new(4, Duration::from_millis(250)));

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt, symlink};

    pub(crate) struct Sandbox {
        pub root: PathBuf,
        pub home: PathBuf,
        pub data: PathBuf,
        pub bin: PathBuf,
    }

    impl Sandbox {
        pub fn new() -> Self {
            let root = fs::canonicalize(std::env::temp_dir())
                .unwrap()
                .join(format!("edith-hc-{}", hex::encode(rand::random::<[u8; 8]>())));
            let home = root.join("home");
            let data = home.join(".local/share/engram");
            let bin = home.join(".local/bin");
            for d in [&root, &home, &data, &bin] {
                fs::DirBuilder::new().recursive(true).mode(0o700).create(d).unwrap();
            }
            fs::set_permissions(&root, fs::Permissions::from_mode(0o700)).unwrap();
            Self { root, home, data, bin }
        }

        pub fn agent(&self, name: &str, body: &str) -> PathBuf {
            let path = self.bin.join(name);
            fs::write(&path, body).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
            path
        }

        pub fn repo(&self, rel: &str) -> PathBuf {
            let path = self.home.join(rel);
            fs::create_dir_all(path.join(".git/refs/heads")).unwrap();
            fs::write(path.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
            path
        }

        pub fn ctx<'a>(&'a self, repos: &'a [RepoEntry]) -> SpawnContext<'a> {
            SpawnContext {
                home: &self.home,
                data_dir: &self.data,
                repos,
                search_dirs: vec![self.home.join(".edith/bin"), self.bin.clone()],
            }
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    pub(crate) fn spawn_op(agent: &str, cwd: &Path, repo: Option<String>) -> OperationSpec {
        OperationSpec {
            harness: agent.into(),
            tool_name: "Spawn".into(),
            argv: vec![agent.into()],
            cwd: Some(cwd.to_string_lossy().into_owned()),
            repo,
            target_path: None,
            content_sha256: None,
            env_delta: vec![],
        }
    }

    #[test]
    fn spawn_table_excludes_daemon_and_internal_binaries() {
        for forbidden in ["engramd", "muse", "grokbot", "sh", "bash", "/usr/bin/claude", "../claude"] {
            assert!(spawn_agent(forbidden).is_none(), "{forbidden}");
            let op = spawn_op(forbidden, Path::new("/tmp"), None);
            assert_eq!(validate_spawn_shape(&op).unwrap_err(), SpawnError::AgentUnavailable);
        }
        let ids: Vec<_> = SPAWN_AGENTS.iter().map(|a| a.id).collect();
        assert_eq!(ids, ["claude", "codex", "gemini", "agy", "cursor-agent", "opencode", "aider"]);
    }

    #[test]
    fn spawn_shape_rejects_extra_argv_env_and_bad_cwd() {
        let base = spawn_op("claude", Path::new("/Users/x/repo"), None);
        assert!(validate_spawn_shape(&base).is_ok());
        let cases: Vec<(OperationSpec, SpawnError)> = vec![
            (OperationSpec { argv: vec!["claude".into(), "--dangerously-skip-permissions".into()], ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { argv: vec!["claude".into(), "fix the bug".into()], ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { harness: "codex".into(), ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { tool_name: "exec".into(), ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { env_delta: vec![("A".into(), "b".into())], ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { target_path: Some("/x".into()), ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { content_sha256: Some([0; 32]), ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { argv: vec!["claude\n".into()], harness: "claude\n".into(), ..base.clone() }, SpawnError::NotPermitted),
            (OperationSpec { cwd: None, ..base.clone() }, SpawnError::RepoNotAllowed),
            (OperationSpec { cwd: Some("relative".into()), ..base.clone() }, SpawnError::RepoNotAllowed),
            (OperationSpec { cwd: Some("/Users/x/../../etc".into()), ..base.clone() }, SpawnError::RepoNotAllowed),
            (OperationSpec { cwd: Some(format!("/{}", "a".repeat(1100))), ..base.clone() }, SpawnError::RepoNotAllowed),
            (OperationSpec { repo: Some("not-hex".into()), ..base.clone() }, SpawnError::RepoNotAllowed),
        ];
        for (op, expected) in cases {
            assert_eq!(validate_spawn_shape(&op).unwrap_err(), expected, "{op:?}");
        }
    }

    #[test]
    fn trusted_binary_skips_shims_writable_and_foreign_files() {
        let sb = Sandbox::new();
        let shim_dir = sb.home.join(".edith/bin");
        fs::DirBuilder::new().recursive(true).mode(0o700).create(&shim_dir).unwrap();
        let shim = shim_dir.join("claude");
        fs::write(&shim, "#!/bin/sh\n# edith-shim v1 agent=claude\n").unwrap();
        fs::set_permissions(&shim, fs::Permissions::from_mode(0o700)).unwrap();
        let dirs = vec![shim_dir.clone(), sb.bin.clone()];
        assert_eq!(find_trusted_agent_binary_in("claude", &sb.home, &dirs), None);

        let real = sb.agent("claude", "#!/bin/sh\necho real\n");
        let found = find_trusted_agent_binary_in("claude", &sb.home, &dirs).unwrap();
        assert_eq!(found, fs::canonicalize(&real).unwrap());

        // Group/world-writable binaries are refused.
        fs::set_permissions(&real, fs::Permissions::from_mode(0o775)).unwrap();
        assert_eq!(find_trusted_agent_binary_in("claude", &sb.home, &dirs), None);
        fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
        // A copy of a shim outside ~/.edith/bin is still a shim.
        fs::write(&real, "#!/bin/sh\n# edith-shim v1 agent=claude\n").unwrap();
        assert_eq!(find_trusted_agent_binary_in("claude", &sb.home, &dirs), None);
        // A symlink into the shim directory is refused after canonicalization.
        fs::remove_file(&real).unwrap();
        symlink(&shim, &real).unwrap();
        assert_eq!(find_trusted_agent_binary_in("claude", &sb.home, &dirs), None);
        // Writable parent directories are refused.
        fs::remove_file(&real).unwrap();
        sb.agent("claude", "#!/bin/sh\n");
        fs::set_permissions(&sb.bin, fs::Permissions::from_mode(0o777)).unwrap();
        assert_eq!(find_trusted_agent_binary_in("claude", &sb.home, &dirs), None);
        fs::set_permissions(&sb.bin, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(find_trusted_agent_binary_in("claude", &sb.home, &dirs).is_some());
        assert_eq!(find_trusted_agent_binary_in("../claude", &sb.home, &dirs), None);
        assert_eq!(find_trusted_agent_binary_in("/bin/sh", &sb.home, &dirs), None);
    }

    #[test]
    fn plan_requires_repo_match_or_git_tree_and_rejects_denylist_and_symlink_escape() {
        let sb = Sandbox::new();
        sb.agent("claude", "#!/bin/sh\n");
        let repo = sb.repo("code/engram");
        let plain = sb.home.join("notes");
        fs::create_dir_all(&plain).unwrap();
        let canonical = fs::canonicalize(&repo).unwrap();
        let entry = RepoEntry { path: canonical.to_string_lossy().into(), last_active_ms: 1 };
        let repos = vec![entry];
        let ctx = sb.ctx(&repos);

        // Catalog repo: id must match the canonical path.
        let id = repo_id(&canonical);
        let plan = plan_remote_spawn(&spawn_op("claude", &repo, Some(id.clone())), &ctx).unwrap();
        assert_eq!(plan.cwd, canonical);
        assert_eq!(plan.repo_id.as_deref(), Some(id.as_str()));
        assert_eq!(plan.agent.id, "claude");
        let wrong = "0".repeat(16);
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &repo, Some(wrong)), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &plain, Some(id.clone())), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        // Custom path: must be a git work tree.
        assert!(plan_remote_spawn(&spawn_op("claude", &repo.join(".git/refs"), None), &ctx).is_ok());
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &plain, None), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        // $HOME itself, outside $HOME, and denylisted directories.
        for dir in [sb.home.clone(), sb.root.clone(), PathBuf::from("/")] {
            assert_eq!(
                plan_remote_spawn(&spawn_op("claude", &dir, None), &ctx).unwrap_err(),
                SpawnError::RepoNotAllowed
            );
        }
        for rel in [".ssh/keys", ".edith/bin", ".aws/x", "Library/Mobile", ".local/share/engram/sub"] {
            let denied = sb.repo(rel);
            assert_eq!(
                plan_remote_spawn(&spawn_op("claude", &denied, None), &ctx).unwrap_err(),
                SpawnError::RepoNotAllowed,
                "{rel}"
            );
        }
        // A symlink inside $HOME that points outside is resolved and refused.
        let outside = sb.root.join("outside");
        fs::create_dir_all(outside.join(".git")).unwrap();
        fs::write(outside.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        let link = sb.home.join("code/escape");
        symlink(&outside, &link).unwrap();
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &link, None), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        let ssh_link = sb.home.join("code/ssh");
        symlink(sb.home.join(".ssh"), &ssh_link).unwrap();
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &ssh_link.join("keys"), None), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        // A home-directory git repository does not make plain folders eligible.
        sb.repo(".");
        assert_eq!(
            plan_remote_spawn(&spawn_op("claude", &plain, None), &ctx).unwrap_err(),
            SpawnError::RepoNotAllowed
        );
        // Missing agent binary.
        assert_eq!(
            plan_remote_spawn(&spawn_op("codex", &repo, None), &ctx).unwrap_err(),
            SpawnError::AgentUnavailable
        );
    }

    #[test]
    fn rate_limit_allows_burst_of_three_then_one_per_twenty_seconds() {
        let limiter = DeviceLimiter::new(3, Duration::from_secs(20));
        let t0 = Instant::now();
        let dev = [1; 16];
        assert!((0..3).all(|_| limiter.try_acquire_at(dev, t0)));
        assert!(!limiter.try_acquire_at(dev, t0 + Duration::from_secs(10)));
        assert!(limiter.try_acquire_at([2; 16], t0), "per device");
        assert!(limiter.try_acquire_at(dev, t0 + Duration::from_secs(21)));
        assert!(!limiter.try_acquire_at(dev, t0 + Duration::from_secs(22)));
        let resize = DeviceLimiter::new(4, Duration::from_millis(250));
        assert!((0..4).all(|_| resize.try_acquire_at(dev, t0)));
        assert!(!resize.try_acquire_at(dev, t0));
        assert!(resize.try_acquire_at(dev, t0 + Duration::from_millis(260)));
    }

    #[test]
    fn catalog_lists_agents_and_valid_repos_without_binary_paths() {
        let sb = Sandbox::new();
        let repo = sb.repo("code/engram");
        let old = sb.repo("code/old");
        let plain = sb.home.join("plain");
        fs::create_dir_all(&plain).unwrap();
        touch_repo(&sb.data, &fs::canonicalize(&old).unwrap(), 5).unwrap();
        let meta = fs::metadata(sb.data.join(REPOS_FILE)).unwrap();
        assert_eq!(meta.mode() & 0o777, 0o600);
        let repos = collect_repos(
            &sb.home,
            &sb.data,
            [
                (repo.to_string_lossy().into_owned(), 10),
                (plain.to_string_lossy().into_owned(), 20),
                ("/etc".into(), 30),
                (sb.home.join(".ssh").to_string_lossy().into_owned(), 40),
            ],
        );
        assert_eq!(repos.len(), 2);
        assert_eq!(repos[0].name, "engram");
        assert_eq!(repos[1].name, "old");
        assert_eq!(repos[0].id.len(), 16);
        let agents = vec![CatalogAgent { agent: &SPAWN_AGENTS[0], installed: true, wrapped: false }];
        let record = catalog_record("Ani's Mac\u{202e}", 31, &agents, repos.clone(), 48 * 1024);
        let json: serde_json::Value =
            serde_json::from_str(record.strip_prefix(HOST_CATALOG_PREFIX).unwrap()).unwrap();
        assert_eq!(json["v"], 1);
        assert_eq!(json["caps"], 31);
        assert!(matches!(json["hostKind"].as_str(), Some("mac" | "linux" | "cloud")));
        assert_eq!(json["hostOs"], std::env::consts::OS);
        assert_eq!(json["hostArch"], std::env::consts::ARCH);
        assert!(json["uptimeSec"].as_u64().is_some());
        assert_eq!(json["features"], json!(["terminal_ext_v1"]));
        assert_eq!(json["limits"]["maxRemoteSessions"], 8);
        assert_eq!(json["agents"][0], json!({"id":"claude","label":"Claude Code","installed":true,"wrapped":false}));
        assert_eq!(json["repos"][0]["lastActiveMs"], 10);
        assert!(!json["host"].as_str().unwrap().contains('\u{202e}'));
        assert!(!record.contains(".local/bin"));
        // Oldest repositories are dropped first when the frame is small.
        let small = catalog_record("Ani's Mac\u{202e}", 31, &agents, repos, record.len() - 10);
        assert!(small.contains("engram") && !small.contains("\"old\""));
    }

    #[test]
    fn host_kind_allowlist_and_uptime() {
        assert_eq!(resolve_host_kind(Some("mac")), "mac");
        assert_eq!(resolve_host_kind(Some("linux")), "linux");
        assert_eq!(resolve_host_kind(Some("cloud")), "cloud");
        assert_eq!(resolve_host_kind(Some("  CLOUD ")), "cloud");
        let fallback = if cfg!(target_os = "macos") { "mac" } else { "linux" };
        assert_eq!(resolve_host_kind(None), fallback);
        assert_eq!(resolve_host_kind(Some("")), fallback);
        assert_eq!(resolve_host_kind(Some("windows")), fallback);
        assert_eq!(resolve_host_kind(Some("cloud;rm -rf /")), fallback);
        init_daemon_uptime();
        let _ = daemon_uptime_sec();
    }

    #[test]
    fn spawn_result_records_use_fixed_codes() {
        let ok = spawn_result_record(&[0xab; 16], Ok("ff00"));
        assert_eq!(
            ok,
            format!("{SPAWN_RESULT_PREFIX}{{\"commandId\":\"{}\",\"ok\":true,\"sessionId\":\"ff00\"}}", "ab".repeat(16))
        );
        for err in [
            SpawnError::RateLimited,
            SpawnError::AgentUnavailable,
            SpawnError::RepoNotAllowed,
            SpawnError::LimitReached,
            SpawnError::SpawnFailed,
            SpawnError::NotPermitted,
        ] {
            let rec = spawn_result_record(&[0; 16], Err(err));
            let v: serde_json::Value =
                serde_json::from_str(rec.strip_prefix(SPAWN_RESULT_PREFIX).unwrap()).unwrap();
            assert_eq!(v["ok"], false);
            assert_eq!(v["error"], err.code());
        }
    }

    #[test]
    fn audit_log_is_private_metadata_only() {
        let sb = Sandbox::new();
        audit(&sb.data, &[7; 16], Some("claude"), None, Some("abc"), "ok");
        let path = sb.data.join(AUDIT_FILE);
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        let line: serde_json::Value =
            serde_json::from_str(fs::read_to_string(&path).unwrap().trim()).unwrap();
        assert_eq!(line["action"], "spawn");
        assert_eq!(line["agent"], "claude");
        assert!(line.get("cwd").is_none() && line.get("argv").is_none());
    }

    #[test]
    fn trusted_binary_rejects_writable_dir_symlinks_and_unreadable_candidates() {
        use std::os::unix::fs::{PermissionsExt, symlink};
        let sb = Sandbox::new();
        let writable_dir = sb.home.join("shared-bin");
        fs::create_dir_all(&writable_dir).unwrap();
        fs::set_permissions(&writable_dir, fs::Permissions::from_mode(0o777)).unwrap();
        // Even a symlink to a trusted root binary (/bin/sh) inside a writable
        // directory must be rejected before canonicalize.
        symlink("/bin/sh", writable_dir.join("claude")).unwrap();
        assert!(!trusted_bin_dir(&writable_dir, euid()));
        assert_eq!(
            find_trusted_agent_binary_in("claude", &sb.home, std::slice::from_ref(&writable_dir)),
            None
        );

        // Non-sticky writable ancestor must also reject a private child bin dir.
        let nested_bin = writable_dir.join("private-bin");
        fs::create_dir_all(&nested_bin).unwrap();
        fs::set_permissions(&nested_bin, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(!trusted_bin_dir(&nested_bin, euid()));

        // sanitized_path filters out writable directories.
        let safe_bin = sb.home.join("safe-bin");
        fs::create_dir_all(&safe_bin).unwrap();
        fs::set_permissions(&safe_bin, fs::Permissions::from_mode(0o700)).unwrap();
        let bin_file = safe_bin.join("claude");
        fs::write(&bin_file, "#!/bin/sh\necho ok\n").unwrap();
        fs::set_permissions(&bin_file, fs::Permissions::from_mode(0o700)).unwrap();
        let sp = sanitized_path(&sb.home, &bin_file);
        assert!(sp.split(':').any(|p| p == safe_bin.to_str().unwrap()));
        assert!(!sp.split(':').any(|p| p == writable_dir.to_str().unwrap()));

        // is_shim_file fails closed on missing / unreadable files.
        assert!(is_shim_file(&sb.home.join("does-not-exist")));

        // Directory write policy: world-write (0777) and untrusted-group-write (0775)
        // are always rejected; on macOS, 0775 with wheel (0) or admin (80) is accepted
        // so default Homebrew /opt/homebrew/{bin,Cellar} remains discoverable.
        assert!(unsafe_dir_write_mode_gid(0o777, 0));
        assert!(unsafe_dir_write_mode_gid(0o777, 80));
        assert!(unsafe_dir_write_mode_gid(0o775, 20));
        assert!(!unsafe_dir_write_mode_gid(0o755, 20));
        #[cfg(target_os = "macos")]
        {
            assert!(!unsafe_dir_write_mode_gid(0o775, 0));
            assert!(!unsafe_dir_write_mode_gid(0o775, 80));
            if Path::new("/opt/homebrew/bin").is_dir() {
                assert!(trusted_bin_dir(Path::new("/opt/homebrew/bin"), euid()));
            }
        }
        let untrusted_group_dir = sb.home.join("staff-writable");
        fs::create_dir_all(&untrusted_group_dir).unwrap();
        fs::set_permissions(&untrusted_group_dir, fs::Permissions::from_mode(0o775)).unwrap();
        if fs::metadata(&untrusted_group_dir).unwrap().gid() != 0
            && fs::metadata(&untrusted_group_dir).unwrap().gid() != 80
        {
            assert!(!trusted_bin_dir(&untrusted_group_dir, euid()));
        }
    }
}

//! Cross-machine session handoff dispatch, opt-in polling, isolated worktree apply,
//! and local admin endpoints.
//!
//! Security & integrity invariants:
//! - Incoming handoff polling is **OFF by default**. It activates only when
//!   `EDITH_ACCEPT_HANDOFFS=1` or `<data_dir>/handoff-settings.json` (`0600`)
//!   contains `{"acceptHandoffs": true}`.
//! - Patches touching protected agent/git/hook/MCP/env paths or containing
//!   `..` / absolute paths are rejected before touching git.
//! - Snapshots refuse untracked files, failed diffs, diffs > 200 KiB, or diffs
//!   modified by `redact_secrets` instead of silently sending partial/corrupt work.
//! - Origin URLs are stripped of embedded credentials and restricted to public
//!   `https://` hosts. When `repo_url` is present, local matching requires an
//!   exact canonical origin match (never falls back to directory basename).
//! - Patches are checked and applied in an isolated Git worktree under
//!   `<data_dir>/handoff-worktrees/<short_id>` at the exact requested base SHA
//!   with `--no-overwrite-ignore`. The user's active working tree is never mutated.
//! - All git commands (including `git clone`) enforce a bounded 60s timeout.
//! - Resume prompts are delivered directly to the newly launched `LivePty` holder.

use crate::admin::encode_uri_component;
use crate::cloud::{bearer_request, console_request, HttpJsonResponse};
use crate::host_catalog;
use crate::hub::HubState;
use crate::keychain::RootCredential;
use crate::store::now_ms;
use engram_core::redact::redact_secrets;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::IpAddr;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::{Duration, Instant};

pub const MAX_GIT_PATCH_BYTES: usize = 200 * 1024;
pub const MAX_TRANSCRIPT_EXCERPT_BYTES: usize = 8 * 1024;
pub const MAX_CONTEXT_SUMMARY_BYTES: usize = 16 * 1024;
pub const MAX_RESUME_PROMPT_BYTES: usize = 8 * 1024;
pub const HANDOFF_POLL_INTERVAL: Duration = Duration::from_secs(15);
pub const GIT_COMMAND_TIMEOUT: Duration = Duration::from_secs(60);
const HANDOFF_SETTINGS_FILE: &str = "handoff-settings.json";
const ACTIVE_SESSION_WINDOW_MS: i64 = 10 * 60_000;
const FINAL_ACK_RETRIES: usize = 3;

const PROTECTED_DIRS: &[&str] = &[
    ".claude",
    ".codex",
    ".gemini",
    ".cursor",
    ".vscode",
    ".git",
    ".githooks",
];

const PROTECTED_FILES: &[&str] = &[".gitmodules", ".mcp.json", "mcp.json", ".env"];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HandoffSettings {
    #[serde(default)]
    pub accept_handoffs: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct LastHandoffRecord {
    pub direction: String,
    pub handoff_id: Option<String>,
    pub target_host_id: Option<String>,
    pub repo_name: Option<String>,
    pub branch: Option<String>,
    pub status: String,
    pub error: Option<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Default)]
struct HandoffRuntimeState {
    pub last_poll_at_ms: Option<i64>,
    pub last_poll_error: Option<String>,
    pub last_record: Option<LastHandoffRecord>,
    pub active_count: usize,
}

static HANDOFF_STATE: LazyLock<Mutex<HandoffRuntimeState>> =
    LazyLock::new(|| Mutex::new(HandoffRuntimeState::default()));

#[derive(Debug, Clone)]
pub struct HandoffDispatchRequest {
    pub target_host_id: String,
    pub source_session_id: Option<String>,
    pub harness: String,
    pub repo_dir: Option<PathBuf>,
    pub repo_name: Option<String>,
    pub context_summary: Option<String>,
    pub resume_prompt: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitHandoffSnapshot {
    pub repo_name: String,
    pub repo_url: Option<String>,
    pub git_branch: Option<String>,
    pub git_head_sha: Option<String>,
    pub git_patch: String,
}

fn clean_host_id(raw: &str) -> Option<String> {
    let clean: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .take(128)
        .collect();
    if clean.is_empty() {
        None
    } else {
        Some(clean)
    }
}

fn read_host_id_from_json(path: &Path) -> Option<String> {
    let meta = path.symlink_metadata().ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let val: Value = serde_json::from_str(&raw).ok()?;
    if let Some(id) = val.get("host_id").and_then(Value::as_str).and_then(clean_host_id) {
        return Some(id);
    }
    if let Some(id) = val.get("hostId").and_then(Value::as_str).and_then(clean_host_id) {
        return Some(id);
    }
    if let Some(arr) = val.as_array() {
        for item in arr {
            if let Some(id) = item
                .get("host_id")
                .or_else(|| item.get("hostId"))
                .and_then(Value::as_str)
                .and_then(clean_host_id)
            {
                return Some(id);
            }
        }
    }
    None
}

/// Resolves the canonical persistent host ID for a daemon data directory.
/// Priority: `EDITH_HOST_ID` -> `remote-devices.json` (`host_id`) ->
/// `remote-routes.json` (`host_id`) -> OS computer name.
pub fn local_host_id_for_dir(data_dir: &Path) -> String {
    if let Ok(explicit) = std::env::var("EDITH_HOST_ID") {
        if let Some(id) = clean_host_id(&explicit) {
            return id;
        }
    }
    if let Some(id) = read_host_id_from_json(&data_dir.join("remote-devices.json")) {
        return id;
    }
    if let Some(id) = read_host_id_from_json(&data_dir.join("remote-routes.json")) {
        return id;
    }
    crate::admin::computer_name()
}

fn load_persisted_settings(data_dir: &Path) -> HandoffSettings {
    let path = data_dir.join(HANDOFF_SETTINGS_FILE);
    let Ok(meta) = path.symlink_metadata() else {
        return HandoffSettings::default();
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return HandoffSettings::default();
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.uid() != unsafe { libc::geteuid() } || (meta.mode() & 0o077) != 0 {
            return HandoffSettings::default();
        }
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return HandoffSettings::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

fn save_persisted_settings(data_dir: &Path, settings: &HandoffSettings) -> Result<(), String> {
    ensure_safe_dir(data_dir)?;
    let path = data_dir.join(HANDOFF_SETTINGS_FILE);
    let tmp = data_dir.join(format!(
        ".{HANDOFF_SETTINGS_FILE}.{}.{}.tmp",
        std::process::id(),
        now_ms()
    ));
    let body = serde_json::to_vec_pretty(settings)
        .map_err(|e| format!("settings_encode_failed: {e}"))?;

    let write_res = (|| -> io::Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp)?
        };
        #[cfg(not(unix))]
        let mut file = OpenOptions::new().write(true).create_new(true).open(&tmp)?;
        file.write_all(&body)?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp);
        return Err(format!("settings_write_failed: {err}"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(err) = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("settings_chmod_failed: {err}"));
        }
    }
    fs::rename(&tmp, &path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("settings_rename_failed: {e}")
    })
}

fn env_accept_handoffs_override() -> bool {
    std::env::var("EDITH_ACCEPT_HANDOFFS")
        .ok()
        .as_deref()
        .map(str::trim)
        == Some("1")
}

/// Incoming handoffs are strictly opt-in (OFF by default).
pub fn accept_handoffs_enabled(data_dir: &Path) -> bool {
    env_accept_handoffs_override() || load_persisted_settings(data_dir).accept_handoffs
}

pub fn normalize_handoff_harness(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "claude-code" | "claude" => Ok("claude-code"),
        "codex" => Ok("codex"),
        "gemini-cli" | "gemini" => Ok("gemini-cli"),
        other => Err(format!(
            "unsupported_harness: {other} (expected claude-code|codex|gemini-cli)"
        )),
    }
}

fn spawn_agent_id_for_harness(harness: &str) -> Option<&'static str> {
    match harness {
        "claude-code" => Some("claude"),
        "codex" => Some("codex"),
        "gemini-cli" => Some("gemini"),
        _ => None,
    }
}

pub fn validate_target_host_id(raw: &str) -> Result<String, String> {
    if raw.chars().any(char::is_control) {
        return Err("invalid_target_host_id".into());
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 {
        return Err("invalid_target_host_id".into());
    }
    Ok(trimmed.to_string())
}

fn validate_short_id(raw: &str) -> Result<String, String> {
    let cleaned: String = raw
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        .take(24)
        .collect();
    let trimmed = cleaned.trim_start_matches('-');
    if trimmed.is_empty() {
        return Err("invalid_handoff_id".into());
    }
    Ok(trimmed.to_string())
}

pub fn truncate_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    input[..end].to_string()
}

pub fn tail_utf8_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut start = input.len() - max_bytes;
    while start < input.len() && !input.is_char_boundary(start) {
        start += 1;
    }
    input[start..].to_string()
}

fn is_private_or_reserved_ipv4(a: u8, b: u8, _c: u8, _d: u8) -> bool {
    a == 0
        || a == 10
        || (a == 100 && (64..=127).contains(&b))
        || a == 127
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || a >= 224
}

fn is_private_or_reserved_host(raw_host: &str) -> bool {
    let host = raw_host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host.is_empty() {
        return true;
    }
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || host.ends_with(".home.arpa")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                let [a, b, c, d] = v4.octets();
                is_private_or_reserved_ipv4(a, b, c, d)
            }
            IpAddr::V6(v6) => {
                if v6.is_loopback() || v6.is_unspecified() || v6.is_multicast() {
                    return true;
                }
                let segs = v6.segments();
                if (segs[0] & 0xfe00) == 0xfc00 || (segs[0] & 0xffc0) == 0xfe80 {
                    return true;
                }
                if let Some(v4) = v6.to_ipv4_mapped() {
                    let [a, b, c, d] = v4.octets();
                    return is_private_or_reserved_ipv4(a, b, c, d);
                }
                false
            }
        };
    }
    !host.contains('.')
}

/// Converts SSH/SCP/HTTPS git remotes into a credential-stripped public `https://` URL.
/// Returns `None` for non-public, loopback, private, malformed, or unsupported URLs.
pub fn strip_git_url_credentials(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 2048
        || trimmed.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return None;
    }

    let candidate = if let Some(rest) = trimmed.strip_prefix("git@") {
        let (host, path) = rest.split_once(':')?;
        if host.is_empty() || path.is_empty() || host.contains('/') || host.contains('@') {
            return None;
        }
        format!("https://{host}/{}", path.trim_start_matches('/'))
    } else if let Some(rest) = trimmed.strip_prefix("ssh://") {
        let without_creds = rest.rsplit_once('@').map(|(_, after)| after).unwrap_or(rest);
        let (host_port, path) = without_creds.split_once('/')?;
        let host_only = host_port.split(':').next().unwrap_or(host_port);
        if host_only.is_empty() || path.is_empty() {
            return None;
        }
        format!("https://{host_only}/{}", path.trim_start_matches('/'))
    } else if let Some(rest) = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("HTTPS://"))
    {
        let (authority, tail) = match rest.find(['/', '?', '#']) {
            Some(idx) => (&rest[..idx], &rest[idx..]),
            None => (rest, ""),
        };
        let host_port = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
        if host_port.is_empty() {
            return None;
        }
        let path_only = tail.split(['?', '#']).next().unwrap_or("");
        format!("https://{host_port}{path_only}")
    } else {
        return None;
    };

    let after_scheme = candidate.strip_prefix("https://")?;
    let (authority, path) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if authority.contains('@') || path.contains('?') || path.contains('#') {
        return None;
    }
    let host_only = if authority.starts_with('[') {
        authority.split(']').next().map(|h| format!("{h}]"))?
    } else {
        authority.split(':').next().unwrap_or(authority).to_string()
    };
    if is_private_or_reserved_host(&host_only) {
        return None;
    }
    Some(candidate)
}

/// Canonical normalized origin key (`host/path`, lowercase, no `.git` suffix) for strict
/// repository identity matching across SSH/HTTPS/SCP remote formats.
pub fn canonical_origin_key(raw: &str) -> Option<String> {
    let url = strip_git_url_credentials(raw)?;
    let after = url.strip_prefix("https://")?;
    let (authority, path) = after.split_once('/')?;
    let host = if authority.starts_with('[') {
        authority.split(']').next().map(|h| format!("{h}]"))?
    } else {
        authority.split(':').next().unwrap_or(authority).to_string()
    };
    let clean_path = path.trim_matches('/').trim_end_matches(".git");
    if host.is_empty() || clean_path.is_empty() {
        return None;
    }
    Some(format!(
        "{}/{}",
        host.to_ascii_lowercase(),
        clean_path.to_ascii_lowercase()
    ))
}

/// Derives a safe single-component directory name for `$HOME/repos/<name>`.
pub fn sanitize_repo_name(raw: &str) -> String {
    let base = raw
        .trim()
        .trim_end_matches('/')
        .trim_end_matches(".git")
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .trim();
    let mut out = String::with_capacity(base.len().min(64));
    for ch in base.chars() {
        if out.len() >= 64 {
            break;
        }
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
        } else {
            out.push('-');
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "repo".to_string()
    } else {
        trimmed.to_string()
    }
}

fn repo_slug_from_url(url: &str) -> Option<String> {
    let after = url.strip_prefix("https://")?;
    let (_, path) = after.split_once('/')?;
    let clean = path.trim_matches('/').trim_end_matches(".git");
    if clean.is_empty() {
        None
    } else {
        Some(clean.chars().take(256).collect())
    }
}

fn unquote_git_path(raw: &str) -> Result<String, String> {
    let s = raw.trim();
    if let Some(inner) = s.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
        let mut bytes = Vec::with_capacity(inner.len());
        let mut chars = inner.chars();
        while let Some(ch) = chars.next() {
            if ch != '\\' {
                let mut buf = [0u8; 4];
                bytes.extend_from_slice(ch.encode_utf8(&mut buf).as_bytes());
                continue;
            }
            match chars.next() {
                Some('a') => bytes.push(0x07),
                Some('b') => bytes.push(0x08),
                Some('f') => bytes.push(0x0c),
                Some('n') => bytes.push(b'\n'),
                Some('r') => bytes.push(b'\r'),
                Some('t') => bytes.push(b'\t'),
                Some('v') => bytes.push(0x0b),
                Some('\\') => bytes.push(b'\\'),
                Some('"') => bytes.push(b'"'),
                Some(d1 @ '0'..='7') => {
                    let d2 = chars.next().ok_or_else(|| "protected_path_invalid_escape".to_string())?;
                    let d3 = chars.next().ok_or_else(|| "protected_path_invalid_escape".to_string())?;
                    let oct = format!("{d1}{d2}{d3}");
                    let val = u8::from_str_radix(&oct, 8)
                        .map_err(|_| "protected_path_invalid_escape".to_string())?;
                    bytes.push(val);
                }
                _ => return Err("protected_path_invalid_escape".into()),
            }
        }
        String::from_utf8(bytes).map_err(|_| "protected_path_invalid_utf8".into())
    } else {
        Ok(s.to_string())
    }
}

fn strip_diff_prefix(path: &str) -> &str {
    if let Some(rest) = path.strip_prefix("a/") {
        rest
    } else if let Some(rest) = path.strip_prefix("b/") {
        rest
    } else {
        path
    }
}

fn parse_diff_git_paths(rest: &str) -> Result<Vec<String>, String> {
    let trimmed = rest.trim();
    if trimmed.starts_with('"') {
        let mut out = Vec::new();
        let mut idx = 0usize;
        let bytes = trimmed.as_bytes();
        while idx < bytes.len() && out.len() < 2 {
            while idx < bytes.len() && bytes[idx].is_ascii_whitespace() {
                idx += 1;
            }
            if idx >= bytes.len() {
                break;
            }
            if bytes[idx] == b'"' {
                let start = idx;
                idx += 1;
                while idx < bytes.len() {
                    if bytes[idx] == b'\\' {
                        idx += 2;
                        continue;
                    }
                    if bytes[idx] == b'"' {
                        idx += 1;
                        break;
                    }
                    idx += 1;
                }
                out.push(unquote_git_path(&trimmed[start..idx.min(bytes.len())])?);
            } else {
                let start = idx;
                while idx < bytes.len() && !bytes[idx].is_ascii_whitespace() {
                    idx += 1;
                }
                out.push(trimmed[start..idx].to_string());
            }
        }
        return Ok(out);
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    if parts.len() == 2 {
        Ok(vec![parts[0].to_string(), parts[1].to_string()])
    } else {
        Ok(vec![trimmed.to_string()])
    }
}

fn is_protected_patch_path(raw: &str) -> Result<(), String> {
    let path = strip_diff_prefix(raw.trim());
    if path.is_empty() || path == "/dev/null" {
        return Ok(());
    }
    if path.chars().any(char::is_control) || path.contains('\\') {
        return Err(format!("protected_path_rejected: invalid characters in '{path}'"));
    }
    if path.starts_with('/')
        || (path.len() >= 2 && path.as_bytes()[0].is_ascii_alphabetic() && path.as_bytes()[1] == b':')
    {
        return Err(format!("protected_path_rejected: absolute path '{path}'"));
    }
    let lower = path.to_ascii_lowercase();
    let segments: Vec<&str> = lower.split('/').collect();
    for (idx, seg) in segments.iter().enumerate() {
        if *seg == ".." {
            return Err(format!("protected_path_rejected: parent traversal in '{path}'"));
        }
        if PROTECTED_DIRS.contains(seg) {
            return Err(format!("protected_path_rejected: '{path}' touches protected directory '{seg}'"));
        }
        if *seg == ".github" && segments.get(idx + 1) == Some(&"workflows") {
            return Err(format!("protected_path_rejected: '{path}' touches .github/workflows"));
        }
        if PROTECTED_FILES.contains(seg) || seg.starts_with(".env.") {
            return Err(format!("protected_path_rejected: '{path}' touches protected file '{seg}'"));
        }
    }
    Ok(())
}

/// Validates every touched path in a unified git diff against the protected
/// config/hook/env/git blocklist and rejects traversal or absolute paths.
pub fn validate_patch_paths(patch: &str) -> Result<(), String> {
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("diff --git ") {
            for p in parse_diff_git_paths(rest)? {
                is_protected_patch_path(&p)?;
            }
        } else if let Some(rest) = line.strip_prefix("--- ") {
            let p = rest.split('\t').next().unwrap_or(rest);
            let unquoted = unquote_git_path(p)?;
            if unquoted != "/dev/null" {
                is_protected_patch_path(&unquoted)?;
            }
        } else if let Some(rest) = line.strip_prefix("+++ ") {
            let p = rest.split('\t').next().unwrap_or(rest);
            let unquoted = unquote_git_path(p)?;
            if unquoted != "/dev/null" {
                is_protected_patch_path(&unquoted)?;
            }
        } else if let Some(rest) = line.strip_prefix("rename from ") {
            is_protected_patch_path(&unquote_git_path(rest)?)?;
        } else if let Some(rest) = line.strip_prefix("rename to ") {
            is_protected_patch_path(&unquote_git_path(rest)?)?;
        } else if let Some(rest) = line.strip_prefix("copy from ") {
            is_protected_patch_path(&unquote_git_path(rest)?)?;
        } else if let Some(rest) = line.strip_prefix("copy to ") {
            is_protected_patch_path(&unquote_git_path(rest)?)?;
        }
    }
    Ok(())
}

fn run_git_with_timeout(
    repo_dir: Option<&Path>,
    args: &[&str],
    timeout: Duration,
) -> Result<Output, String> {
    let mut cmd = Command::new("git");
    if let Some(dir) = repo_dir {
        cmd.arg("-C").arg(dir);
    }
    cmd.args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("git_exec_failed: {e}"))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let out_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stdout_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut s) = stderr_pipe {
            let _ = s.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err("git_timeout".into());
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git_wait_failed: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

fn run_git(repo_dir: &Path, args: &[&str]) -> Result<Output, String> {
    run_git_with_timeout(Some(repo_dir), args, GIT_COMMAND_TIMEOUT)
}

fn resolve_git_root(dir: &Path) -> Result<PathBuf, String> {
    let out = run_git(dir, &["rev-parse", "--show-toplevel"])?;
    if !out.status.success() {
        return Err("not_a_git_repository".into());
    }
    let root = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if root.is_empty() {
        return Err("git_root_empty".into());
    }
    let p = PathBuf::from(root);
    Ok(fs::canonicalize(&p).unwrap_or(p))
}

fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn snapshot_repo(repo_dir: &Path) -> Result<GitHandoffSnapshot, String> {
    if !repo_dir.is_dir() {
        return Err("repo_dir_not_found".into());
    }
    let git_root = resolve_git_root(repo_dir)?;

    let status_out = run_git(&git_root, &["status", "--porcelain", "--untracked-files=normal"])?;
    if !status_out.status.success() {
        return Err(format!(
            "git_status_failed: {}",
            redact_secrets(&String::from_utf8_lossy(&status_out.stderr).trim())
        ));
    }
    let status_text = String::from_utf8_lossy(&status_out.stdout);
    let untracked: Vec<String> = status_text
        .lines()
        .filter_map(|line| line.strip_prefix("?? ").map(|p| redact_secrets(p.trim())))
        .collect();
    if !untracked.is_empty() {
        let sample = untracked.iter().take(5).cloned().collect::<Vec<_>>().join(", ");
        return Err(format!(
            "untracked_files_present: {} untracked file(s) would not be included in diff ({sample}); commit or stash them first",
            untracked.len()
        ));
    }

    let branch = run_git(&git_root, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty() && b != "HEAD")
        .map(|b| redact_secrets(&b));

    let head_sha = run_git(&git_root, &["rev-parse", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_ascii_lowercase())
        .filter(|s| is_hex40(s));

    let raw_origin = run_git(&git_root, &["config", "--get", "remote.origin.url"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    let repo_url = raw_origin.as_deref().and_then(strip_git_url_credentials);

    let repo_name = repo_url
        .as_deref()
        .and_then(repo_slug_from_url)
        .or_else(|| {
            git_root
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "repo".to_string());
    let repo_name = redact_secrets(&repo_name);

    let diff_out = run_git(&git_root, &["diff", "HEAD", "--binary"])?;
    if !diff_out.status.success() {
        return Err(format!(
            "git_diff_failed: {}",
            redact_secrets(&String::from_utf8_lossy(&diff_out.stderr).trim())
        ));
    }
    let raw_patch = String::from_utf8(diff_out.stdout)
        .map_err(|_| "patch_invalid_utf8: uncommitted diff contains non-UTF-8 bytes".to_string())?;
    if raw_patch.len() > MAX_GIT_PATCH_BYTES {
        return Err(format!(
            "patch_too_large: uncommitted diff is {} bytes (limit {} bytes)",
            raw_patch.len(),
            MAX_GIT_PATCH_BYTES
        ));
    }
    let redacted_patch = redact_secrets(&raw_patch);
    if redacted_patch != raw_patch {
        return Err(
            "patch_contains_secrets: uncommitted diff contains secret-like values; remove or commit redacted code before handoff".into(),
        );
    }

    Ok(GitHandoffSnapshot {
        repo_name,
        repo_url,
        git_branch: branch,
        git_head_sha: head_sha,
        git_patch: raw_patch,
    })
}

pub fn read_transcript_excerpt(
    home: &Path,
    harness: &str,
    repo_dir: &Path,
    session_id: Option<&str>,
) -> String {
    let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) else {
        return String::new();
    };
    let repo_str = repo_dir.to_string_lossy();
    let Some(path) = crate::transcript_watch::discover_transcript(home, harness, &repo_str, sid)
    else {
        return String::new();
    };
    let Ok(mut file) = fs::File::open(&path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let read_from = len.saturating_sub((MAX_TRANSCRIPT_EXCERPT_BYTES * 2) as u64);
    if file.seek(SeekFrom::Start(read_from)).is_err() {
        return String::new();
    }
    let mut buf = Vec::new();
    if file
        .take((MAX_TRANSCRIPT_EXCERPT_BYTES * 2) as u64)
        .read_to_end(&mut buf)
        .is_err()
    {
        return String::new();
    }
    let raw = String::from_utf8_lossy(&buf);
    let redacted = redact_secrets(&raw);
    tail_utf8_bytes(&redacted, MAX_TRANSCRIPT_EXCERPT_BYTES)
}

fn gateway_human_request(
    cred: &RootCredential,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<HttpJsonResponse, String> {
    if let Some(session) = cred.companion_session.as_deref().filter(|s| !s.is_empty()) {
        console_request(&cred.host, session, cred.workspace_id, method, path, body)
    } else {
        Err("companion_relink_required: relink Edith in the menu bar to dispatch handoffs".into())
    }
}

fn gateway_request(
    cred: &RootCredential,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<HttpJsonResponse, String> {
    if let Some(token) = cred.token_for_harness(None) {
        bearer_request(&cred.host, token, cred.workspace_id, method, path, body)
    } else if let Some(session) = cred.companion_session.as_deref().filter(|s| !s.is_empty()) {
        console_request(&cred.host, session, cred.workspace_id, method, path, body)
    } else {
        Err("not_linked".into())
    }
}

fn record_handoff_state(
    direction: &str,
    handoff_id: Option<String>,
    target_host_id: Option<String>,
    repo_name: Option<String>,
    branch: Option<String>,
    status: &str,
    error: Option<String>,
) {
    if let Ok(mut g) = HANDOFF_STATE.lock() {
        g.last_record = Some(LastHandoffRecord {
            direction: direction.to_string(),
            handoff_id,
            target_host_id,
            repo_name,
            branch,
            status: status.to_string(),
            error: error.map(|e| redact_secrets(&e)),
            updated_at_ms: now_ms(),
        });
    }
}

pub fn dispatch_handoff(state: &HubState, req: HandoffDispatchRequest) -> Result<Value, String> {
    let harness = normalize_handoff_harness(&req.harness)?;
    let target_host_id = validate_target_host_id(&req.target_host_id)?;
    let cred = state
        .credentials
        .load()
        .map_err(|_| "credentials_unavailable".to_string())?
        .ok_or_else(|| "not_linked".to_string())?;

    let home = host_catalog::home_dir().unwrap_or_else(|| PathBuf::from("."));
    let snap = match req.repo_dir.as_deref() {
        Some(dir) if dir.is_dir() => Some(snapshot_repo(dir)?),
        Some(_) => return Err("repo_dir_not_found".into()),
        None => None,
    };

    let repo_name = snap
        .as_ref()
        .map(|s| s.repo_name.clone())
        .or_else(|| {
            req.repo_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(redact_secrets)
        });

    let transcript_excerpt = match (&req.repo_dir, req.source_session_id.as_deref()) {
        (Some(dir), Some(sid)) => read_transcript_excerpt(&home, harness, dir, Some(sid)),
        _ => String::new(),
    };

    let raw_summary = req
        .context_summary
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToOwned::to_owned)
        .unwrap_or_else(|| transcript_excerpt.clone());
    let context_summary = truncate_utf8_bytes(&redact_secrets(&raw_summary), MAX_CONTEXT_SUMMARY_BYTES);

    let raw_prompt = req.resume_prompt.unwrap_or_else(|| {
        "Continue the session from the applied handoff branch and context summary.".to_string()
    });
    let resume_prompt = truncate_utf8_bytes(&redact_secrets(&raw_prompt), MAX_RESUME_PROMPT_BYTES);

    let git_patch = snap.as_ref().map(|s| s.git_patch.clone()).unwrap_or_default();

    let payload = json!({
        "sourceHostId": local_host_id_for_dir(&state.data_dir),
        "targetHostId": target_host_id,
        "sourceSessionId": req.source_session_id,
        "harness": harness,
        "repoName": repo_name,
        "repoUrl": snap.as_ref().and_then(|s| s.repo_url.clone()),
        "gitBranch": snap.as_ref().and_then(|s| s.git_branch.clone()),
        "gitHeadSha": snap.as_ref().and_then(|s| s.git_head_sha.clone()),
        "gitPatch": git_patch,
        "contextSummary": context_summary,
        "resumePrompt": resume_prompt,
    });

    let resp = gateway_human_request(&cred, "POST", "/api/remote/handoffs", Some(&payload))?;
    if resp.status != 200 && resp.status != 201 {
        let msg = resp
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("handoff_dispatch_failed");
        record_handoff_state(
            "outbound",
            None,
            Some(target_host_id),
            repo_name,
            snap.as_ref().and_then(|s| s.git_branch.clone()),
            "failed",
            Some(msg.to_string()),
        );
        return Err(redact_secrets(msg));
    }

    let handoff_id = resp
        .body
        .get("handoff")
        .and_then(|h| h.get("id"))
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    record_handoff_state(
        "outbound",
        handoff_id,
        Some(target_host_id),
        repo_name,
        snap.as_ref().and_then(|s| s.git_branch.clone()),
        "pending",
        None,
    );
    Ok(resp.body)
}

fn ensure_safe_dir(path: &Path) -> Result<(), String> {
    match path.symlink_metadata() {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("symlink_traversal_rejected".into());
            }
            Ok(())
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => {
            fs::create_dir_all(path).map_err(|err| format!("mkdir_failed: {err}"))
        }
        Err(e) => Err(format!("stat_failed: {e}")),
    }
}

fn cleanup_handoff_worktree(git_root: &Path, wt_path: &Path, branch_name: &str) {
    let wt_str = wt_path.to_string_lossy().to_string();
    let _ = run_git(git_root, &["worktree", "remove", "--force", &wt_str]);
    if wt_path.exists() {
        let _ = fs::remove_dir_all(wt_path);
    }
    let _ = run_git(git_root, &["branch", "-D", branch_name]);
}

/// Applies `patch` inside an isolated Git worktree under `worktrees_root/<short_id>`
/// checked out at the exact `base_sha` (never mutating the user's active working tree
/// or overwriting ignored files). Cleans up the worktree and branch on any failure.
pub fn apply_git_patch_in_worktree(
    repo_dir: &Path,
    worktrees_root: &Path,
    short_id: &str,
    patch: &str,
    base_sha: Option<&str>,
) -> Result<(PathBuf, String), String> {
    validate_patch_paths(patch)?;
    let safe_short = validate_short_id(short_id)?;
    let branch_name = format!("edith/handoff-{safe_short}");
    let git_root = resolve_git_root(repo_dir)?;

    let start_sha = match base_sha.map(str::trim).filter(|s| !s.is_empty()) {
        Some(sha) => {
            if !is_hex40(sha) {
                return Err(format!("invalid_base_commit: {sha}"));
            }
            let lower = sha.to_ascii_lowercase();
            let check = run_git(&git_root, &["cat-file", "-e", &format!("{lower}^{{commit}}")])?;
            if !check.status.success() {
                return Err(format!("missing_base_commit: {lower} not found locally"));
            }
            lower
        }
        None => {
            let head = run_git(&git_root, &["rev-parse", "HEAD"])?;
            if !head.status.success() {
                return Err("git_head_unavailable".into());
            }
            let sha = String::from_utf8_lossy(&head.stdout)
                .trim()
                .to_ascii_lowercase();
            if !is_hex40(&sha) {
                return Err("git_head_invalid".into());
            }
            sha
        }
    };

    ensure_safe_dir(worktrees_root)?;
    let wt_path = worktrees_root.join(&safe_short);
    if wt_path.symlink_metadata().is_ok() {
        // Reclaim retries may find a leftover worktree from an interrupted attempt.
        cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
        if wt_path.symlink_metadata().is_ok() {
            return Err("handoff_worktree_exists".into());
        }
    }
    let wt_str = wt_path.to_string_lossy().to_string();

    let add_out = run_git(
        &git_root,
        &[
            "worktree",
            "add",
            "--no-checkout",
            "-b",
            &branch_name,
            &wt_str,
            &start_sha,
        ],
    )?;
    if !add_out.status.success() {
        return Err(format!(
            "git_worktree_add_failed: {}",
            redact_secrets(&String::from_utf8_lossy(&add_out.stderr).trim())
        ));
    }

    let co_out = run_git(
        &wt_path,
        &["checkout", "--no-overwrite-ignore", &branch_name],
    );
    if !co_out.as_ref().is_ok_and(|o| o.status.success()) {
        cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
        let msg = co_out
            .map(|o| String::from_utf8_lossy(&o.stderr).trim().to_string())
            .unwrap_or_else(|e| e);
        return Err(format!("git_checkout_failed: {}", redact_secrets(&msg)));
    }

    if patch.trim().is_empty() {
        return Ok((wt_path, branch_name));
    }

    let tmp_path = std::env::temp_dir().join(format!(
        "edith-handoff-{safe_short}-{}-{}.patch",
        std::process::id(),
        now_ms()
    ));
    let write_res = (|| -> io::Result<()> {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)?
        };
        #[cfg(not(unix))]
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)?;
        file.write_all(patch.as_bytes())?;
        file.sync_all()?;
        Ok(())
    })();
    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
        return Err(format!("patch_temp_write_failed: {err}"));
    }

    let tmp_str = tmp_path.to_string_lossy().to_string();
    let check_out = run_git(&wt_path, &["apply", "--check", "--", &tmp_str]);
    match check_out {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            let _ = fs::remove_file(&tmp_path);
            cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
            return Err(format!(
                "patch_check_failed: {}",
                redact_secrets(&String::from_utf8_lossy(&o.stderr).trim())
            ));
        }
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
            return Err(e);
        }
    }

    let apply_out = run_git(&wt_path, &["apply", "--", &tmp_str]);
    let _ = fs::remove_file(&tmp_path);
    match apply_out {
        Ok(o) if o.status.success() => Ok((wt_path, branch_name)),
        Ok(o) => {
            cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
            Err(format!(
                "patch_apply_failed: {}",
                redact_secrets(&String::from_utf8_lossy(&o.stderr).trim())
            ))
        }
        Err(e) => {
            cleanup_handoff_worktree(&git_root, &wt_path, &branch_name);
            Err(e)
        }
    }
}

fn candidate_origin_key(git_root: &Path) -> Option<String> {
    let out = run_git(git_root, &["config", "--get", "remote.origin.url"]).ok()?;
    if !out.status.success() {
        return None;
    }
    let origin = String::from_utf8_lossy(&out.stdout);
    canonical_origin_key(&origin)
}

fn matches_repo_name_only(git_root: &Path, want_repo_name: &str) -> bool {
    let want_norm = want_repo_name
        .trim()
        .trim_matches('/')
        .trim_end_matches(".git")
        .to_ascii_lowercase();
    if want_norm.is_empty() {
        return false;
    }
    if let Some(origin_key) = candidate_origin_key(git_root) {
        if let Some((_, slug)) = origin_key.split_once('/') {
            if slug == want_norm {
                return true;
            }
        }
    }
    if want_norm.contains('/') {
        return false;
    }
    git_root
        .file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|base| base.eq_ignore_ascii_case(&want_norm))
}

/// Resolves a local git root matching `repo_url` (strict canonical origin match)
/// or `repo_name` (only when `repo_url` is absent). Rejects ambiguous matches.
pub fn resolve_repo_in_roots(
    candidates: &[PathBuf],
    repo_name: &str,
    repo_url: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    let mut seen_roots = HashSet::new();
    let mut roots = Vec::new();
    for cand in candidates {
        if !cand.is_dir() {
            continue;
        }
        if let Ok(root) = resolve_git_root(cand) {
            if seen_roots.insert(root.clone()) {
                roots.push(root);
            }
        }
    }

    if let Some(raw_url) = repo_url.map(str::trim).filter(|s| !s.is_empty()) {
        let want_origin = canonical_origin_key(raw_url)
            .ok_or_else(|| "repo_url_missing_or_unsafe".to_string())?;
        let matches: Vec<PathBuf> = roots
            .into_iter()
            .filter(|root| candidate_origin_key(root).as_deref() == Some(want_origin.as_str()))
            .collect();
        return match matches.len() {
            0 => Ok(None),
            1 => Ok(Some(matches.into_iter().next().unwrap())),
            _ => Err("repo_match_ambiguous".into()),
        };
    }

    let matches: Vec<PathBuf> = roots
        .into_iter()
        .filter(|root| matches_repo_name_only(root, repo_name))
        .collect();
    match matches.len() {
        0 => Ok(None),
        1 => Ok(Some(matches.into_iter().next().unwrap())),
        _ => Err("repo_match_ambiguous".into()),
    }
}

pub fn resolve_or_clone_repo(
    home: &Path,
    data_dir: &Path,
    repo_name: &str,
    repo_url: Option<&str>,
    allow_clone: bool,
) -> Result<PathBuf, String> {
    let candidates: Vec<PathBuf> = host_catalog::collect_repos(home, data_dir, Vec::new())
        .into_iter()
        .map(|entry| PathBuf::from(entry.path))
        .collect();
    if let Some(found) = resolve_repo_in_roots(&candidates, repo_name, repo_url)? {
        return Ok(found);
    }

    if !allow_clone {
        return Err("repo_not_found_locally".into());
    }
    let valid_url = repo_url
        .and_then(strip_git_url_credentials)
        .ok_or_else(|| "repo_url_missing_or_unsafe".to_string())?;
    let safe_name = sanitize_repo_name(repo_name);
    if Path::new(&safe_name)
        .components()
        .any(|c| !matches!(c, Component::Normal(_)))
    {
        return Err("invalid_repo_name".into());
    }

    let repos_root = home.join("repos");
    ensure_safe_dir(&repos_root)?;
    let dst = repos_root.join(&safe_name);
    if dst.symlink_metadata().is_ok() {
        if let Ok(existing_root) = resolve_git_root(&dst) {
            if let Ok(origin) = run_git(&existing_root, &["remote", "get-url", "origin"]) {
                if origin.status.success() {
                    let existing_raw = String::from_utf8_lossy(&origin.stdout);
                    if let (Some(a), Some(b)) = (
                        canonical_origin_key(existing_raw.trim()),
                        canonical_origin_key(&valid_url),
                    ) {
                        if a == b {
                            return Ok(existing_root);
                        }
                    }
                }
            }
        }
        return Err("clone_destination_exists".into());
    }

    let dst_str = dst.to_string_lossy().to_string();
    let out = run_git_with_timeout(
        None,
        &[
            "clone",
            "-c",
            "http.followRedirects=false",
            "--",
            &valid_url,
            &dst_str,
        ],
        GIT_COMMAND_TIMEOUT,
    )?;
    if !out.status.success() {
        return Err(format!(
            "git_clone_failed: {}",
            redact_secrets(&String::from_utf8_lossy(&out.stderr).trim())
        ));
    }
    resolve_git_root(&dst)
}

fn persist_handoff_prompt(
    data_dir: &Path,
    handoff_id: &str,
    branch: &str,
    summary: &str,
    prompt: &str,
) -> Result<PathBuf, String> {
    let safe_id = validate_short_id(handoff_id)?;
    let dir = data_dir.join("handoffs");
    ensure_safe_dir(&dir)?;
    let path = dir.join(format!("{safe_id}.md"));
    let body = format!(
        "# Edith Session Handoff ({safe_id})\n\nBranch: `{branch}`\n\n## Context Summary\n\n{}\n\n## Resume Prompt\n\n{}\n",
        redact_secrets(summary),
        redact_secrets(prompt)
    );
    #[cfg(unix)]
    let mut file = {
        use std::os::unix::fs::OpenOptionsExt;
        OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&path)
            .map_err(|e| format!("prompt_write_failed: {e}"))?
    };
    #[cfg(not(unix))]
    let mut file = OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .open(&path)
        .map_err(|e| format!("prompt_write_failed: {e}"))?;
    file.write_all(body.as_bytes())
        .map_err(|e| format!("prompt_write_failed: {e}"))?;
    Ok(path)
}

fn post_with_retry(cred: &RootCredential, path: &str, body: &Value) {
    let backoffs = [
        Duration::from_millis(200),
        Duration::from_millis(600),
    ];
    for attempt in 0..FINAL_ACK_RETRIES {
        match gateway_request(cred, "POST", path, Some(body)) {
            Ok(resp) if resp.status < 500 => return,
            Ok(_) | Err(_) if attempt + 1 < FINAL_ACK_RETRIES => {
                thread::sleep(backoffs[attempt]);
            }
            Ok(_) | Err(_) => return,
        }
    }
}

fn fail_remote_handoff(cred: &RootCredential, handoff_id: &str, message: &str) {
    let enc = encode_uri_component(handoff_id);
    let safe = truncate_utf8_bytes(&redact_secrets(message), 1024);
    post_with_retry(
        cred,
        &format!("/api/remote/handoffs/{enc}/fail"),
        &json!({ "errorMessage": safe }),
    );
}

fn complete_remote_handoff(cred: &RootCredential, handoff_id: &str, target_session_id: &str) {
    let enc = encode_uri_component(handoff_id);
    post_with_retry(
        cred,
        &format!("/api/remote/handoffs/{enc}/complete"),
        &json!({ "targetSessionId": target_session_id }),
    );
}

fn apply_single_handoff(
    state: &Arc<HubState>,
    cred: &RootCredential,
    handoff: &Value,
) -> Result<(), String> {
    let id = handoff
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing_handoff_id".to_string())?;
    let host_id = local_host_id_for_dir(&state.data_dir);
    let enc_id = encode_uri_component(id);

    // Atomic claim; 409 means another host/tick already claimed or expired it.
    let claim_resp = gateway_request(
        cred,
        "POST",
        &format!("/api/remote/handoffs/{enc_id}/claim"),
        Some(&json!({ "targetHostId": host_id })),
    )?;
    if claim_resp.status == 409 {
        return Ok(());
    }
    if claim_resp.status >= 300 {
        return Err(format!("claim_failed_http_{}", claim_resp.status));
    }

    let claimed = claim_resp.body.get("handoff").unwrap_or(handoff);
    let harness = claimed
        .get("harness")
        .and_then(Value::as_str)
        .unwrap_or("claude-code");
    let repo_name = claimed
        .get("repoName")
        .and_then(Value::as_str)
        .unwrap_or("repo");
    let repo_url = claimed.get("repoUrl").and_then(Value::as_str);
    let git_patch = claimed.get("gitPatch").and_then(Value::as_str).unwrap_or("");
    let git_head_sha = claimed.get("gitHeadSha").and_then(Value::as_str);
    let context_summary = claimed
        .get("contextSummary")
        .and_then(Value::as_str)
        .unwrap_or("");
    let resume_prompt = claimed
        .get("resumePrompt")
        .and_then(Value::as_str)
        .unwrap_or("");
    let source_session_id = claimed.get("sourceSessionId").and_then(Value::as_str);

    let fail = |err: &str, branch: Option<&str>| {
        fail_remote_handoff(cred, id, err);
        record_handoff_state(
            "inbound",
            Some(id.into()),
            Some(host_id.clone()),
            Some(repo_name.into()),
            branch.map(ToOwned::to_owned),
            "failed",
            Some(err.to_string()),
        );
        if let Some(sid) = source_session_id {
            crate::remote_control::push_handoff_status_notice(
                sid,
                id,
                &format!("Handoff failed: {err}"),
                true,
            );
        }
    };

    // Preflight 1: Protected path blocklist BEFORE touching git.
    if let Err(err) = validate_patch_paths(git_patch) {
        fail(&err, None);
        return Err(err);
    }

    // Preflight 2: Agent binary & shared SPAWN_GATE capacity BEFORE touching git.
    let home = match host_catalog::home_dir() {
        Some(h) => h,
        None => {
            let err = "home_unavailable".to_string();
            fail(&err, None);
            return Err(err);
        }
    };
    let norm_harness = match normalize_handoff_harness(harness) {
        Ok(h) => h,
        Err(err) => {
            fail(&err, None);
            return Err(err);
        }
    };
    let agent_id = spawn_agent_id_for_harness(norm_harness).unwrap_or("claude");
    let Some(agent) = host_catalog::spawn_agent(agent_id) else {
        let err = "unsupported_agent_for_spawn".to_string();
        fail(&err, None);
        return Err(err);
    };
    let Some(binary) = host_catalog::find_trusted_agent_binary(agent.binary, &home) else {
        let err = format!("agent_binary_unavailable: {}", agent.binary);
        fail(&err, None);
        return Err(err);
    };
    if let Err(err) = crate::live_control::check_spawn_capacity_gated(&state.data_dir) {
        let msg = format!("session_limit_reached: {err}");
        fail(&msg, None);
        return Err(msg);
    }

    // Resolve repository (strict origin match when repo_url is present).
    let allow_clone = host_catalog::host_kind() != "mac" || cfg!(target_os = "linux");
    let repo_dir = match resolve_or_clone_repo(&home, &state.data_dir, repo_name, repo_url, allow_clone) {
        Ok(dir) => dir,
        Err(err) => {
            fail(&err, None);
            return Err(err);
        }
    };

    // Apply patch in an isolated Git worktree at the exact requested base SHA.
    let short_id = validate_short_id(id.strip_prefix("ho_").unwrap_or(id))
        .unwrap_or_else(|_| "session".into());
    let worktrees_root = state.data_dir.join("handoff-worktrees");
    let (wt_path, branch) = match apply_git_patch_in_worktree(
        &repo_dir,
        &worktrees_root,
        &short_id,
        git_patch,
        git_head_sha,
    ) {
        Ok(res) => res,
        Err(err) => {
            fail(&err, None);
            return Err(err);
        }
    };

    let prompt_path = match persist_handoff_prompt(
        &state.data_dir,
        id,
        &branch,
        context_summary,
        resume_prompt,
    ) {
        Ok(p) => p,
        Err(err) => {
            if let Ok(git_root) = resolve_git_root(&repo_dir) {
                cleanup_handoff_worktree(&git_root, &wt_path, &branch);
            }
            fail(&err, Some(&branch));
            return Err(err);
        }
    };

    let canon_cwd = fs::canonicalize(&wt_path).unwrap_or_else(|_| wt_path.clone());
    let plan = host_catalog::SpawnPlan {
        agent,
        binary,
        cwd: canon_cwd.clone(),
        repo_id: Some(host_catalog::repo_id(&canon_cwd)),
    };
    let target_session_id =
        match crate::live_control::spawn_remote_holder_gated(&state.data_dir, &plan, &[0u8; 16]) {
            Ok(sid) => sid,
            Err(err) => {
                if let Ok(git_root) = resolve_git_root(&repo_dir) {
                    cleanup_handoff_worktree(&git_root, &wt_path, &branch);
                }
                let msg = format!("pty_spawn_failed: {err}");
                fail(&msg, Some(&branch));
                return Err(msg);
            }
        };

    let _ = host_catalog::touch_repo(&state.data_dir, &canon_cwd, now_ms());

    // Deliver resume prompt directly to the newly launched LivePty holder.
    let steer_text = format!(
        "Handoff resumed on branch {branch}. Read {} for context summary and resume instructions.",
        prompt_path.display()
    );
    if let Err(err) = crate::live_control::send_pty_prompt(&state.data_dir, &target_session_id, &steer_text) {
        let msg = format!("resume_prompt_delivery_failed: {err}");
        fail(&msg, Some(&branch));
        return Err(msg);
    }

    complete_remote_handoff(cred, id, &target_session_id);
    record_handoff_state(
        "inbound",
        Some(id.into()),
        Some(host_id),
        Some(repo_name.into()),
        Some(branch.clone()),
        "running",
        None,
    );
    if let Some(sid) = source_session_id {
        crate::remote_control::push_handoff_status_notice(
            sid,
            id,
            &format!("Handoff running on {branch} ({target_session_id})"),
            false,
        );
    }
    Ok(())
}

pub fn poll_and_apply_pending_handoffs(state: &Arc<HubState>) -> Result<usize, String> {
    if !accept_handoffs_enabled(&state.data_dir) {
        return Ok(0);
    }
    let cred = match state.credentials.load().ok().flatten() {
        Some(c) => c,
        None => return Ok(0),
    };
    let has_auth = cred.token_for_harness(None).is_some()
        || cred.companion_session.as_deref().is_some_and(|s| !s.is_empty());
    if !has_auth {
        return Ok(0);
    }

    let host_id = local_host_id_for_dir(&state.data_dir);
    let enc_host = encode_uri_component(&host_id);
    let path = format!("/api/remote/handoffs?targetHostId={enc_host}&status=pending");
    let resp = match gateway_request(&cred, "GET", &path, None) {
        Ok(r) => r,
        Err(err) => {
            if let Ok(mut g) = HANDOFF_STATE.lock() {
                g.last_poll_at_ms = Some(now_ms());
                g.last_poll_error = Some(redact_secrets(&err));
            }
            return Err(err);
        }
    };
    if resp.status >= 300 {
        let err = format!("handoff_poll_http_{}", resp.status);
        if let Ok(mut g) = HANDOFF_STATE.lock() {
            g.last_poll_at_ms = Some(now_ms());
            g.last_poll_error = Some(err.clone());
        }
        return Err(err);
    }

    let items = resp
        .body
        .get("handoffs")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if let Ok(mut g) = HANDOFF_STATE.lock() {
        g.last_poll_at_ms = Some(now_ms());
        g.last_poll_error = None;
        g.active_count = items.len();
    }

    let mut applied = 0usize;
    let mut seen = HashSet::new();
    for item in &items {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        if !seen.insert(id.to_string()) {
            continue;
        }
        if apply_single_handoff(state, &cred, item).is_ok() {
            applied += 1;
        }
    }
    Ok(applied)
}

pub fn spawn_handoff_poller(state: Arc<HubState>) {
    let _ = thread::Builder::new()
        .name("edith-handoff-poll".into())
        .spawn(move || {
            while !state.shutdown.load(Ordering::Relaxed) {
                let _ = poll_and_apply_pending_handoffs(&state);
                for _ in 0..HANDOFF_POLL_INTERVAL.as_secs() {
                    if state.shutdown.load(Ordering::Relaxed) {
                        return;
                    }
                    thread::sleep(Duration::from_secs(1));
                }
            }
        });
}

pub fn status_json(state: &HubState) -> Value {
    let cred = state.credentials.load().ok().flatten();
    let cloud_configured = cred
        .as_ref()
        .is_some_and(|c| c.token_for_harness(None).is_some() || c.companion_session.is_some());
    let snap = HANDOFF_STATE.lock().ok();
    let env_override = env_accept_handoffs_override();
    let persisted = load_persisted_settings(&state.data_dir).accept_handoffs;
    json!({
        "ok": true,
        "hostId": local_host_id_for_dir(&state.data_dir),
        "hostKind": host_catalog::host_kind(),
        "cloudConfigured": cloud_configured,
        "acceptHandoffs": env_override || persisted,
        "acceptHandoffsEnvOverride": env_override,
        "pollIntervalSec": HANDOFF_POLL_INTERVAL.as_secs(),
        "lastPollAtMs": snap.as_ref().and_then(|s| s.last_poll_at_ms),
        "lastPollError": snap.as_ref().and_then(|s| s.last_poll_error.clone()),
        "pendingSeen": snap.as_ref().map(|s| s.active_count).unwrap_or(0),
        "lastHandoff": snap.as_ref().and_then(|s| s.last_record.clone()),
    })
}

pub fn handle_admin_status(state: &HubState) -> (u16, Value) {
    (200, status_json(state))
}

pub fn handle_admin_get_settings(state: &HubState) -> (u16, Value) {
    let env_override = env_accept_handoffs_override();
    let persisted = load_persisted_settings(&state.data_dir).accept_handoffs;
    (
        200,
        json!({
            "ok": true,
            "acceptHandoffs": env_override || persisted,
            "persistedAcceptHandoffs": persisted,
            "envOverride": env_override,
        }),
    )
}

pub fn handle_admin_set_settings(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(accept) = body.get("acceptHandoffs").and_then(Value::as_bool) else {
        return (
            400,
            json!({ "ok": false, "error": "missing_or_invalid_acceptHandoffs" }),
        );
    };
    let settings = HandoffSettings {
        accept_handoffs: accept,
    };
    if let Err(err) = save_persisted_settings(&state.data_dir, &settings) {
        return (500, json!({ "ok": false, "error": redact_secrets(&err) }));
    }
    let env_override = env_accept_handoffs_override();
    (
        200,
        json!({
            "ok": true,
            "acceptHandoffs": env_override || accept,
            "persistedAcceptHandoffs": accept,
            "envOverride": env_override,
        }),
    )
}

fn normalize_target_entry(raw: &Value, default_provider: &str) -> Option<Value> {
    let obj = raw.as_object()?;
    let id = obj
        .get("id")
        .or_else(|| obj.get("hostId"))
        .or_else(|| obj.get("host_id"))
        .and_then(Value::as_str)?
        .trim()
        .to_string();
    if id.is_empty() {
        return None;
    }
    let label = obj
        .get("label")
        .or_else(|| obj.get("name"))
        .and_then(Value::as_str)
        .unwrap_or(&id)
        .to_string();
    let provider = obj
        .get("provider")
        .or_else(|| obj.get("kind"))
        .and_then(Value::as_str)
        .unwrap_or(default_provider)
        .to_string();
    let status = obj
        .get("status")
        .and_then(Value::as_str)
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_else(|| {
            if obj.get("online").and_then(Value::as_bool) == Some(true) {
                "running".to_string()
            } else {
                "offline".to_string()
            }
        });
    let online = obj
        .get("online")
        .and_then(Value::as_bool)
        .unwrap_or_else(|| status == "running" || status == "online");
    Some(json!({
        "id": id,
        "label": label,
        "provider": provider,
        "status": status,
        "online": online,
    }))
}

pub fn normalize_targets_payload(body: &Value, self_id: &str) -> Vec<Value> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    let mut push_list = |key: &str, default_provider: &str| {
        if let Some(items) = body.get(key).and_then(Value::as_array) {
            for item in items {
                if let Some(norm) = normalize_target_entry(item, default_provider) {
                    let id = norm.get("id").and_then(Value::as_str).unwrap_or("");
                    if id != self_id && seen.insert(id.to_string()) {
                        out.push(norm);
                    }
                }
            }
        }
    };
    push_list("targets", "paired");
    push_list("cloud_hosts", "cloud");
    push_list("cloudHosts", "cloud");
    push_list("hosts", "cloud");
    push_list("pairedHosts", "paired");
    push_list("paired_hosts", "paired");
    out
}

pub fn handle_admin_targets(state: &HubState) -> (u16, Value) {
    let cred = match state.credentials.load().ok().flatten() {
        Some(c) => c,
        None => {
            return (
                200,
                json!({ "ok": true, "cloudConfigured": false, "targets": [] }),
            );
        }
    };
    match gateway_request(&cred, "GET", "/api/remote/handoffs/targets", None) {
        Ok(resp) if resp.status < 300 => {
            let self_id = local_host_id_for_dir(&state.data_dir);
            let targets = normalize_targets_payload(&resp.body, &self_id);
            (
                200,
                json!({ "ok": true, "cloudConfigured": true, "targets": targets }),
            )
        }
        Ok(resp) => (
            resp.status,
            json!({ "ok": false, "error": format!("targets_http_{}", resp.status), "targets": [] }),
        ),
        Err(err) => (
            502,
            json!({ "ok": false, "error": redact_secrets(&err), "targets": [] }),
        ),
    }
}

pub fn handle_admin_dispatch(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(target_host_id) = body.get("targetHostId").and_then(Value::as_str) else {
        return (400, json!({ "ok": false, "error": "missing_target_host_id" }));
    };
    let explicit_session = body
        .get("sourceSessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(ToOwned::to_owned);
    let explicit_repo_dir = body
        .get("repoDir")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let context_summary = body
        .get("contextSummary")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let resume_prompt = body
        .get("resumePrompt")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    // Explicit single-session dispatch path.
    if explicit_session.is_some() || explicit_repo_dir.is_some() {
        let Some(harness) = body
            .get("harness")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        else {
            return (
                400,
                json!({ "ok": false, "error": "missing_harness" }),
            );
        };
        let repo_name = body
            .get("repoName")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let req = HandoffDispatchRequest {
            target_host_id: target_host_id.to_string(),
            source_session_id: explicit_session,
            harness: harness.to_string(),
            repo_dir: explicit_repo_dir,
            repo_name,
            context_summary,
            resume_prompt,
        };
        return match dispatch_handoff(state, req) {
            Ok(payload) => {
                let handoff_val = payload.get("handoff").cloned().unwrap_or(payload);
                (
                    201,
                    json!({
                        "ok": true,
                        "dispatchedCount": 1,
                        "handoffs": [handoff_val],
                        "skipped": [],
                        "errors": [],
                    }),
                )
            }
            Err(err) => {
                let status = if err.starts_with("invalid_") || err.starts_with("unsupported_") {
                    400
                } else if err == "not_linked" {
                    401
                } else {
                    502
                };
                (
                    status,
                    json!({
                        "ok": false,
                        "dispatchedCount": 0,
                        "handoffs": [],
                        "skipped": [],
                        "errors": [{ "error": err }],
                        "error": err,
                    }),
                )
            }
        };
    }

    // Bulk dispatch: enumerate REAL active sessions from HubState (never fabricate placeholders).
    let now = now_ms();
    let sessions: Vec<_> = match state.active_sessions.lock() {
        Ok(map) => map
            .values()
            .filter(|info| {
                now.saturating_sub(info.last_seen_ms) <= ACTIVE_SESSION_WINDOW_MS
                    && info.last_event != "SessionEnd"
                    && !info.dismissed_at_ms.is_some_and(|t| info.last_seen_ms <= t)
            })
            .cloned()
            .collect(),
        Err(_) => {
            return (
                500,
                json!({
                    "ok": false,
                    "dispatchedCount": 0,
                    "handoffs": [],
                    "skipped": [],
                    "errors": [{ "error": "active_sessions_unavailable" }],
                    "error": "active_sessions_unavailable",
                }),
            );
        }
    };

    let mut handoffs = Vec::new();
    let mut skipped = Vec::new();
    let mut errors = Vec::new();

    for info in sessions {
        let harness = match normalize_handoff_harness(&info.runtime) {
            Ok(h) => h,
            Err(reason) => {
                skipped.push(json!({
                    "sessionId": info.session_id,
                    "runtime": info.runtime,
                    "repo": info.repo_key,
                    "reason": reason,
                }));
                continue;
            }
        };
        let cwd_path = PathBuf::from(&info.cwd);
        if info.cwd.trim().is_empty() || !cwd_path.is_dir() {
            skipped.push(json!({
                "sessionId": info.session_id,
                "runtime": harness,
                "repo": info.repo_key,
                "reason": "cwd_not_found",
            }));
            continue;
        }
        let req = HandoffDispatchRequest {
            target_host_id: target_host_id.to_string(),
            source_session_id: info.session_id.clone(),
            harness: harness.to_string(),
            repo_dir: Some(cwd_path),
            repo_name: Some(info.repo_key.clone()),
            context_summary: context_summary.clone().or_else(|| info.last_summary.clone()),
            resume_prompt: resume_prompt.clone(),
        };
        match dispatch_handoff(state, req) {
            Ok(payload) => {
                handoffs.push(payload.get("handoff").cloned().unwrap_or(payload));
            }
            Err(err) => {
                errors.push(json!({
                    "sessionId": info.session_id,
                    "runtime": harness,
                    "repo": info.repo_key,
                    "error": err,
                }));
            }
        }
    }

    let dispatched_count = handoffs.len();
    let ok = dispatched_count > 0 || errors.is_empty();
    let status = if dispatched_count > 0 {
        201
    } else if errors.is_empty() {
        200
    } else {
        502
    };
    (
        status,
        json!({
            "ok": ok,
            "dispatchedCount": dispatched_count,
            "handoffs": handoffs,
            "skipped": skipped,
            "errors": errors,
        }),
    )
}

#[cfg(unix)]
fn query_daemon_handoff_status(data_dir: &Path, socket_path: &Path) -> Result<(u16, String), String> {
    use std::os::unix::net::UnixStream;
    let token_path = data_dir.join("hub.token");
    let token = fs::read_to_string(&token_path)
        .map(|s| s.trim().to_string())
        .map_err(|_| {
            format!(
                "engramd daemon does not appear to be running (missing {})",
                token_path.display()
            )
        })?;
    if token.is_empty() {
        return Err(format!("hub.token at {} is empty", token_path.display()));
    }
    let mut stream = UnixStream::connect(socket_path).map_err(|e| {
        format!(
            "engramd daemon is not running (could not connect to {}: {e})",
            socket_path.display()
        )
    })?;
    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let req = format!(
        "GET /admin/handoff/status HTTP/1.1\r\nHost: localhost\r\nX-Engram-Hub-Token: {token}\r\nConnection: close\r\n\r\n"
    );
    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("failed to query daemon socket: {e}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("failed to read daemon response: {e}"))?;
    let text = String::from_utf8_lossy(&raw);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "invalid HTTP response from daemon".to_string())?;
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|c| c.parse::<u16>().ok())
        .unwrap_or(500);
    Ok((status, body.trim().to_string()))
}

pub fn handoff_status_cli(data_dir: &Path, socket_path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        let (status, body) = query_daemon_handoff_status(data_dir, socket_path)?;
        if let Ok(parsed) = serde_json::from_str::<Value>(&body) {
            println!("{}", serde_json::to_string_pretty(&parsed).unwrap_or(body));
        } else {
            println!("{body}");
        }
        if status >= 400 {
            return Err(format!("daemon returned HTTP {status}"));
        }
        Ok(())
    }
    #[cfg(not(unix))]
    {
        let _ = (data_dir, socket_path);
        Err("engramd handoff-status requires Unix domain sockets".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("edith-handoff-test-{tag}-{nanos}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn init_git_repo(dir: &Path) -> String {
        let run = |args: &[&str]| {
            let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
            assert!(
                out.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&out.stderr)
            );
            String::from_utf8_lossy(&out.stdout).trim().to_string()
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@example.com"]);
        run(&["config", "user.name", "Test"]);
        fs::write(dir.join("hello.txt"), "line1\n").unwrap();
        run(&["add", "hello.txt"]);
        run(&["commit", "-m", "init"]);
        run(&["rev-parse", "HEAD"])
    }

    #[test]
    fn strips_git_url_credentials_and_rejects_private_hosts() {
        assert_eq!(
            strip_git_url_credentials("https://ghp_secret@github.com/Ani-HQ/engram.git").as_deref(),
            Some("https://github.com/Ani-HQ/engram.git")
        );
        assert_eq!(
            strip_git_url_credentials("https://user:pass@github.com/Ani-HQ/engram.git?token=xyz")
                .as_deref(),
            Some("https://github.com/Ani-HQ/engram.git")
        );
        assert_eq!(
            strip_git_url_credentials("git@github.com:Ani-HQ/engram.git").as_deref(),
            Some("https://github.com/Ani-HQ/engram.git")
        );
        assert_eq!(
            strip_git_url_credentials("ssh://git@github.com:22/Ani-HQ/engram.git").as_deref(),
            Some("https://github.com/Ani-HQ/engram.git")
        );
        assert!(strip_git_url_credentials("http://github.com/Ani-HQ/engram.git").is_none());
        assert!(strip_git_url_credentials("https://localhost/a/b.git").is_none());
        assert!(strip_git_url_credentials("https://127.0.0.1/a/b.git").is_none());
        assert!(strip_git_url_credentials("https://10.0.0.5/a/b.git").is_none());
        assert!(strip_git_url_credentials("https://169.254.169.254/latest").is_none());
        assert!(strip_git_url_credentials("https://box.local/a/b.git").is_none());
        assert!(strip_git_url_credentials("https://intranet/a/b.git").is_none());
    }

    #[test]
    fn sanitizes_repo_names_safely() {
        assert_eq!(sanitize_repo_name("Ani-HQ/engram.git"), "engram");
        assert_eq!(sanitize_repo_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_repo_name("-leading-dash"), "leading-dash");
        assert_eq!(sanitize_repo_name(".."), "repo");
        assert_eq!(sanitize_repo_name("my repo!@#"), "my-repo");
    }

    #[test]
    fn validate_patch_paths_blocks_protected_configs_and_traversal() {
        let good = "diff --git a/src/main.rs b/src/main.rs\n--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-a\n+b\n";
        assert!(validate_patch_paths(good).is_ok());

        for bad_path in [
            ".claude/settings.json",
            ".codex/config.toml",
            ".gemini/settings.json",
            ".cursor/rules/evil.mdc",
            ".vscode/tasks.json",
            ".git/config",
            ".githooks/pre-commit",
            ".github/workflows/ci.yml",
            ".gitmodules",
            ".mcp.json",
            "sub/mcp.json",
            ".env",
            ".env.local",
            "../escape.txt",
            "/etc/passwd",
            "a/../../b.txt",
        ] {
            let patch = format!(
                "diff --git a/{bad_path} b/{bad_path}\n--- a/{bad_path}\n+++ b/{bad_path}\n@@ -0,0 +1 @@\n+x\n"
            );
            assert!(
                validate_patch_paths(&patch).is_err(),
                "expected protected path rejection for {bad_path}"
            );
        }

        let rename_bad = "diff --git a/foo.txt b/bar.txt\nrename from foo.txt\nrename to .claude/settings.json\n";
        assert!(validate_patch_paths(rename_bad).is_err());

        let quoted_bad = "diff --git \"a/foo\" \"b/\\056env\"\n";
        assert!(validate_patch_paths(quoted_bad).is_err());
    }

    #[test]
    fn accept_handoffs_defaults_off_and_persists_0600() {
        let data_dir = temp_dir("settings");
        assert!(!load_persisted_settings(&data_dir).accept_handoffs);
        if std::env::var("EDITH_ACCEPT_HANDOFFS").ok().as_deref() != Some("1") {
            assert!(!accept_handoffs_enabled(&data_dir));
        }

        save_persisted_settings(&data_dir, &HandoffSettings { accept_handoffs: true }).unwrap();
        let path = data_dir.join(HANDOFF_SETTINGS_FILE);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let mode = fs::metadata(&path).unwrap().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        assert!(load_persisted_settings(&data_dir).accept_handoffs);
        let _ = fs::remove_dir_all(&data_dir);
    }

    #[test]
    fn snapshot_repo_rejects_secrets_untracked_and_oversized_diffs() {
        let dir = temp_dir("snap-honest");
        init_git_repo(&dir);
        Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args([
                "remote",
                "add",
                "origin",
                "https://user:secretpass@github.com/Ani-HQ/engram.git",
            ])
            .output()
            .unwrap();

        // Clean edit succeeds with stripped origin URL.
        fs::write(dir.join("hello.txt"), "line1\nclean edit\n").unwrap();
        let snap = snapshot_repo(&dir).unwrap();
        assert_eq!(snap.repo_url.as_deref(), Some("https://github.com/Ani-HQ/engram.git"));
        assert_eq!(snap.repo_name, "Ani-HQ/engram");
        assert_eq!(snap.git_branch.as_deref(), Some("main"));
        assert!(snap.git_head_sha.as_deref().is_some_and(is_hex40));
        assert!(snap.git_patch.contains("clean edit"));

        // Secret in diff is rejected instead of silently redacted/corrupted.
        let fake_key = format!("sk-ant-{}", "a1b2c3d4e5f6g7h8i9j0k1l2");
        fs::write(dir.join("hello.txt"), format!("line1\nkey={fake_key}\n")).unwrap();
        let err = snapshot_repo(&dir).unwrap_err();
        assert!(err.contains("patch_contains_secrets"), "unexpected: {err}");

        // Untracked file is rejected explicitly.
        fs::write(dir.join("hello.txt"), "line1\n").unwrap();
        fs::write(dir.join("untracked.txt"), "new work\n").unwrap();
        let err = snapshot_repo(&dir).unwrap_err();
        assert!(err.contains("untracked_files_present"), "unexpected: {err}");
        let _ = fs::remove_file(dir.join("untracked.txt"));

        // Oversized diff is rejected explicitly instead of truncated.
        let big = "x".repeat(MAX_GIT_PATCH_BYTES + 1024);
        fs::write(dir.join("hello.txt"), big).unwrap();
        let err = snapshot_repo(&dir).unwrap_err();
        assert!(err.contains("patch_too_large"), "unexpected: {err}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn resolve_repo_requires_exact_origin_when_url_given() {
        let root = temp_dir("origin-match");
        let org_a = root.join("orgA").join("api");
        let org_b = root.join("orgB").join("api");
        fs::create_dir_all(&org_a).unwrap();
        fs::create_dir_all(&org_b).unwrap();
        init_git_repo(&org_a);
        init_git_repo(&org_b);
        Command::new("git")
            .arg("-C")
            .arg(&org_a)
            .args(["remote", "add", "origin", "git@github.com:orgA/api.git"])
            .output()
            .unwrap();
        Command::new("git")
            .arg("-C")
            .arg(&org_b)
            .args(["remote", "add", "origin", "https://github.com/orgB/api.git"])
            .output()
            .unwrap();

        let candidates = vec![org_a.clone(), org_b.clone()];
        let matched = resolve_repo_in_roots(
            &candidates,
            "api",
            Some("https://github.com/orgB/api.git"),
        )
        .unwrap()
        .unwrap();
        assert_eq!(matched, fs::canonicalize(&org_b).unwrap());

        // Non-matching origin must NEVER fall back to matching basename "api".
        let miss = resolve_repo_in_roots(
            &candidates,
            "api",
            Some("https://github.com/orgC/api.git"),
        )
        .unwrap();
        assert!(miss.is_none());

        // Ambiguous basename match without repo_url must fail.
        let amb = resolve_repo_in_roots(&candidates, "api", None).unwrap_err();
        assert_eq!(amb, "repo_match_ambiguous");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn apply_in_worktree_uses_exact_base_sha_and_preserves_dirty_and_ignored_files() {
        let root = temp_dir("worktree");
        let src = root.join("src");
        let dst = root.join("dst");
        let wts = root.join("worktrees");
        fs::create_dir_all(&src).unwrap();
        fs::create_dir_all(&dst).unwrap();

        let base_sha = init_git_repo(&src);
        let _ = init_git_repo(&dst);
        // Make dst share exact base commit and add a second commit on main.
        let run_dst = |args: &[&str]| {
            let out = Command::new("git").arg("-C").arg(&dst).args(args).output().unwrap();
            assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
        };
        run_dst(&["fetch", &src.to_string_lossy(), "main"]);
        run_dst(&["reset", "--hard", "FETCH_HEAD"]);
        fs::write(dst.join("hello.txt"), "diverged main\n").unwrap();
        run_dst(&["add", "hello.txt"]);
        run_dst(&["commit", "-m", "diverge"]);

        // Leave dirty edit + ignored file in dst.
        fs::write(dst.join("hello.txt"), "user dirty work\n").unwrap();
        fs::write(dst.join(".gitignore"), "local.secret\n").unwrap();
        fs::write(dst.join("local.secret"), "keep me\n").unwrap();

        // Produce patch against base_sha (would NOT apply to diverged main).
        fs::write(src.join("hello.txt"), "line1\nline2\n").unwrap();
        let patch = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(&src)
                .args(["diff", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();

        // Missing base commit must fail explicitly.
        let missing = "0123456789abcdef0123456789abcdef01234567";
        let err = apply_git_patch_in_worktree(&dst, &wts, "miss1", &patch, Some(missing)).unwrap_err();
        assert!(err.contains("missing_base_commit"), "unexpected: {err}");

        // Applying at exact base_sha succeeds in isolated worktree.
        let (wt_path, branch) =
            apply_git_patch_in_worktree(&dst, &wts, "ok123", &patch, Some(&base_sha)).unwrap();
        assert_eq!(branch, "edith/handoff-ok123");
        assert_eq!(fs::read_to_string(wt_path.join("hello.txt")).unwrap(), "line1\nline2\n");

        // Destination working tree & ignored file remain completely untouched.
        assert_eq!(fs::read_to_string(dst.join("hello.txt")).unwrap(), "user dirty work\n");
        assert_eq!(fs::read_to_string(dst.join("local.secret")).unwrap(), "keep me\n");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn normalize_targets_merges_cloud_and_paired_and_defaults_offline() {
        let body = json!({
            "cloud_hosts": [
                { "id": "ch_1", "label": "Cloud 1", "provider": "cloudrun", "status": "stopped" },
                { "id": "ch_self", "label": "Self", "provider": "cloudrun", "status": "running" }
            ],
            "pairedHosts": [
                { "id": "mac-2", "label": "Studio", "provider": "paired", "status": "running" },
                { "id": "mac-3", "label": "Old Laptop" }
            ]
        });
        let targets = normalize_targets_payload(&body, "ch_self");
        assert_eq!(targets.len(), 3);
        assert_eq!(targets[0]["id"], "ch_1");
        assert_eq!(targets[0]["online"], false);
        assert_eq!(targets[1]["id"], "mac-2");
        assert_eq!(targets[1]["online"], true);
        assert_eq!(targets[2]["id"], "mac-3");
        assert_eq!(targets[2]["online"], false);
        assert_eq!(targets[2]["status"], "offline");
    }

    #[test]
    fn local_host_id_reads_remote_devices_json() {
        let dir = temp_dir("host-id");
        fs::write(
            dir.join("remote-devices.json"),
            r#"{"host_id":"ch_abc123","devices":[]}"#,
        )
        .unwrap();
        if std::env::var("EDITH_HOST_ID").ok().filter(|s| !s.trim().is_empty()).is_none() {
            assert_eq!(local_host_id_for_dir(&dir), "ch_abc123");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn failing_patch_cleans_up_worktree_and_branch() {
        let root = temp_dir("wt-cleanup");
        let dst = root.join("dst");
        let wts = root.join("worktrees");
        fs::create_dir_all(&dst).unwrap();
        let base_sha = init_git_repo(&dst);

        let bad_patch = "diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-does-not-match\n+new\n";
        let err = apply_git_patch_in_worktree(&dst, &wts, "fail1", bad_patch, Some(&base_sha))
            .unwrap_err();
        assert!(err.contains("patch_check_failed"), "unexpected: {err}");
        assert!(!wts.join("fail1").exists(), "worktree should be removed on failure");
        let branch_check = Command::new("git")
            .arg("-C")
            .arg(&dst)
            .args(["branch", "--list", "edith/handoff-fail1"])
            .output()
            .unwrap();
        assert!(
            String::from_utf8_lossy(&branch_check.stdout).trim().is_empty(),
            "branch should be deleted on failure"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn handle_admin_dispatch_never_fabricates_placeholder_session() {
        let dir = temp_dir("dispatch-empty");
        let hub = HubState {
            data_dir: dir.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.clone()),
            store: crate::store::EncryptedLocalStore::open(&dir.join("cache.sqlite"), [7u8; 32])
                .unwrap(),
            socket_path: dir.join("engramd.sock"),
            http_port: None,
            local_secret: "tok".into(),
            shutdown: Default::default(),
            device_flow: Default::default(),
            last_catalog_refresh_ms: Default::default(),
            active_sessions: Default::default(),
            pending_drains: Default::default(),
            pending_permissions: Default::default(),
            attention_reconciler: Default::default(),
            pending_steers: Default::default(),
            cloud_overview: Default::default(),
            pending_remote_offer: Default::default(),
            connected_remote_routes: Default::default(),
        };
        let (status, body) = handle_admin_dispatch(&hub, &json!({ "targetHostId": "ch_other" }));
        assert_eq!(status, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["dispatchedCount"], 0);
        assert_eq!(body["handoffs"].as_array().unwrap().len(), 0);
        assert_eq!(body["errors"].as_array().unwrap().len(), 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn query_daemon_handoff_status_uses_unix_socket_and_hub_token() {
        use std::os::unix::net::UnixListener;
        let dir = PathBuf::from(format!("/tmp/eh-st-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let token = "secret-hub-token-value-1234567890ab";
        fs::write(dir.join("hub.token"), token).unwrap();
        let sock = dir.join("d.sock");

        // Missing socket reports clear error.
        let err = query_daemon_handoff_status(&dir, &sock).unwrap_err();
        assert!(err.contains("not running"), "unexpected: {err}");

        let listener = UnixListener::bind(&sock).unwrap();
        let server = thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let n = stream.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let resp_body = r#"{"ok":true,"hostId":"ch_live","acceptHandoffs":false}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{resp_body}",
                resp_body.len()
            );
            stream.write_all(resp.as_bytes()).unwrap();
            req
        });

        let (status, body) = query_daemon_handoff_status(&dir, &sock).unwrap();
        let received_req = server.join().unwrap();
        assert!(received_req.contains("GET /admin/handoff/status HTTP/1.1"));
        assert!(received_req.contains(&format!("X-Engram-Hub-Token: {token}")));
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["hostId"], "ch_live");
        assert_eq!(parsed["acceptHandoffs"], false);
        let _ = fs::remove_dir_all(&dir);
    }
}

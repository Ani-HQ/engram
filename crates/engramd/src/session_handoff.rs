//! Cross-machine session handoff dispatch, polling, safe patch apply, and admin endpoints.
//!
//! Security invariants:
//! - Every git patch, transcript excerpt, summary, prompt, and error passes through
//!   `engram_core::redact::redact_secrets` before leaving the host.
//! - Origin URLs are stripped of embedded credentials and restricted to public `https://`
//!   hosts (never loopback, private, link-local, or `.local`/`.internal` domains).
//! - Patch application never clobbers a dirty working tree and always checks
//!   `git apply --check` before creating `edith/handoff-<shortid>`.
//! - Cloning on Linux/cloud hosts uses `GIT_TERMINAL_PROMPT=0`,
//!   `-c http.followRedirects=false`, and `--` before the validated URL, strictly
//!   under `$HOME/repos/<safe_name>` with symlink-traversal rejection.

use crate::admin::encode_uri_component;
use crate::cloud::{bearer_request, console_request, HttpJsonResponse};
use crate::handoff::canonical_repo_key;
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
use std::process::Command;
use std::sync::atomic::Ordering;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

pub const MAX_GIT_PATCH_BYTES: usize = 200 * 1024;
pub const MAX_TRANSCRIPT_EXCERPT_BYTES: usize = 8 * 1024;
pub const MAX_CONTEXT_SUMMARY_BYTES: usize = 16 * 1024;
pub const MAX_RESUME_PROMPT_BYTES: usize = 8 * 1024;
pub const HANDOFF_POLL_INTERVAL: Duration = Duration::from_secs(15);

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

pub fn local_host_id() -> String {
    if let Ok(explicit) = std::env::var("EDITH_HOST_ID") {
        let clean: String = explicit
            .trim()
            .chars()
            .filter(|c| !c.is_control())
            .take(128)
            .collect();
        if !clean.is_empty() {
            return clean;
        }
    }
    crate::admin::computer_name()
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
        // SCP-style: git@github.com:org/repo.git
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
        // Strip query/fragment to prevent token leakage in URL parameters.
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

fn run_git(repo_dir: &Path, args: &[&str]) -> Result<std::process::Output, String> {
    Command::new("git")
        .arg("-C")
        .arg(repo_dir)
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git_exec_failed: {e}"))
}

fn is_hex40(s: &str) -> bool {
    s.len() == 40 && s.bytes().all(|b| b.is_ascii_hexdigit())
}

pub fn snapshot_repo(repo_dir: &Path) -> Result<GitHandoffSnapshot, String> {
    if !repo_dir.is_dir() {
        return Err("repo_dir_not_found".into());
    }
    let branch = run_git(repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty() && b != "HEAD")
        .map(|b| redact_secrets(&b));

    let head_sha = run_git(repo_dir, &["rev-parse", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_ascii_lowercase())
        .filter(|s| is_hex40(s));

    let raw_origin = run_git(repo_dir, &["config", "--get", "remote.origin.url"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|s| !s.is_empty());
    let repo_url = raw_origin.as_deref().and_then(strip_git_url_credentials);

    let repo_name = repo_url
        .as_deref()
        .and_then(repo_slug_from_url)
        .or_else(|| {
            repo_dir
                .file_name()
                .and_then(|n| n.to_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "repo".to_string());
    let repo_name = redact_secrets(&repo_name);

    let raw_patch = run_git(repo_dir, &["diff", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    let redacted_patch = redact_secrets(&raw_patch);
    let git_patch = truncate_utf8_bytes(&redacted_patch, MAX_GIT_PATCH_BYTES);

    Ok(GitHandoffSnapshot {
        repo_name,
        repo_url,
        git_branch: branch,
        git_head_sha: head_sha,
        git_patch,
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
        _ => None,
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
        })
        .unwrap_or_else(|| "workspace".to_string());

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

    let git_patch = snap
        .as_ref()
        .map(|s| truncate_utf8_bytes(&redact_secrets(&s.git_patch), MAX_GIT_PATCH_BYTES))
        .unwrap_or_default();

    let payload = json!({
        "sourceHostId": local_host_id(),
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

    let resp = gateway_request(&cred, "POST", "/api/remote/handoffs", Some(&payload))?;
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
            Some(repo_name),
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
        Some(repo_name),
        snap.as_ref().and_then(|s| s.git_branch.clone()),
        "pending",
        None,
    );
    Ok(resp.body)
}

/// Applies `patch` onto a new `edith/handoff-<short_id>` branch ONLY when the working
/// tree is completely clean and `git apply --check` passes. Never clobbers dirty work.
pub fn apply_git_patch_cleanly(
    repo_dir: &Path,
    short_id: &str,
    patch: &str,
    base_sha: Option<&str>,
) -> Result<String, String> {
    let safe_short = validate_short_id(short_id)?;
    let branch_name = format!("edith/handoff-{safe_short}");

    let status_out = run_git(repo_dir, &["status", "--porcelain"])?;
    if !status_out.status.success() {
        return Err("git_status_failed".into());
    }
    if !String::from_utf8_lossy(&status_out.stdout).trim().is_empty() {
        return Err("dirty_working_tree: refusing to clobber uncommitted changes".into());
    }

    let prev_branch = run_git(repo_dir, &["rev-parse", "--abbrev-ref", "HEAD"])
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
        .filter(|b| !b.is_empty() && b != "HEAD");

    let start_point = base_sha
        .map(str::trim)
        .filter(|s| is_hex40(s))
        .filter(|sha| {
            run_git(repo_dir, &["cat-file", "-e", &format!("{sha}^{{commit}}")])
                .is_ok_and(|o| o.status.success())
        });

    if patch.trim().is_empty() {
        let mut args = vec!["checkout", "-b", branch_name.as_str()];
        if let Some(sha) = start_point {
            args.push(sha);
        }
        let co = run_git(repo_dir, &args)?;
        if !co.status.success() {
            return Err(format!(
                "git_checkout_failed: {}",
                redact_secrets(&String::from_utf8_lossy(&co.stderr).trim())
            ));
        }
        return Ok(branch_name);
    }

    let tmp_path = std::env::temp_dir().join(format!(
        "edith-handoff-{safe_short}-{}.patch",
        std::process::id()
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
        return Err(format!("patch_temp_write_failed: {err}"));
    }

    let tmp_str = tmp_path.to_string_lossy().to_string();
    let check_out = run_git(repo_dir, &["apply", "--check", "--", &tmp_str]);
    match check_out {
        Ok(o) if o.status.success() => {}
        Ok(o) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!(
                "patch_check_failed: {}",
                redact_secrets(&String::from_utf8_lossy(&o.stderr).trim())
            ));
        }
        Err(e) => {
            let _ = fs::remove_file(&tmp_path);
            return Err(e);
        }
    }

    let mut checkout_args = vec!["checkout", "-b", branch_name.as_str()];
    if let Some(sha) = start_point {
        checkout_args.push(sha);
    }
    let co = run_git(repo_dir, &checkout_args);
    if !co.as_ref().is_ok_and(|o| o.status.success()) {
        let _ = fs::remove_file(&tmp_path);
        return Err("git_checkout_failed".into());
    }

    let apply_out = run_git(repo_dir, &["apply", "--", &tmp_str]);
    let _ = fs::remove_file(&tmp_path);
    match apply_out {
        Ok(o) if o.status.success() => Ok(branch_name),
        Ok(o) => {
            if let Some(prev) = prev_branch {
                let _ = run_git(repo_dir, &["checkout", &prev]);
                let _ = run_git(repo_dir, &["branch", "-D", &branch_name]);
            }
            Err(format!(
                "patch_apply_failed: {}",
                redact_secrets(&String::from_utf8_lossy(&o.stderr).trim())
            ))
        }
        Err(e) => {
            if let Some(prev) = prev_branch {
                let _ = run_git(repo_dir, &["checkout", &prev]);
                let _ = run_git(repo_dir, &["branch", "-D", &branch_name]);
            }
            Err(e)
        }
    }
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

fn matches_repo_name(candidate: &Path, want_repo_name: &str) -> bool {
    let want_norm = want_repo_name
        .trim()
        .trim_matches('/')
        .trim_end_matches(".git")
        .to_ascii_lowercase();
    let want_base = want_norm.rsplit('/').next().unwrap_or(&want_norm);
    if let Some(base) = candidate.file_name().and_then(|n| n.to_str()) {
        if base.eq_ignore_ascii_case(want_base) {
            return true;
        }
    }
    if let Ok(out) = run_git(candidate, &["config", "--get", "remote.origin.url"]) {
        if out.status.success() {
            let origin = String::from_utf8_lossy(&out.stdout);
            if let Some(url) = strip_git_url_credentials(&origin) {
                if let Some(slug) = repo_slug_from_url(&url) {
                    if slug.eq_ignore_ascii_case(&want_norm) {
                        return true;
                    }
                }
            }
        }
    }
    false
}

pub fn resolve_or_clone_repo(
    home: &Path,
    data_dir: &Path,
    repo_name: &str,
    repo_url: Option<&str>,
    allow_clone: bool,
) -> Result<PathBuf, String> {
    let repos = host_catalog::collect_repos(home, data_dir, Vec::new());
    for entry in repos {
        let candidate = PathBuf::from(&entry.path);
        if candidate.is_dir() && matches_repo_name(&candidate, repo_name) {
            return Ok(candidate);
        }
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
        return Err("clone_destination_exists".into());
    }

    let out = Command::new("git")
        .args([
            "clone",
            "-c",
            "http.followRedirects=false",
            "--",
            &valid_url,
            &dst.to_string_lossy(),
        ])
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| format!("git_clone_exec_failed: {e}"))?;
    if !out.status.success() {
        return Err(format!(
            "git_clone_failed: {}",
            redact_secrets(&String::from_utf8_lossy(&out.stderr).trim())
        ));
    }
    Ok(dst)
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

fn fail_remote_handoff(cred: &RootCredential, handoff_id: &str, message: &str) {
    let enc = encode_uri_component(handoff_id);
    let safe = truncate_utf8_bytes(&redact_secrets(message), 1024);
    let _ = gateway_request(
        cred,
        "POST",
        &format!("/api/remote/handoffs/{enc}/fail"),
        Some(&json!({ "errorMessage": safe })),
    );
}

fn complete_remote_handoff(cred: &RootCredential, handoff_id: &str, target_session_id: &str) {
    let enc = encode_uri_component(handoff_id);
    let _ = gateway_request(
        cred,
        "POST",
        &format!("/api/remote/handoffs/{enc}/complete"),
        Some(&json!({ "targetSessionId": target_session_id })),
    );
}

fn apply_single_handoff(state: &Arc<HubState>, cred: &RootCredential, handoff: &Value) -> Result<(), String> {
    let id = handoff
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing_handoff_id".to_string())?;
    let host_id = local_host_id();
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

    let home = host_catalog::home_dir().ok_or_else(|| "home_unavailable".to_string())?;
    let allow_clone = host_catalog::host_kind() != "mac" || cfg!(target_os = "linux");

    let repo_dir = match resolve_or_clone_repo(&home, &state.data_dir, repo_name, repo_url, allow_clone) {
        Ok(dir) => dir,
        Err(err) => {
            fail_remote_handoff(cred, id, &err);
            record_handoff_state("inbound", Some(id.into()), Some(host_id), Some(repo_name.into()), None, "failed", Some(err.clone()));
            if let Some(sid) = source_session_id {
                crate::remote_control::push_handoff_status_notice(sid, id, &format!("Handoff failed: {err}"), true);
            }
            return Err(err);
        }
    };

    let short_id = validate_short_id(id.strip_prefix("ho_").unwrap_or(id)).unwrap_or_else(|_| "session".into());
    let branch = match apply_git_patch_cleanly(&repo_dir, &short_id, git_patch, git_head_sha) {
        Ok(b) => b,
        Err(err) => {
            fail_remote_handoff(cred, id, &err);
            record_handoff_state("inbound", Some(id.into()), Some(host_id), Some(repo_name.into()), None, "failed", Some(err.clone()));
            if let Some(sid) = source_session_id {
                crate::remote_control::push_handoff_status_notice(sid, id, &format!("Handoff failed: {err}"), true);
            }
            return Err(err);
        }
    };

    let prompt_path = persist_handoff_prompt(&state.data_dir, id, &branch, context_summary, resume_prompt)
        .map_err(|e| {
            fail_remote_handoff(cred, id, &e);
            e
        })?;

    let norm_harness = normalize_handoff_harness(harness).unwrap_or("claude-code");
    let agent_id = spawn_agent_id_for_harness(norm_harness).unwrap_or("claude");
    let Some(agent) = host_catalog::spawn_agent(agent_id) else {
        let err = "unsupported_agent_for_spawn".to_string();
        fail_remote_handoff(cred, id, &err);
        return Err(err);
    };
    let Some(binary) = host_catalog::find_trusted_agent_binary(agent.binary, &home) else {
        let err = format!("agent_binary_unavailable: {}", agent.binary);
        fail_remote_handoff(cred, id, &err);
        record_handoff_state("inbound", Some(id.into()), Some(host_id), Some(repo_name.into()), Some(branch), "failed", Some(err.clone()));
        return Err(err);
    };

    let live = crate::live_control::discover_live_pty_sessions(&state.data_dir);
    if live.len() >= host_catalog::MAX_TOTAL_SESSIONS
        || live.iter().filter(|m| m.spawned_by.is_some()).count() >= host_catalog::MAX_REMOTE_SESSIONS
    {
        let err = "session_limit_reached".to_string();
        fail_remote_handoff(cred, id, &err);
        record_handoff_state("inbound", Some(id.into()), Some(host_id), Some(repo_name.into()), Some(branch), "failed", Some(err.clone()));
        return Err(err);
    }

    let canon_cwd = fs::canonicalize(&repo_dir).unwrap_or_else(|_| repo_dir.clone());
    let plan = host_catalog::SpawnPlan {
        agent,
        binary,
        cwd: canon_cwd.clone(),
        repo_id: Some(host_catalog::repo_id(&canon_cwd)),
    };
    let target_session_id = match crate::live_control::launch_remote_holder(&state.data_dir, &plan, &[0u8; 16]) {
        Ok(sid) => sid,
        Err(err) => {
            let msg = format!("pty_spawn_failed: {err}");
            fail_remote_handoff(cred, id, &msg);
            record_handoff_state("inbound", Some(id.into()), Some(host_id), Some(repo_name.into()), Some(branch), "failed", Some(msg.clone()));
            return Err(msg);
        }
    };

    let _ = host_catalog::touch_repo(&state.data_dir, &canon_cwd, now_ms());
    let steer_text = format!(
        "Handoff resumed on branch {branch}. Read {} for context summary and resume instructions.",
        prompt_path.display()
    );
    let rk = canonical_repo_key(&canon_cwd);
    crate::remote_control::enqueue_steer_note(
        state,
        Some(norm_harness),
        None,
        Some(&rk),
        None,
        &steer_text,
        false,
    );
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
    let cred = match state.credentials.load().ok().flatten() {
        Some(c) => c,
        None => return Ok(0),
    };
    let has_auth = cred.token_for_harness(None).is_some()
        || cred.companion_session.as_deref().is_some_and(|s| !s.is_empty());
    if !has_auth {
        return Ok(0);
    }

    let host_id = local_host_id();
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
    json!({
        "ok": true,
        "hostId": local_host_id(),
        "hostKind": host_catalog::host_kind(),
        "cloudConfigured": cloud_configured,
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
    match gateway_request(&cred, "GET", "/api/remote/hosts", None) {
        Ok(resp) if resp.status < 300 => {
            let hosts = resp
                .body
                .get("hosts")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let self_id = local_host_id();
            let targets: Vec<Value> = hosts
                .into_iter()
                .filter(|h| h.get("id").and_then(Value::as_str) != Some(self_id.as_str()))
                .collect();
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
    let harness = body
        .get("harness")
        .and_then(Value::as_str)
        .unwrap_or("claude-code");
    let source_session_id = body
        .get("sourceSessionId")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let repo_dir = body
        .get("repoDir")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from);
    let repo_name = body
        .get("repoName")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let context_summary = body
        .get("contextSummary")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);
    let resume_prompt = body
        .get("resumePrompt")
        .and_then(Value::as_str)
        .map(ToOwned::to_owned);

    let req = HandoffDispatchRequest {
        target_host_id: target_host_id.to_string(),
        source_session_id,
        harness: harness.to_string(),
        repo_dir,
        repo_name,
        context_summary,
        resume_prompt,
    };
    match dispatch_handoff(state, req) {
        Ok(payload) => (201, payload),
        Err(err) => {
            let status = if err.starts_with("invalid_") || err.starts_with("unsupported_") {
                400
            } else if err == "not_linked" {
                401
            } else {
                502
            };
            (status, json!({ "ok": false, "error": err }))
        }
    }
}

pub fn handoff_status_cli(state: &HubState) -> Result<(), String> {
    let out = status_json(state);
    println!("{}", serde_json::to_string_pretty(&out).unwrap_or_default());
    Ok(())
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

    fn init_git_repo(dir: &Path) {
        let run = |args: &[&str]| {
            let out = Command::new("git").arg("-C").arg(dir).args(args).output().unwrap();
            assert!(out.status.success(), "git {:?} failed: {}", args, String::from_utf8_lossy(&out.stderr));
        };
        run(&["init", "-b", "main"]);
        run(&["config", "user.email", "test@example.com"]);
        run(&["config", "user.name", "Test"]);
        fs::write(dir.join("hello.txt"), "line1\n").unwrap();
        run(&["add", "hello.txt"]);
        run(&["commit", "-m", "init"]);
    }

    #[test]
    fn strips_git_url_credentials_and_rejects_private_hosts() {
        assert_eq!(
            strip_git_url_credentials("https://ghp_secret@github.com/Ani-HQ/engram.git").as_deref(),
            Some("https://github.com/Ani-HQ/engram.git")
        );
        assert_eq!(
            strip_git_url_credentials("https://user:pass@github.com/Ani-HQ/engram.git?token=xyz").as_deref(),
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
    fn snapshot_repo_redacts_secrets_and_strips_origin_creds() {
        let dir = temp_dir("snap");
        init_git_repo(&dir);
        Command::new("git")
            .arg("-C")
            .arg(&dir)
            .args(["remote", "add", "origin", "https://user:secretpass@github.com/Ani-HQ/engram.git"])
            .output()
            .unwrap();
        let fake_key = format!("sk-ant-{}", "a1b2c3d4e5f6g7h8i9j0k1l2");
        fs::write(dir.join("hello.txt"), format!("line1\nkey={fake_key}\n")).unwrap();

        let snap = snapshot_repo(&dir).unwrap();
        assert_eq!(snap.repo_url.as_deref(), Some("https://github.com/Ani-HQ/engram.git"));
        assert_eq!(snap.repo_name, "Ani-HQ/engram");
        assert_eq!(snap.git_branch.as_deref(), Some("main"));
        assert!(snap.git_head_sha.as_deref().is_some_and(is_hex40));
        assert!(!snap.git_patch.contains(&fake_key));
        assert!(snap.git_patch.contains("REDACTED_API_KEY"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn apply_git_patch_refuses_dirty_tree_and_applies_cleanly_on_new_branch() {
        let src = temp_dir("src");
        let dst = temp_dir("dst");
        init_git_repo(&src);
        init_git_repo(&dst);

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

        // Dirty destination must be rejected without clobbering.
        fs::write(dst.join("hello.txt"), "dirty local edit\n").unwrap();
        let err = apply_git_patch_cleanly(&dst, "abc123", &patch, None).unwrap_err();
        assert!(err.contains("dirty_working_tree"), "unexpected err: {err}");
        assert_eq!(fs::read_to_string(dst.join("hello.txt")).unwrap(), "dirty local edit\n");

        // Clean destination applies patch cleanly on edith/handoff-abc123.
        Command::new("git")
            .arg("-C")
            .arg(&dst)
            .args(["checkout", "--", "hello.txt"])
            .output()
            .unwrap();
        let branch = apply_git_patch_cleanly(&dst, "abc123", &patch, None).unwrap();
        assert_eq!(branch, "edith/handoff-abc123");
        assert_eq!(fs::read_to_string(dst.join("hello.txt")).unwrap(), "line1\nline2\n");
        let current = String::from_utf8(
            Command::new("git")
                .arg("-C")
                .arg(&dst)
                .args(["rev-parse", "--abbrev-ref", "HEAD"])
                .output()
                .unwrap()
                .stdout,
        )
        .unwrap();
        assert_eq!(current.trim(), "edith/handoff-abc123");

        let _ = fs::remove_dir_all(&src);
        let _ = fs::remove_dir_all(&dst);
    }
}

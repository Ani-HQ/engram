use crate::admin::encode_uri_component;
use crate::catalog::find_binary;
use crate::cloud::{console_request, post_public_json, runtime_request};
use crate::handoff::{
    attach_terminal_to_session, canonical_repo_key, normalize_runtime_id,
    record_active_session_from_hook, runtime_display_label, update_active_session_state,
};
use crate::hub::{parse_terminal_focus, HubState, TerminalFocusContext};
use crate::keychain::{RootCredential, RuntimeApprovalCredential};
use crate::store::now_ms;
pub(crate) use engram_core::redact::redact_secrets;
use engram_core::{
    git_verify::{inspect_git_fast, GitSnapshot},
    redact::repo_page_slug,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, LazyLock, Mutex};
use std::thread;
use std::time::Duration;

static CLAUDE_STEER_INFLIGHT: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));
/// Fallback queue for `claude --resume` steers that fail or time out after spawning,
/// drained alongside `HubState::pending_steers` so acknowledged notes are never lost.
static FAILED_CLAUDE_STEERS: LazyLock<Mutex<Vec<QueuedSteer>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));

const MAX_STEER_FAILURES: usize = 64;
const STEER_FAILURE_TTL_MS: i64 = 120_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SteerFailureNotice {
    pub session_id: String,
    pub repo_key: Option<String>,
    pub command_id_hex: String,
    pub message: String,
}

struct PendingSteerFailure {
    notice: SteerFailureNotice,
    created_at_ms: i64,
}

static STEER_FAILURES: LazyLock<Mutex<VecDeque<PendingSteerFailure>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

#[cfg(test)]
pub(crate) static TEST_STEER_FAILURE_LOCK: LazyLock<Mutex<()>> =
    LazyLock::new(|| Mutex::new(()));

pub(crate) fn push_desktop_steer_failure(
    session_id: String,
    repo_key: Option<String>,
    command_id_hex: String,
    message: &'static str,
) {
    push_steer_failure(session_id, repo_key, command_id_hex, message);
}

fn push_steer_failure(
    session_id: String,
    repo_key: Option<String>,
    command_id_hex: String,
    message: &'static str,
) {
    if let Ok(mut g) = STEER_FAILURES.lock() {
        let now = now_ms();
        g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
        while g.len() >= MAX_STEER_FAILURES {
            g.pop_front();
        }
        g.push_back(PendingSteerFailure {
            notice: SteerFailureNotice {
                session_id,
                repo_key,
                command_id_hex,
                message: message.to_string(),
            },
            created_at_ms: now,
        });
    }
}

/// Non-destructive TTL-filtered snapshot so every attached `RichMobile` viewer
/// receives the failure notice once (deduplicated per-peer by `command_id_hex`)
/// instead of the first poller stealing it from the originating device.
pub(crate) fn peek_steer_failures_matching(
    session_ids: &HashSet<String>,
) -> Vec<SteerFailureNotice> {
    let Ok(mut g) = STEER_FAILURES.lock() else {
        return Vec::new();
    };
    let now = now_ms();
    g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
    if session_ids.is_empty() {
        return Vec::new();
    }
    g.iter()
        .filter(|item| session_ids.contains(&item.notice.session_id))
        .map(|item| item.notice.clone())
        .collect()
}

#[allow(dead_code)]
pub(crate) fn take_steer_failures() -> Vec<SteerFailureNotice> {
    let Ok(mut g) = STEER_FAILURES.lock() else {
        return Vec::new();
    };
    let now = now_ms();
    g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
    g.drain(..).map(|item| item.notice).collect()
}

pub(crate) fn take_steer_failures_matching(
    session_ids: &HashSet<String>,
) -> Vec<SteerFailureNotice> {
    let Ok(mut g) = STEER_FAILURES.lock() else {
        return Vec::new();
    };
    let now = now_ms();
    g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
    if session_ids.is_empty() {
        return Vec::new();
    }
    let mut matched = Vec::new();
    let mut remaining = VecDeque::with_capacity(g.len());
    while let Some(item) = g.pop_front() {
        if session_ids.contains(&item.notice.session_id) {
            matched.push(item.notice);
        } else {
            remaining.push_back(item);
        }
    }
    *g = remaining;
    matched
}

#[cfg(test)]
pub(crate) fn push_steer_failure_for_test(
    session_id: String,
    command_id_hex: String,
    message: &'static str,
) {
    push_steer_failure(session_id, None, command_id_hex, message);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct HandoffStatusNotice {
    pub session_id: String,
    pub notice_id: String,
    pub message: String,
    pub is_error: bool,
}

struct PendingHandoffNotice {
    notice: HandoffStatusNotice,
    created_at_ms: i64,
}

static HANDOFF_NOTICES: LazyLock<Mutex<VecDeque<PendingHandoffNotice>>> =
    LazyLock::new(|| Mutex::new(VecDeque::new()));

pub(crate) fn push_handoff_status_notice(
    session_id: &str,
    notice_id: &str,
    message: &str,
    is_error: bool,
) {
    if let Ok(mut g) = HANDOFF_NOTICES.lock() {
        let now = now_ms();
        g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
        while g.len() >= MAX_STEER_FAILURES {
            g.pop_front();
        }
        g.push_back(PendingHandoffNotice {
            notice: HandoffStatusNotice {
                session_id: session_id.to_string(),
                notice_id: notice_id.to_string(),
                message: redact_secrets(message),
                is_error,
            },
            created_at_ms: now,
        });
    }
}

/// Non-destructive TTL-filtered snapshot delivered ONLY to `RichMobile` viewers.
pub(crate) fn peek_handoff_notices_matching(
    session_ids: &HashSet<String>,
) -> Vec<HandoffStatusNotice> {
    let Ok(mut g) = HANDOFF_NOTICES.lock() else {
        return Vec::new();
    };
    let now = now_ms();
    g.retain(|item| now.saturating_sub(item.created_at_ms) <= STEER_FAILURE_TTL_MS);
    if session_ids.is_empty() {
        return Vec::new();
    }
    g.iter()
        .filter(|item| session_ids.contains(&item.notice.session_id))
        .map(|item| item.notice.clone())
        .collect()
}

fn push_failed_claude_steer(entry: QueuedSteer) {
    if let Ok(mut g) = FAILED_CLAUDE_STEERS.lock() {
        let now = now_ms();
        g.retain(|s| s.expires_at_ms > now);
        g.push(entry);
    }
}

fn drain_failed_claude_steers_into(state: &HubState) {
    let drained: Vec<QueuedSteer> = FAILED_CLAUDE_STEERS
        .lock()
        .map(|mut g| std::mem::take(&mut *g))
        .unwrap_or_default();
    if drained.is_empty() {
        return;
    }
    if let Ok(mut guard) = state.pending_steers.lock() {
        let now = now_ms();
        guard.retain(|s| s.expires_at_ms > now);
        for item in drained {
            if item.expires_at_ms > now {
                guard.push(item);
            }
        }
    }
}

struct ClaudeSteerGuard(String);
impl Drop for ClaudeSteerGuard {
    fn drop(&mut self) {
        if let Ok(mut g) = CLAUDE_STEER_INFLIGHT.lock() {
            g.remove(&self.0);
        }
    }
}

fn try_reserve_idle_steer(runtime: &str, sid: &str) -> Option<ClaudeSteerGuard> {
    let key = format!("{runtime}:{sid}");
    let mut g = CLAUDE_STEER_INFLIGHT.lock().ok()?;
    if g.insert(key.clone()) {
        Some(ClaudeSteerGuard(key))
    } else {
        None
    }
}

#[cfg(test)]
fn try_reserve_claude_steer(sid: &str) -> Option<ClaudeSteerGuard> {
    try_reserve_idle_steer("claude-code", sid)
}

/// Active-session predicate matching `live_control.rs::active`.
fn is_active_steer_session(
    last_seen_ms: i64,
    last_event: &str,
    dismissed_at_ms: Option<i64>,
    now: i64,
) -> bool {
    now.saturating_sub(last_seen_ms) <= 10 * 60_000
        && last_event != "SessionEnd"
        && !dismissed_at_ms.is_some_and(|t| last_seen_ms <= t)
}

/// Select a Claude Code idle-steer target only when uniquely identified.
/// Always enforces `repo_key` and `project` (verified Git slug) constraints even
/// when an explicit `session_id` is supplied, so mismatched selectors never cross repos.
fn select_claude_steer_target<'a, T>(
    candidates: impl IntoIterator<Item = (T, Option<&'a str>, &'a str, Option<&'a str>)>,
    want_sid: Option<&str>,
    want_rk: Option<&str>,
    want_project: Option<&str>,
) -> Option<T> {
    if want_sid.is_none() && want_rk.is_none() && want_project.is_none() {
        return None;
    }
    let matches: Vec<T> = candidates
        .into_iter()
        .filter(|(_, sid, rk, proj)| {
            if let Some(ws) = want_sid {
                if *sid != Some(ws) {
                    return false;
                }
            }
            want_rk.map(|r| *rk == r).unwrap_or(true)
                && want_project
                    .map(|p| proj.is_some_and(|sp| !sp.is_empty() && sp.eq_ignore_ascii_case(p)))
                    .unwrap_or(true)
        })
        .map(|(item, _, _, _)| item)
        .collect();
    if matches.len() == 1 {
        matches.into_iter().next()
    } else {
        None
    }
}

const PERMISSION_WAIT_MS: i64 = 85_000;
const PENDING_ALERTS_FILE: &str = "pending-alerts.json";
const MAX_PERSISTED_ALERTS: usize = 32;
const QUESTION_TTL_MS: i64 = 8 * 60 * 60 * 1000;
const LOCAL_POLL_INTERVAL_MS: u64 = 80;
const CLOUD_POLL_INTERVAL_MS: i64 = 900;
const COMMAND_PROBE_INTERVAL_MS: i64 = 400;
const CODEX_GUARDIAN_GRACE_MS: i64 = 6_000;
const CODEX_GUARDIAN_POST_REVIEW_WAIT_MS: i64 = 800;
const STEER_TTL_MS: i64 = 30 * 60 * 1000;
const TICKET_RETENTION_MS: i64 = 8 * 60 * 60 * 1000;
const CLAUDE_STEER_TIMEOUT: Duration = Duration::from_secs(60);
const STEER_AUDIT_ROTATE_BYTES: u64 = 1024 * 1024;

fn default_ticket_kind() -> String {
    "permission".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeOption {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub decision: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tone: Option<String>,
    #[serde(default)]
    pub interactive: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalPermissionTicket {
    pub local_id: String,
    pub native_request_id: String,
    #[serde(default = "default_ticket_kind")]
    pub kind: String,
    pub runtime: String,
    pub agent_label: String,
    pub event: String,
    pub session_id: String,
    pub cwd: Option<String>,
    pub repo_key: Option<String>,
    pub project: Option<String>,
    pub title: String,
    pub summary: String,
    pub tool_name: String,
    pub command: Option<String>,
    pub operation: Value,
    pub operation_digest: String,
    pub cloud_request_id: Option<String>,
    pub cloud_decision_id: Option<String>,
    pub cloud_runtime_product: Option<String>,
    pub status: String,
    pub decision: Option<String>,
    pub steering_note: Option<String>,
    pub remember_rule: bool,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub decided_at_ms: Option<i64>,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub terminal: Option<TerminalFocusContext>,
    #[serde(default)]
    pub native_options: Vec<NativeOption>,
    #[serde(skip)]
    pub permission_suggestions: Vec<Value>,
    #[serde(skip)]
    pub raw_tool_input: Option<Value>,
    #[serde(skip)]
    pub interactive_question_key: Option<String>,
    #[serde(skip)]
    pub selected_option_id: Option<String>,
    #[serde(skip)]
    pub custom_answer_text: Option<String>,
    #[serde(default)]
    pub interactive_answer: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pty_session_id: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct QuestionAlertContext {
    pub reason: Option<String>,
    pub branch: Option<String>,
    pub recent_tools: Vec<String>,
    pub terminal: Option<TerminalFocusContext>,
    pub command: Option<String>,
    pub pty_session_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedSteer {
    pub id: String,
    pub runtime: Option<String>,
    pub session_id: Option<String>,
    pub repo_key: Option<String>,
    pub project: Option<String>,
    pub note: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_id_hex: Option<String>,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
}

fn random_hex_id(prefix: &str) -> String {
    let mut bytes = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut bytes);
    let mut hex = String::with_capacity(24);
    for b in bytes {
        hex.push_str(&format!("{b:02x}"));
    }
    format!("{prefix}_{hex}")
}

/// Formats a Unix timestamp in milliseconds as an ISO-8601 UTC string (`YYYY-MM-DDTHH:MM:SS.mmmZ`).
pub fn format_utc_iso_ms(epoch_ms: i64) -> String {
    let clamped = epoch_ms.max(0);
    let total_secs = clamped / 1000;
    let millis = clamped % 1000;
    let days = total_secs.div_euclid(86_400);
    let rem_secs = total_secs.rem_euclid(86_400);
    let hour = rem_secs / 3600;
    let minute = (rem_secs % 3600) / 60;
    let second = rem_secs % 60;

    // Howard Hinnant civil_from_days algorithm (proleptic Gregorian calendar).
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let mut y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    if m <= 2 {
        y += 1;
    }
    format!("{y:04}-{m:02}-{d:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

pub fn approval_mode_for_harness(harness: &str) -> Option<(&'static str, &'static str)> {
    match harness.trim().to_ascii_lowercase().as_str() {
        "claude-code" | "claude" => Some(("claude-code", "permission-hook")),
        "codex" => Some(("codex", "codex-permission-hook")),
        "cursor" => Some(("cursor", "cursor-before-shell")),
        "gemini-cli" | "gemini" => Some(("gemini-cli", "gemini-before-tool")),
        "devin" => Some(("devin", "devin-pre-tool")),
        "antigravity" | "agy" => Some(("antigravity", "antigravity-hook")),
        _ => None,
    }
}

pub fn remote_approvals_enabled(state: &HubState) -> bool {
    state
        .store
        .get_preference("remote_approvals_enabled")
        .map(|v| v != "false")
        .unwrap_or(true)
}

/// Canonical JSON serialization matching JavaScript `Object.keys(v).sort()` (UTF-16 code unit order)
/// and `JSON.stringify` for `gateway/src/execution-attention-model.ts` `canonicalOperation`.
pub fn canonical_operation_json(val: &Value) -> String {
    match val {
        Value::Array(arr) => {
            let inner: Vec<String> = arr.iter().map(canonical_operation_json).collect();
            format!("[{}]", inner.join(","))
        }
        Value::Object(map) => {
            let mut entries: Vec<(&String, &Value)> = map.iter().collect();
            entries.sort_by(|(a, _), (b, _)| {
                let au: Vec<u16> = a.encode_utf16().collect();
                let bu: Vec<u16> = b.encode_utf16().collect();
                au.cmp(&bu)
            });
            let inner: Vec<String> = entries
                .into_iter()
                .map(|(k, v)| {
                    let key_json = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".into());
                    format!("{key_json}:{}", canonical_operation_json(v))
                })
                .collect();
            format!("{{{}}}", inner.join(","))
        }
        _ => serde_json::to_string(val).unwrap_or_else(|_| "null".into()),
    }
}

pub fn compute_operation_digest(operation: &Value) -> String {
    let canon = canonical_operation_json(operation);
    let mut hasher = Sha256::new();
    hasher.update(canon.as_bytes());
    let out = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for b in out {
        hex.push_str(&format!("{b:02x}"));
    }
    hex
}

fn has_control_chars(s: &str) -> bool {
    s.chars().any(|c| {
        let code = c as u32;
        (code <= 0x08) || code == 0x0B || code == 0x0C || (0x0E..=0x1F).contains(&code) || code == 0x7F
    })
}

fn value_has_control_chars(v: &Value, depth: usize) -> bool {
    if depth > 12 {
        return true;
    }
    match v {
        Value::String(s) => has_control_chars(s),
        Value::Array(arr) => arr.len() > 500 || arr.iter().any(|e| value_has_control_chars(e, depth + 1)),
        Value::Object(map) => {
            map.len() > 100 || map.values().any(|e| value_has_control_chars(e, depth + 1))
        }
        _ => false,
    }
}

pub fn scope_contains_secrets(canonical: &str) -> bool {
    if canonical.len() > 20_000 || redact_secrets(canonical) != canonical {
        return true;
    }
    let lower = canonical.to_ascii_lowercase();
    for secret_key in [
        "\"password\":",
        "\"passwd\":",
        "\"secret\":",
        "\"token\":",
        "\"authorization\":",
        "\"cookie\":",
        "\"api_key\":",
        "\"apikey\":",
        "\"api-key\":",
        "\"credential\":",
        "\"session_token\":",
        "\"access_token\":",
    ] {
        if lower.contains(secret_key) {
            return true;
        }
    }
    for flag in [
        "--password ",
        "--password=",
        "--passwd ",
        "--passwd=",
        "--token ",
        "--token=",
        "--secret ",
        "--secret=",
        "--api-key ",
        "--api-key=",
        "--api_key ",
        "--api_key=",
        "password=",
        "passwd=",
        "token=",
        "secret=",
        "api_key=",
    ] {
        if lower.contains(flag) {
            return true;
        }
    }
    false
}

/// For `beforeShellExecution` (Cursor), `BeforeTool` (Gemini CLI), and `PreToolUse` (Devin),
/// benign everyday commands pass through in `< 1ms` without interrupting flow; high-impact
/// destructive, deployment, publishing, or force-push operations pause for Remote Control review.
pub fn is_high_impact_pretool(tool_name: &str, command: Option<&str>) -> bool {
    let Some(cmd) = command.map(str::trim).filter(|s| !s.is_empty()) else {
        let lower_tool = tool_name.trim().to_ascii_lowercase();
        return matches!(
            lower_tool.as_str(),
            "delete_file" | "remove_file" | "drop_database"
        );
    };
    let lower = cmd.to_ascii_lowercase();
    let high_impact_patterns = [
        "rm -rf",
        "rm -fr",
        "rm -r /",
        "sudo ",
        "git push",
        "git reset --hard",
        "git clean -f",
        "git branch -d ",
        "npm publish",
        "pnpm publish",
        "yarn publish",
        "bun publish",
        "cargo publish",
        "gh release delete",
        "gh repo delete",
        "kubectl delete",
        "kubectl apply",
        "terraform apply",
        "terraform destroy",
        "fly deploy",
        "vercel --prod",
        "drop table",
        "truncate table",
        "drop database",
        "chmod 777",
        "pkill ",
        "kill -9",
        "launchctl ",
    ];
    high_impact_patterns.iter().any(|pat| lower.contains(pat))
}

pub fn ensure_runtime_approval_paired(
    cred: &mut RootCredential,
    session: &str,
    workspace_id: Option<i64>,
    harness: &str,
    device: &str,
    state: &HubState,
    force_repair: bool,
) -> Option<RuntimeApprovalCredential> {
    let (product, mode) = approval_mode_for_harness(harness)?;
    if !force_repair {
        if let Some(existing) = cred.runtime_approvals.get(product).cloned() {
            return Some(existing);
        }
    }

    let pair_req = json!({
        "product": product,
        "mode": mode,
        "host": device,
        "profile": "Menu Bar",
    });
    let Ok(created) = console_request(
        &cred.host,
        session,
        workspace_id,
        "POST",
        "/api/attention/runtimes",
        Some(&pair_req),
    ) else {
        return None;
    };
    if created.status != 200 && created.status != 201 {
        return None;
    }
    let Some(pairing_code) = created.body.get("pairingCode").and_then(Value::as_str) else {
        return None;
    };
    let Ok(exchanged) = post_public_json(
        &cred.host,
        "/api/execution-runtime/pair",
        &json!({ "pairingCode": pairing_code }),
    ) else {
        return None;
    };
    if exchanged.status != 200 && exchanged.status != 201 {
        return None;
    }
    let runtime_id = exchanged
        .body
        .get("runtimeId")
        .and_then(Value::as_str)?
        .to_string();
    let secret = exchanged
        .body
        .get("secret")
        .and_then(Value::as_str)?
        .to_string();

    // Immediately verify capability so the runtime shows Online in Web Attention.
    let _ = runtime_request(
        &cred.host,
        &secret,
        "POST",
        "/api/execution-runtime/heartbeat",
        Some(&json!({
            "protocolVersion": 1,
            "capable": true,
            "version": env!("CARGO_PKG_VERSION"),
            "mode": mode,
        })),
        2_500,
    );

    let entry = RuntimeApprovalCredential {
        runtime_id,
        secret,
        product: product.to_string(),
        mode: mode.to_string(),
        host_name: device.to_string(),
        profile: "Menu Bar".to_string(),
    };
    cred.runtime_approvals.insert(product.to_string(), entry.clone());
    cred.updated_at_ms = now_ms() as u64;
    let _ = state.credentials.save(cred);
    Some(entry)
}

pub fn revoke_runtime_approval_if_paired(cred: &mut RootCredential, harness: &str, state: &HubState) {
    let Some((product, _)) = approval_mode_for_harness(harness) else {
        return;
    };
    let Some(removed) = cred.runtime_approvals.remove(product) else {
        return;
    };
    if let Some(ref session) = cred.companion_session {
        let enc = encode_uri_component(&removed.runtime_id);
        let _ = console_request(
            &cred.host,
            session,
            cred.workspace_id,
            "POST",
            &format!("/api/attention/runtimes/{enc}/revoke"),
            Some(&json!({})),
        );
    }
    cred.updated_at_ms = now_ms() as u64;
    let _ = state.credentials.save(cred);
}

/// Periodic background pulse: keeps paired runtimes marked `Online` (`< 120s` freshness)
/// and claims any remote mid-flight steering notes queued from Web / Mobile Console.
pub fn heartbeat_and_claim_remote_steers(state: &HubState, full_heartbeat: bool) {
    if !remote_approvals_enabled(state) {
        return;
    }
    let Ok(Some(cred)) = state.credentials.load() else {
        return;
    };
    if cred.runtime_approvals.is_empty() {
        return;
    }
    let now = now_ms();
    let active_runtimes: Vec<String> = if full_heartbeat {
        Vec::new()
    } else {
        state
            .active_sessions
            .lock()
            .ok()
            .map(|g| {
                g.values()
                    .filter(|s| now.saturating_sub(s.last_seen_ms) <= 90_000)
                    .map(|s| s.runtime.clone())
                    .collect()
            })
            .unwrap_or_default()
    };
    if !full_heartbeat && active_runtimes.is_empty() {
        return;
    }

    for (product, rt_cred) in &cred.runtime_approvals {
        if !full_heartbeat && !active_runtimes.iter().any(|r| r == product) {
            continue;
        }
        if full_heartbeat {
            let _ = runtime_request(
                &cred.host,
                &rt_cred.secret,
                "POST",
                "/api/execution-runtime/heartbeat",
                Some(&json!({
                    "protocolVersion": 1,
                    "capable": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "mode": rt_cred.mode,
                })),
                2_500,
            );
        }
        if let Ok(claimed) = runtime_request(
            &cred.host,
            &rt_cred.secret,
            "POST",
            "/api/execution-runtime/steers/claim",
            Some(&json!({})),
            2_500,
        ) {
            if claimed.status == 200 {
                if let Some(steers) = claimed.body.get("steers").and_then(Value::as_array) {
                    for s in steers {
                        let Some(note) = s.get("note").and_then(Value::as_str).filter(|n| !n.trim().is_empty()) else {
                            continue;
                        };
                        let sid = s.get("sessionId").and_then(Value::as_str).map(str::to_string);
                        let proj = s.get("project").and_then(Value::as_str).map(str::to_string);
                        let remember = s.get("rememberRule").and_then(Value::as_bool).unwrap_or(false);
                        enqueue_steer_note(
                            state,
                            Some(product.as_str()),
                            sid.as_deref(),
                            None,
                            proj.as_deref(),
                            note,
                            remember,
                        );
                    }
                }
            }
        }
    }
}

pub fn save_steering_rule_to_memory(
    state: &HubState,
    harness: Option<&str>,
    project: Option<&str>,
    note: &str,
) {
    let clean = redact_secrets(note.trim());
    if clean.is_empty() {
        return;
    }
    let req_id = random_hex_id("steer_rule");
    let proj_slug = project
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|p| repo_page_slug(Some(p)));
    let mut args = json!({
        "topic": "conventions",
        "text": format!("Operator steering rule: {clean}"),
    });
    if let Some(obj) = args.as_object_mut() {
        if let Some(ref ps) = proj_slug {
            obj.insert("project".into(), Value::String(ps.clone()));
        } else {
            obj.insert("sphere".into(), Value::String("work".into()));
        }
        if let Some(h) = harness.filter(|h| !h.is_empty() && *h != "generic") {
            obj.insert("harness".into(), Value::String(h.to_string()));
        }
    }
    let _ = state.store.enqueue_wal(&req_id, "remember", &args.to_string());
    if let Some(ref ps) = proj_slug {
        let _ = state
            .store
            .delete_cache_by_prefix_and_suffix("hook_ctx:", &format!(":{ps}"));
    }
}

/// Strictly validate a CLI session/thread identifier as `[A-Za-z0-9_-]{1,128}`
/// without a leading `-` so it cannot be interpreted as a CLI flag.
pub(crate) fn is_valid_session_id(sid: &str) -> bool {
    (1..=128).contains(&sid.len())
        && !sid.starts_with('-')
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Pure guard deciding whether an active idle-prompt `claude --resume <sid> -p <msg>`
/// steer may be dispatched instead of falling back to `pending_steers`.
pub(crate) fn should_dispatch_claude_idle_steer(
    runtime: Option<&str>,
    sid: Option<&str>,
    cwd: Option<&Path>,
    session_state: Option<&str>,
    has_pending_gate: bool,
    has_active_taint: bool,
) -> bool {
    if runtime != Some("claude-code") {
        return false;
    }
    let Some(sid) = sid else { return false };
    if !is_valid_session_id(sid) {
        return false;
    }
    let Some(cwd) = cwd else { return false };
    if !cwd.is_absolute() || !cwd.is_dir() {
        return false;
    }
    let is_idle = matches!(session_state, Some("idle" | "waiting"));
    is_idle && !has_pending_gate && !has_active_taint
}

/// Pure guard deciding whether an active idle-prompt `agy --conversation <sid> --print <msg>`
/// steer may be dispatched for an Antigravity CLI session.
pub(crate) fn should_dispatch_antigravity_idle_steer(
    runtime: Option<&str>,
    sid: Option<&str>,
    cwd: Option<&Path>,
    session_state: Option<&str>,
    has_pending_gate: bool,
    has_active_taint: bool,
    has_cli_brain: bool,
) -> bool {
    if runtime != Some("antigravity") || !has_cli_brain {
        return false;
    }
    let Some(sid) = sid else { return false };
    if !is_valid_session_id(sid) {
        return false;
    }
    let Some(cwd) = cwd else { return false };
    if !cwd.is_absolute() || !cwd.is_dir() {
        return false;
    }
    let is_idle = matches!(session_state, Some("idle" | "waiting"));
    is_idle && !has_pending_gate && !has_active_taint
}

/// Returns true only when `sid` belongs to Antigravity CLI (has a validated
/// non-symlink brain dir under `~/.gemini/antigravity-cli/brain/<sid>`) AND
/// an `agy` binary is installed locally.
pub(crate) fn can_idle_steer_antigravity(home: &Path, sid: &str) -> bool {
    crate::handoff::is_antigravity_cli_session(home, sid)
        && find_binary("agy", home).is_some_and(|p| p.is_file())
}

/// How an accepted steering note was dispatched.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SteerDispatchMode {
    DispatchedClaudeResume,
    DispatchedAgyResume,
    DispatchedCodexQueue,
    DispatchedT3Send,
    QueuedForNextHook,
}

/// Result returned from `enqueue_steer_note_detailed`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct SteerDispatchResult {
    pub id: String,
    pub mode: SteerDispatchMode,
}

fn transcript_is_likely_idle(
    path: Option<std::path::PathBuf>,
    session_state: &str,
    last_event: &str,
    now_ms: i64,
) -> bool {
    if matches!(session_state, "idle" | "waiting") {
        return true;
    }
    if last_event != "LiveProcess" || session_state != "working" {
        return false;
    }
    let Some(path) = path else {
        return true;
    };
    let Ok(modified) = std::fs::metadata(path).and_then(|m| m.modified()) else {
        return true;
    };
    let Some(mtime_ms) = modified
        .duration_since(std::time::UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
    else {
        return false;
    };
    now_ms.saturating_sub(mtime_ms) >= 5_000
}

/// Treat OS-discovered `LiveProcess` Claude Code sessions whose JSONL transcript
/// is missing or has not changed for at least 5 seconds as idle at prompt.
pub(crate) fn is_claude_session_likely_idle(
    home: &Path,
    cwd: &Path,
    sid: &str,
    session_state: &str,
    last_event: &str,
    now_ms: i64,
) -> bool {
    if matches!(session_state, "idle" | "waiting") {
        return true;
    }
    if last_event != "LiveProcess" || session_state != "working" {
        return false;
    }
    let cwd_str = cwd.to_string_lossy();
    let path = crate::transcript_watch::discover_claude_transcript(home, &cwd_str, sid);
    transcript_is_likely_idle(path, session_state, last_event, now_ms)
}

/// Treat OS-discovered `LiveProcess` Antigravity CLI sessions whose JSONL transcript
/// is missing or has not changed for at least 5 seconds as idle at prompt.
pub(crate) fn is_antigravity_cli_session_likely_idle(
    home: &Path,
    sid: &str,
    session_state: &str,
    last_event: &str,
    now_ms: i64,
) -> bool {
    if matches!(session_state, "idle" | "waiting") {
        return true;
    }
    if last_event != "LiveProcess" || session_state != "working" {
        return false;
    }
    let path = crate::transcript_watch::discover_antigravity_transcript(home, sid);
    transcript_is_likely_idle(path, session_state, last_event, now_ms)
}

/// Treat OS-discovered `LiveProcess` Codex sessions whose JSONL transcript
/// is missing or has not changed for at least 5 seconds as idle at prompt.
pub(crate) fn is_codex_session_likely_idle(
    home: &Path,
    sid: &str,
    session_state: &str,
    last_event: &str,
    now_ms: i64,
) -> bool {
    if matches!(session_state, "idle" | "waiting") {
        return true;
    }
    if last_event != "LiveProcess" || session_state != "working" {
        return false;
    }
    let path = crate::transcript_watch::discover_codex_transcript(home, sid);
    transcript_is_likely_idle(path, session_state, last_event, now_ms)
}

fn wait_child_with_timeout(
    child: &mut std::process::Child,
    timeout: Duration,
) -> &'static str {
    use std::time::Instant;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                break if status.success() { "ok" } else { "exit_error" };
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break "timeout";
                }
                thread::sleep(Duration::from_millis(100));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break "wait_error";
            }
        }
    }
}

/// Decides whether Codex steering should fall back from `codex queue --resume`
/// to `codex exec resume <sid> <msg>`. Never falls back on `"ok"` or `"timeout"`
/// (delivery unknown), avoiding duplicate delivery.
pub(crate) fn should_fallback_codex_exec_resume(queue_result: &str, likely_idle: bool) -> bool {
    matches!(queue_result, "exit_error" | "spawn_error" | "wait_error") && likely_idle
}

/// Metadata-only audit line appended to `remote-audit.jsonl` with `O_NOFOLLOW`
/// and owner-only `0600` permissions. Never logs prompt text, secrets, or paths.
fn audit_steer(data_dir: &Path, runtime: &str, session_id: &str, result: &str) {
    use std::fs::{self, OpenOptions};
    use std::io::Write;
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let path = data_dir.join(crate::host_catalog::AUDIT_FILE);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.len() > STEER_AUDIT_ROTATE_BYTES
    {
        let _ = fs::rename(&path, data_dir.join(format!("{}.1", crate::host_catalog::AUDIT_FILE)));
    }
    let line = json!({
        "ts": now_ms(),
        "action": "idle_steer",
        "runtime": runtime,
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
        && file
            .metadata()
            .is_ok_and(|m| m.is_file() && m.uid() == edith_pty::current_euid())
    {
        let _ = writeln!(file, "{line}");
    }
}

pub fn enqueue_steer_note(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    remember_rule: bool,
) -> Option<String> {
    enqueue_steer_note_with_taint(
        state,
        runtime,
        session_id,
        repo_key,
        project,
        note,
        remember_rule,
        false,
    )
}

pub(crate) fn enqueue_steer_note_with_taint(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    remember_rule: bool,
    has_active_taint: bool,
) -> Option<String> {
    enqueue_steer_note_detailed(
        state,
        runtime,
        session_id,
        repo_key,
        project,
        note,
        remember_rule,
        has_active_taint,
        None,
    )
    .map(|r| r.id)
}

/// Removes a queued steering note matching `command_id_hex` (or same runtime + session
/// when no command ID was attached) so it cannot double-deliver or fire after cancellation.
pub(crate) fn cancel_queued_steer(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    command_id_hex: &str,
) -> Option<String> {
    drain_failed_claude_steers_into(state);
    let norm_rt = runtime
        .map(normalize_runtime_id)
        .filter(|r| !r.is_empty() && r != "generic");
    let want_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
    let mut guard = state.pending_steers.lock().ok()?;
    if let Some(pos) = guard
        .iter()
        .position(|s| s.command_id_hex.as_deref() == Some(command_id_hex))
    {
        return Some(guard.remove(pos).note);
    }
    if let Some(sid) = want_sid {
        if let Some(pos) = guard.iter().rposition(|s| {
            s.command_id_hex.is_none()
                && s.session_id.as_deref() == Some(sid)
                && (norm_rt.is_none() || s.runtime.as_deref() == norm_rt.as_deref())
        }) {
            return Some(guard.remove(pos).note);
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn force_deliver_queued_steer(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    has_active_taint: bool,
    command_id_hex: Option<&str>,
) -> Option<SteerDispatchResult> {
    enqueue_steer_note_inner(
        state,
        runtime,
        session_id,
        repo_key,
        project,
        note,
        false,
        has_active_taint,
        command_id_hex,
        true,
    )
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn enqueue_steer_note_detailed(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    remember_rule: bool,
    has_active_taint: bool,
    command_id_hex: Option<&str>,
) -> Option<SteerDispatchResult> {
    enqueue_steer_note_inner(
        state,
        runtime,
        session_id,
        repo_key,
        project,
        note,
        remember_rule,
        has_active_taint,
        command_id_hex,
        false,
    )
}

fn dispatch_t3_steer(
    state: &HubState,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    command_id_hex: Option<&str>,
) -> Option<()> {
    use std::process::Stdio;
    let now = now_ms();
    let sid = session_id.filter(|s| is_valid_session_id(s))?;
    let repo = {
        let sessions = state.active_sessions.lock().ok()?;
        let candidates = sessions.values().filter(|s| {
            s.runtime == "t3-code"
                && s.session_state != "blocked"
                && is_active_steer_session(s.last_seen_ms, &s.last_event, s.dismissed_at_ms, now)
        });
        select_claude_steer_target(
            candidates.map(|s| {
                let slug = Path::new(&s.repo_key).file_name().and_then(|n| n.to_str());
                (
                    &s.repo_key,
                    s.session_id.as_deref(),
                    s.repo_key.as_str(),
                    slug,
                )
            }),
            Some(sid),
            repo_key.filter(|r| !r.is_empty()),
            project.filter(|p| !p.is_empty()),
        )?
        .clone()
    };
    let listed_binary = crate::handoff::t3_thread_binary(state, sid, &repo)?;
    let home = crate::host_catalog::home_dir()?;
    let binary = crate::catalog::t3_binary(&home)?;
    let cwd = crate::host_catalog::check_dir(Path::new(&repo), &home, &state.data_dir)?;
    if binary != listed_binary || cwd != Path::new(&repo) || note.contains('\0') {
        return None;
    }
    let guard = try_reserve_idle_steer("t3-code", sid)?;
    if state
        .pending_permissions
        .lock()
        .ok()?
        .values()
        .any(|ticket| {
            ticket.status == "pending"
                && ticket.expires_at_ms > now
                && normalize_runtime_id(&ticket.runtime) == "t3-code"
                && (ticket.session_id == sid
                    || (matches!(ticket.session_id.as_str(), "" | "local-session")
                        && ticket.repo_key.as_deref() == Some(&repo)))
        })
    {
        return None;
    }

    let mut cmd = Command::new(binary);
    cmd.args(["thread", "send", sid])
        .arg(format!("[Operator steering via Engram]: {note}"))
        .current_dir(cwd)
        .env("T3CODE_HOME", home.join(".t3"))
        .env("EDITH_NO_WRAP", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let sid = sid.to_owned();
    let data_dir = state.data_dir.clone();
    let command_id = command_id_hex.map(str::to_owned);
    thread::Builder::new()
        .spawn(move || {
            let _guard = guard;
            let result = match cmd.spawn() {
                Ok(mut child) => wait_child_with_timeout(&mut child, Duration::from_secs(10)),
                Err(_) => "spawn_error",
            };
            audit_steer(&data_dir, "t3-code", &sid, result);
            // Never retry an uncertain send via the generic MCP queue.
            if result != "ok"
                && let Some(id) = command_id
            {
                let message = if result == "timeout" {
                    "T3 Code timed out. Check the thread before resending."
                } else {
                    "T3 Code could not deliver the message. Check the thread."
                };
                push_steer_failure(sid, Some(repo), id, message);
            }
        })
        .ok()?;
    Some(())
}

#[allow(clippy::too_many_arguments)]
fn enqueue_steer_note_inner(
    state: &HubState,
    runtime: Option<&str>,
    session_id: Option<&str>,
    repo_key: Option<&str>,
    project: Option<&str>,
    note: &str,
    remember_rule: bool,
    has_active_taint: bool,
    command_id_hex: Option<&str>,
    force_immediate: bool,
) -> Option<SteerDispatchResult> {
    let clean = redact_secrets(note.trim());
    if clean.is_empty() {
        return None;
    }
    let clipped: String = clean.chars().take(1000).collect();
    let norm_rt = runtime
        .map(normalize_runtime_id)
        .filter(|r| !r.is_empty() && r != "generic");

    if norm_rt.as_deref() == Some("t3-code") {
        if has_active_taint {
            return None;
        }
        dispatch_t3_steer(state, session_id, repo_key, project, &clipped, command_id_hex)?;
        if remember_rule {
            save_steering_rule_to_memory(state, norm_rt.as_deref(), project, &clipped);
        }
        return Some(SteerDispatchResult {
            id: random_hex_id("steer"),
            mode: SteerDispatchMode::DispatchedT3Send,
        });
    }

    if remember_rule {
        save_steering_rule_to_memory(state, norm_rt.as_deref(), project, &clipped);
    }

    let now = now_ms();
    let steer_id = random_hex_id("steer");

    // Safe active idle-prompt steering for Claude Code: only when the matching
    // active session is live (not stale/ended/dismissed), uniquely identified
    // by explicit sid or unique repo/project match, idle/waiting (or stale
    // OS-discovered LiveProcess), has a valid sid and existing absolute cwd,
    // no pending gate, no active taint, and no concurrent `claude --resume`
    // already in flight for that sid.
    if norm_rt.as_deref() == Some("claude-code") {
        let want_rk = repo_key.map(str::trim).filter(|s| !s.is_empty());
        let want_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let want_project = project.map(str::trim).filter(|s| !s.is_empty());
        let matched = state.active_sessions.lock().ok().and_then(|g| {
            let active_claude: Vec<_> = g
                .values()
                .filter(|s| {
                    normalize_runtime_id(&s.runtime) == "claude-code"
                        && is_active_steer_session(
                            s.last_seen_ms,
                            &s.last_event,
                            s.dismissed_at_ms,
                            now,
                        )
                })
                .collect();
            select_claude_steer_target(
                active_claude.iter().map(|s| {
                    let verified_slug = if !s.repo_key.is_empty() && s.repo_key.contains('/') {
                        Some(s.repo_key.rsplit('/').next().unwrap_or(s.repo_key.as_str()))
                    } else if !s.repo_key.is_empty() {
                        Some(s.repo_key.as_str())
                    } else {
                        None
                    };
                    (
                        (
                            s.session_id.clone(),
                            s.cwd.clone(),
                            s.session_state.clone(),
                            s.last_event.clone(),
                        ),
                        s.session_id.as_deref(),
                        s.repo_key.as_str(),
                        verified_slug,
                    )
                }),
                want_sid,
                want_rk,
                want_project,
            )
        });
        if let Some((target_sid, target_cwd, target_state, target_last_event)) = matched {
            let sid_ref = target_sid.as_deref().or(want_sid);
            let has_pending_gate = sid_ref
                .map(|sid_val| {
                    state
                        .pending_permissions
                        .lock()
                        .map(|g| {
                            g.values().any(|t| {
                                t.status == "pending"
                                    && t.expires_at_ms > now
                                    && t.session_id == sid_val
                                    && normalize_runtime_id(&t.runtime) == "claude-code"
                            })
                        })
                        .unwrap_or(true)
                })
                .unwrap_or(true);
            let cwd_path = Path::new(&target_cwd);
            let home = std::path::PathBuf::from(
                std::env::var("HOME").unwrap_or_else(|_| ".".into()),
            );
            let effective_state = if force_immediate
                || sid_ref.is_some_and(|s| {
                    is_claude_session_likely_idle(
                        &home,
                        cwd_path,
                        s,
                        target_state.as_str(),
                        target_last_event.as_str(),
                        now,
                    )
                })
            {
                "idle"
            } else {
                target_state.as_str()
            };
            if should_dispatch_claude_idle_steer(
                norm_rt.as_deref(),
                sid_ref,
                Some(cwd_path),
                Some(effective_state),
                has_pending_gate,
                has_active_taint,
            ) {
                let sid_owned = sid_ref.unwrap().to_string();
                if let (Some(guard), Some(claude_bin)) = (
                    try_reserve_idle_steer("claude-code", &sid_owned),
                    find_binary("claude", &home).filter(|p| p.is_file()),
                ) {
                    let cwd_owned = cwd_path.to_path_buf();
                    let msg = format!("[Operator steering via Engram]: {clipped}");
                    let data_dir = state.data_dir.clone();
                    let fallback_entry = QueuedSteer {
                        id: steer_id.clone(),
                        runtime: norm_rt.clone(),
                        session_id: Some(sid_owned.clone()),
                        repo_key: want_rk.map(str::to_string),
                        project: want_project.map(str::to_string),
                        note: clipped.clone(),
                        command_id_hex: command_id_hex.map(str::to_string),
                        created_at_ms: now,
                        expires_at_ms: now + STEER_TTL_MS,
                    };
                    use std::process::Stdio;
                    // Spawn synchronously so launch failures fall back to `pending_steers`
                    // instead of silently dropping the operator's note.
                    match Command::new(claude_bin)
                        .args(["--resume", &sid_owned, "-p", &msg])
                        .current_dir(&cwd_owned)
                        .env("EDITH_NO_WRAP", "1")
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                    {
                        Ok(mut child) => {
                            let sid_wait = sid_owned.clone();
                            let rk_wait = want_rk.map(str::to_string);
                            let cmd_hex_owned = command_id_hex.map(str::to_string);
                            thread::spawn(move || {
                                let _guard = guard;
                                let result = wait_child_with_timeout(&mut child, CLAUDE_STEER_TIMEOUT);
                                if result != "ok" {
                                    if let Some(cmd_hex) = cmd_hex_owned {
                                        let msg = if result == "timeout" {
                                            "Claude Code steering turn timed out — check session before resending"
                                        } else {
                                            "Claude Code steering turn failed — queued for next tool turn"
                                        };
                                        push_steer_failure(sid_wait.clone(), rk_wait.clone(), cmd_hex, msg);
                                    }
                                    if result != "timeout" {
                                        push_failed_claude_steer(fallback_entry);
                                    }
                                }
                                audit_steer(&data_dir, "claude-code", &sid_wait, result);
                            });
                            return Some(SteerDispatchResult {
                                id: steer_id,
                                mode: SteerDispatchMode::DispatchedClaudeResume,
                            });
                        }
                        Err(_) => {
                            drop(guard);
                            audit_steer(&data_dir, "claude-code", &sid_owned, "spawn_error");
                            // Fall through to queue in `pending_steers`.
                        }
                    }
                }
            }
        }
    }

    // Safe active idle-prompt steering for Antigravity CLI (`agy --conversation <sid> --print`).
    // Desktop-only Antigravity conversations (without a CLI brain directory) stay queued / read-only.
    if norm_rt.as_deref() == Some("antigravity") {
        let want_rk = repo_key.map(str::trim).filter(|s| !s.is_empty());
        let want_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let want_project = project.map(str::trim).filter(|s| !s.is_empty());
        let matched = state.active_sessions.lock().ok().and_then(|g| {
            let active_agy: Vec<_> = g
                .values()
                .filter(|s| {
                    normalize_runtime_id(&s.runtime) == "antigravity"
                        && is_active_steer_session(
                            s.last_seen_ms,
                            &s.last_event,
                            s.dismissed_at_ms,
                            now,
                        )
                })
                .collect();
            select_claude_steer_target(
                active_agy.iter().map(|s| {
                    let verified_slug = if !s.repo_key.is_empty() && s.repo_key.contains('/') {
                        Some(s.repo_key.rsplit('/').next().unwrap_or(s.repo_key.as_str()))
                    } else if !s.repo_key.is_empty() {
                        Some(s.repo_key.as_str())
                    } else {
                        None
                    };
                    (
                        (
                            s.session_id.clone(),
                            s.cwd.clone(),
                            s.session_state.clone(),
                            s.last_event.clone(),
                        ),
                        s.session_id.as_deref(),
                        s.repo_key.as_str(),
                        verified_slug,
                    )
                }),
                want_sid,
                want_rk,
                want_project,
            )
        });
        if let Some((target_sid, target_cwd, target_state, target_last_event)) = matched {
            let sid_ref = target_sid.as_deref().or(want_sid);
            let has_pending_gate = sid_ref
                .map(|sid_val| {
                    state
                        .pending_permissions
                        .lock()
                        .map(|g| {
                            g.values().any(|t| {
                                t.status == "pending"
                                    && t.expires_at_ms > now
                                    && t.session_id == sid_val
                                    && normalize_runtime_id(&t.runtime) == "antigravity"
                            })
                        })
                        .unwrap_or(true)
                })
                .unwrap_or(true);
            let cwd_path = Path::new(&target_cwd);
            let home = std::path::PathBuf::from(
                std::env::var("HOME").unwrap_or_else(|_| ".".into()),
            );
            let has_cli_brain =
                sid_ref.is_some_and(|s| crate::handoff::is_antigravity_cli_session(&home, s));
            let effective_state = if force_immediate
                || sid_ref.is_some_and(|s| {
                    is_antigravity_cli_session_likely_idle(
                        &home,
                        s,
                        target_state.as_str(),
                        target_last_event.as_str(),
                        now,
                    )
                })
            {
                "idle"
            } else {
                target_state.as_str()
            };
            if should_dispatch_antigravity_idle_steer(
                norm_rt.as_deref(),
                sid_ref,
                Some(cwd_path),
                Some(effective_state),
                has_pending_gate,
                has_active_taint,
                has_cli_brain,
            ) {
                let sid_owned = sid_ref.unwrap().to_string();
                if let (Some(guard), Some(agy_bin)) = (
                    try_reserve_idle_steer("antigravity", &sid_owned),
                    find_binary("agy", &home).filter(|p| p.is_file()),
                ) {
                    let cwd_owned = cwd_path.to_path_buf();
                    let msg = format!("[Operator steering via Engram]: {clipped}");
                    let data_dir = state.data_dir.clone();
                    let fallback_entry = QueuedSteer {
                        id: steer_id.clone(),
                        runtime: norm_rt.clone(),
                        session_id: Some(sid_owned.clone()),
                        repo_key: want_rk.map(str::to_string),
                        project: want_project.map(str::to_string),
                        note: clipped.clone(),
                        command_id_hex: command_id_hex.map(str::to_string),
                        created_at_ms: now,
                        expires_at_ms: now + STEER_TTL_MS,
                    };
                    use std::process::Stdio;
                    match Command::new(agy_bin)
                        .args([
                            "--conversation",
                            &sid_owned,
                            "--print",
                            &msg,
                            "--output-format",
                            "text",
                        ])
                        .current_dir(&cwd_owned)
                        .env("EDITH_NO_WRAP", "1")
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .spawn()
                    {
                        Ok(mut child) => {
                            let sid_wait = sid_owned.clone();
                            let rk_wait = want_rk.map(str::to_string);
                            let cmd_hex_owned = command_id_hex.map(str::to_string);
                            thread::spawn(move || {
                                let _guard = guard;
                                let result = wait_child_with_timeout(&mut child, CLAUDE_STEER_TIMEOUT);
                                if result != "ok" {
                                    if let Some(cmd_hex) = cmd_hex_owned {
                                        let notice_msg = if result == "timeout" {
                                            "Antigravity steering turn timed out — check session before resending"
                                        } else {
                                            "Antigravity steering turn failed — queued for next tool turn"
                                        };
                                        push_steer_failure(
                                            sid_wait.clone(),
                                            rk_wait.clone(),
                                            cmd_hex,
                                            notice_msg,
                                        );
                                    }
                                    if result != "timeout" {
                                        push_failed_claude_steer(fallback_entry);
                                    }
                                }
                                audit_steer(&data_dir, "antigravity", &sid_wait, result);
                            });
                            return Some(SteerDispatchResult {
                                id: steer_id,
                                mode: SteerDispatchMode::DispatchedAgyResume,
                            });
                        }
                        Err(_) => {
                            drop(guard);
                            audit_steer(&data_dir, "antigravity", &sid_owned, "spawn_error");
                        }
                    }
                }
            }
        }
    }

    // Hardened Codex CLI steering: try `codex queue --thread <sid> --resume` first,
    // and if that fails on an idle session, fall back to `codex exec resume <sid> <msg>`.
    // Returning immediately when spawned avoids double-delivering via `pending_steers`.
    if norm_rt.as_deref() == Some("codex") && !has_active_taint {
        let want_rk = repo_key.map(str::trim).filter(|s| !s.is_empty());
        let want_sid = session_id.map(str::trim).filter(|s| !s.is_empty());
        let want_project = project.map(str::trim).filter(|s| !s.is_empty());
        let matched = state.active_sessions.lock().ok().and_then(|g| {
            let active_codex: Vec<_> = g
                .values()
                .filter(|s| {
                    normalize_runtime_id(&s.runtime) == "codex"
                        && is_active_steer_session(
                            s.last_seen_ms,
                            &s.last_event,
                            s.dismissed_at_ms,
                            now,
                        )
                })
                .collect();
            select_claude_steer_target(
                active_codex.iter().map(|s| {
                    let verified_slug = if !s.repo_key.is_empty() && s.repo_key.contains('/') {
                        Some(s.repo_key.rsplit('/').next().unwrap_or(s.repo_key.as_str()))
                    } else if !s.repo_key.is_empty() {
                        Some(s.repo_key.as_str())
                    } else {
                        None
                    };
                    (
                        (
                            s.session_id.clone(),
                            s.cwd.clone(),
                            s.session_state.clone(),
                            s.last_event.clone(),
                        ),
                        s.session_id.as_deref(),
                        s.repo_key.as_str(),
                        verified_slug,
                    )
                }),
                want_sid,
                want_rk,
                want_project,
            )
        });
        if let Some((target_sid, target_cwd, target_state, target_last_event)) = matched {
            let sid_ref = target_sid.as_deref().or(want_sid);
            if let Some(sid_val) = sid_ref.filter(|s| is_valid_session_id(s)) {
                let has_pending_gate = state
                    .pending_permissions
                    .lock()
                    .map(|g| {
                        g.values().any(|t| {
                            t.status == "pending"
                                && t.expires_at_ms > now
                                && t.session_id == sid_val
                                && normalize_runtime_id(&t.runtime) == "codex"
                        })
                    })
                    .unwrap_or(true);
                let cwd_path = Path::new(&target_cwd);
                let home = std::path::PathBuf::from(
                    std::env::var("HOME").unwrap_or_else(|_| ".".into()),
                );
                if !has_pending_gate && cwd_path.is_absolute() && cwd_path.is_dir() {
                    if let (Some(guard), Some(codex_bin)) = (
                        try_reserve_idle_steer("codex", sid_val),
                        find_binary("codex", &home).filter(|p| p.is_file()),
                    ) {
                        let likely_idle = is_codex_session_likely_idle(
                            &home,
                            sid_val,
                            target_state.as_str(),
                            target_last_event.as_str(),
                            now,
                        );
                        let dispatch_mode = SteerDispatchMode::DispatchedCodexQueue;
                        let sid_owned = sid_val.to_string();
                        let rk_wait = want_rk.map(str::to_string);
                        let cwd_owned = cwd_path.to_path_buf();
                        let msg = format!("[Operator steering via Engram]: {clipped}");
                        let data_dir = state.data_dir.clone();
                        let cmd_hex_owned = command_id_hex.map(str::to_string);
                        let fallback_entry = QueuedSteer {
                            id: steer_id.clone(),
                            runtime: norm_rt.clone(),
                            session_id: Some(sid_owned.clone()),
                            repo_key: want_rk.map(str::to_string),
                            project: want_project.map(str::to_string),
                            note: clipped.clone(),
                            command_id_hex: command_id_hex.map(str::to_string),
                            created_at_ms: now,
                            expires_at_ms: now + STEER_TTL_MS,
                        };
                        thread::spawn(move || {
                            let _guard = guard;
                            use std::process::Stdio;
                            let queue_res = match Command::new(&codex_bin)
                                .args([
                                    "queue",
                                    "--thread",
                                    &sid_owned,
                                    "--resume",
                                    "--message",
                                    &msg,
                                    "-C",
                                ])
                                .arg(&cwd_owned)
                                .env("EDITH_NO_WRAP", "1")
                                .stdin(Stdio::null())
                                .stdout(Stdio::null())
                                .stderr(Stdio::null())
                                .spawn()
                            {
                                Ok(mut child) => {
                                    wait_child_with_timeout(&mut child, Duration::from_secs(20))
                                }
                                Err(_) => "spawn_error",
                            };
                            if queue_res == "ok" {
                                audit_steer(&data_dir, "codex", &sid_owned, "queue_ok");
                                return;
                            }
                            if should_fallback_codex_exec_resume(queue_res, likely_idle) {
                                let resume_res = match Command::new(&codex_bin)
                                    .args(["exec", "resume", &sid_owned, &msg])
                                    .current_dir(&cwd_owned)
                                    .env("EDITH_NO_WRAP", "1")
                                    .stdin(Stdio::null())
                                    .stdout(Stdio::null())
                                    .stderr(Stdio::null())
                                    .spawn()
                                {
                                    Ok(mut child) => {
                                        wait_child_with_timeout(&mut child, CLAUDE_STEER_TIMEOUT)
                                    }
                                    Err(_) => "spawn_error",
                                };
                                if resume_res == "ok" {
                                    audit_steer(&data_dir, "codex", &sid_owned, "exec_resume_ok");
                                    return;
                                }
                                if let Some(cmd_hex) = cmd_hex_owned {
                                    let notice_msg = if resume_res == "timeout" {
                                        "Codex steering turn timed out — check session before resending"
                                    } else {
                                        "Codex steering turn failed — queued for next tool turn"
                                    };
                                    push_steer_failure(
                                        sid_owned.clone(),
                                        rk_wait.clone(),
                                        cmd_hex,
                                        notice_msg,
                                    );
                                }
                                if resume_res != "timeout" {
                                    push_failed_claude_steer(fallback_entry);
                                }
                                audit_steer(&data_dir, "codex", &sid_owned, resume_res);
                                return;
                            }
                            if let Some(cmd_hex) = cmd_hex_owned {
                                let notice_msg = if queue_res == "timeout" {
                                    "Codex steering turn timed out — check session before resending"
                                } else {
                                    "Codex steering turn failed — queued for next tool turn"
                                };
                                push_steer_failure(
                                    sid_owned.clone(),
                                    rk_wait.clone(),
                                    cmd_hex,
                                    notice_msg,
                                );
                            }
                            if queue_res != "timeout" {
                                push_failed_claude_steer(fallback_entry);
                            }
                            audit_steer(&data_dir, "codex", &sid_owned, queue_res);
                        });
                        return Some(SteerDispatchResult {
                            id: steer_id,
                            mode: dispatch_mode,
                        });
                    }
                }
            }
        }
    }

    let entry = QueuedSteer {
        id: steer_id.clone(),
        runtime: norm_rt.clone(),
        session_id: session_id.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        repo_key: repo_key.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        project: project.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string),
        note: clipped.clone(),
        command_id_hex: command_id_hex.map(str::to_string),
        created_at_ms: now,
        expires_at_ms: now + STEER_TTL_MS,
    };

    if let Ok(mut guard) = state.pending_steers.lock() {
        guard.retain(|s| s.expires_at_ms > now);
        guard.push(entry);
    }

    Some(SteerDispatchResult {
        id: steer_id,
        mode: SteerDispatchMode::QueuedForNextHook,
    })
}

pub fn consume_pending_steer_for_hook(
    state: &HubState,
    norm_rt: &str,
    session_id: Option<&str>,
    cwd: Option<&str>,
    git: Option<&GitSnapshot>,
    event: &str,
) -> Option<String> {
    drain_failed_claude_steers_into(state);
    if matches!(event, "Stop" | "stop" | "SessionEnd" | "sessionEnd") {
        return None;
    }
    let now = now_ms();
    let repo_key = git
        .map(|g| canonical_repo_key(Path::new(&g.repo_root)))
        .or_else(|| cwd.map(|d| canonical_repo_key(Path::new(d))));
    let project = git
        .and_then(|g| g.repo.as_deref())
        .map(|r| repo_page_slug(Some(r)));

    let mut guard = state.pending_steers.lock().ok()?;
    guard.retain(|s| s.expires_at_ms > now);
    let idx = guard.iter().position(|s| {
        let rt_ok = s.runtime.as_deref().map(|r| r == norm_rt).unwrap_or(true);
        if !rt_ok {
            return false;
        }
        if let (Some(want_sid), Some(got_sid)) = (s.session_id.as_deref(), session_id) {
            return want_sid == got_sid;
        }
        if s.session_id.is_some() {
            return false;
        }
        if let (Some(want_rk), Some(got_rk)) = (s.repo_key.as_deref(), repo_key.as_deref()) {
            if want_rk == got_rk {
                return true;
            }
        }
        if let (Some(want_proj), Some(got_proj)) = (s.project.as_deref(), project.as_deref()) {
            if repo_page_slug(Some(want_proj)) == *got_proj {
                return true;
            }
        }
        s.session_id.is_none() && s.repo_key.is_none() && s.project.is_none()
    })?;
    let matched = guard.remove(idx);
    Some(format!(
        "[Operator steering instruction via Engram]: {}",
        matched.note
    ))
}

pub fn consume_pending_steer_for_mcp(
    state: &HubState,
    harness: &str,
    args: &Value,
) -> Option<String> {
    drain_failed_claude_steers_into(state);
    let now = now_ms();
    let norm_rt = normalize_runtime_id(harness);
    let arg_proj = args
        .get("project")
        .or_else(|| args.get("repo"))
        .and_then(Value::as_str)
        .map(|p| repo_page_slug(Some(p)));
    let mut guard = state.pending_steers.lock().ok()?;
    guard.retain(|s| s.expires_at_ms > now);
    let idx = guard.iter().position(|s| {
        let rt_ok = s.runtime.as_deref().map(|r| r == norm_rt).unwrap_or(true);
        if !rt_ok {
            return false;
        }
        // Session-pinned steers must only be delivered to the matching session hook.
        if s.session_id.is_some() {
            return false;
        }
        if let Some(want_rk) = s.repo_key.as_deref() {
            return arg_proj.as_deref() == Some(repo_page_slug(Some(want_rk)).as_str());
        }
        if let (Some(want_proj), Some(got_proj)) = (s.project.as_deref(), arg_proj.as_deref()) {
            return repo_page_slug(Some(want_proj)) == *got_proj;
        }
        s.project.is_none()
    })?;
    let matched = guard.remove(idx);
    Some(format!(
        "\n\n[Operator steering instruction via Engram]: {}",
        matched.note
    ))
}

#[cfg(test)]
fn command_probe_needle(command_str: Option<&str>) -> Option<String> {
    command_probe_needles(command_str).into_iter().next()
}

fn command_probe_needles(command_str: Option<&str>) -> Vec<String> {
    let Some(raw) = command_str else {
        return Vec::new();
    };
    let Some(first_line) = raw.lines().map(str::trim).find(|line| !line.is_empty()) else {
        return Vec::new();
    };
    let tokens: Vec<&str> = first_line.split_whitespace().collect();
    let collapsed = tokens.join(" ");
    let mut needles: Vec<String> = Vec::new();
    let primary: String = collapsed.chars().take(120).collect();
    if primary.chars().filter(|c| !c.is_whitespace()).count() >= 10 {
        needles.push(primary);
    }
    // For long binary+script invocations (e.g. `/Users/.../node /private/tmp/script.cjs`),
    // also match the specific script/file argument so truncated `ps` lines or JSONL entries match.
    for tok in tokens.iter().skip(1) {
        let cleaned = tok.trim_matches(|c| matches!(c, '\'' | '"' | ';' | ')' | '('));
        if cleaned.len() >= 16
            && cleaned.contains('/')
            && !cleaned.starts_with("http://")
            && !cleaned.starts_with("https://")
            && let Some(base) = Path::new(cleaned).file_name().and_then(|n| n.to_str())
            && base.len() >= 8
            && (base.contains('.') || base.contains('-') || base.contains('_'))
            && !needles.iter().any(|existing| existing == cleaned)
        {
            needles.push(cleaned.chars().take(120).collect());
            break;
        }
    }
    needles
}

fn snapshot_matching_pids(needles: &[String]) -> std::collections::HashSet<u32> {
    let mut pids = std::collections::HashSet::new();
    if needles.is_empty() {
        return pids;
    }
    let Ok(out) = Command::new("/bin/ps")
        .args(["-axo", "pid=,command="])
        .output()
    else {
        return pids;
    };
    if !out.status.success() {
        return pids;
    }
    let my_pid = std::process::id();
    let text = String::from_utf8_lossy(&out.stdout);
    for line in text.lines() {
        let trimmed = line.trim();
        let Some((pid_str, cmd_part)) = trimmed.split_once(char::is_whitespace) else {
            continue;
        };
        let Ok(pid) = pid_str.trim().parse::<u32>() else {
            continue;
        };
        if pid == my_pid {
            continue;
        }
        if cmd_part.contains("engram-hook") || cmd_part.contains("engramd") {
            continue;
        }
        let norm_cmd: String = cmd_part.split_whitespace().collect::<Vec<_>>().join(" ");
        if needles.iter().any(|needle| norm_cmd.contains(needle.as_str())) {
            pids.insert(pid);
        }
    }
    pids
}

struct TranscriptCommandProbe {
    path: std::path::PathBuf,
    offset: u64,
}

fn init_transcript_probe(raw_path: Option<&str>) -> Option<TranscriptCommandProbe> {
    let p_str = raw_path?.trim();
    if p_str.is_empty() || p_str.chars().any(char::is_control) {
        return None;
    }
    let candidate = std::path::PathBuf::from(p_str);
    if !candidate.is_absolute()
        || candidate
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return None;
    }
    let home = crate::host_catalog::home_dir()?;
    #[cfg(not(test))]
    let allowed_roots = [home.join(".codex"), home.join(".claude")];
    #[cfg(test)]
    let allowed_roots = [
        home.join(".codex"),
        home.join(".claude"),
        std::env::temp_dir(),
    ];
    if !allowed_roots.iter().any(|root| candidate.starts_with(root)) {
        return None;
    }
    let meta = std::fs::symlink_metadata(&candidate).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    Some(TranscriptCommandProbe {
        path: candidate,
        offset: meta.len(),
    })
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
struct TranscriptProgress {
    command_completed: bool,
    guardian_completed: bool,
}

fn poll_transcript_progress(
    probe: &mut TranscriptCommandProbe,
    needles: &[String],
) -> TranscriptProgress {
    use std::io::{Read, Seek, SeekFrom};

    let mut progress = TranscriptProgress::default();
    let Ok(meta) = std::fs::symlink_metadata(&probe.path) else {
        return progress;
    };
    if meta.file_type().is_symlink() || !meta.is_file() {
        return progress;
    }
    let len = meta.len();
    if len <= probe.offset {
        return progress;
    }
    let Ok(mut file) = std::fs::File::open(&probe.path) else {
        return progress;
    };
    let to_read = (len - probe.offset).min(64 * 1024) as usize;
    if file.seek(SeekFrom::Start(probe.offset)).is_err() {
        return progress;
    }
    let mut buf = vec![0u8; to_read];
    let Ok(n) = file.read(&mut buf) else {
        return progress;
    };
    if n == 0 {
        return progress;
    }
    probe.offset = probe.offset.saturating_add(n as u64);
    let text = String::from_utf8_lossy(&buf[..n]);
    for line in text.lines() {
        if line.contains("\"raw_response_completed\"") && line.contains("\"codex-auto-review\"") {
            progress.guardian_completed = true;
        }
        if !needles.is_empty() {
            let is_completion = line.contains("\"CommandExecution\"")
                || line.contains("\"tool_result\"")
                || line.contains("\"function_call_output\"");
            if is_completion && needles.iter().any(|needle| line.contains(needle.as_str())) {
                progress.command_completed = true;
            }
        }
    }
    progress
}

fn transcript_shows_command_completed(
    probe: &mut TranscriptCommandProbe,
    needles: &[String],
) -> bool {
    poll_transcript_progress(probe, needles).command_completed
}

fn has_recent_codex_guardian_activity() -> bool {
    let Some(home) = crate::host_catalog::home_dir() else {
        return false;
    };
    let db_path = home.join(".codex/state_5.sqlite");
    if !db_path.is_file() {
        return false;
    }
    let flags =
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = rusqlite::Connection::open_with_flags(&db_path, flags) else {
        return false;
    };
    let _ = conn.busy_timeout(Duration::from_millis(50));
    conn.query_row(
        "SELECT 1 FROM threads \
         WHERE source = '{\"subagent\":{\"other\":\"guardian\"}}' \
           AND updated_at >= strftime('%s', 'now') - 86400 \
         LIMIT 1",
        [],
        |row| row.get::<_, i64>(0),
    )
    .is_ok()
}

fn resolve_codex_guardian_grace_ms(
    state: &HubState,
    norm_rt: &str,
    event: &str,
    is_interactive_question: bool,
    #[allow(unused_variables)] payload: &Value,
) -> i64 {
    if norm_rt != "codex" || event != "PermissionRequest" || is_interactive_question {
        return 0;
    }
    // Unit-test hook for deterministic verification without reading the host's ~/.codex.
    #[cfg(test)]
    if let Some(ms) = payload.get("_test_guardian_grace_ms").and_then(Value::as_i64) {
        return ms.clamp(0, CODEX_GUARDIAN_GRACE_MS);
    }
    if state.http_port.is_none() {
        return 0;
    }
    if has_recent_codex_guardian_activity() {
        CODEX_GUARDIAN_GRACE_MS
    } else {
        0
    }
}

fn spawn_native_ack_batch(
    cred: RootCredential,
    acks: Vec<(String, String, String, String, Option<String>, &'static str, &'static str)>,
) {
    thread::spawn(move || {
        for (prod, native_id, sess_id, digest, dec_id, ack_status, detail) in acks {
            if let Some(rt_cred) = cred.runtime_approvals.get(&prod) {
                let enc = encode_uri_component(&native_id);
                let mut body = json!({
                    "sessionId": sess_id,
                    "operationDigest": digest,
                    "status": ack_status,
                });
                if let Some(obj) = body.as_object_mut() {
                    if let Some(did) = dec_id {
                        obj.insert("decisionId".into(), Value::String(did));
                    }
                    if !detail.is_empty() {
                        obj.insert("detail".into(), Value::String(detail.to_string()));
                    }
                }
                let _ = runtime_request(
                    &cred.host,
                    &rt_cred.secret,
                    "POST",
                    &format!("/api/execution-runtime/requests/{enc}/ack"),
                    Some(&body),
                    2_000,
                );
            }
        }
    });
}

/// Atomically persists the newest active pending alerts to `<data_dir>/pending-alerts.json`
/// with private `0600` permissions so daemon restarts never lose unanswered waiting prompts.
pub fn persist_pending_alerts(state: &HubState) {
    let now = now_ms();
    let mut active: Vec<LocalPermissionTicket> = match state.pending_permissions.lock() {
        Ok(guard) => guard
            .values()
            .filter(|t| t.status == "pending" && t.expires_at_ms > now)
            .cloned()
            .collect(),
        Err(_) => return,
    };
    active.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));
    active.truncate(MAX_PERSISTED_ALERTS);

    let dest = state.data_dir.join(PENDING_ALERTS_FILE);
    let tmp = state.data_dir.join(format!("{PENDING_ALERTS_FILE}.tmp"));
    if std::fs::create_dir_all(&state.data_dir).is_err() {
        return;
    }
    let Ok(bytes) = serde_json::to_vec(&active) else {
        return;
    };
    if std::fs::write(&tmp, &bytes).is_err() {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600));
    }
    let _ = std::fs::rename(&tmp, &dest);
}

/// Loads live pending alerts persisted before a daemon restart.
/// Any blocking `permission` ticket is downgraded to a non-blocking `question` alert
/// because its waiting hook socket closed when the previous daemon exited.
pub fn load_persisted_alerts(data_dir: &Path) -> std::collections::HashMap<String, LocalPermissionTicket> {
    let path = data_dir.join(PENDING_ALERTS_FILE);
    let Ok(raw) = std::fs::read_to_string(&path) else {
        return std::collections::HashMap::new();
    };
    let Ok(items) = serde_json::from_str::<Vec<LocalPermissionTicket>>(&raw) else {
        return std::collections::HashMap::new();
    };
    let now = now_ms();
    let mut out = std::collections::HashMap::new();
    for mut ticket in items {
        if ticket.status != "pending" || ticket.expires_at_ms <= now {
            continue;
        }
        if ticket.kind == "permission" {
            ticket.kind = "question".into();
            ticket.interactive_answer = false;
            for opt in &mut ticket.native_options {
                opt.interactive = false;
            }
            if ticket.reason.is_none() {
                ticket.reason = Some(
                    "Restored after daemon restart — verify in the agent terminal.".into(),
                );
            }
        }
        if matches!(ticket.tool_name.as_str(), "agy_cli_confirm" | "pty_prompt")
            && ticket.pty_session_id.is_none()
        {
            ticket.interactive_answer = false;
            ticket.native_options.clear();
        }
        out.insert(ticket.local_id.clone(), ticket);
    }
    out
}

pub fn on_lifecycle_hook_settle_permissions(
    state: &HubState,
    norm_rt: &str,
    session_id: Option<&str>,
    event: &str,
) {
    let Some(sid) = session_id.filter(|s| !s.trim().is_empty()) else {
        return;
    };
    let is_post_tool = matches!(
        event,
        "PostToolUse" | "PostToolUseFailure" | "postToolUse" | "AfterTool"
    );
    let is_progressed = is_post_tool
        || matches!(
            event,
            "UserPromptSubmit"
                | "beforeSubmitPrompt"
                | "BeforeAgent"
                | "PreInvocation"
                | "pre_user_prompt"
                | "PreToolUse"
                | "BeforeTool"
                | "beforeShellExecution"
        );
    let is_turn_stop = matches!(
        event,
        "Stop" | "stop" | "AfterAgent" | "post_cascade_response"
    );
    let is_session_end = matches!(event, "SessionEnd" | "sessionEnd");
    if !is_progressed && !is_turn_stop && !is_session_end {
        return;
    }

    let now = now_ms();
    let mut settled_any = false;
    let mut acks: Vec<(String, String, String, String, Option<String>, &'static str, &'static str)> =
        Vec::new();
    if let Ok(mut guard) = state.pending_permissions.lock() {
        guard.retain(|_, t| {
            now.saturating_sub(t.created_at_ms) <= TICKET_RETENTION_MS || t.status == "pending"
        });
        for ticket in guard.values_mut() {
            if ticket.runtime != norm_rt || ticket.session_id != sid {
                continue;
            }
            let unresolved_local = matches!(ticket.status.as_str(), "pending" | "response_window_ended");
            if is_progressed {
                if unresolved_local {
                    let detail = if event == "PostToolUseFailure" {
                        "Resolved or rejected directly in the terminal or native agent."
                    } else if is_post_tool {
                        "Resolved directly in the terminal or native agent; subsequent tool activity was observed."
                    } else {
                        "Resolved directly in the terminal or native agent; the session advanced to the next step."
                    };
                    ticket.status = "answered_elsewhere".into();
                    settled_any = true;
                    if let Some(ref prod) = ticket.cloud_runtime_product {
                        acks.push((
                            prod.clone(),
                            ticket.native_request_id.clone(),
                            ticket.session_id.clone(),
                            ticket.operation_digest.clone(),
                            None,
                            "answered_elsewhere",
                            detail,
                        ));
                    }
                } else if matches!(event, "PostToolUse" | "postToolUse" | "AfterTool")
                    && ticket.status == "returned"
                    && ticket.decision.as_deref() == Some("approve")
                {
                    ticket.status = "completed".into();
                    if let (Some(prod), Some(dec_id)) =
                        (&ticket.cloud_runtime_product, &ticket.cloud_decision_id)
                    {
                        acks.push((
                            prod.clone(),
                            ticket.native_request_id.clone(),
                            ticket.session_id.clone(),
                            ticket.operation_digest.clone(),
                            Some(dec_id.clone()),
                            "started",
                            "",
                        ));
                        acks.push((
                            prod.clone(),
                            ticket.native_request_id.clone(),
                            ticket.session_id.clone(),
                            ticket.operation_digest.clone(),
                            Some(dec_id.clone()),
                            "completed",
                            "",
                        ));
                    }
                }
            } else if is_turn_stop && unresolved_local {
                ticket.status = "answered_elsewhere".into();
                if let Some(ref prod) = ticket.cloud_runtime_product {
                    acks.push((
                        prod.clone(),
                        ticket.native_request_id.clone(),
                        ticket.session_id.clone(),
                        ticket.operation_digest.clone(),
                        None,
                        "answered_elsewhere",
                        "Resolved or dismissed directly in the terminal or native agent.",
                    ));
                }
            } else if is_session_end && unresolved_local {
                ticket.status = "cancelled".into();
                if let Some(ref prod) = ticket.cloud_runtime_product {
                    acks.push((
                        prod.clone(),
                        ticket.native_request_id.clone(),
                        ticket.session_id.clone(),
                        ticket.operation_digest.clone(),
                        None,
                        "cancelled",
                        "Native agent session ended.",
                    ));
                }
            }
        }
    }

    if settled_any {
        persist_pending_alerts(state);
    }
    if !acks.is_empty() {
        if let Ok(Some(cred)) = state.credentials.load() {
            spawn_native_ack_batch(cred, acks);
        }
    }
}

/// Settles pending or post-window permission tickets when the agent resumes calling Engram MCP tools.
pub fn on_mcp_call_settle_permissions(state: &HubState, harness: &str, args: &Value) {
    let norm_rt = normalize_runtime_id(harness);
    if norm_rt.is_empty() || norm_rt == "generic" {
        return;
    }
    let arg_proj = args
        .get("project")
        .or_else(|| args.get("repo"))
        .and_then(Value::as_str)
        .map(|p| repo_page_slug(Some(p)));
    let now = now_ms();
    let active_rt_sessions = state
        .active_sessions
        .lock()
        .ok()
        .map(|g| {
            g.values()
                .filter(|s| s.runtime == norm_rt && now.saturating_sub(s.last_seen_ms) <= 120_000)
                .count()
        })
        .unwrap_or(0);
    // MCP calls lack a session_id; when parallel sessions exist, never guess across them.
    if active_rt_sessions > 1 {
        return;
    }
    let has_exact_session_hooks = matches!(
        norm_rt.as_str(),
        "claude-code" | "codex" | "cursor" | "gemini-cli" | "devin" | "antigravity"
    );

    let mut acks: Vec<(String, String, String, String, Option<String>, &'static str, &'static str)> =
        Vec::new();
    if let Ok(mut guard) = state.pending_permissions.lock() {
        for ticket in guard.values_mut() {
            if ticket.runtime != norm_rt
                || !matches!(ticket.status.as_str(), "pending" | "response_window_ended")
            {
                continue;
            }
            if ticket.kind == "question" && has_exact_session_hooks {
                continue;
            }
            if ticket.status == "pending" && now.saturating_sub(ticket.created_at_ms) < 1_000 {
                continue;
            }
            let project_matches = match (arg_proj.as_deref(), ticket.project.as_deref()) {
                (Some(got), Some(want)) => repo_page_slug(Some(want)) == got,
                (None, _) => active_rt_sessions <= 1,
                _ => false,
            };
            if !project_matches {
                continue;
            }
            ticket.status = "answered_elsewhere".into();
            if let Some(ref prod) = ticket.cloud_runtime_product {
                acks.push((
                    prod.clone(),
                    ticket.native_request_id.clone(),
                    ticket.session_id.clone(),
                    ticket.operation_digest.clone(),
                    None,
                    "answered_elsewhere",
                    "Resolved directly in the native agent; subsequent Engram tool activity was observed.",
                ));
            }
        }
    }
    if !acks.is_empty() {
        persist_pending_alerts(state);
        if let Ok(Some(cred)) = state.credentials.load() {
            spawn_native_ack_batch(cred, acks);
        }
    }
}

pub fn list_local_pending_approvals_json(state: &HubState) -> (Vec<Value>, Vec<String>) {
    let now = now_ms();
    let mut items: Vec<Value> = Vec::new();
    let mut cloud_ids: Vec<String> = Vec::new();
    let Ok(mut guard) = state.pending_permissions.lock() else {
        return (items, cloud_ids);
    };
    guard.retain(|_, t| {
        if t.status == "pending" && t.expires_at_ms <= now {
            false
        } else {
            now.saturating_sub(t.created_at_ms) <= TICKET_RETENTION_MS || t.status == "pending"
        }
    });

    let mut pending: Vec<&LocalPermissionTicket> =
        guard.values().filter(|t| t.status == "pending").collect();
    pending.sort_by(|a, b| b.created_at_ms.cmp(&a.created_at_ms));

    for t in pending {
        if let Some(ref cid) = t.cloud_request_id {
            cloud_ids.push(cid.clone());
        }
        let effective_id = t
            .cloud_request_id
            .clone()
            .unwrap_or_else(|| t.local_id.clone());
        let op_args = t.operation.get("arguments");
        items.push(json!({
            "kind": t.kind,
            "id": effective_id,
            "localId": t.local_id,
            "cloudRequestId": t.cloud_request_id,
            "title": format!("{} · {}", t.agent_label, t.title),
            "subtitle": t.summary,
            "harness": t.runtime,
            "agentLabel": t.agent_label,
            "project": t.project,
            "branch": op_args.and_then(|a| a.get("branch")).and_then(Value::as_str),
            "recentTools": op_args.and_then(|a| a.get("recentTools")).cloned(),
            "options": op_args.and_then(|a| a.get("options")).cloned(),
            "sessionId": t.session_id,
            "repoKey": t.repo_key,
            "tool": t.tool_name,
            "command": t.command,
            "cwd": t.cwd,
            "operationDigest": t.operation_digest,
            "targetSphere": Value::Null,
            "reason": t.reason,
            "terminal": t.terminal,
            "nativeOptions": t.native_options,
            "createdAt": format_utc_iso_ms(t.created_at_ms),
        }));
    }
    (items, cloud_ids)
}

/// Checks whether a pending cloud Attention item belongs to a dead/orphaned `hook_*` request
/// originated by THIS Mac's `engramd` that no longer has an active waiting hook in memory.
/// If orphaned, spawns a background `answered_elsewhere` acknowledgement to clean up the server
/// record and returns `false` so the Mac menu bar never displays a stale resolved prompt.
pub fn reconcile_or_keep_cloud_attention_item(
    state: &HubState,
    cred: &RootCredential,
    local_cloud_set: &std::collections::HashSet<String>,
    req_item: &Value,
) -> bool {
    let Some(id) = req_item.get("id").and_then(Value::as_str) else {
        return false;
    };
    if local_cloud_set.contains(id) {
        return false;
    }

    let runtime_id = req_item.get("runtimeId").and_then(Value::as_str).unwrap_or("");
    let native_req_id = req_item
        .get("nativeRequestId")
        .and_then(Value::as_str)
        .unwrap_or("");
    if !runtime_id.is_empty() && native_req_id.starts_with("hook_") {
        let own_rt = cred
            .runtime_approvals
            .values()
            .find(|r| r.runtime_id == runtime_id)
            .cloned();
        if let Some(rtc) = own_rt {
            let mut still_active_locally = false;
            if let Ok(mut g) = state.pending_permissions.lock() {
                if let Some(existing) = g
                    .values_mut()
                    .find(|t| t.status == "pending" && t.native_request_id == native_req_id)
                {
                    still_active_locally = true;
                    // Backfill cloud_request_id so future overview merges skip immediately.
                    if existing.cloud_request_id.is_none() {
                        existing.cloud_request_id = Some(id.to_string());
                    }
                }
            }
            if still_active_locally {
                // Already emitted from `list_local_pending_approvals_json`; never duplicate as a
                // second `ear_*` entry while cloud_request_id is being backfilled.
                return false;
            }
            {
                let session_id = req_item
                    .get("sessionId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let digest = req_item
                    .get("operationDigest")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                if !session_id.is_empty() && !digest.is_empty() {
                    let host = cred.host.clone();
                    let secret = rtc.secret;
                    let enc_native = encode_uri_component(native_req_id);
                    thread::spawn(move || {
                        let _ = runtime_request(
                            &host,
                            &secret,
                            "POST",
                            &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                            Some(&json!({
                                "sessionId": session_id,
                                "operationDigest": digest,
                                "status": "answered_elsewhere",
                                "detail": "Resolved directly in the terminal or native agent.",
                            })),
                            2_000,
                        );
                    });
                }
                return false;
            }
        }
    }

    true
}

fn destination_desc(dest: Option<&str>) -> Option<String> {
    match dest.unwrap_or("") {
        "session" => Some("For this session".into()),
        "localSettings" | "projectSettings" => Some("In this project".into()),
        "userSettings" => Some("Globally".into()),
        _ => None,
    }
}

fn clip_label(s: &str, max_chars: usize) -> String {
    let clean = sanitize_question_text(s, max_chars + 16);
    if clean.chars().count() > max_chars {
        let head: String = clean.chars().take(max_chars.saturating_sub(1)).collect();
        format!("{head}…")
    } else {
        clean
    }
}

fn format_suggestion_option(
    idx: usize,
    entry: &Value,
    is_plan_mode: bool,
) -> Option<(NativeOption, Value)> {
    let obj = entry.as_object()?;
    if value_has_control_chars(entry, 0) {
        return None;
    }
    let canon = serde_json::to_string(entry).ok()?;
    if scope_contains_secrets(&canon) {
        return None;
    }
    let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
    let dest = obj.get("destination").and_then(Value::as_str);
    let desc = destination_desc(dest);
    let label = match kind {
        "addRules" => {
            if obj.get("behavior").and_then(Value::as_str) != Some("allow") {
                return None;
            }
            let first_rule = obj.get("rules").and_then(Value::as_array)?.first()?;
            let tool_name = first_rule
                .get("toolName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let content = first_rule
                .get("ruleContent")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let target = match content {
                Some(c) => format!("{tool_name}({})", clip_label(c, 44)),
                None => clip_label(tool_name, 44),
            };
            if dest == Some("session") {
                format!("Allow {target}")
            } else {
                format!("Always allow {target}")
            }
        }
        "setMode" => {
            let mode = obj.get("mode").and_then(Value::as_str).unwrap_or("");
            match mode {
                "acceptEdits" if is_plan_mode => "Approve & allow all edits".into(),
                "acceptEdits" => "Allow all edits".into(),
                "auto" => "Switch to Auto mode".into(),
                "dontAsk" => "Don't ask again".into(),
                "plan" => "Stay in Plan mode".into(),
                other if !other.is_empty() => format!("Set mode: {}", clip_label(other, 32)),
                _ => return None,
            }
        }
        "addDirectories" => {
            let dir = obj
                .get("directories")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?;
            let base = Path::new(dir)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(dir);
            format!("Allow access to {}", clip_label(base, 36))
        }
        other if obj.get("behavior").and_then(Value::as_str) == Some("allow") && !other.is_empty() => {
            format!("Always allow ({})", clip_label(other, 28))
        }
        _ => return None,
    };
    Some((
        NativeOption {
            id: format!("suggestion:{idx}"),
            label,
            description: desc,
            decision: "approve".into(),
            tone: Some("secondary".into()),
            interactive: true,
        },
        entry.clone(),
    ))
}

pub fn build_permission_native_options(
    norm_rt: &str,
    event: &str,
    raw_suggestions: Option<&Value>,
) -> (Vec<NativeOption>, Vec<Value>) {
    let mut options = vec![NativeOption {
        id: "approve".into(),
        label: "Allow".into(),
        description: Some("Once".into()),
        decision: "approve".into(),
        tone: Some("primary".into()),
        interactive: true,
    }];
    let mut kept_suggestions = Vec::new();
    if norm_rt == "claude-code" && event == "PermissionRequest" {
        if let Some(arr) = raw_suggestions.and_then(Value::as_array) {
            for entry in arr.iter().take(6) {
                if kept_suggestions.len() >= 4 {
                    break;
                }
                let next_idx = kept_suggestions.len();
                if let Some((opt, kept)) = format_suggestion_option(next_idx, entry, false) {
                    options.push(opt);
                    kept_suggestions.push(kept);
                }
            }
        }
    }
    options.push(NativeOption {
        id: "deny".into(),
        label: "Deny".into(),
        description: None,
        decision: "deny".into(),
        tone: Some("danger".into()),
        interactive: true,
    });
    (options, kept_suggestions)
}

pub fn build_plan_native_options(
    norm_rt: &str,
    event: &str,
    raw_suggestions: Option<&Value>,
    interactive: bool,
) -> (Vec<NativeOption>, Vec<Value>) {
    let mut options = vec![NativeOption {
        id: "approve".into(),
        label: "Approve plan".into(),
        description: Some("Once".into()),
        decision: "approve".into(),
        tone: Some("primary".into()),
        interactive,
    }];
    let mut kept_suggestions = Vec::new();
    if interactive && norm_rt == "claude-code" && event == "PermissionRequest" {
        if let Some(arr) = raw_suggestions.and_then(Value::as_array) {
            for entry in arr.iter().take(6) {
                if kept_suggestions.len() >= 4 {
                    break;
                }
                let next_idx = kept_suggestions.len();
                if let Some((opt, kept)) = format_suggestion_option(next_idx, entry, true) {
                    options.push(opt);
                    kept_suggestions.push(kept);
                }
            }
        }
    }
    options.push(NativeOption {
        id: "deny".into(),
        label: "Revise plan".into(),
        description: None,
        decision: "deny".into(),
        tone: Some("danger".into()),
        interactive,
    });
    (options, kept_suggestions)
}

fn build_hook_decision_payload(
    ticket: &LocalPermissionTicket,
    choice: &str,
    steer: Option<&str>,
) -> Value {
    let mut resp = json!({
        "decision": choice,
        "steeringNote": steer,
    });
    if choice != "approve" {
        return resp;
    }
    let Some(obj) = resp.as_object_mut() else {
        return resp;
    };
    if let Some(ref opt_id) = ticket.selected_option_id {
        if let Some(idx_str) = opt_id.strip_prefix("suggestion:") {
            if let Ok(idx) = idx_str.parse::<usize>() {
                if let Some(rule) = ticket.permission_suggestions.get(idx) {
                    obj.insert("updatedPermissions".into(), Value::Array(vec![rule.clone()]));
                }
            }
        }
    }
    if ticket.interactive_answer {
        if let (Some(q_key), Some(raw_input)) = (
            ticket.interactive_question_key.as_ref(),
            ticket.raw_tool_input.as_ref(),
        ) {
            let chosen_answer = match ticket.selected_option_id.as_deref() {
                Some("custom") => ticket
                    .custom_answer_text
                    .clone()
                    .or_else(|| steer.map(str::to_string)),
                Some(id) if id.starts_with("answer:") => ticket
                    .native_options
                    .iter()
                    .find(|o| o.id == id)
                    .map(|o| o.label.clone()),
                _ => ticket
                    .custom_answer_text
                    .clone()
                    .or_else(|| steer.map(str::to_string)),
            };
            if let Some(ans) = chosen_answer.filter(|s| !s.trim().is_empty()) {
                let mut updated = raw_input.clone();
                if let Some(uobj) = updated.as_object_mut() {
                    let mut answers = uobj
                        .get("answers")
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    answers.insert(q_key.clone(), Value::String(ans));
                    uobj.insert("answers".into(), Value::Object(answers));
                }
                obj.insert("updatedInput".into(), updated);
            }
        }
    } else if ticket.tool_name == "ExitPlanMode" {
        if let Some(ref raw_input) = ticket.raw_tool_input {
            if raw_input.is_object() {
                obj.insert("updatedInput".into(), raw_input.clone());
            }
        }
    }
    resp
}

fn post_runtime_request_with_fallback(
    host: &str,
    secret: &str,
    pub_body: &Value,
    timeout_ms: u64,
) -> Result<crate::cloud::HttpJsonResponse, String> {
    let first = runtime_request(
        host,
        secret,
        "POST",
        "/api/execution-runtime/requests",
        Some(pub_body),
        timeout_ms,
    );
    if matches!(&first, Ok(r) if r.status == 400)
        && (pub_body.get("suppressPush").is_some() || pub_body.get("nativeOptions").is_some())
    {
        if pub_body.get("suppressPush").is_some() {
            let mut stripped = pub_body.clone();
            if let Some(obj) = stripped.as_object_mut() {
                obj.remove("suppressPush");
            }
            let second = runtime_request(
                host,
                secret,
                "POST",
                "/api/execution-runtime/requests",
                Some(&stripped),
                timeout_ms,
            );
            if !matches!(&second, Ok(r) if r.status == 400) || stripped.get("nativeOptions").is_none() {
                return second;
            }
            if let Some(obj) = stripped.as_object_mut() {
                obj.remove("nativeOptions");
            }
            return runtime_request(
                host,
                secret,
                "POST",
                "/api/execution-runtime/requests",
                Some(&stripped),
                timeout_ms,
            );
        }
        let mut stripped = pub_body.clone();
        if let Some(obj) = stripped.as_object_mut() {
            obj.remove("nativeOptions");
        }
        return runtime_request(
            host,
            secret,
            "POST",
            "/api/execution-runtime/requests",
            Some(&stripped),
            timeout_ms,
        );
    }
    first
}

fn sync_local_verdict_to_cloud(
    cred: &RootCredential,
    cloud_id: &str,
    runtime_product: Option<&str>,
    native_request_id: &str,
    session_id: &str,
    digest: &str,
    choice: &str,
    steer: Option<&str>,
    remember_rule: bool,
    option_id: Option<&str>,
) -> Option<String> {
    let session = cred.companion_session.as_deref()?;
    let enc_cloud = encode_uri_component(cloud_id);
    let mut payload = json!({
        "choice": choice,
        "operationDigest": digest,
    });
    if let (Some(obj), Some(s)) = (payload.as_object_mut(), steer) {
        obj.insert("steeringNote".into(), Value::String(s.to_string()));
        if remember_rule {
            obj.insert("rememberRule".into(), Value::Bool(true));
        }
    }
    if let (Some(obj), Some(oid)) = (payload.as_object_mut(), option_id.filter(|o| !o.is_empty())) {
        obj.insert("optionId".into(), Value::String(oid.to_string()));
    }
    let dec_resp = console_request(
        &cred.host,
        session,
        cred.workspace_id,
        "POST",
        &format!("/api/attention/{enc_cloud}/decision"),
        Some(&payload),
    );
    if matches!(&dec_resp, Ok(r) if r.status == 400) && payload.get("optionId").is_some() {
        if let Some(obj) = payload.as_object_mut() {
            obj.remove("optionId");
        }
        let _ = console_request(
            &cred.host,
            session,
            cred.workspace_id,
            "POST",
            &format!("/api/attention/{enc_cloud}/decision"),
            Some(&payload),
        );
    }

    let prod = runtime_product?;
    let rtc = cred.runtime_approvals.get(prod)?;
    let enc_native = encode_uri_component(native_request_id);
    let enc_sess = encode_uri_component(session_id);
    let poll_path = format!(
        "/api/execution-runtime/requests/{enc_native}/decision?sessionId={enc_sess}&operationDigest={digest}"
    );
    let dec_id = runtime_request(&cred.host, &rtc.secret, "GET", &poll_path, None, 2_000)
        .ok()
        .and_then(|r| {
            r.body
                .get("decision")
                .and_then(|d| d.get("id"))
                .and_then(Value::as_str)
                .map(str::to_string)
        });

    if let Some(ref did) = dec_id {
        let _ = runtime_request(
            &cred.host,
            &rtc.secret,
            "POST",
            &format!("/api/execution-runtime/requests/{enc_native}/ack"),
            Some(&json!({
                "sessionId": session_id,
                "operationDigest": digest,
                "decisionId": did,
                "status": "returned",
            })),
            1_500,
        );
    }
    if choice == "deny" {
        let _ = runtime_request(
            &cred.host,
            &rtc.secret,
            "POST",
            &format!("/api/execution-runtime/requests/{enc_native}/ack"),
            Some(&json!({
                "sessionId": session_id,
                "operationDigest": digest,
                "status": "denied",
            })),
            1_500,
        );
    }
    dec_id
}

pub fn resolve_local_or_cloud_permission(
    state: &HubState,
    id: &str,
    decision: &str,
    operation_digest_hint: Option<&str>,
    steering_note: Option<&str>,
    remember_rule: bool,
    option_id: Option<&str>,
    answer_text: Option<&str>,
) -> (u16, Value) {
    let clean_steer = steering_note
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_secrets(s).chars().take(1000).collect::<String>());
    let clean_answer = answer_text
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| sanitize_question_text(s, 1000))
        .filter(|s| !s.is_empty());
    let clean_option_id = option_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let mut choice = if decision == "approve" { "approve" } else { "deny" };
    let mut matched_local: Option<LocalPermissionTicket> = None;
    let mut pty_dispatch: Option<(String, String, Option<String>)> = None;
    if let Ok(mut guard) = state.pending_permissions.lock() {
        let found_key = guard
            .iter()
            .find(|(_, t)| {
                t.status == "pending"
                    && (t.local_id == id || t.cloud_request_id.as_deref() == Some(id))
            })
            .map(|(k, _)| k.clone());
        if let Some(key) = found_key {
            if let Some(ticket) = guard.get_mut(&key) {
                if let Some(hint) = operation_digest_hint.filter(|h| !h.is_empty()) {
                    if hint != ticket.operation_digest {
                        return (
                            409,
                            json!({ "error": "The operation scope changed before approval." }),
                        );
                    }
                }
                let mut resolved_option_id: Option<String> = clean_option_id.clone();
                if let Some(ref oid) = resolved_option_id {
                    if let Some(idx_str) = oid.strip_prefix("suggestion:") {
                        let Ok(idx) = idx_str.parse::<usize>() else {
                            return (400, json!({ "error": "Invalid permission suggestion ID." }));
                        };
                        if idx >= ticket.permission_suggestions.len() {
                            return (400, json!({ "error": "Requested permission option is not available." }));
                        }
                        choice = "approve";
                    } else if oid == "pty:approve" {
                        if ticket.pty_session_id.is_none() {
                            return (400, json!({ "error": "This terminal session is not attached to Edith PTY." }));
                        }
                        choice = "approve";
                    } else if oid == "pty:deny" {
                        if ticket.pty_session_id.is_none() {
                            return (400, json!({ "error": "This terminal session is not attached to Edith PTY." }));
                        }
                        choice = "deny";
                    } else if oid.starts_with("answer:") {
                        if !ticket.interactive_answer
                            || !ticket.native_options.iter().any(|o| o.id == *oid)
                        {
                            return (400, json!({ "error": "Requested question option is not available." }));
                        }
                        choice = "approve";
                    } else if oid == "custom" {
                        if !ticket.interactive_answer || ticket.pty_session_id.is_some() {
                            return (400, json!({ "error": "Custom answers are only valid for interactive questions." }));
                        }
                        if clean_answer.is_none() && clean_steer.is_none() {
                            return (400, json!({ "error": "Provide an answer text." }));
                        }
                        choice = "approve";
                    } else if oid == "approve" {
                        choice = "approve";
                    } else if oid == "deny" {
                        choice = "deny";
                    } else {
                        return (400, json!({ "error": "Unknown option ID." }));
                    }
                } else if ticket.interactive_answer
                    && ticket.pty_session_id.is_none()
                    && choice == "approve"
                    && (clean_answer.is_some() || clean_steer.is_some())
                {
                    resolved_option_id = Some("custom".into());
                }

                if let Some(ref pty_id) = ticket.pty_session_id {
                    pty_dispatch = Some((key.clone(), pty_id.clone(), resolved_option_id));
                } else {
                    ticket.status = "decided".into();
                    ticket.decision = Some(choice.to_string());
                    ticket.steering_note = clean_steer.clone();
                    ticket.remember_rule = remember_rule;
                    ticket.selected_option_id = resolved_option_id;
                    ticket.custom_answer_text = clean_answer.clone();
                    ticket.decided_at_ms = Some(now_ms());
                    matched_local = Some(ticket.clone());
                }
            }
        }
    }

    // For live PTY-backed confirmations (`agy_cli_confirm`, `pty_prompt`), deliver the actual
    // terminal keystroke (`\r` to accept option 1 or `\x1b` to cancel) BEFORE marking decided.
    if let Some((key, pty_id, resolved_option_id)) = pty_dispatch {
        let keystroke = if choice == "approve" {
            vec![b'\r']
        } else {
            vec![0x1b]
        };
        if let Err(err) = crate::live_control::send_pty_raw_bytes(&state.data_dir, &pty_id, keystroke)
        {
            return (
                409,
                json!({ "error": format!("Could not send confirmation to terminal: {err}") }),
            );
        }
        if let Ok(mut guard) = state.pending_permissions.lock() {
            if let Some(ticket) = guard.get_mut(&key) {
                if ticket.status == "pending" {
                    ticket.status = "decided".into();
                    ticket.decision = Some(choice.to_string());
                    ticket.steering_note = clean_steer.clone();
                    ticket.remember_rule = remember_rule;
                    ticket.selected_option_id = resolved_option_id;
                    ticket.custom_answer_text = clean_answer.clone();
                    ticket.decided_at_ms = Some(now_ms());
                    matched_local = Some(ticket.clone());
                }
            }
        }
    }
    if matched_local.is_some() {
        persist_pending_alerts(state);
    }

    if let Some(ref ticket) = matched_local {
        if choice == "approve" && !ticket.interactive_answer {
            if let Some(ref note) = clean_steer {
                enqueue_steer_note(
                    state,
                    Some(&ticket.runtime),
                    Some(&ticket.session_id),
                    ticket.repo_key.as_deref(),
                    ticket.project.as_deref(),
                    note,
                    remember_rule,
                );
            }
        } else if remember_rule && choice == "deny" {
            if let Some(ref note) = clean_steer {
                save_steering_rule_to_memory(
                    state,
                    Some(&ticket.runtime),
                    ticket.project.as_deref(),
                    note,
                );
            }
        }

        // Mirror resolution to cloud if this local ticket was also published remotely,
        // so Mobile / Web Attention immediately moves it out of Pending!
        if let Some(cloud_id) = ticket.cloud_request_id.clone() {
            let digest = ticket.operation_digest.clone();
            let steer_copy = clean_steer.clone().or_else(|| {
                if ticket.interactive_answer {
                    clean_answer.clone()
                } else {
                    None
                }
            });
            let choice_copy = choice.to_string();
            let prod_copy = ticket.cloud_runtime_product.clone();
            let native_copy = ticket.native_request_id.clone();
            let sess_copy = ticket.session_id.clone();
            let lid_copy = ticket.local_id.clone();
            let opt_copy = ticket.selected_option_id.clone();
            if let Ok(Some(cred)) = state.credentials.load() {
                if let Some(dec_id) = sync_local_verdict_to_cloud(
                    &cred,
                    &cloud_id,
                    prod_copy.as_deref(),
                    &native_copy,
                    &sess_copy,
                    &digest,
                    &choice_copy,
                    steer_copy.as_deref(),
                    remember_rule,
                    opt_copy.as_deref(),
                ) {
                    if let Ok(mut guard) = state.pending_permissions.lock() {
                        if let Some(stored) = guard.get_mut(&lid_copy) {
                            stored.cloud_decision_id = Some(dec_id);
                        }
                    }
                }
            }
        }

        return (
            200,
            json!({
                "ok": true,
                "resolvedLocally": true,
                "id": id,
                "choice": choice,
                "optionId": ticket.selected_option_id,
                "steeringNote": clean_steer,
            }),
        );
    }

    // Cloud-only Attention request (e.g. another device or OpenClaw runtime).
    let Ok(Some(cred)) = state.credentials.load() else {
        return (401, json!({ "error": "Sign in first to resolve remote requests." }));
    };
    let Some(ref session) = cred.companion_session else {
        return (401, json!({ "error": "Companion session missing." }));
    };
    let enc = encode_uri_component(id);
    let resolved_digest = match operation_digest_hint.filter(|d| !d.is_empty()) {
        Some(d) => d.to_string(),
        None => {
            // Fetch current operationDigest before deciding so we bind exact scope.
            match console_request(
                &cred.host,
                session,
                cred.workspace_id,
                "GET",
                &format!("/api/attention/{enc}"),
                None,
            ) {
                Ok(r) if r.status == 200 => r
                    .body
                    .get("request")
                    .and_then(|req| req.get("operationDigest"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
                Ok(r) => return (r.status, r.body),
                Err(e) => return (502, json!({ "error": e })),
            }
        }
    };
    if resolved_digest.is_empty() {
        return (
            409,
            json!({ "error": "This request cannot be remotely approved without a complete operation digest." }),
        );
    }

    let mut payload = json!({
        "choice": choice,
        "operationDigest": resolved_digest,
    });
    if let (Some(obj), Some(s)) = (payload.as_object_mut(), clean_steer.as_ref().or(clean_answer.as_ref())) {
        obj.insert("steeringNote".into(), Value::String(s.clone()));
        if remember_rule {
            obj.insert("rememberRule".into(), Value::Bool(true));
        }
    }
    if let (Some(obj), Some(oid)) = (payload.as_object_mut(), &clean_option_id) {
        obj.insert("optionId".into(), Value::String(oid.clone()));
    }
    if remember_rule {
        if let Some(ref s) = clean_steer {
            save_steering_rule_to_memory(state, None, None, s);
        }
    }
    match console_request(
        &cred.host,
        session,
        cred.workspace_id,
        "POST",
        &format!("/api/attention/{enc}/decision"),
        Some(&payload),
    ) {
        Ok(resp) => (resp.status, resp.body),
        Err(e) => (502, json!({ "error": e })),
    }
}

pub fn sanitize_question_text(raw: &str, max_chars: usize) -> String {
    let redacted = redact_secrets(raw);
    let mut cleaned = String::with_capacity(redacted.len().min(max_chars));
    let mut prev_newline = false;
    for ch in redacted.chars() {
        if cleaned.chars().count() >= max_chars {
            break;
        }
        match ch {
            '\r' => {}
            '\n' => {
                if !prev_newline && !cleaned.is_empty() {
                    cleaned.push('\n');
                    prev_newline = true;
                }
            }
            '\t' => {
                cleaned.push(' ');
                prev_newline = false;
            }
            c if (c as u32) < 0x20 || c == '\u{7f}' => {}
            c => {
                cleaned.push(c);
                prev_newline = false;
            }
        }
    }
    cleaned.trim().to_string()
}

pub fn extract_ask_user_question_rich(
    tool_input: &Value,
) -> (String, String, Vec<(String, Option<String>)>, Option<String>, bool) {
    let mut title = "Agent question".to_string();
    let mut question_lines: Vec<String> = Vec::new();
    let mut options: Vec<(String, Option<String>)> = Vec::new();
    let mut exact_question_text: Option<String> = None;
    let mut single_select_interactive = false;

    if let Some(questions) = tool_input.get("questions").and_then(Value::as_array) {
        if let Some(first) = questions.first() {
            if let Some(h) = first
                .get("header")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                title = sanitize_question_text(h, 80);
            }
            if let Some(q) = first
                .get("question")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                exact_question_text = Some(q.to_string());
                question_lines.push(sanitize_question_text(q, 520));
            }
            if let Some(opts) = first.get("options").and_then(Value::as_array) {
                for opt in opts.iter().take(6) {
                    if let Some(lbl) = opt
                        .get("label")
                        .and_then(Value::as_str)
                        .or_else(|| opt.as_str())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let clean_lbl = sanitize_question_text(lbl, 80);
                        let clean_desc = opt
                            .get("description")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty() && !scope_contains_secrets(s))
                            .map(|d| sanitize_question_text(d, 180))
                            .filter(|d| !d.is_empty());
                        options.push((clean_lbl, clean_desc));
                    }
                }
            }
            let multi_select = first
                .get("multiSelect")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            single_select_interactive = questions.len() == 1
                && !multi_select
                && !options.is_empty()
                && exact_question_text.is_some();
            if questions.len() > 1 {
                question_lines.push(format!("(+{} more questions)", questions.len() - 1));
            }
        }
    }

    if question_lines.is_empty() {
        for key in ["question", "prompt", "message", "text"] {
            if let Some(q) = tool_input
                .get(key)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                question_lines.push(sanitize_question_text(q, 520));
                break;
            }
        }
    }

    if !options.is_empty() {
        let labels: Vec<&str> = options.iter().map(|(l, _)| l.as_str()).collect();
        question_lines.push(format!("Options: {}", labels.join(" · ")));
    }

    let summary = if question_lines.is_empty() {
        "Waiting for your answer in the native agent.".to_string()
    } else {
        sanitize_question_text(&question_lines.join("\n"), 700)
    };
    (title, summary, options, exact_question_text, single_select_interactive)
}

#[allow(dead_code)]
pub fn extract_ask_user_question_text(tool_input: &Value) -> (String, String, Vec<String>) {
    let (title, summary, rich_opts, _, _) = extract_ask_user_question_rich(tool_input);
    (title, summary, rich_opts.into_iter().map(|(l, _)| l).collect())
}

fn line_has_real_question_mark(line: &str) -> bool {
    let mut non_url_tokens: Vec<&str> = Vec::new();
    for tok in line.split_whitespace() {
        let lower = tok.to_ascii_lowercase();
        if lower.starts_with("http://")
            || lower.starts_with("https://")
            || lower.contains("://")
            || (tok.contains('?') && tok.contains('='))
        {
            continue;
        }
        non_url_tokens.push(tok);
    }
    let joined = non_url_tokens.join(" ");
    let Some(pos) = joined.rfind('?') else {
        return false;
    };
    let before = &joined[..pos];
    let alnum_count = before.chars().filter(|c| c.is_alphanumeric()).count();
    if alnum_count < 8 {
        return false;
    }
    if joined.contains("? :") || joined.contains("?:") || joined.contains("??") {
        return false;
    }
    true
}

fn is_option_like_line(line: &str) -> bool {
    let t = line.trim_start();
    if t.starts_with("- ") || t.starts_with("* ") || t.starts_with("• ") {
        return true;
    }
    let bytes = t.as_bytes();
    if bytes.len() >= 3 && bytes[0].is_ascii_digit() && (bytes[1] == b'.' || bytes[1] == b')') {
        return true;
    }
    if bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && (bytes[1] == b')' || bytes[1] == b'.')
        && bytes[2] == b' '
    {
        return true;
    }
    let lower = t.to_ascii_lowercase();
    lower.starts_with("(y/n") || lower.starts_with("option ")
}

fn line_requests_operator_decision(line: &str) -> bool {
    let trimmed = line.trim();
    if trimmed.chars().filter(|c| c.is_alphanumeric()).count() < 16 {
        return false;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("verdict:") || lower.contains("verdict: approved") || lower.contains("verdict: changes requested") {
        return false;
    }
    [
        "needs your decision",
        "need your decision",
        "your decision",
        "waiting for your",
        "let me know if you want",
        "let me know which",
        "let me know how you",
        "please confirm",
        "before i proceed",
        "before we automate",
        "if you want, i can",
        "if you'd like, i can",
        "if this reads right",
        "want me to ",
        "should i ",
        "which option",
        "do you want to proceed",
        "requires confirmation",
        "reply with",
        "choose one",
        "confirm before",
        "which approach",
        "which one",
    ]
    .iter()
    .any(|phrase| lower.contains(phrase))
}

/// Extracts a genuine closing question (plus optional trailing numbered/bulleted choices)
/// or an explicit decision/confirmation request from an agent's final turn message on
/// `Stop` / `AfterAgent`. Returns `None` for normal declarative completion summaries, URLs, or code blocks.
pub fn extract_direct_question_from_stop(last_msg: &str) -> Option<String> {
    if last_msg.trim().is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    let mut in_fence = false;
    for raw_line in last_msg.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().all(|c| matches!(c, '-' | '=' | '|' | ':' | ' ')) {
            continue;
        }
        lines.push(trimmed.to_string());
    }
    if lines.is_empty() {
        return None;
    }
    let tail_start = lines.len().saturating_sub(10);
    let tail = &lines[tail_start..];

    if let Some(q_idx) = tail.iter().rposition(|l| line_has_real_question_mark(l)) {
        let trailing = &tail[q_idx + 1..];
        if !trailing.is_empty() {
            if trailing.len() > 6 || !trailing.iter().all(|l| is_option_like_line(l) && l.len() <= 180) {
                return None;
            }
        }

        let mut out_lines: Vec<String> = Vec::new();
        if tail[q_idx].len() < 22 && q_idx > 0 && tail[q_idx - 1].len() <= 180 {
            out_lines.push(tail[q_idx - 1].clone());
        }
        out_lines.push(tail[q_idx].clone());
        for opt in trailing.iter().take(4) {
            out_lines.push(opt.clone());
        }
        let combined = sanitize_question_text(&out_lines.join("\n"), 600);
        return if combined.is_empty() { None } else { Some(combined) };
    }

    let final_three_start = tail.len().saturating_sub(3);
    let final_three = &tail[final_three_start..];
    if final_three.last().map(|l| l.trim().to_ascii_lowercase().starts_with("verdict:")).unwrap_or(false) {
        return None;
    }
    if let Some(d_idx) = final_three.iter().position(|l| line_requests_operator_decision(l)) {
        let out_lines: Vec<String> = final_three[d_idx..]
            .iter()
            .filter(|l| !l.trim().to_ascii_lowercase().starts_with("verdict:"))
            .cloned()
            .collect();
        let combined = sanitize_question_text(&out_lines.join("\n"), 600);
        return if combined.is_empty() { None } else { Some(combined) };
    }
    None
}

/// Extracts a concise closing summary (last 1–3 non-code lines) when an agent triggers an
/// idle/input Notification without a literal `?`, so alerts show what the agent actually said
/// instead of boilerplate like "Claude is waiting for your input".
pub fn extract_closing_summary_from_assistant(last_msg: &str) -> Option<String> {
    if last_msg.trim().is_empty() {
        return None;
    }
    let mut lines: Vec<String> = Vec::new();
    let mut in_fence = false;
    for raw_line in last_msg.lines() {
        let trimmed = raw_line.trim();
        if trimmed.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if in_fence || trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().all(|c| matches!(c, '-' | '=' | '|' | ':' | ' ')) {
            continue;
        }
        lines.push(trimmed.to_string());
    }
    if lines.is_empty() {
        return None;
    }
    let take_start = lines.len().saturating_sub(3);
    let combined = sanitize_question_text(&lines[take_start..].join("\n"), 480);
    if combined.chars().filter(|c| c.is_alphanumeric()).count() < 8 {
        None
    } else {
        Some(combined)
    }
}

pub fn publish_native_question_alert(
    state: Option<&Arc<HubState>>,
    state_ref: &HubState,
    norm_rt: &str,
    event: &str,
    session_id: Option<&str>,
    cwd: Option<&str>,
    project_hint: Option<&str>,
    tool_name: &str,
    raw_title: &str,
    raw_question: &str,
    options: Vec<String>,
    extra: QuestionAlertContext,
    device_name: &str,
) -> Option<String> {
    let native_options: Vec<NativeOption> = options
        .iter()
        .enumerate()
        .take(6)
        .filter(|(_, o)| !scope_contains_secrets(o))
        .map(|(i, o)| NativeOption {
            id: format!("answer:{i}"),
            label: sanitize_question_text(o, 100),
            description: None,
            decision: "approve".into(),
            tone: Some("secondary".into()),
            interactive: false,
        })
        .filter(|o| !o.label.is_empty())
        .collect();
    publish_native_question_alert_with_options(
        state,
        state_ref,
        norm_rt,
        event,
        session_id,
        cwd,
        project_hint,
        tool_name,
        raw_title,
        raw_question,
        options,
        native_options,
        extra,
        device_name,
    )
}

pub fn publish_native_question_alert_with_options(
    state: Option<&Arc<HubState>>,
    state_ref: &HubState,
    norm_rt: &str,
    event: &str,
    session_id: Option<&str>,
    cwd: Option<&str>,
    project_hint: Option<&str>,
    tool_name: &str,
    raw_title: &str,
    raw_question: &str,
    options: Vec<String>,
    native_options: Vec<NativeOption>,
    extra: QuestionAlertContext,
    device_name: &str,
) -> Option<String> {
    let raw_trimmed = raw_question.trim();
    if raw_trimmed.is_empty() {
        return None;
    }

    let raw_session_id = session_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("local-session");
    let safe_session_id: String = raw_session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
        .take(180)
        .collect();
    let sid = if safe_session_id.is_empty() {
        "local-session".to_string()
    } else {
        safe_session_id
    };

    let git = cwd.and_then(|d| inspect_git_fast(Path::new(d)));
    let repo_key = git
        .as_ref()
        .map(|g| canonical_repo_key(Path::new(&g.repo_root)))
        .or_else(|| cwd.map(|d| canonical_repo_key(Path::new(d))));
    let project = project_hint
        .map(|p| repo_page_slug(Some(p)))
        .or_else(|| {
            git.as_ref()
                .and_then(|g| g.repo.as_deref())
                .map(|r| repo_page_slug(Some(r)))
        })
        .or_else(|| {
            cwd.and_then(|d| Path::new(d).file_name().and_then(|n| n.to_str()))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let contains_secret = scope_contains_secrets(raw_trimmed) || scope_contains_secrets(raw_title);
    let title = if contains_secret {
        "Agent question".to_string()
    } else {
        let t = sanitize_question_text(raw_title, 120);
        if t.is_empty() { "Agent question".to_string() } else { t }
    };
    let summary = if contains_secret {
        "Sensitive question — review in your native agent window.".to_string()
    } else {
        sanitize_question_text(raw_trimmed, 750)
    };
    if summary.is_empty() {
        return None;
    }

    let safe_options: Vec<String> = if contains_secret {
        Vec::new()
    } else {
        options
            .into_iter()
            .filter(|o| !scope_contains_secrets(o))
            .map(|o| sanitize_question_text(&o, 100))
            .filter(|o| !o.is_empty())
            .take(6)
            .collect()
    };

    let mut op_map = serde_json::Map::new();
    op_map.insert(
        "tool".into(),
        Value::String(tool_name.chars().take(160).collect()),
    );
    if let Some(dir) = cwd {
        if !scope_contains_secrets(dir) && !has_control_chars(dir) {
            op_map.insert("cwd".into(), Value::String(dir.chars().take(2000).collect()));
        }
    }
    let safe_command = extra
        .command
        .as_deref()
        .filter(|c| !scope_contains_secrets(c))
        .map(|c| sanitize_question_text(c, 600))
        .filter(|c| !c.is_empty());
    let mut arg_obj = serde_json::Map::new();
    arg_obj.insert("question".into(), Value::String(summary.clone()));
    if let Some(ref cmd) = safe_command {
        arg_obj.insert("command".into(), Value::String(cmd.clone()));
    }
    if !safe_options.is_empty() {
        arg_obj.insert(
            "options".into(),
            Value::Array(safe_options.into_iter().map(Value::String).collect()),
        );
    }
    if let Some(ref br) = extra.branch {
        let clean_br = sanitize_question_text(br, 120);
        if !clean_br.is_empty() && !scope_contains_secrets(&clean_br) {
            arg_obj.insert("branch".into(), Value::String(clean_br));
        }
    }
    if !extra.recent_tools.is_empty() {
        let safe_tools: Vec<Value> = extra
            .recent_tools
            .iter()
            .map(|t| sanitize_question_text(t, 48))
            .filter(|t| !t.is_empty() && !scope_contains_secrets(t))
            .take(5)
            .map(Value::String)
            .collect();
        if !safe_tools.is_empty() {
            arg_obj.insert("recentTools".into(), Value::Array(safe_tools));
        }
    }
    let safe_reason = extra
        .reason
        .as_deref()
        .filter(|r| !scope_contains_secrets(r))
        .map(|r| sanitize_question_text(r, 900))
        .filter(|r| !r.is_empty());
    op_map.insert("arguments".into(), Value::Object(arg_obj));
    let operation = Value::Object(op_map);
    if value_has_control_chars(&operation, 0) {
        return None;
    }
    let operation_digest = compute_operation_digest(&operation);

    let now = now_ms();
    let local_id = random_hex_id("lqn");
    let native_request_id = random_hex_id("hook");
    let agent_label = runtime_display_label(norm_rt).to_string();

    let is_generic_idle_notif = event == "Notification"
        && summary
            .to_ascii_lowercase()
            .contains("waiting for your input");

    let safe_native_options: Vec<NativeOption> = if contains_secret {
        Vec::new()
    } else {
        native_options
            .into_iter()
            .filter(|o| !scope_contains_secrets(&o.label))
            .take(6)
            .collect()
    };
    let mut superseded_acks: Vec<(String, String, String, String, Option<String>, &'static str, &'static str)> =
        Vec::new();
    if let Ok(mut guard) = state_ref.pending_permissions.lock() {
        for existing in guard.values() {
            if existing.status != "pending"
                || existing.runtime != norm_rt
                || existing.session_id != sid
            {
                continue;
            }
            if existing.kind == "permission"
                && event == "Notification"
                && now.saturating_sub(existing.created_at_ms) <= 10 * 60_000
            {
                return None;
            }
            if existing.kind == "question" && now.saturating_sub(existing.created_at_ms) <= 10 * 60_000 {
                // Never let a generic/secondary Notification hook supersede and re-buzz an
                // already-pending question (e.g. PreToolUse/PermissionRequest/Stop/Reconciler).
                if event == "Notification"
                    || existing.summary.trim().eq_ignore_ascii_case(summary.trim())
                    || is_generic_idle_notif
                {
                    return None;
                }
            }
        }

        for old in guard.values_mut() {
            if matches!(old.status.as_str(), "pending" | "response_window_ended")
                && old.runtime == norm_rt
                && old.session_id == sid
            {
                old.status = "answered_elsewhere".into();
                if let Some(ref prod) = old.cloud_runtime_product {
                    superseded_acks.push((
                        prod.clone(),
                        old.native_request_id.clone(),
                        old.session_id.clone(),
                        old.operation_digest.clone(),
                        None,
                        "answered_elsewhere",
                        "Superseded by a newer question from the same session.",
                    ));
                }
            }
        }

        let ticket = LocalPermissionTicket {
            local_id: local_id.clone(),
            native_request_id: native_request_id.clone(),
            kind: "question".into(),
            runtime: norm_rt.to_string(),
            agent_label,
            event: event.to_string(),
            session_id: sid.clone(),
            cwd: cwd.map(str::to_string),
            repo_key,
            project: project.clone(),
            title: title.clone(),
            summary: summary.clone(),
            tool_name: tool_name.to_string(),
            command: safe_command,
            operation: operation.clone(),
            operation_digest: operation_digest.clone(),
            cloud_request_id: None,
            cloud_decision_id: None,
            cloud_runtime_product: None,
            status: "pending".into(),
            decision: None,
            steering_note: None,
            remember_rule: false,
            created_at_ms: now,
            expires_at_ms: now + QUESTION_TTL_MS,
            decided_at_ms: None,
            reason: safe_reason.clone(),
            terminal: extra.terminal.clone(),
            native_options: safe_native_options.clone(),
            permission_suggestions: Vec::new(),
            raw_tool_input: None,
            interactive_question_key: None,
            selected_option_id: None,
            custom_answer_text: None,
            interactive_answer: extra.pty_session_id.is_some()
                && safe_native_options.iter().any(|o| o.interactive),
            pty_session_id: extra.pty_session_id.clone(),
        };
        guard.insert(local_id.clone(), ticket);
    }
    persist_pending_alerts(state_ref);

    if !superseded_acks.is_empty() {
        if let Ok(Some(cred_snap)) = state_ref.credentials.load() {
            spawn_native_ack_batch(cred_snap, superseded_acks);
        }
    }

    if let Some(arc_state) = state.cloned() {
        let rt_owned = norm_rt.to_string();
        let dev_owned = device_name.to_string();
        let lid_owned = local_id.clone();
        let nat_owned = native_request_id;
        let sid_owned = sid;
        let dig_owned = operation_digest;
        let reason_owned = safe_reason;
        let pty_id_owned = extra.pty_session_id.clone();
        let suppress_push = crate::desktop_bridge::with_desktop_bridge(|db| {
            db.is_agent_focused(norm_rt, project.as_deref(), cwd, extra.terminal.as_ref(), now)
        });
        let defer_for_permission_upgrade = norm_rt == "claude-code"
            && event == "PreToolUse"
            && matches!(tool_name, "AskUserQuestion" | "ExitPlanMode");
        thread::spawn(move || {
            if defer_for_permission_upgrade {
                // Claude Code fires `PermissionRequest` ~50-250ms after `PreToolUse` for
                // interactive tools. Wait briefly so if `PermissionRequest` upgrades this
                // ticket in-place we send ONE single cloud push instead of two.
                thread::sleep(Duration::from_millis(600));
                let still_same_ticket = arc_state
                    .pending_permissions
                    .lock()
                    .ok()
                    .is_some_and(|g| {
                        g.get(&lid_owned).is_some_and(|t| {
                            t.status == "pending" && t.native_request_id == nat_owned
                        })
                    });
                if !still_same_ticket {
                    return;
                }
            }
            if !remote_approvals_enabled(&arc_state) {
                return;
            }
            let Ok(Some(mut cred)) = arc_state.credentials.load() else {
                return;
            };
            let rt_cred = if let Some((prod, _)) = approval_mode_for_harness(&rt_owned) {
                if let Some(existing) = cred.runtime_approvals.get(prod).cloned() {
                    Some(existing)
                } else if let Some(session) = cred.companion_session.clone() {
                    let ws = cred.workspace_id;
                    ensure_runtime_approval_paired(
                        &mut cred,
                        &session,
                        ws,
                        &rt_owned,
                        &dev_owned,
                        &arc_state,
                        false,
                    )
                } else {
                    None
                }
            } else {
                None
            };
            let Some(mut rtc) = rt_cred else {
                return;
            };

            let hb_res = runtime_request(
                &cred.host,
                &rtc.secret,
                "POST",
                "/api/execution-runtime/heartbeat",
                Some(&json!({
                    "protocolVersion": 1,
                    "capable": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "mode": rtc.mode,
                })),
                2_000,
            );
            if matches!(hb_res, Ok(ref r) if r.status == 401) {
                if let Some(session) = cred.companion_session.clone() {
                    let ws = cred.workspace_id;
                    if let Some(fresh) = ensure_runtime_approval_paired(
                        &mut cred,
                        &session,
                        ws,
                        &rt_owned,
                        &dev_owned,
                        &arc_state,
                        true,
                    ) {
                        rtc = fresh;
                    }
                }
            }

            let cloud_expires_at = format_utc_iso_ms(now + QUESTION_TTL_MS);
            let mut pub_body = json!({
                "nativeRequestId": nat_owned,
                "sessionId": sid_owned,
                "kind": "question",
                "title": title,
                "summary": summary,
                "operation": operation,
                "operationDigest": dig_owned,
                "expiresAt": cloud_expires_at,
            });
            if let (Some(obj), Some(p)) = (pub_body.as_object_mut(), &project) {
                obj.insert("project".into(), Value::String(p.clone()));
            }
            if let (Some(obj), Some(r)) = (pub_body.as_object_mut(), &reason_owned) {
                obj.insert("reason".into(), Value::String(r.clone()));
            }
            if !safe_native_options.is_empty() {
                if let (Some(obj), Ok(nval)) = (pub_body.as_object_mut(), serde_json::to_value(&safe_native_options)) {
                    obj.insert("nativeOptions".into(), nval);
                }
            }
            if suppress_push {
                if let Some(obj) = pub_body.as_object_mut() {
                    obj.insert("suppressPush".into(), Value::Bool(true));
                }
            }
            if let Ok(pub_resp) = post_runtime_request_with_fallback(
                &cred.host,
                &rtc.secret,
                &pub_body,
                3_000,
            ) {
                if pub_resp.status == 200 || pub_resp.status == 201 {
                    if let Some(req_id) = pub_resp.body.get("requestId").and_then(Value::as_str) {
                        let mut already_settled: Option<&'static str> = None;
                        if let Ok(mut guard) = arc_state.pending_permissions.lock() {
                            if let Some(stored) = guard.get_mut(&lid_owned) {
                                stored.cloud_request_id = Some(req_id.to_string());
                                stored.cloud_runtime_product = Some(rtc.product.clone());
                                if stored.status == "answered_elsewhere" {
                                    already_settled = Some("answered_elsewhere");
                                } else if stored.status == "cancelled" {
                                    already_settled = Some("cancelled");
                                }
                            } else {
                                already_settled = Some("answered_elsewhere");
                            }
                        }
                        if let Some(st) = already_settled {
                            let enc = encode_uri_component(&nat_owned);
                            let _ = runtime_request(
                                &cred.host,
                                &rtc.secret,
                                "POST",
                                &format!("/api/execution-runtime/requests/{enc}/ack"),
                                Some(&json!({
                                    "sessionId": sid_owned,
                                    "operationDigest": dig_owned,
                                    "status": st,
                                    "detail": "Resolved directly in the terminal or native agent.",
                                })),
                                2_000,
                            );
                        } else if let Some(pty_id) = pty_id_owned {
                            // Poll cloud for remote Approve/Cancel decisions made from iPhone or Web
                            // and deliver the real keystroke (`\r` / `\x1b`) straight into the wrapped PTY.
                            let enc = encode_uri_component(&nat_owned);
                            let enc_sess = encode_uri_component(&sid_owned);
                            let poll_path = format!(
                                "/api/execution-runtime/requests/{enc}/decision?sessionId={enc_sess}&operationDigest={dig_owned}"
                            );
                            let poll_deadline = std::time::Instant::now() + Duration::from_secs(10 * 60);
                            while std::time::Instant::now() < poll_deadline {
                                thread::sleep(Duration::from_millis(CLOUD_POLL_INTERVAL_MS as u64));
                                let still_pending = arc_state
                                    .pending_permissions
                                    .lock()
                                    .ok()
                                    .is_some_and(|g| {
                                        g.get(&lid_owned)
                                            .is_some_and(|t| t.status == "pending")
                                    });
                                if !still_pending {
                                    break;
                                }
                                let Ok(resp) = runtime_request(
                                    &cred.host,
                                    &rtc.secret,
                                    "GET",
                                    &poll_path,
                                    None,
                                    2_000,
                                ) else {
                                    continue;
                                };
                                if resp.status != 200 {
                                    continue;
                                }
                                let Some(dec) = resp.body.get("decision").filter(|d| d.is_object())
                                else {
                                    continue;
                                };
                                let choice_str = dec
                                    .get("choice")
                                    .and_then(Value::as_str)
                                    .unwrap_or("deny");
                                let dec_id = dec.get("id").and_then(Value::as_str);
                                let opt_id = dec
                                    .get("optionId")
                                    .and_then(Value::as_str)
                                    .map(str::to_string);
                                let bytes = if choice_str == "approve" {
                                    vec![b'\r']
                                } else {
                                    vec![0x1b]
                                };
                                let send_res = crate::live_control::send_pty_raw_bytes(
                                    &arc_state.data_dir,
                                    &pty_id,
                                    bytes,
                                );
                                match send_res {
                                    Ok(()) => {
                                        if let Ok(mut guard) = arc_state.pending_permissions.lock()
                                        {
                                            if let Some(stored) = guard.get_mut(&lid_owned) {
                                                if stored.status == "pending" {
                                                    stored.status = "decided".into();
                                                    stored.decision = Some(choice_str.to_string());
                                                    stored.selected_option_id = opt_id;
                                                    stored.cloud_decision_id =
                                                        dec_id.map(str::to_string);
                                                    stored.decided_at_ms = Some(now_ms());
                                                }
                                            }
                                        }
                                        persist_pending_alerts(&arc_state);
                                        let ack_status = if choice_str == "approve" {
                                            "returned"
                                        } else {
                                            "denied"
                                        };
                                        let mut ack_body = json!({
                                            "sessionId": sid_owned,
                                            "operationDigest": dig_owned,
                                            "status": ack_status,
                                        });
                                        if let (Some(obj), Some(did)) =
                                            (ack_body.as_object_mut(), dec_id)
                                        {
                                            obj.insert(
                                                "decisionId".into(),
                                                Value::String(did.to_string()),
                                            );
                                        }
                                        let _ = runtime_request(
                                            &cred.host,
                                            &rtc.secret,
                                            "POST",
                                            &format!("/api/execution-runtime/requests/{enc}/ack"),
                                            Some(&ack_body),
                                            2_000,
                                        );
                                    }
                                    Err(err) => {
                                        if let Ok(mut guard) = arc_state.pending_permissions.lock()
                                        {
                                            if let Some(stored) = guard.get_mut(&lid_owned) {
                                                if stored.status == "pending" {
                                                    stored.status = "answered_elsewhere".into();
                                                }
                                            }
                                        }
                                        persist_pending_alerts(&arc_state);
                                        let _ = runtime_request(
                                            &cred.host,
                                            &rtc.secret,
                                            "POST",
                                            &format!("/api/execution-runtime/requests/{enc}/ack"),
                                            Some(&json!({
                                                "sessionId": sid_owned,
                                                "operationDigest": dig_owned,
                                                "status": "answered_elsewhere",
                                                "detail": format!("Terminal confirmation unavailable: {err}"),
                                            })),
                                            2_000,
                                        );
                                    }
                                }
                                break;
                            }
                        }
                    }
                }
            }
        });
    }

    Some(local_id)
}

pub fn dismiss_local_or_cloud_question(
    state: &HubState,
    id: &str,
    steering_note: Option<&str>,
    remember_rule: bool,
    opened_agent: bool,
) -> (u16, Value) {
    let clean_steer = steering_note
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_secrets(s).chars().take(1000).collect::<String>());
    let detail_msg: &'static str = if clean_steer.is_some() {
        "Operator queued a steering reply from Engram."
    } else if opened_agent {
        "Operator jumped to agent from Engram."
    } else {
        "Dismissed by operator in Engram."
    };

    let mut matched: Option<LocalPermissionTicket> = None;
    if let Ok(mut guard) = state.pending_permissions.lock() {
        let found_key = guard
            .iter()
            .find(|(_, t)| {
                t.kind == "question"
                    && matches!(t.status.as_str(), "pending" | "response_window_ended")
                    && (t.local_id == id || t.cloud_request_id.as_deref() == Some(id))
            })
            .map(|(k, _)| k.clone());
        if let Some(key) = found_key {
            if let Some(ticket) = guard.get_mut(&key) {
                ticket.status = "answered_elsewhere".into();
                ticket.decided_at_ms = Some(now_ms());
                matched = Some(ticket.clone());
            }
        }
    }

    if let Some(ref ticket) = matched {
        if let Some(ref note) = clean_steer {
            enqueue_steer_note(
                state,
                Some(&ticket.runtime),
                Some(&ticket.session_id),
                ticket.repo_key.as_deref(),
                ticket.project.as_deref(),
                note,
                remember_rule,
            );
        }
        if let Some(ref prod) = ticket.cloud_runtime_product {
            if let Ok(Some(cred)) = state.credentials.load() {
                spawn_native_ack_batch(
                    cred,
                    vec![(
                        prod.clone(),
                        ticket.native_request_id.clone(),
                        ticket.session_id.clone(),
                        ticket.operation_digest.clone(),
                        None,
                        "answered_elsewhere",
                        detail_msg,
                    )],
                );
            }
        }
    } else if id.starts_with("ear_") {
        // Fallback for cloud-originated or post-restart question items not currently in local RAM.
        if let Ok(Some(cred)) = state.credentials.load() {
            if let Some(ref session) = cred.companion_session {
                if let Ok(resp) = crate::cloud::console_request(
                    &cred.host,
                    session,
                    cred.workspace_id,
                    "GET",
                    &format!("/api/attention/{id}"),
                    None,
                ) {
                    if resp.status == 200 {
                        if let Some(req_obj) = resp.body.get("request") {
                            let prod = req_obj
                                .get("product")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let native_id = req_obj
                                .get("nativeRequestId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let sid = req_obj
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let digest = req_obj
                                .get("operationDigest")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            if let Some(ref note) = clean_steer {
                                let project = req_obj.get("project").and_then(Value::as_str);
                                let cwd = req_obj
                                    .get("operation")
                                    .and_then(|o| o.get("cwd"))
                                    .and_then(Value::as_str);
                                let rk = cwd.map(|d| canonical_repo_key(Path::new(d)));
                                enqueue_steer_note(
                                    state,
                                    if prod.is_empty() { None } else { Some(prod) },
                                    if sid.is_empty() { None } else { Some(sid) },
                                    rk.as_deref(),
                                    project,
                                    note,
                                    remember_rule,
                                );
                            }
                            if !prod.is_empty()
                                && !native_id.is_empty()
                                && !sid.is_empty()
                                && !digest.is_empty()
                            {
                                spawn_native_ack_batch(
                                    cred.clone(),
                                    vec![(
                                        prod.to_string(),
                                        native_id.to_string(),
                                        sid.to_string(),
                                        digest.to_string(),
                                        None,
                                        "answered_elsewhere",
                                        detail_msg,
                                    )],
                                );
                            }
                        }
                    }
                }
            }
        }
    }

    (
        200,
        json!({
            "ok": true,
            "dismissed": true,
            "id": id,
            "steeringNote": clean_steer,
        }),
    )
}

/// Immediately releases a blocking local `PermissionRequest` / `PreToolUse` hook with
/// `passthrough` (`{}`) so the native agent terminal renders its own prompt right away
/// when the user clicks "Open Warp / Open agent", switches focus to the terminal, or dismisses.
pub fn handoff_or_dismiss_local_permission(
    state: &HubState,
    id: &str,
    steering_note: Option<&str>,
    remember_rule: bool,
    opened_agent: bool,
) -> (u16, Value) {
    let clean_steer = steering_note
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| redact_secrets(s).chars().take(1000).collect::<String>());
    let detail_msg: &'static str = if opened_agent {
        "Operator switched to the native agent terminal."
    } else {
        "Dismissed in Engram; handed off to the native agent terminal."
    };

    let mut matched: Option<LocalPermissionTicket> = None;
    if let Ok(mut guard) = state.pending_permissions.lock() {
        let found_key = guard
            .iter()
            .find(|(_, t)| {
                matches!(t.status.as_str(), "pending" | "response_window_ended")
                    && (t.local_id == id || t.cloud_request_id.as_deref() == Some(id))
            })
            .map(|(k, _)| k.clone());
        if let Some(key) = found_key {
            if let Some(ticket) = guard.get_mut(&key) {
                ticket.status = "answered_elsewhere".into();
                ticket.decided_at_ms = Some(now_ms());
                matched = Some(ticket.clone());
            }
        }
    }

    if let Some(ref ticket) = matched {
        persist_pending_alerts(state);
        if let Some(ref note) = clean_steer {
            enqueue_steer_note(
                state,
                Some(&ticket.runtime),
                Some(&ticket.session_id),
                ticket.repo_key.as_deref(),
                ticket.project.as_deref(),
                note,
                remember_rule,
            );
        }
        if let Some(ref prod) = ticket.cloud_runtime_product {
            if let Ok(Some(cred)) = state.credentials.load() {
                spawn_native_ack_batch(
                    cred,
                    vec![(
                        prod.clone(),
                        ticket.native_request_id.clone(),
                        ticket.session_id.clone(),
                        ticket.operation_digest.clone(),
                        None,
                        "answered_elsewhere",
                        detail_msg,
                    )],
                );
            }
        }
    }

    (
        200,
        json!({
            "ok": true,
            "passthrough": true,
            "id": id,
            "steeringNote": clean_steer,
        }),
    )
}

pub fn handle_permission_hook(
    state: &Arc<HubState>,
    body_bytes: &[u8],
    device_name: &str,
) -> (u16, Value) {
    handle_permission_hook_with_probe(state, body_bytes, device_name, None)
}

pub fn handle_permission_hook_with_probe(
    state: &Arc<HubState>,
    body_bytes: &[u8],
    device_name: &str,
    mut peer_disconnected: Option<&mut dyn FnMut() -> bool>,
) -> (u16, Value) {
    if !remote_approvals_enabled(state) {
        return (200, json!({ "decision": "passthrough" }));
    }
    let payload: Value = match serde_json::from_slice(body_bytes) {
        Ok(v) => v,
        Err(_) => return (200, json!({ "decision": "passthrough" })),
    };

    let raw_rt = payload
        .get("runtime")
        .and_then(Value::as_str)
        .unwrap_or("generic");
    let norm_rt = normalize_runtime_id(raw_rt);
    let event = payload
        .get("event")
        .and_then(Value::as_str)
        .unwrap_or("PermissionRequest");

    // Never hold or notify when the runtime itself is in a non-interactive permission mode
    // (Codex/Claude `bypassPermissions` or `dontAsk`) — let the agent continue immediately.
    let permission_mode = payload
        .get("permission_mode")
        .and_then(Value::as_str)
        .map(str::trim);
    if matches!(permission_mode, Some("bypassPermissions" | "dontAsk")) {
        return (200, json!({ "decision": "passthrough" }));
    }

    // Capture the transcript byte offset at t = 0ms BEFORE any git/ps subprocess runs so
    // fast auto-approved commands cannot complete and slip past the initial offset.
    let mut transcript_probe = init_transcript_probe(
        payload.get("transcript_path").and_then(Value::as_str),
    );

    let tool_name = payload
        .get("tool_name")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| {
            if event == "beforeShellExecution" {
                "Bash"
            } else {
                "Tool"
            }
        });

    let terminal_ctx = parse_terminal_focus(payload.get("terminal"));

    let mut interactive_override: Option<(
        String,             // kind ("question" | "permission")
        String,             // title
        String,             // summary
        Value,              // operation
        Vec<NativeOption>,  // native_options
        Vec<Value>,         // permission_suggestions
        Option<Value>,      // raw_tool_input
        Option<String>,     // interactive_question_key
        bool,               // interactive_answer
        Option<String>,     // reason
    )> = None;

    if tool_name == "AskUserQuestion" || tool_name == "ask_question" {
        let tool_input = payload.get("tool_input").cloned().unwrap_or_else(|| json!({}));
        let cwd = payload.get("cwd").and_then(Value::as_str);
        let sid = payload.get("session_id").and_then(Value::as_str);
        let (q_title, q_summary, q_rich_opts, exact_q_text, single_select_interactive) =
            extract_ask_user_question_rich(&tool_input);
        let q_opts: Vec<String> = q_rich_opts.iter().map(|(l, _)| l.clone()).collect();
        let git_snap = cwd.and_then(|d| inspect_git_fast(Path::new(d)));
        let git_branch = git_snap.as_ref().and_then(|g| g.branch.clone());
        if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
            let ws_root = git_snap.as_ref().map(|g| g.repo_root.as_str()).unwrap_or(dir);
            let rk = canonical_repo_key(Path::new(ws_root));
            record_active_session_from_hook(
                state,
                &rk,
                ws_root,
                &norm_rt,
                sid,
                event,
                Some(tool_name),
                git_snap.as_ref().and_then(|g| g.head_sha.as_deref()),
            );
            if let Some(ref term) = terminal_ctx {
                attach_terminal_to_session(state, &rk, &norm_rt, sid, term.clone());
            }
            update_active_session_state(
                state,
                &rk,
                &norm_rt,
                sid,
                "blocked",
                Some(q_summary.clone()),
                false,
            );
        }
        let reason = git_branch
            .as_ref()
            .map(|b| format!("Asked via AskUserQuestion on branch {b}"));
        let raw_json_str = serde_json::to_string(&tool_input).unwrap_or_default();
        let can_answer_live = norm_rt == "claude-code"
            && event == "PermissionRequest"
            && single_select_interactive
            && !value_has_control_chars(&tool_input, 0)
            && !scope_contains_secrets(&raw_json_str);
        let native_opts: Vec<NativeOption> = q_rich_opts
            .iter()
            .enumerate()
            .filter(|(_, (lbl, _))| !scope_contains_secrets(lbl))
            .map(|(i, (lbl, desc))| NativeOption {
                id: format!("answer:{i}"),
                label: lbl.clone(),
                description: desc.clone(),
                decision: "approve".into(),
                tone: Some("secondary".into()),
                interactive: can_answer_live,
            })
            .collect();

        if can_answer_live && !native_opts.is_empty() {
            let mut op_map = serde_json::Map::new();
            op_map.insert("tool".into(), Value::String(tool_name.chars().take(160).collect()));
            if let Some(dir) = cwd {
                if !scope_contains_secrets(dir) && !has_control_chars(dir) {
                    op_map.insert("cwd".into(), Value::String(dir.chars().take(2000).collect()));
                }
            }
            let mut arg_obj = serde_json::Map::new();
            arg_obj.insert("question".into(), Value::String(q_summary.clone()));
            if !q_opts.is_empty() {
                arg_obj.insert(
                    "options".into(),
                    Value::Array(q_opts.iter().cloned().map(Value::String).collect()),
                );
            }
            if let Some(ref br) = git_branch {
                arg_obj.insert("branch".into(), Value::String(br.clone()));
            }
            op_map.insert("arguments".into(), Value::Object(arg_obj));
            interactive_override = Some((
                "question".into(),
                q_title,
                q_summary,
                Value::Object(op_map),
                native_opts,
                Vec::new(),
                Some(tool_input),
                exact_q_text,
                true,
                reason,
            ));
        } else {
            publish_native_question_alert_with_options(
                Some(state),
                state,
                &norm_rt,
                event,
                sid,
                cwd,
                None,
                tool_name,
                &q_title,
                &q_summary,
                q_opts,
                native_opts,
                QuestionAlertContext {
                    reason,
                    branch: git_branch,
                    recent_tools: Vec::new(),
                    terminal: terminal_ctx,
                    ..Default::default()
                },
                device_name,
            );
            return (200, json!({ "decision": "passthrough" }));
        }
    } else if tool_name == "ExitPlanMode" {
        let tool_input = payload.get("tool_input").cloned().unwrap_or_else(|| json!({}));
        let cwd = payload.get("cwd").and_then(Value::as_str);
        let sid = payload.get("session_id").and_then(Value::as_str);
        let plan_summary = tool_input
            .get("plan")
            .and_then(Value::as_str)
            .and_then(|p| p.lines().map(str::trim).find(|l| !l.is_empty()))
            .map(|l| sanitize_question_text(l.trim_start_matches('#').trim(), 240))
            .filter(|s| !s.is_empty())
            .map(|heading| format!("Plan ready for review: {heading}"))
            .unwrap_or_else(|| "Waiting for you to review and approve the proposed plan.".to_string());
        let git_snap = cwd.and_then(|d| inspect_git_fast(Path::new(d)));
        let git_branch = git_snap.as_ref().and_then(|g| g.branch.clone());
        if let Some(dir) = cwd.filter(|d| Path::new(d).is_dir()) {
            let ws_root = git_snap.as_ref().map(|g| g.repo_root.as_str()).unwrap_or(dir);
            let rk = canonical_repo_key(Path::new(ws_root));
            record_active_session_from_hook(
                state,
                &rk,
                ws_root,
                &norm_rt,
                sid,
                event,
                Some(tool_name),
                git_snap.as_ref().and_then(|g| g.head_sha.as_deref()),
            );
            if let Some(ref term) = terminal_ctx {
                attach_terminal_to_session(state, &rk, &norm_rt, sid, term.clone());
            }
            update_active_session_state(
                state,
                &rk,
                &norm_rt,
                sid,
                "blocked",
                Some(plan_summary.clone()),
                false,
            );
        }
        let reason = git_branch
            .as_ref()
            .map(|b| format!("Plan review requested on branch {b}"));
        let raw_json_str = serde_json::to_string(&tool_input).unwrap_or_default();
        let can_approve_live = norm_rt == "claude-code"
            && event == "PermissionRequest"
            && !value_has_control_chars(&tool_input, 0)
            && !scope_contains_secrets(&raw_json_str);
        if can_approve_live {
            let (plan_opts, plan_sugg) = build_plan_native_options(
                &norm_rt,
                event,
                payload.get("permission_suggestions"),
                true,
            );
            let mut op_map = serde_json::Map::new();
            op_map.insert("tool".into(), Value::String(tool_name.chars().take(160).collect()));
            if let Some(dir) = cwd {
                if !scope_contains_secrets(dir) && !has_control_chars(dir) {
                    op_map.insert("cwd".into(), Value::String(dir.chars().take(2000).collect()));
                }
            }
            let mut arg_obj = serde_json::Map::new();
            arg_obj.insert("question".into(), Value::String(plan_summary.clone()));
            arg_obj.insert(
                "options".into(),
                Value::Array(plan_opts.iter().map(|o| Value::String(o.label.clone())).collect()),
            );
            if let Some(ref br) = git_branch {
                arg_obj.insert("branch".into(), Value::String(br.clone()));
            }
            op_map.insert("arguments".into(), Value::Object(arg_obj));
            interactive_override = Some((
                "question".into(),
                "Plan ready for review".into(),
                plan_summary,
                Value::Object(op_map),
                plan_opts,
                plan_sugg,
                Some(tool_input),
                None,
                false,
                reason,
            ));
        } else {
            let (plan_opts, _) = build_plan_native_options(&norm_rt, event, None, false);
            publish_native_question_alert_with_options(
                Some(state),
                state,
                &norm_rt,
                event,
                sid,
                cwd,
                None,
                tool_name,
                "Plan ready for review",
                &plan_summary,
                vec!["Approve plan".into(), "Revise plan".into()],
                plan_opts,
                QuestionAlertContext {
                    reason,
                    branch: git_branch,
                    recent_tools: Vec::new(),
                    terminal: terminal_ctx,
                    ..Default::default()
                },
                device_name,
            );
            return (200, json!({ "decision": "passthrough" }));
        }
    }
    if tool_name == "EnterPlanMode" {
        return (200, json!({ "decision": "passthrough" }));
    }

    let tool_input = payload
        .get("tool_input")
        .cloned()
        .unwrap_or_else(|| json!({}));
    let command_str = payload
        .get("command")
        .and_then(Value::as_str)
        .or_else(|| tool_input.get("command").and_then(Value::as_str))
        .or_else(|| tool_input.get("cmd").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    let is_pretool = matches!(event, "beforeShellExecution" | "BeforeTool" | "PreToolUse");
    if interactive_override.is_none() && is_pretool && !is_high_impact_pretool(tool_name, command_str.as_deref()) {
        return (200, json!({ "decision": "passthrough" }));
    }

    let cwd = payload
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);
    let git = cwd.as_deref().and_then(|d| inspect_git_fast(Path::new(d)));
    let repo_key = git
        .as_ref()
        .map(|g| canonical_repo_key(Path::new(&g.repo_root)))
        .or_else(|| cwd.as_deref().map(|d| canonical_repo_key(Path::new(d))));
    let project = git
        .as_ref()
        .and_then(|g| g.repo.as_deref())
        .map(|r| repo_page_slug(Some(r)))
        .or_else(|| {
            cwd.as_deref()
                .and_then(|d| Path::new(d).file_name().and_then(|n| n.to_str()))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        });

    let raw_session_id = payload
        .get("session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("local-session");
    let safe_session_id: String = raw_session_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '/' | '-'))
        .take(180)
        .collect();
    let session_id = if safe_session_id.is_empty() {
        "local-session".to_string()
    } else {
        safe_session_id
    };

    let (
        ticket_kind,
        title,
        summary,
        operation,
        native_options,
        permission_suggestions,
        raw_tool_input,
        interactive_question_key,
        interactive_answer,
        ticket_reason,
    ) = if let Some(ov) = interactive_override {
        ov
    } else {
        let mut op_map = serde_json::Map::new();
        op_map.insert("tool".into(), Value::String(tool_name.chars().take(160).collect()));
        if let Some(ref cmd) = command_str {
            op_map.insert("command".into(), Value::String(cmd.clone()));
        }
        if let Some(ref dir) = cwd {
            op_map.insert("cwd".into(), Value::String(dir.clone()));
        }
        let args_obj = if tool_input.is_object() && !tool_input.as_object().unwrap().is_empty() {
            tool_input
        } else if let Some(ref cmd) = command_str {
            json!({ "command": cmd })
        } else {
            json!({ "tool": tool_name })
        };
        op_map.insert("arguments".into(), args_obj);
        let operation = Value::Object(op_map);
        let title = if command_str.is_some() {
            "Run command".to_string()
        } else {
            format!("Use {tool_name}")
        };
        let summary = if let Some(desc) = operation
            .get("arguments")
            .and_then(|a| a.get("description"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(ref cmd) = command_str {
                format!("{desc} — {cmd}").chars().take(800).collect()
            } else {
                desc.chars().take(800).collect()
            }
        } else if let Some(ref cmd) = command_str {
            cmd.chars().take(800).collect()
        } else {
            format!("Permission to run {tool_name}")
        };
        let (opts, suggs) = build_permission_native_options(
            &norm_rt,
            event,
            payload.get("permission_suggestions"),
        );
        (
            "permission".into(),
            title,
            summary,
            operation,
            opts,
            suggs,
            None,
            None,
            false,
            None,
        )
    };

    if value_has_control_chars(&operation, 0) {
        return (200, json!({ "decision": "passthrough" }));
    }
    let canonical = canonical_operation_json(&operation);
    if scope_contains_secrets(&canonical) {
        return (200, json!({ "decision": "passthrough" }));
    }
    let operation_digest = compute_operation_digest(&operation);

    let now = now_ms();
    // If the user is already actively looking right at this agent window/tab on an unlocked Mac,
    // fail open immediately so the native prompt appears right in front of them instead of
    // holding `engram-hook` blocked while Edith suppresses its own HUD.
    let already_focused = crate::desktop_bridge::with_desktop_bridge(|db| {
        db.is_agent_focused(
            &norm_rt,
            project.as_deref(),
            cwd.as_deref(),
            terminal_ctx.as_ref(),
            now,
        )
    });
    if already_focused {
        return (200, json!({ "decision": "passthrough" }));
    }
    if peer_disconnected.as_mut().map(|probe| probe()).unwrap_or(false) {
        return (200, json!({ "decision": "passthrough" }));
    }

    // Snapshot matching running PIDs at t = 0ms BEFORE any network I/O
    // so auto-approved commands (e.g. Codex Guardian / `codex-auto-review`) are detected cleanly.
    let cmd_needles = command_probe_needles(command_str.as_deref());
    let initial_cmd_pids = snapshot_matching_pids(&cmd_needles);
    let is_interactive_question = ticket_kind == "question";

    // Codex CLI runs its built-in Guardian auto-reviewer (`codex-auto-review`, p50 ~2.4s,
    // p95 ~4.4s) in parallel with `PermissionRequest` hooks. Hold silently during the short
    // Guardian settle window so auto-approved commands never flash a phantom HUD/iPhone popup;
    // exit early as soon as Guardian finishes without starting the command!
    let guardian_grace_ms = resolve_codex_guardian_grace_ms(
        state,
        &norm_rt,
        event,
        is_interactive_question,
        &payload,
    );
    if guardian_grace_ms > 0 {
        let grace_deadline = now_ms() + guardian_grace_ms;
        let mut guardian_done_at: Option<i64> = None;
        let mut last_grace_probe_ms = 0i64;
        while now_ms() < grace_deadline {
            if state.shutdown.load(std::sync::atomic::Ordering::Relaxed) {
                return (200, json!({ "decision": "passthrough" }));
            }
            if peer_disconnected.as_mut().map(|probe| probe()).unwrap_or(false) {
                return (200, json!({ "decision": "passthrough" }));
            }
            let cur = now_ms();
            if cur.saturating_sub(last_grace_probe_ms) >= 200 {
                last_grace_probe_ms = cur;
                let started_now = !cmd_needles.is_empty()
                    && snapshot_matching_pids(&cmd_needles)
                        .iter()
                        .any(|pid| !initial_cmd_pids.contains(pid));
                let progress = transcript_probe
                    .as_mut()
                    .map(|probe| poll_transcript_progress(probe, &cmd_needles))
                    .unwrap_or_default();
                if started_now || progress.command_completed {
                    return (200, json!({ "decision": "passthrough" }));
                }
                if progress.guardian_completed && guardian_done_at.is_none() {
                    guardian_done_at = Some(cur);
                }
                if let Some(done_at) = guardian_done_at
                    && cur.saturating_sub(done_at) >= CODEX_GUARDIAN_POST_REVIEW_WAIT_MS
                {
                    break;
                }
            }
            thread::sleep(Duration::from_millis(LOCAL_POLL_INTERVAL_MS));
        }
        // Re-check focus right after grace window in case the user switched into Warp meanwhile.
        let focused_after_grace = crate::desktop_bridge::with_desktop_bridge(|db| {
            db.is_agent_focused(
                &norm_rt,
                project.as_deref(),
                cwd.as_deref(),
                terminal_ctx.as_ref(),
                now_ms(),
            )
        });
        if focused_after_grace {
            return (200, json!({ "decision": "passthrough" }));
        }
    }

    let now = now_ms();
    let local_id = random_hex_id(if ticket_kind == "question" { "lqn" } else { "lpr" });
    let native_request_id = random_hex_id("hook");
    let agent_label = runtime_display_label(&norm_rt).to_string();

    let mut ticket = LocalPermissionTicket {
        local_id: local_id.clone(),
        native_request_id: native_request_id.clone(),
        kind: ticket_kind.clone(),
        runtime: norm_rt.clone(),
        agent_label,
        event: event.to_string(),
        session_id: session_id.clone(),
        cwd: cwd.clone(),
        repo_key: repo_key.clone(),
        project: project.clone(),
        title: title.clone(),
        summary: summary.clone(),
        tool_name: tool_name.to_string(),
        command: if is_interactive_question { None } else { command_str.clone() },
        operation: operation.clone(),
        operation_digest: operation_digest.clone(),
        cloud_request_id: None,
        cloud_decision_id: None,
        cloud_runtime_product: None,
        status: "pending".into(),
        decision: None,
        steering_note: None,
        remember_rule: false,
        created_at_ms: now,
        expires_at_ms: now + PERMISSION_WAIT_MS,
        decided_at_ms: None,
        reason: ticket_reason.clone(),
        terminal: terminal_ctx,
        native_options: native_options.clone(),
        permission_suggestions,
        raw_tool_input,
        interactive_question_key,
        selected_option_id: None,
        custom_answer_text: None,
        interactive_answer,
        pty_session_id: None,
    };

    // 1. Register locally right away so Mac Menu Bar updates in < 10ms (works offline too!),
    // while settling any older abandoned pending prompt from the exact same session.
    // If a fresh `PreToolUse` ticket for the exact same tool arrived within 10s, reuse its
    // `local_id` so the Mac HUD upgrades in-place instead of popping a duplicate alert & sound.
    let mut superseded_acks: Vec<(String, String, String, String)> = Vec::new();
    let mut effective_local_id = local_id.clone();
    if let Ok(mut guard) = state.pending_permissions.lock() {
        let mut upgrade_key: Option<String> = None;
        for (k, old) in guard.iter_mut() {
            if matches!(old.status.as_str(), "pending" | "response_window_ended")
                && old.runtime == norm_rt
                && old.session_id == session_id
            {
                if upgrade_key.is_none()
                    && old.status == "pending"
                    && old.event == "PreToolUse"
                    && old.tool_name == tool_name
                    && now.saturating_sub(old.created_at_ms) <= 10_000
                {
                    upgrade_key = Some(k.clone());
                }
                old.status = "answered_elsewhere".into();
                if let Some(ref prod) = old.cloud_runtime_product {
                    superseded_acks.push((
                        prod.clone(),
                        old.native_request_id.clone(),
                        old.session_id.clone(),
                        old.operation_digest.clone(),
                    ));
                }
            }
        }
        if let Some(reuse_id) = upgrade_key {
            effective_local_id = reuse_id;
            ticket.local_id = effective_local_id.clone();
        }
        guard.insert(effective_local_id.clone(), ticket.clone());
    }
    let local_id = effective_local_id;
    persist_pending_alerts(state);
    if !superseded_acks.is_empty() {
        if let Ok(Some(cred_snap)) = state.credentials.load() {
            thread::spawn(move || {
                for (prod, nat_id, sid, dig) in superseded_acks {
                    if let Some(rtc) = cred_snap.runtime_approvals.get(&prod) {
                        let enc = encode_uri_component(&nat_id);
                        let _ = runtime_request(
                            &cred_snap.host,
                            &rtc.secret,
                            "POST",
                            &format!("/api/execution-runtime/requests/{enc}/ack"),
                            Some(&json!({
                                "sessionId": sid,
                                "operationDigest": dig,
                                "status": "answered_elsewhere",
                            })),
                            1_500,
                        );
                    }
                }
            });
        }
    }

    // 2. Publish to cloud `/api/execution-runtime/requests` asynchronously so we NEVER block
    // the 80ms local resolution / peer-disconnect / command-probe loop on Cloud Run HTTP latency.
    let (cloud_tx, cloud_rx) = std::sync::mpsc::channel::<(String, RuntimeApprovalCredential)>();
    if let Ok(Some(mut cred)) = state.credentials.load() {
        let state_bg = Arc::clone(state);
        let local_id_bg = local_id.clone();
        let norm_rt_bg = norm_rt.clone();
        let dev_bg = device_name.to_string();
        let native_id_bg = native_request_id.clone();
        let sess_bg = session_id.clone();
        let kind_bg = ticket_kind.clone();
        let title_bg = title.clone();
        let summary_bg = summary.clone();
        let op_bg = operation.clone();
        let digest_bg = operation_digest.clone();
        let proj_bg = project.clone();
        let reason_bg = ticket_reason.clone();
        let opts_bg = native_options.clone();
        let cwd_bg = cwd.clone();
        let term_bg = ticket.terminal.clone();
        thread::spawn(move || {
            let still_pending = state_bg
                .pending_permissions
                .lock()
                .ok()
                .is_some_and(|g| g.get(&local_id_bg).is_some_and(|t| t.status == "pending"));
            if !still_pending {
                return;
            }
            let rt_cred = if let Some((prod, _)) = approval_mode_for_harness(&norm_rt_bg) {
                if let Some(existing) = cred.runtime_approvals.get(prod).cloned() {
                    Some(existing)
                } else if let Some(session) = cred.companion_session.clone() {
                    let ws = cred.workspace_id;
                    ensure_runtime_approval_paired(
                        &mut cred,
                        &session,
                        ws,
                        &norm_rt_bg,
                        &dev_bg,
                        &state_bg,
                        false,
                    )
                } else {
                    None
                }
            } else {
                None
            };

            let Some(mut rtc) = rt_cred else {
                return;
            };
            let hb_res = runtime_request(
                &cred.host,
                &rtc.secret,
                "POST",
                "/api/execution-runtime/heartbeat",
                Some(&json!({
                    "protocolVersion": 1,
                    "capable": true,
                    "version": env!("CARGO_PKG_VERSION"),
                    "mode": rtc.mode,
                })),
                2_000,
            );
            // Auto-heal once if runtime pairing was revoked in web console while daemon stayed linked.
            if matches!(hb_res, Ok(ref r) if r.status == 401) {
                if let Some(session) = cred.companion_session.clone() {
                    let ws = cred.workspace_id;
                    if let Some(fresh_rtc) = ensure_runtime_approval_paired(
                        &mut cred,
                        &session,
                        ws,
                        &norm_rt_bg,
                        &dev_bg,
                        &state_bg,
                        true,
                    ) {
                        rtc = fresh_rtc;
                    }
                }
            }

            let still_pending_before_post = state_bg
                .pending_permissions
                .lock()
                .ok()
                .is_some_and(|g| g.get(&local_id_bg).is_some_and(|t| t.status == "pending"));
            if !still_pending_before_post {
                return;
            }

            let cloud_expires_at = format_utc_iso_ms(now + PERMISSION_WAIT_MS + 10_000);
            let mut pub_body = json!({
                "nativeRequestId": native_id_bg,
                "sessionId": sess_bg,
                "kind": kind_bg,
                "title": title_bg,
                "summary": summary_bg,
                "operation": op_bg,
                "operationDigest": digest_bg,
                "expiresAt": cloud_expires_at,
            });
            if let (Some(obj), Some(p)) = (pub_body.as_object_mut(), &proj_bg) {
                obj.insert("project".into(), Value::String(p.clone()));
            }
            if let (Some(obj), Some(r)) = (pub_body.as_object_mut(), &reason_bg) {
                obj.insert("reason".into(), Value::String(r.clone()));
            }
            if !opts_bg.is_empty() {
                if let (Some(obj), Ok(nval)) =
                    (pub_body.as_object_mut(), serde_json::to_value(&opts_bg))
                {
                    obj.insert("nativeOptions".into(), nval);
                }
            }
            let suppress_push = crate::desktop_bridge::with_desktop_bridge(|db| {
                db.is_agent_focused(
                    &norm_rt_bg,
                    proj_bg.as_deref(),
                    cwd_bg.as_deref(),
                    term_bg.as_ref(),
                    now_ms(),
                )
            });
            if suppress_push {
                if let Some(obj) = pub_body.as_object_mut() {
                    obj.insert("suppressPush".into(), Value::Bool(true));
                }
            }
            if let Ok(pub_resp) = post_runtime_request_with_fallback(
                &cred.host,
                &rtc.secret,
                &pub_body,
                2_500,
            ) {
                if pub_resp.status == 200 || pub_resp.status == 201 {
                    if let Some(req_id) = pub_resp.body.get("requestId").and_then(Value::as_str) {
                        let mut already_settled = false;
                        if let Ok(mut guard) = state_bg.pending_permissions.lock() {
                            if let Some(stored) = guard.get_mut(&local_id_bg) {
                                stored.cloud_request_id = Some(req_id.to_string());
                                stored.cloud_runtime_product = Some(rtc.product.clone());
                                if stored.status != "pending" {
                                    already_settled = true;
                                }
                            } else {
                                already_settled = true;
                            }
                        }
                        if already_settled {
                            let enc_native = encode_uri_component(&native_id_bg);
                            let _ = runtime_request(
                                &cred.host,
                                &rtc.secret,
                                "POST",
                                &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                                Some(&json!({
                                    "sessionId": sess_bg,
                                    "operationDigest": digest_bg,
                                    "status": "answered_elsewhere",
                                    "detail": "Resolved directly in the terminal or native agent.",
                                })),
                                1_500,
                            );
                        } else {
                            let _ = cloud_tx.send((cred.host.clone(), rtc));
                        }
                    }
                }
            }
        });
    }

    // 3. First-answer-wins wait loop across Mac Menu Bar, Mobile/Web Console, and native terminal.
    let mut cloud_rt: Option<(String, RuntimeApprovalCredential)> = None;
    let deadline_ms = now + PERMISSION_WAIT_MS;
    let mut last_cloud_poll_ms = now;
    let mut last_cmd_probe_ms = now;

    while now_ms() < deadline_ms {
        if state.shutdown.load(std::sync::atomic::Ordering::Relaxed) {
            break;
        }
        if cloud_rt.is_none() {
            if let Ok(ready) = cloud_rx.try_recv() {
                cloud_rt = Some(ready);
            }
        }

        // If the CLI killed/closed `engram-hook` (e.g. user pressed y/n/Esc in terminal
        // or Codex Guardian auto-approved), dismiss within <= 80ms!
        if peer_disconnected.as_mut().map(|probe| probe()).unwrap_or(false) {
            if let Ok(mut guard) = state.pending_permissions.lock() {
                guard.remove(&local_id);
            }
            persist_pending_alerts(state);
            if let Some((host, rtc)) = cloud_rt {
                let enc_native = encode_uri_component(&native_request_id);
                thread::spawn(move || {
                    let _ = runtime_request(
                        &host,
                        &rtc.secret,
                        "POST",
                        &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                        Some(&json!({
                            "sessionId": session_id,
                            "operationDigest": operation_digest,
                            "status": "answered_elsewhere",
                            "detail": "Resolved directly in the terminal or native agent.",
                        })),
                        1_500,
                    );
                });
            }
            return (200, json!({ "decision": "passthrough" }));
        }

        // Check local resolution or terminal cancellation every 80ms.
        if let Ok(mut guard) = state.pending_permissions.lock() {
            if let Some(cur) = guard.get_mut(&local_id) {
                if cur.status == "decided" {
                    let choice = cur.decision.clone().unwrap_or_else(|| "deny".into());
                    let steer = cur.steering_note.clone();
                    let resp_payload = build_hook_decision_payload(cur, &choice, steer.as_deref());
                    cur.status = "returned".into();
                    return (200, resp_payload);
                }
                if matches!(cur.status.as_str(), "answered_elsewhere" | "cancelled") {
                    guard.remove(&local_id);
                    return (200, json!({ "decision": "passthrough" }));
                }
            } else {
                return (200, json!({ "decision": "passthrough" }));
            }
        }

        // If Codex Guardian or the user approved the command directly while the CLI left
        // the background hook open, detect the spawned command PID or completed transcript entry
        // within <= 400ms!
        let cur_now = now_ms();
        if !cmd_needles.is_empty() && cur_now.saturating_sub(last_cmd_probe_ms) >= COMMAND_PROBE_INTERVAL_MS {
            last_cmd_probe_ms = cur_now;
            let live_pids = snapshot_matching_pids(&cmd_needles);
            let started_now = live_pids.iter().any(|pid| !initial_cmd_pids.contains(pid));
            let completed_in_transcript = transcript_probe
                .as_mut()
                .is_some_and(|probe| transcript_shows_command_completed(probe, &cmd_needles));
            if started_now || completed_in_transcript {
                if let Ok(mut guard) = state.pending_permissions.lock() {
                    guard.remove(&local_id);
                }
                persist_pending_alerts(state);
                if let Some((host, rtc)) = cloud_rt {
                    let enc_native = encode_uri_component(&native_request_id);
                    thread::spawn(move || {
                        let _ = runtime_request(
                            &host,
                            &rtc.secret,
                            "POST",
                            &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                            Some(&json!({
                                "sessionId": session_id,
                                "operationDigest": operation_digest,
                                "status": "answered_elsewhere",
                                "detail": "Resolved directly in the terminal or native agent; command execution was observed.",
                            })),
                            1_500,
                        );
                    });
                }
                return (200, json!({ "decision": "passthrough" }));
            }
        }

        // Poll cloud decision every 900ms if published to cloud.
        if let Some((ref host, ref rtc)) = cloud_rt {
            if cur_now.saturating_sub(last_cloud_poll_ms) >= CLOUD_POLL_INTERVAL_MS {
                last_cloud_poll_ms = cur_now;
                let enc_native = encode_uri_component(&native_request_id);
                let enc_sess = encode_uri_component(&session_id);
                let poll_path = format!(
                    "/api/execution-runtime/requests/{enc_native}/decision?sessionId={enc_sess}&operationDigest={operation_digest}"
                );
                if let Ok(poll_res) = runtime_request(host, &rtc.secret, "GET", &poll_path, None, 2_000) {
                    if poll_res.status == 200 {
                        if let Some(dec) = poll_res.body.get("decision").filter(|v| v.is_object()) {
                            let dec_digest = dec
                                .get("operationDigest")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let dec_sess = dec
                                .get("sessionId")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let choice = dec
                                .get("choice")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let dec_id = dec
                                .get("id")
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            let steer = dec
                                .get("steeringNote")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(redact_secrets);
                            let remember = dec
                                .get("rememberRule")
                                .and_then(Value::as_bool)
                                .unwrap_or(false);
                            let dec_option_id = dec
                                .get("optionId")
                                .and_then(Value::as_str)
                                .map(str::trim)
                                .filter(|s| !s.is_empty())
                                .map(str::to_string);

                            if dec_digest == operation_digest
                                && dec_sess == session_id
                                && matches!(choice, "approve" | "deny")
                            {
                                let mut resp_payload = json!({
                                    "decision": choice,
                                    "steeringNote": steer,
                                });
                                let mut is_interactive_q = false;
                                if let Ok(mut guard) = state.pending_permissions.lock() {
                                    if let Some(cur) = guard.get_mut(&local_id) {
                                        cur.status = "returned".into();
                                        cur.decision = Some(choice.to_string());
                                        cur.steering_note = steer.clone();
                                        cur.remember_rule = remember;
                                        cur.cloud_decision_id = dec_id.clone();
                                        cur.selected_option_id = dec_option_id.clone();
                                        if cur.interactive_answer && dec_option_id.as_deref() == Some("custom") {
                                            cur.custom_answer_text = steer.clone();
                                        }
                                        is_interactive_q = cur.interactive_answer;
                                        resp_payload = build_hook_decision_payload(cur, choice, steer.as_deref());
                                    }
                                }
                                if choice == "approve" && !is_interactive_q {
                                    if let Some(ref note) = steer {
                                        enqueue_steer_note(
                                            state,
                                            Some(&norm_rt),
                                            Some(&session_id),
                                            repo_key.as_deref(),
                                            project.as_deref(),
                                            note,
                                            remember,
                                        );
                                    }
                                } else if remember && choice == "deny" {
                                    if let Some(ref note) = steer {
                                        save_steering_rule_to_memory(
                                            state,
                                            Some(&norm_rt),
                                            project.as_deref(),
                                            note,
                                        );
                                    }
                                }
                                if let Some(did) = dec_id {
                                    let host_c = host.clone();
                                    let sec_c = rtc.secret.clone();
                                    let sess_c = session_id.clone();
                                    let dig_c = operation_digest.clone();
                                    let is_deny = choice == "deny";
                                    thread::spawn(move || {
                                        let _ = runtime_request(
                                            &host_c,
                                            &sec_c,
                                            "POST",
                                            &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                                            Some(&json!({
                                                "sessionId": sess_c,
                                                "operationDigest": dig_c,
                                                "decisionId": did,
                                                "status": "returned",
                                            })),
                                            1_500,
                                        );
                                        if is_deny {
                                            let _ = runtime_request(
                                                &host_c,
                                                &sec_c,
                                                "POST",
                                                &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                                                Some(&json!({
                                                    "sessionId": sess_c,
                                                    "operationDigest": dig_c,
                                                    "status": "denied",
                                                })),
                                                1_500,
                                            );
                                        }
                                    });
                                }
                                return (200, resp_payload);
                            }
                        }
                        let st = poll_res
                            .body
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        if matches!(
                            st,
                            "expired" | "cancelled" | "answered_elsewhere" | "response_window_ended"
                        ) {
                            break;
                        }
                    }
                }
            }
        }

        thread::sleep(Duration::from_millis(LOCAL_POLL_INTERVAL_MS));
    }

    // Response window ended without a remote or menu-bar verdict -> fail open to native prompt.
    // For interactive questions/plan reviews, degrade to a non-interactive pending question alert
    // so it stays visible until the terminal settles it.
    if let Ok(mut guard) = state.pending_permissions.lock() {
        if let Some(cur) = guard.get_mut(&local_id) {
            if is_interactive_question {
                cur.interactive_answer = false;
                for opt in &mut cur.native_options {
                    opt.interactive = false;
                }
                cur.expires_at_ms = now_ms() + QUESTION_TTL_MS;
            } else {
                cur.status = "response_window_ended".into();
            }
        }
    }
    if !is_interactive_question {
        if let Some((host, rtc)) = cloud_rt {
            let enc_native = encode_uri_component(&native_request_id);
            thread::spawn(move || {
                let _ = runtime_request(
                    &host,
                    &rtc.secret,
                    "POST",
                    &format!("/api/execution-runtime/requests/{enc_native}/ack"),
                    Some(&json!({
                        "sessionId": session_id,
                        "operationDigest": operation_digest,
                        "status": "response_window_ended",
                    })),
                    1_500,
                );
            });
        }
    }

    (200, json!({ "decision": "passthrough" }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::{load_or_create_hub_token, CredentialStore};
    use crate::store::EncryptedLocalStore;
    use std::collections::HashMap;
    use std::fs;
    use std::sync::{
        atomic::{AtomicBool, AtomicI64},
        Mutex,
    };

    #[test]
    fn canonical_digest_matches_gateway_sha256_exact_vector() {
        let op = json!({
            "tool": "Bash",
            "cwd": "/work/engram",
            "command": "bun test",
            "arguments": { "command": "bun test" }
        });
        assert_eq!(
            canonical_operation_json(&op),
            r#"{"arguments":{"command":"bun test"},"command":"bun test","cwd":"/work/engram","tool":"Bash"}"#
        );
        let expected_sha = compute_operation_digest(&json!({
            "arguments": { "command": "bun test" },
            "command": "bun test",
            "cwd": "/work/engram",
            "tool": "Bash"
        }));
        assert_eq!(compute_operation_digest(&op), expected_sha);
        assert_eq!(expected_sha.len(), 64);
    }

    #[test]
    fn pretool_risk_classifier_allows_benign_and_gates_high_impact() {
        assert!(!is_high_impact_pretool("Bash", Some("ls -la")));
        assert!(!is_high_impact_pretool("Bash", Some("git status")));
        assert!(!is_high_impact_pretool("Bash", Some("bun test test/actions.test.ts")));
        assert!(!is_high_impact_pretool("Read", None));

        assert!(is_high_impact_pretool("Bash", Some("git push --force origin main")));
        assert!(is_high_impact_pretool("Bash", Some("rm -rf ./dist")));
        assert!(is_high_impact_pretool("Bash", Some("npm publish --access public")));
        assert!(is_high_impact_pretool("Bash", Some("sudo launchctl unload foo")));
    }

    #[test]
    fn local_permission_hook_blocks_until_menu_bar_resolves_with_steer_and_rule() {
        let tmp = std::env::temp_dir().join(format!("engram-rc-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [13u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let waiter_state = Arc::clone(&state);
        let dir_str = tmp.to_string_lossy().to_string();
        let handle = thread::spawn(move || {
            handle_permission_hook(
                &waiter_state,
                json!({
                    "runtime": "codex",
                    "event": "PermissionRequest",
                    "session_id": "sess_codex_99",
                    "cwd": dir_str,
                    "tool_name": "Bash",
                    "tool_input": { "command": "git push origin main" }
                })
                .to_string()
                .as_bytes(),
                "Test Mac",
            )
        });

        // Wait up to 1s for the ticket to appear in Menu Bar overview list.
        let mut ticket_id = String::new();
        let mut ticket_digest = String::new();
        for _ in 0..40 {
            let (items, _) = list_local_pending_approvals_json(&state);
            if let Some(first) = items.first() {
                ticket_id = first.get("id").and_then(Value::as_str).unwrap().to_string();
                ticket_digest = first
                    .get("operationDigest")
                    .and_then(Value::as_str)
                    .unwrap()
                    .to_string();
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        assert!(!ticket_id.is_empty(), "Pending permission ticket must appear immediately");

        // Resolve from Menu Bar with a steering instruction + rememberRule=true!
        let (rcode, rbody) = resolve_local_or_cloud_permission(
            &state,
            &ticket_id,
            "deny",
            Some(&ticket_digest),
            Some("Run cargo test before pushing"),
            true,
            None,
            None,
        );
        assert_eq!(rcode, 200);
        assert_eq!(rbody.get("resolvedLocally").and_then(Value::as_bool), Some(true));

        let (hcode, hresp) = handle.join().unwrap();
        assert_eq!(hcode, 200);
        assert_eq!(hresp.get("decision").and_then(Value::as_str), Some("deny"));
        assert_eq!(
            hresp.get("steeringNote").and_then(Value::as_str),
            Some("Run cargo test before pushing")
        );

        // Verify rememberRule enqueued a durable `remember` conventions entry in WAL!
        let wal = state.store.due_wal_items(10).unwrap();
        assert!(wal.iter().any(|w| w.tool_name == "remember" && w.arguments_json.contains("Run cargo test before pushing")));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn peer_disconnect_and_orphan_reconciler_clear_stale_menu_bar_cards() {
        assert_eq!(format_utc_iso_ms(1797232483455), "2026-12-14T07:14:43.455Z");

        let tmp = std::env::temp_dir().join(format!("engram-rc-eof-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [17u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let disconnected = Arc::new(AtomicBool::new(false));
        let disc_clone = Arc::clone(&disconnected);
        let waiter_state = Arc::clone(&state);
        let dir_str = tmp.to_string_lossy().to_string();
        let handle = thread::spawn(move || {
            let mut probe = || disc_clone.load(std::sync::atomic::Ordering::Relaxed);
            handle_permission_hook_with_probe(
                &waiter_state,
                json!({
                    "runtime": "codex",
                    "event": "PermissionRequest",
                    "session_id": "sess_eof_1",
                    "cwd": dir_str,
                    "tool_name": "Bash",
                    "tool_input": { "command": "curl https://example.com/health" }
                })
                .to_string()
                .as_bytes(),
                "Test Mac",
                Some(&mut probe),
            )
        });

        for _ in 0..40 {
            let (items, _) = list_local_pending_approvals_json(&state);
            if !items.is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert_eq!(list_local_pending_approvals_json(&state).0.len(), 1);

        // Simulate terminal answering / killing `engram-hook` socket -> must clear within <150ms!
        disconnected.store(true, std::sync::atomic::Ordering::Relaxed);
        let (code, resp) = handle.join().unwrap();
        assert_eq!(code, 200);
        assert_eq!(resp.get("decision").and_then(Value::as_str), Some("passthrough"));
        assert!(list_local_pending_approvals_json(&state).0.is_empty());

        // Verify orphan reconciler filters own `hook_*` cloud requests without an active local waiter,
        // while keeping genuine remote/OpenClaw requests.
        let mut cred = RootCredential::default();
        cred.host = "http://127.0.0.1:1".into();
        cred.runtime_approvals.insert(
            "codex".into(),
            RuntimeApprovalCredential {
                runtime_id: "ert_own11111111111111111111111111111".into(),
                secret: "epr_dummy".into(),
                product: "codex".into(),
                mode: "codex-permission-hook".into(),
                host_name: "Test Mac".into(),
                profile: "Menu Bar".into(),
            },
        );
        let local_set = std::collections::HashSet::new();
        let orphan_cloud = json!({
            "id": "ear_6498f893128343038eb51059b6feb4d9",
            "runtimeId": "ert_own11111111111111111111111111111",
            "nativeRequestId": "hook_04b122e525a29a2ce483bb30",
            "sessionId": "01a2691f",
            "operationDigest": "6a302fe8b864d466482e83aefda7ab0f45587c25d9a04bf95e84d9d7699869e2"
        });
        assert!(!reconcile_or_keep_cloud_attention_item(&state, &cred, &local_set, &orphan_cloud));

        let remote_openclaw = json!({
            "id": "ear_remote99999999999999999999999999",
            "runtimeId": "ert_remote22222222222222222222222222",
            "nativeRequestId": "openclaw_req_1",
            "sessionId": "oc_sess_1",
            "operationDigest": "6a302fe8b864d466482e83aefda7ab0f45587c25d9a04bf95e84d9d7699869e2"
        });
        assert!(reconcile_or_keep_cloud_attention_item(&state, &cred, &local_set, &remote_openclaw));

        // Own pending local ticket matched by `nativeRequestId` (before cloud_request_id backfill)
        // must backfill cloud_request_id and return false so overview never duplicates it!
        state.pending_permissions.lock().unwrap().insert(
            "lqn_active_1".into(),
            LocalPermissionTicket {
                local_id: "lqn_active_1".into(),
                native_request_id: "hook_active1111111111111111".into(),
                kind: "question".into(),
                runtime: "claude-code".into(),
                agent_label: "Claude Code".into(),
                event: "PreToolUse".into(),
                session_id: "sess_dup_check".into(),
                cwd: Some("/work/engram".into()),
                repo_key: Some("/work/engram".into()),
                project: Some("engram".into()),
                title: "Question".into(),
                summary: "Ship now?".into(),
                tool_name: "AskUserQuestion".into(),
                command: None,
                operation: json!({"tool":"AskUserQuestion"}),
                operation_digest: "6a302fe8b864d466482e83aefda7ab0f45587c25d9a04bf95e84d9d7699869e2".into(),
                cloud_request_id: None,
                cloud_decision_id: None,
                cloud_runtime_product: None,
                status: "pending".into(),
                decision: None,
                steering_note: None,
                remember_rule: false,
                created_at_ms: now_ms(),
                expires_at_ms: now_ms() + 60_000,
                decided_at_ms: None,
                reason: None,
                terminal: None,
                native_options: Vec::new(),
                permission_suggestions: Vec::new(),
                raw_tool_input: None,
                interactive_question_key: None,
                selected_option_id: None,
                custom_answer_text: None,
                interactive_answer: false,
                pty_session_id: None,
            },
        );
        let active_cloud_dup = json!({
            "id": "ear_active1111111111111111111111111",
            "runtimeId": "ert_own11111111111111111111111111111",
            "nativeRequestId": "hook_active1111111111111111",
            "sessionId": "sess_dup_check",
            "operationDigest": "6a302fe8b864d466482e83aefda7ab0f45587c25d9a04bf95e84d9d7699869e2"
        });
        assert!(!reconcile_or_keep_cloud_attention_item(&state, &cred, &local_set, &active_cloud_dup));
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lqn_active_1").and_then(|t| t.cloud_request_id.as_deref()),
            Some("ear_active1111111111111111111111111")
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn post_window_and_mcp_resolutions_settle_tickets_cleanly() {
        assert_eq!(command_probe_needle(Some("ls")), None);
        assert_eq!(
            command_probe_needle(Some("  curl   --silent  https://example.com/api/health \n echo ok")),
            Some("curl --silent https://example.com/api/health".to_string())
        );

        let tmp = std::env::temp_dir().join(format!("engram-rc-postwin-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [19u8; 32]).unwrap();
        let state = HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: load_or_create_hub_token(&tmp).unwrap(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        };

        let now = now_ms();
        let base_ticket = LocalPermissionTicket {
            local_id: "lpr_postwin_1".into(),
            native_request_id: "hook_postwin_1".into(),
            kind: "permission".into(),
            runtime: "codex".into(),
            agent_label: "Codex".into(),
            event: "PermissionRequest".into(),
            session_id: "sess_pw_1".into(),
            cwd: Some("/work/engram".into()),
            repo_key: Some("/work/engram".into()),
            project: Some("engram".into()),
            title: "Run command".into(),
            summary: "bun test".into(),
            tool_name: "Bash".into(),
            command: Some("bun test".into()),
            operation: json!({"tool": "Bash", "command": "bun test"}),
            operation_digest: "a".repeat(64),
            cloud_request_id: Some("ear_pw_1".into()),
            cloud_decision_id: None,
            cloud_runtime_product: None,
            status: "response_window_ended".into(),
            decision: None,
            steering_note: None,
            remember_rule: false,
            created_at_ms: now - 90_000,
            expires_at_ms: now - 5_000,
            decided_at_ms: None,
            reason: None,
            terminal: None,
            native_options: Vec::new(),
            permission_suggestions: Vec::new(),
            raw_tool_input: None,
            interactive_question_key: None,
            selected_option_id: None,
            custom_answer_text: None,
            interactive_answer: false,
            pty_session_id: None,
        };

        // 1. Post-window ticket transitions to answered_elsewhere when user resolves in terminal (`PostToolUse` / `PostToolUseFailure` / `Stop`).
        state.pending_permissions.lock().unwrap().insert("lpr_postwin_1".into(), base_ticket.clone());
        on_lifecycle_hook_settle_permissions(&state, "codex", Some("sess_pw_1"), "PostToolUseFailure");
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lpr_postwin_1").unwrap().status,
            "answered_elsewhere"
        );

        // 2. Post-window ticket transitions to answered_elsewhere on Stop (e.g. user pressed Esc in terminal).
        let mut stop_ticket = base_ticket.clone();
        stop_ticket.local_id = "lpr_postwin_2".into();
        state.pending_permissions.lock().unwrap().insert("lpr_postwin_2".into(), stop_ticket);
        on_lifecycle_hook_settle_permissions(&state, "codex", Some("sess_pw_1"), "Stop");
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lpr_postwin_2").unwrap().status,
            "answered_elsewhere"
        );

        // 3. Post-window ticket transitions to cancelled on SessionEnd.
        let mut end_ticket = base_ticket.clone();
        end_ticket.local_id = "lpr_postwin_3".into();
        state.pending_permissions.lock().unwrap().insert("lpr_postwin_3".into(), end_ticket);
        on_lifecycle_hook_settle_permissions(&state, "codex", Some("sess_pw_1"), "SessionEnd");
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lpr_postwin_3").unwrap().status,
            "cancelled"
        );

        // 4. Subsequent MCP call from the agent settles a post-window or older pending ticket for that project.
        let mut mcp_ticket = base_ticket;
        mcp_ticket.local_id = "lpr_postwin_4".into();
        state.pending_permissions.lock().unwrap().insert("lpr_postwin_4".into(), mcp_ticket);
        on_mcp_call_settle_permissions(&state, "codex", &json!({"project": "other-repo"}));
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lpr_postwin_4").unwrap().status,
            "response_window_ended"
        );
        on_mcp_call_settle_permissions(&state, "codex", &json!({"project": "engram"}));
        assert_eq!(
            state.pending_permissions.lock().unwrap().get("lpr_postwin_4").unwrap().status,
            "answered_elsewhere"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn exact_question_extraction_dedup_and_lifecycle_clearing() {
        // 1. AskUserQuestion parses exact prompt + options.
        let (title, summary, opts) = extract_ask_user_question_text(&json!({
            "questions": [{
                "header": "Deployment target",
                "question": "Should we switch every local agent to production cloud?",
                "options": [
                    { "label": "Yes, prod only" },
                    { "label": "Keep local dev" }
                ]
            }]
        }));
        assert_eq!(title, "Deployment target");
        assert!(summary.contains("Should we switch every local agent to production cloud?"));
        assert!(summary.contains("Options: Yes, prod only · Keep local dev"));
        assert_eq!(opts, vec!["Yes, prod only", "Keep local dev"]);

        // 2. Stop question detector captures closing questions + options and rejects URLs/code/non-questions.
        assert_eq!(
            extract_direct_question_from_stop(
                "All checks passed.\n\nWhich rollout option do you want?\n1. Cloud only\n2. Dual mode"
            )
            .as_deref(),
            Some("Which rollout option do you want?\n1. Cloud only\n2. Dual mode")
        );
        assert_eq!(
            extract_direct_question_from_stop(
                "Deployed https://engram.ani.computer/app?tab=inbox cleanly."
            ),
            None
        );
        assert_eq!(
            extract_direct_question_from_stop(
                "Updated logic:\n```ts\nconst ok = ready ? 1 : 0;\n```\nTests pass."
            ),
            None
        );
        assert_eq!(
            extract_direct_question_from_stop(
                "Why did it fail?\nFound the bug.\nPatched file A.\nUpdated tests.\nEverything is green."
            ),
            None
        );

        // 3. End-to-end local registration, deduplication, steer/dismiss, and auto-clear on UserPromptSubmit.
        let tmp = std::env::temp_dir().join(format!(
            "engramd_question_test_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [7u8; 32]).unwrap();
        let creds = CredentialStore::new(tmp.clone());
        let state = Arc::new(HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let (code, resp) = handle_permission_hook(
            &state,
            &serde_json::to_vec(&json!({
                "runtime": "claude-code",
                "event": "PreToolUse",
                "session_id": "sess_q_1",
                "tool_name": "AskUserQuestion",
                "tool_input": {
                    "questions": [{
                        "header": "Target",
                        "question": "Deploy to production now?",
                        "options": [{ "label": "Yes" }, { "label": "Wait" }]
                    }]
                },
                "cwd": "/work/engram"
            }))
            .unwrap(),
            "Test Mac",
        );
        assert_eq!(code, 200);
        assert_eq!(resp["decision"].as_str(), Some("passthrough"));

        let (items, _) = list_local_pending_approvals_json(&state);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["kind"].as_str(), Some("question"));
        assert!(items[0]["subtitle"].as_str().unwrap().contains("Deploy to production now?"));

        // Follow-up generic idle Notification within 20s must not duplicate the exact question!
        let dup = publish_native_question_alert(
            Some(&state),
            &state,
            "claude-code",
            "Notification",
            Some("sess_q_1"),
            Some("/work/engram"),
            None,
            "Notification",
            "Claude Code",
            "Claude is waiting for your input",
            Vec::new(),
            QuestionAlertContext::default(),
            "Test Mac",
        );
        assert!(dup.is_none());

        // Answering in terminal (`UserPromptSubmit`) clears the pending question automatically.
        on_lifecycle_hook_settle_permissions(&state, "claude-code", Some("sess_q_1"), "UserPromptSubmit");
        let (items_after, _) = list_local_pending_approvals_json(&state);
        assert!(items_after.is_empty());

        // Stop hook with a closing question publishes a fresh question, and dismiss + steer queues the steer note.
        let (stop_code, _) = state.handle_hook_with_arc(
            Some(&state),
            &serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "Stop",
                "session_id": "sess_q_2",
                "cwd": "/work/engram",
                "last_assistant_message": "Done staging.\n\nShould I activate traffic on engram.ani.computer now?"
            }))
            .unwrap(),
        );
        assert_eq!(stop_code, 200);
        let (codex_items, _) = list_local_pending_approvals_json(&state);
        assert_eq!(codex_items.len(), 1);
        assert_eq!(codex_items[0]["kind"].as_str(), Some("question"));
        let q_id = codex_items[0]["id"].as_str().unwrap().to_string();

        let (d_code, d_resp) = dismiss_local_or_cloud_question(
            &state,
            &q_id,
            Some("Yes, activate traffic right away."),
            false,
            false,
        );
        assert_eq!(d_code, 200);
        assert_eq!(d_resp["dismissed"].as_bool(), Some(true));
        assert!(list_local_pending_approvals_json(&state).0.is_empty());
        assert_eq!(state.pending_steers.lock().unwrap().len(), 1);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn extract_direct_question_catches_decision_requests_without_question_mark_and_ignores_verdicts() {
        let decision_msg = "That's real money on every merchant signup, though. So it needs your decision, and it should be recorded in DECISIONS.md.\n\nThe bigger point is cost. If you want, I can re-cost that option against this one before we automate any purchases.";
        let extracted = extract_direct_question_from_stop(decision_msg).expect("should detect explicit decision request");
        assert!(extracted.contains("needs your decision"));
        assert!(extracted.contains("re-cost that option"));

        let confirmation_msg = "Proof heading changed to tie the numbers to the vision.\n\nIf this reads right, the next step is putting it into lander.ts on a local branch.";
        assert!(extract_direct_question_from_stop(confirmation_msg).is_some());

        let approved_msg = "Before merging, run pnpm test:fast so the stamp digest is confirmed.\n\nVERDICT: APPROVED";
        assert_eq!(extract_direct_question_from_stop(approved_msg), None);

        let clean_done = "Targeted suite: 458 passed, 0 failed.";
        assert_eq!(extract_direct_question_from_stop(clean_done), None);
    }

    #[test]
    fn mcp_call_from_sibling_session_never_clears_claude_question() {
        let tmp = std::env::temp_dir().join(format!(
            "engramd_mcp_question_protect_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [9u8; 32]).unwrap();
        let creds = CredentialStore::new(tmp.clone());
        let state = Arc::new(HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let qid = publish_native_question_alert(
            Some(&state),
            &state,
            "claude-code",
            "Stop",
            Some("sess_ghostty_commerce"),
            Some("/tmp/commerce"),
            Some("commerce"),
            "Stop",
            "Claude Code needs your input",
            "So it needs your decision before we automate any purchases.",
            Vec::new(),
            QuestionAlertContext::default(),
            "Test Mac",
        )
        .expect("question published");

        on_mcp_call_settle_permissions(&state, "claude-code", &json!({ "project": "commerce" }));

        let (items, _) = list_local_pending_approvals_json(&state);
        assert_eq!(items.len(), 1);
        assert_eq!(items[0]["id"].as_str(), Some(qid.as_str()));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn antigravity_ask_question_string_options_and_pre_invocation_settle() {
        let (title, summary, opts) = extract_ask_user_question_text(&json!({
            "questions": [{
                "question": "Which direction do you prefer?",
                "options": ["Classic Click Wheel", "Cyberdeck Pad"]
            }]
        }));
        assert_eq!(title, "Agent question");
        assert!(summary.contains("Which direction do you prefer?"));
        assert_eq!(opts, vec!["Classic Click Wheel", "Cyberdeck Pad"]);
        assert_eq!(approval_mode_for_harness("antigravity"), Some(("antigravity", "antigravity-hook")));

        let tmp = std::env::temp_dir().join(format!("engramd-agy-settle-{}", now_ms()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [9u8; 32]).unwrap();
        let creds = CredentialStore::new(tmp.clone());
        let state = Arc::new(HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let qid = publish_native_question_alert(
            Some(&state),
            &state,
            "antigravity",
            "Stop",
            Some("conv_agy_1"),
            Some("/tmp/engram"),
            Some("engram"),
            "Stop",
            "Antigravity asked a question",
            "Which direction feels strongest?",
            Vec::new(),
            QuestionAlertContext::default(),
            "Test Mac",
        )
        .expect("question published");
        assert_eq!(list_local_pending_approvals_json(&state).0[0]["id"].as_str(), Some(qid.as_str()));

        on_lifecycle_hook_settle_permissions(&state, "antigravity", Some("conv_agy_1"), "PreInvocation");
        assert!(list_local_pending_approvals_json(&state).0.is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn builds_resolves_and_filters_exact_claude_native_options() {
        let sugg = json!([
            {
                "type": "addRules",
                "behavior": "allow",
                "destination": "localSettings",
                "rules": [{ "toolName": "Bash", "ruleContent": "npm test" }]
            },
            {
                "type": "setMode",
                "mode": "acceptEdits",
                "destination": "session"
            },
            {
                "type": "addRules",
                "behavior": "allow",
                "destination": "localSettings",
                "rules": [{ "toolName": "Bash", "ruleContent": "export API_KEY=sk-1234567890abcdef1234567890abcdef" }]
            }
        ]);
        let (opts, kept) = build_permission_native_options("claude-code", "PermissionRequest", Some(&sugg));
        assert_eq!(opts.len(), 4); // Allow, Always allow Bash(npm test), Allow all edits, Deny (secret dropped)
        assert_eq!(opts[0].id, "approve");
        assert_eq!(opts[0].label, "Allow");
        assert_eq!(opts[1].id, "suggestion:0");
        assert_eq!(opts[1].label, "Always allow Bash(npm test)");
        assert_eq!(opts[1].description.as_deref(), Some("In this project"));
        assert_eq!(opts[2].id, "suggestion:1");
        assert_eq!(opts[2].label, "Allow all edits");
        assert_eq!(opts[2].description.as_deref(), Some("For this session"));
        assert_eq!(opts[3].id, "deny");
        assert_eq!(kept.len(), 2);

        // Codex must never fabricate extra options even if suggestions are passed.
        let (codex_opts, codex_kept) = build_permission_native_options("codex", "PermissionRequest", Some(&sugg));
        assert_eq!(codex_opts.len(), 2);
        assert!(codex_kept.is_empty());

        // End-to-end suggestion:0 resolution returns exact updatedPermissions JSON.
        let tmp = std::env::temp_dir().join(format!("engramd-native-opts-{}", now_ms()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();
        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [11u8; 32]).unwrap();
        let creds = CredentialStore::new_isolated_for_test(tmp.clone());
        let state = Arc::new(HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        let waiter = Arc::clone(&state);
        let handle = thread::spawn(move || {
            handle_permission_hook(
                &waiter,
                &serde_json::to_vec(&json!({
                    "runtime": "claude-code",
                    "event": "PermissionRequest",
                    "session_id": "sess_cc_opts",
                    "cwd": "/tmp/engram",
                    "tool_name": "Bash",
                    "tool_input": { "command": "npm test" },
                    "permission_suggestions": sugg,
                }))
                .unwrap(),
                "Test Mac",
            )
        });
        let mut tid = String::new();
        for _ in 0..40 {
            let (items, _) = list_local_pending_approvals_json(&state);
            if let Some(first) = items.first() {
                tid = first["id"].as_str().unwrap().to_string();
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!tid.is_empty());

        // Out-of-range suggestion index rejected with 400.
        let (bad_code, _) = resolve_local_or_cloud_permission(&state, &tid, "approve", None, None, false, Some("suggestion:9"), None);
        assert_eq!(bad_code, 400);

        let (ok_code, _) = resolve_local_or_cloud_permission(&state, &tid, "approve", None, None, false, Some("suggestion:0"), None);
        assert_eq!(ok_code, 200);
        let (hcode, hresp) = handle.join().unwrap();
        assert_eq!(hcode, 200);
        assert_eq!(hresp["decision"].as_str(), Some("approve"));
        assert_eq!(hresp["updatedPermissions"][0]["rules"][0]["ruleContent"].as_str(), Some("npm test"));

        // Interactive AskUserQuestion on Claude PermissionRequest resolves updatedInput.answers.
        let waiter_q = Arc::clone(&state);
        let handle_q = thread::spawn(move || {
            handle_permission_hook(
                &waiter_q,
                &serde_json::to_vec(&json!({
                    "runtime": "claude-code",
                    "event": "PermissionRequest",
                    "session_id": "sess_cc_ask",
                    "cwd": "/tmp/engram",
                    "tool_name": "AskUserQuestion",
                    "tool_input": {
                        "questions": [{
                            "header": "Mode",
                            "question": "Which deploy mode?",
                            "options": [
                                { "label": "Canary", "description": "Roll out to 10% first" },
                                { "label": "Full", "description": "Roll out to 100%" }
                            ],
                            "multiSelect": false
                        }]
                    }
                }))
                .unwrap(),
                "Test Mac",
            )
        });
        let mut qid = String::new();
        for _ in 0..40 {
            let (items, _) = list_local_pending_approvals_json(&state);
            if let Some(first) = items.first() {
                qid = first["id"].as_str().unwrap().to_string();
                assert_eq!(first["nativeOptions"][0]["interactive"].as_bool(), Some(true));
                assert_eq!(first["nativeOptions"][0]["description"].as_str(), Some("Roll out to 10% first"));
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(!qid.is_empty());
        let (qcode, _) = resolve_local_or_cloud_permission(&state, &qid, "approve", None, None, false, Some("answer:1"), None);
        assert_eq!(qcode, 200);
        let (qhcode, qhresp) = handle_q.join().unwrap();
        assert_eq!(qhcode, 200);
        assert_eq!(qhresp["updatedInput"]["answers"]["Which deploy mode?"].as_str(), Some("Full"));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn is_valid_session_id_and_claude_idle_steer_guards() {
        let valid_dir = std::env::temp_dir();
        let rel_dir = Path::new("relative/dir");
        let missing_dir = Path::new("/nonexistent/engram-steer-test-dir");

        // Strict session ID validation.
        assert!(is_valid_session_id("abc-123_XYZ"));
        assert!(is_valid_session_id(&"z".repeat(128)));
        for bad in [
            "",
            "-leading-dash",
            "../escape",
            "a/b",
            "a b",
            "a\0b",
            &"z".repeat(129),
        ] {
            assert!(!is_valid_session_id(bad), "expected reject for {bad:?}");
        }

        // Allowed only for idle/waiting claude-code with valid sid, existing abs cwd, no gate, no taint.
        assert!(should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-2"),
            Some(&valid_dir),
            Some("waiting"),
            false,
            false,
        ));

        // Blocked cases.
        assert!(!should_dispatch_claude_idle_steer(
            Some("codex"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("working"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("running"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("idle"),
            true,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(&valid_dir),
            Some("idle"),
            false,
            true,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("../bad"),
            Some(&valid_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("-bad"),
            Some(&valid_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(rel_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            Some("sess_ok-1"),
            Some(missing_dir),
            Some("idle"),
            false,
            false,
        ));
        assert!(!should_dispatch_claude_idle_steer(
            Some("claude-code"),
            None,
            Some(&valid_dir),
            Some("idle"),
            false,
            false,
        ));
    }

    #[test]
    fn audit_steer_writes_metadata_only_with_private_mode() {
        use std::os::unix::fs::MetadataExt;
        let tmp = std::env::temp_dir().join(format!("engram-audit-steer-{}", random_hex_id("t")));
        fs::create_dir_all(&tmp).unwrap();
        audit_steer(&tmp, "claude-code", "sess_123", "ok");
        let path = tmp.join(crate::host_catalog::AUDIT_FILE);
        let meta = path.symlink_metadata().unwrap();
        assert_eq!(meta.mode() & 0o777, 0o600);
        let content = fs::read_to_string(&path).unwrap();
        let val: Value = serde_json::from_str(content.trim()).unwrap();
        assert_eq!(val["action"], "idle_steer");
        assert_eq!(val["runtime"], "claude-code");
        assert_eq!(val["sessionId"], "sess_123");
        assert_eq!(val["result"], "ok");
        assert!(val.get("prompt").is_none());
        assert!(val.get("message").is_none());
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn claude_steer_guards_active_unique_and_inflight_reservation() {
        let now = 1_000_000_i64;
        assert!(is_active_steer_session(now - 1_000, "Stop", None, now));
        assert!(!is_active_steer_session(now - 11 * 60_000, "Stop", None, now));
        assert!(!is_active_steer_session(now - 1_000, "SessionEnd", None, now));
        assert!(!is_active_steer_session(now - 1_000, "Stop", Some(now - 500), now));
        assert!(is_active_steer_session(now - 1_000, "Stop", Some(now - 2_000), now));

        let rows = [
            ("a", Some("sid-1"), "repo-a", Some("engram")),
            ("b", Some("sid-2"), "repo-b", Some("engram")),
            ("c", Some("sid-3"), "repo-c", Some("inference")),
        ];
        // Ambiguous project-only match returns None; unique project match succeeds; no selector returns None.
        assert_eq!(select_claude_steer_target(rows, None, None, None), None);
        assert_eq!(select_claude_steer_target(rows, None, None, Some("engram")), None);
        assert_eq!(select_claude_steer_target(rows, None, None, Some("inference")), Some("c"));
        assert_eq!(select_claude_steer_target(rows, Some("sid-2"), None, None), Some("b"));
        // Explicit session ID must still fail when repo/project disagrees.
        assert_eq!(select_claude_steer_target(rows, Some("sid-2"), Some("repo-a"), None), None);
        assert_eq!(select_claude_steer_target(rows, Some("sid-2"), None, Some("inference")), None);

        let sid = random_hex_id("inflight");
        let g1 = try_reserve_claude_steer(&sid);
        assert!(g1.is_some());
        assert!(try_reserve_claude_steer(&sid).is_none());
        drop(g1);
        assert!(try_reserve_claude_steer(&sid).is_some());
    }

    #[test]
    fn live_process_claude_session_idle_heuristic_uses_transcript_staleness() {
        let tmp = std::env::temp_dir().join(format!("engram-idle-heur-{}", random_hex_id("t")));
        let cwd = tmp.join("repo");
        let proj = tmp.join(".claude/projects").join(cwd.to_string_lossy().replace('/', "-"));
        fs::create_dir_all(&cwd).unwrap();
        fs::create_dir_all(&proj).unwrap();
        let sid = "sess_idle_check";
        let now = now_ms();

        // Already idle or waiting -> always true.
        assert!(is_claude_session_likely_idle(&tmp, &cwd, sid, "idle", "Stop", now));
        assert!(is_claude_session_likely_idle(&tmp, &cwd, sid, "waiting", "Notification", now));
        // Hook-driven working session -> never treated as idle.
        assert!(!is_claude_session_likely_idle(&tmp, &cwd, sid, "working", "PreToolUse", now));
        // OS-discovered LiveProcess with no transcript yet -> likely idle.
        assert!(is_claude_session_likely_idle(&tmp, &cwd, sid, "working", "LiveProcess", now));

        // Freshly written transcript -> actively working (false).
        let jsonl = proj.join(format!("{sid}.jsonl"));
        fs::write(&jsonl, "{\"type\":\"user\"}\n").unwrap();
        assert!(!is_claude_session_likely_idle(&tmp, &cwd, sid, "working", "LiveProcess", now));
        // Stale transcript (>= 5s old relative to now_ms) -> likely idle (true).
        assert!(is_claude_session_likely_idle(&tmp, &cwd, sid, "working", "LiveProcess", now + 6_000));

        let res = SteerDispatchResult {
            id: "steer_1".into(),
            mode: SteerDispatchMode::DispatchedClaudeResume,
        };
        assert_eq!(res.mode, SteerDispatchMode::DispatchedClaudeResume);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn steer_failure_notice_queue_is_bounded_and_matches_session() {
        let _guard = TEST_STEER_FAILURE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let sid_a = random_hex_id("sf_a");
        let sid_b = random_hex_id("sf_b");
        let cmd_a = random_hex_id("cmd_a");
        let cmd_b = random_hex_id("cmd_b");
        push_steer_failure(
            sid_a.clone(),
            Some("org/a".into()),
            cmd_a.clone(),
            "Claude Code steering turn failed — queued for next tool turn",
        );
        push_steer_failure(
            sid_b.clone(),
            Some("org/b".into()),
            cmd_b.clone(),
            "Claude Code steering turn timed out — queued for next tool turn",
        );
        let mut only_a = HashSet::new();
        only_a.insert(sid_a.clone());
        let peeked_a = peek_steer_failures_matching(&only_a);
        assert_eq!(peeked_a.len(), 1);
        assert_eq!(peeked_a[0].repo_key.as_deref(), Some("org/a"));
        // Non-destructive peek preserves notice for other attached peers.
        assert_eq!(peek_steer_failures_matching(&only_a).len(), 1);
        let drained_a = take_steer_failures_matching(&only_a);
        assert_eq!(drained_a.len(), 1);
        assert_eq!(drained_a[0].session_id, sid_a);
        assert_eq!(drained_a[0].command_id_hex, cmd_a);
        assert!(drained_a[0].message.contains("failed"));

        // Notice for sid_b remains until matched.
        let mut only_b = HashSet::new();
        only_b.insert(sid_b.clone());
        let drained_b = take_steer_failures_matching(&only_b);
        assert_eq!(drained_b.len(), 1);
        assert_eq!(drained_b[0].session_id, sid_b);
        assert_eq!(drained_b[0].command_id_hex, cmd_b);
        assert!(drained_b[0].message.contains("timed out"));

        // Bound check: cap at MAX_STEER_FAILURES.
        let overflow_sid = random_hex_id("sf_cap");
        for i in 0..(MAX_STEER_FAILURES + 10) {
            push_steer_failure(
                overflow_sid.clone(),
                None,
                format!("cmd{i:04}"),
                "Claude Code steering turn failed — queued for next tool turn",
            );
        }
        let mut only_cap = HashSet::new();
        only_cap.insert(overflow_sid);
        let drained_cap = take_steer_failures_matching(&only_cap);
        assert_eq!(drained_cap.len(), MAX_STEER_FAILURES);
        assert_eq!(drained_cap[0].command_id_hex, "cmd0010");
        assert_eq!(
            drained_cap[MAX_STEER_FAILURES - 1].command_id_hex,
            format!("cmd{:04}", MAX_STEER_FAILURES + 9)
        );
    }

    #[test]
    fn antigravity_and_codex_idle_steer_guards_and_concurrency() {
        let tmp = std::env::temp_dir().join(format!("engramd-agy-codex-guards-{}", now_ms()));
        let _ = fs::remove_dir_all(&tmp);
        let cwd = tmp.join("repo");
        fs::create_dir_all(&cwd).unwrap();

        // Antigravity guard requires CLI brain directory + idle state + no gate/taint.
        assert!(should_dispatch_antigravity_idle_steer(
            Some("antigravity"),
            Some("conv-cli-1"),
            Some(&cwd),
            Some("idle"),
            false,
            false,
            true,
        ));
        assert!(!should_dispatch_antigravity_idle_steer(
            Some("antigravity"),
            Some("conv-desktop-1"),
            Some(&cwd),
            Some("idle"),
            false,
            false,
            false,
        ));
        assert!(!should_dispatch_antigravity_idle_steer(
            Some("antigravity"),
            Some("conv-cli-1"),
            Some(&cwd),
            Some("working"),
            false,
            false,
            true,
        ));
        assert!(!should_dispatch_antigravity_idle_steer(
            Some("antigravity"),
            Some("conv-cli-1"),
            Some(&cwd),
            Some("idle"),
            true,
            false,
            true,
        ));
        assert!(!should_dispatch_antigravity_idle_steer(
            Some("antigravity"),
            Some("conv-cli-1"),
            Some(&cwd),
            Some("idle"),
            false,
            true,
            true,
        ));

        // Concurrency guards are isolated per runtime.
        let g_claude = try_reserve_idle_steer("claude-code", "shared-sid");
        assert!(g_claude.is_some());
        assert!(try_reserve_idle_steer("claude-code", "shared-sid").is_none());
        let g_agy = try_reserve_idle_steer("antigravity", "shared-sid");
        assert!(g_agy.is_some());
        let g_codex = try_reserve_idle_steer("codex", "shared-sid");
        assert!(g_codex.is_some());
        drop(g_claude);
        drop(g_agy);
        drop(g_codex);

        // Codex fallback helper only falls back when queue definitively failed (never on timeout) AND session is idle.
        assert!(!should_fallback_codex_exec_resume("ok", true));
        assert!(!should_fallback_codex_exec_resume("ok", false));
        assert!(!should_fallback_codex_exec_resume("exit_error", false));
        assert!(!should_fallback_codex_exec_resume("timeout", true));
        assert!(should_fallback_codex_exec_resume("exit_error", true));
        assert!(should_fallback_codex_exec_resume("spawn_error", true));

        // Transcript-based idle checks for Antigravity CLI and Codex.
        let agy_log = tmp.join(".gemini/antigravity-cli/brain/conv-idle/.system_generated/logs");
        fs::create_dir_all(&agy_log).unwrap();
        fs::write(agy_log.join("transcript.jsonl"), "{}\n").unwrap();
        let now = now_ms();
        assert!(!is_antigravity_cli_session_likely_idle(&tmp, "conv-idle", "working", "LiveProcess", now));
        assert!(is_antigravity_cli_session_likely_idle(&tmp, "conv-idle", "working", "LiveProcess", now + 6_000));
        assert!(is_antigravity_cli_session_likely_idle(&tmp, "conv-missing", "working", "LiveProcess", now));

        let codex_dir = tmp.join(".codex/sessions/2026/12/28");
        fs::create_dir_all(&codex_dir).unwrap();
        fs::write(codex_dir.join("codex-idle.jsonl"), "{}\n").unwrap();
        assert!(!is_codex_session_likely_idle(&tmp, "codex-idle", "working", "LiveProcess", now));
        assert!(is_codex_session_likely_idle(&tmp, "codex-idle", "working", "LiveProcess", now + 6_000));
        assert!(is_codex_session_likely_idle(&tmp, "codex-missing", "working", "LiveProcess", now));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn queued_steer_cancel_and_ide_bridge_cancel_prevent_double_delivery() {
        let tmp = std::env::temp_dir().join(format!("engramd-queued-steer-cancel-{}", now_ms()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let store = EncryptedLocalStore::open(&tmp.join("hub.db"), [13u8; 32]).unwrap();
        let creds = CredentialStore::new_isolated_for_test(tmp.clone());
        let state = HubState {
            store,
            credentials: creds,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            data_dir: tmp.clone(),
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        };
        let cmd_a = "00112233445566778899aabbccddeeff";
        let cmd_b = "ffeeddccbbaa99887766554433221100";

        let r1 = enqueue_steer_note_detailed(
            &state,
            Some("custom-agent"),
            Some("sess-q1"),
            None,
            None,
            "First queued instruction",
            false,
            false,
            Some(cmd_a),
        )
        .expect("enqueue first");
        assert_eq!(r1.mode, SteerDispatchMode::QueuedForNextHook);

        let r2 = enqueue_steer_note_detailed(
            &state,
            Some("custom-agent"),
            Some("sess-q1"),
            None,
            None,
            "Second queued instruction",
            false,
            false,
            Some(cmd_b),
        )
        .expect("enqueue second");
        assert_eq!(r2.mode, SteerDispatchMode::QueuedForNextHook);

        // Cancel only the first steer by its command_id_hex.
        let cancelled = cancel_queued_steer(&state, Some("custom-agent"), Some("sess-q1"), cmd_a);
        assert_eq!(cancelled.as_deref(), Some("First queued instruction"));
        // Cancelling again is idempotent (returns None).
        assert_eq!(
            cancel_queued_steer(&state, Some("custom-agent"), Some("sess-q1"), cmd_a),
            None
        );

        // Hook consumption only receives the remaining second steer.
        let consumed = consume_pending_steer_for_hook(
            &state,
            "custom-agent",
            Some("sess-q1"),
            None,
            None,
            "PreToolUse",
        )
        .expect("remaining steer");
        assert!(consumed.contains("Second queued instruction"));
        assert!(!consumed.contains("First queued instruction"));

        // Re-enqueue via force_deliver_queued_steer on an unsupported runtime falls back to queue
        // while preserving command_id_hex so a subsequent cancel still finds it.
        let forced = force_deliver_queued_steer(
            &state,
            Some("custom-agent"),
            Some("sess-q1"),
            None,
            None,
            "Retryable note",
            false,
            Some(cmd_a),
        )
        .expect("force deliver fallback");
        assert_eq!(forced.mode, SteerDispatchMode::QueuedForNextHook);
        let cancelled_after_force =
            cancel_queued_steer(&state, Some("custom-agent"), Some("sess-q1"), cmd_a);
        assert_eq!(cancelled_after_force.as_deref(), Some("Retryable note"));

        // IDE bridge queued steer cancellation also removes only the matching command_id.
        let mut ide_store = crate::ide_bridge::IdeBridgeStore::new();
        let now = now_ms();
        ide_store
            .register(
                "cursor",
                "ide-sess-1",
                "engram",
                &tmp.to_string_lossy(),
                "Cursor",
                vec!["steer".into()],
                now,
            )
            .expect("register ide");
        let cmd_id_bytes: [u8; 16] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        ide_store
            .queue_steer("ide-sess-1", [1u8; 16], cmd_id_bytes, "IDE queued note", now)
            .expect("queue ide steer");
        assert_eq!(
            ide_store.cancel_queued_steer("ide-sess-1", cmd_a).as_deref(),
            Some("IDE queued note")
        );
        assert_eq!(ide_store.cancel_queued_steer("ide-sess-1", cmd_a), None);
        assert!(ide_store.drain_commands("ide-sess-1").expect("drain").is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn permission_hook_passes_through_non_interactive_modes_and_terminal_handoff() {
        let tmp = std::env::temp_dir().join(format!(
            "engram-rc-handoff-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [17u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: "secret".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        // 1. Non-interactive permission modes must pass through immediately without creating a ticket.
        for mode in ["bypassPermissions", "dontAsk"] {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": mode,
                "session_id": "codex-bypass",
                "tool_name": "Bash",
                "command": "node /private/tmp/aero-wsmenu-review-0101.cjs",
                "cwd": tmp.to_string_lossy(),
            }))
            .unwrap();
            let (code, resp) = handle_permission_hook(&state, &body, "Test Mac");
            assert_eq!(code, 200);
            assert_eq!(resp["decision"], "passthrough");
            assert!(state.pending_permissions.lock().unwrap().is_empty());
        }

        // 2. Clicking "Open Warp" / sending `decision: "passthrough"` releases a blocking
        // Codex PermissionRequest hook with `passthrough` (NEVER `deny`!).
        let hook_state = Arc::clone(&state);
        let hook_cwd = tmp.to_string_lossy().to_string();
        let hook_handle = thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": "default",
                "session_id": "codex-handoff-1",
                "tool_name": "Bash",
                "command": "/Users/dev/.local/share/fnm/node-versions/v22.23.2/installation/bin/node /private/tmp/aero-wsmenu-review-0101.cjs",
                "cwd": hook_cwd,
            }))
            .unwrap();
            handle_permission_hook(&hook_state, &body, "Test Mac")
        });

        let mut local_id = None;
        for _ in 0..40 {
            if let Some(t) = state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .find(|t| t.status == "pending" && t.session_id == "codex-handoff-1")
            {
                local_id = Some(t.local_id.clone());
                break;
            }
            thread::sleep(Duration::from_millis(25));
        }
        let lid = local_id.expect("pending codex ticket registered");

        let resolve_body = serde_json::to_vec(&json!({
            "kind": "permission",
            "id": lid,
            "decision": "passthrough",
            "openedAgent": true,
        }))
        .unwrap();
        let (r_code, r_json) = crate::admin::handle_admin_request(
            &state,
            "POST",
            "/admin/approvals/resolve",
            &resolve_body,
        );
        assert_eq!(r_code, 200);
        assert_eq!(r_json["passthrough"], true);

        let (hook_code, hook_resp) = hook_handle.join().unwrap();
        assert_eq!(hook_code, 200);
        assert_eq!(
            hook_resp["decision"], "passthrough",
            "opening Warp must passthrough to native prompt, never deny"
        );
        assert!(state.pending_permissions.lock().unwrap().is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn command_probe_needles_extracts_long_script_path_and_transcript_detects_completion() {
        use std::io::Write;
        let cmd = "/Users/anirudhmadhavan/.local/share/fnm/node-versions/v22.23.2/installation/bin/node /private/tmp/aero-wsmenu-review-0101.cjs";
        let needles = command_probe_needles(Some(cmd));
        assert!(needles.len() >= 2, "expected both prefix and script path needles: {needles:?}");
        assert!(needles.iter().any(|n| n == "/private/tmp/aero-wsmenu-review-0101.cjs"));

        let tmp = std::env::temp_dir().join(format!(
            "engram-transcript-probe-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let log = tmp.join("rollout.jsonl");
        fs::write(&log, "{\"type\":\"event_msg\",\"payload\":{\"type\":\"started\"}}\n").unwrap();
        let initial_len = fs::metadata(&log).unwrap().len();
        let mut probe = TranscriptCommandProbe {
            path: log.clone(),
            offset: initial_len,
        };
        assert!(!transcript_shows_command_completed(&mut probe, &needles));

        // Append unrelated reasoning line — must NOT falsely settle.
        fs::OpenOptions::new()
            .append(true)
            .open(&log)
            .unwrap()
            .write_all(b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"Reasoning\"}}\n")
            .unwrap();
        assert!(!transcript_shows_command_completed(&mut probe, &needles));

        // Append matching Codex CommandExecution completion — MUST settle immediately.
        fs::OpenOptions::new()
            .append(true)
            .open(&log)
            .unwrap()
            .write_all(
                b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"item\":{\"type\":\"CommandExecution\",\"command\":[\"/bin/zsh\",\"-lc\",\"/Users/anirudhmadhavan/.local/share/fnm/node-versions/v22.23.2/installation/bin/node /private/tmp/aero-wsmenu-review-0101.cjs\"]}}}\n",
            )
            .unwrap();
        assert!(transcript_shows_command_completed(&mut probe, &needles));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn codex_guardian_grace_drops_silently_on_disconnect_and_alerts_early_on_escalation() {
        use std::io::Write;
        use std::sync::atomic::AtomicBool;

        let tmp = std::env::temp_dir().join(format!(
            "engram-guardian-grace-{}-{}",
            std::process::id(),
            rand::random::<u64>()
        ));
        fs::create_dir_all(&tmp).unwrap();
        let credentials = CredentialStore::new_isolated_for_test(tmp.clone());
        let store = EncryptedLocalStore::open(&tmp.join("cache.sqlite"), [19u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: tmp.clone(),
            credentials,
            store,
            socket_path: tmp.join("engramd.sock"),
            http_port: None,
            local_secret: "secret".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(Default::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(std::collections::HashSet::new()),
        });

        // Case 1: Peer disconnects (Guardian auto-approved) during grace window ->
        // returns passthrough and NEVER creates a pending alert!
        let disconnected = Arc::new(AtomicBool::new(false));
        let disc_bg = Arc::clone(&disconnected);
        let state_1 = Arc::clone(&state);
        let cwd_1 = tmp.to_string_lossy().to_string();
        let h1 = thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": "default",
                "session_id": "codex-guardian-auto",
                "tool_name": "Bash",
                "command": "node /private/tmp/guardian-auto-check.cjs",
                "cwd": cwd_1,
                "_test_guardian_grace_ms": 2_500,
            }))
            .unwrap();
            let mut probe = || disc_bg.load(std::sync::atomic::Ordering::Relaxed);
            handle_permission_hook_with_probe(&state_1, &body, "Test Mac", Some(&mut probe))
        });

        thread::sleep(Duration::from_millis(200));
        assert!(
            state.pending_permissions.lock().unwrap().is_empty(),
            "must NOT flash a pending alert while Guardian grace window is active"
        );
        disconnected.store(true, std::sync::atomic::Ordering::Relaxed);
        let (code1, resp1) = h1.join().unwrap();
        assert_eq!(code1, 200);
        assert_eq!(resp1["decision"], "passthrough");
        assert!(state.pending_permissions.lock().unwrap().is_empty());

        // Case 2: Guardian does NOT resolve within grace window -> surfaces real alert,
        // and user approval resolves it cleanly.
        let state_2 = Arc::clone(&state);
        let cwd_2 = tmp.to_string_lossy().to_string();
        let h2 = thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": "default",
                "session_id": "codex-guardian-escalate",
                "tool_name": "Bash",
                "command": "rm -rf /tmp/guardian-escalate-target",
                "cwd": cwd_2,
                "_test_guardian_grace_ms": 350,
            }))
            .unwrap();
            handle_permission_hook(&state_2, &body, "Test Mac")
        });

        let mut lid = None;
        for _ in 0..40 {
            if let Some(t) = state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .find(|t| t.status == "pending" && t.session_id == "codex-guardian-escalate")
            {
                lid = Some(t.local_id.clone());
                break;
            }
            thread::sleep(Duration::from_millis(40));
        }
        let lid = lid.expect("real alert surfaced after grace window expired");
        let (rc, _) = resolve_local_or_cloud_permission(&state, &lid, "approve", None, None, false, None, None);
        assert_eq!(rc, 200);
        let (code2, resp2) = h2.join().unwrap();
        assert_eq!(code2, 200);
        assert_eq!(resp2["decision"], "approve");

        // Case 3: CommandExecution appearing in transcript during grace window drops silently
        // with zero pending alert.
        let log_done = tmp.join("codex-parent-done.jsonl");
        fs::write(&log_done, "").unwrap();
        let state_3 = Arc::clone(&state);
        let cwd_3 = tmp.to_string_lossy().to_string();
        let log_done_str = log_done.to_string_lossy().to_string();
        let h3 = thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": "default",
                "session_id": "codex-guardian-ran",
                "tool_name": "Bash",
                "command": "node /private/tmp/guardian-completed-script.cjs",
                "transcript_path": log_done_str,
                "cwd": cwd_3,
                "_test_guardian_grace_ms": 4_000,
            }))
            .unwrap();
            handle_permission_hook(&state_3, &body, "Test Mac")
        });
        thread::sleep(Duration::from_millis(250));
        fs::OpenOptions::new()
            .append(true)
            .open(&log_done)
            .unwrap()
            .write_all(b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"item_completed\",\"item\":{\"type\":\"CommandExecution\",\"command\":[\"/bin/zsh\",\"-lc\",\"node /private/tmp/guardian-completed-script.cjs\"]}}}\n")
            .unwrap();
        let (code3, resp3) = h3.join().unwrap();
        assert_eq!(code3, 200);
        assert_eq!(resp3["decision"], "passthrough");
        assert!(
            state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .all(|t| t.session_id != "codex-guardian-ran"),
            "auto-completed command must never create a pending alert"
        );

        // Case 4: `codex-auto-review` finishing without running the command exits the grace
        // window early (~800ms instead of full 5s) so real escalations alert promptly.
        let log_esc = tmp.join("codex-parent-escalate.jsonl");
        fs::write(&log_esc, "").unwrap();
        let state_4 = Arc::clone(&state);
        let cwd_4 = tmp.to_string_lossy().to_string();
        let log_esc_str = log_esc.to_string_lossy().to_string();
        let started_case4 = std::time::Instant::now();
        let h4 = thread::spawn(move || {
            let body = serde_json::to_vec(&json!({
                "runtime": "codex",
                "event": "PermissionRequest",
                "permission_mode": "default",
                "session_id": "codex-guardian-early-alert",
                "tool_name": "Bash",
                "command": "rm -rf /tmp/guardian-early-alert-target",
                "transcript_path": log_esc_str,
                "cwd": cwd_4,
                "_test_guardian_grace_ms": 5_000,
            }))
            .unwrap();
            handle_permission_hook(&state_4, &body, "Test Mac")
        });
        thread::sleep(Duration::from_millis(250));
        fs::OpenOptions::new()
            .append(true)
            .open(&log_esc)
            .unwrap()
            .write_all(b"{\"type\":\"event_msg\",\"payload\":{\"type\":\"raw_response_completed\",\"guardian\":{\"model\":\"codex-auto-review\"}}}\n")
            .unwrap();
        let mut lid4 = None;
        for _ in 0..60 {
            if let Some(t) = state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .find(|t| t.status == "pending" && t.session_id == "codex-guardian-early-alert")
            {
                lid4 = Some(t.local_id.clone());
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        let elapsed_case4 = started_case4.elapsed();
        let lid4 = lid4.expect("early alert surfaced after codex-auto-review finished");
        assert!(
            elapsed_case4 < Duration::from_millis(3_000),
            "expected early exit after codex-auto-review, took {elapsed_case4:?}"
        );
        let (rc4, _) = resolve_local_or_cloud_permission(&state, &lid4, "deny", None, None, false, None, None);
        assert_eq!(rc4, 200);
        let (code4, resp4) = h4.join().unwrap();
        assert_eq!(code4, 200);
        assert_eq!(resp4["decision"], "deny");

        // Security boundary: transcript probe rejects paths outside ~/.codex / ~/.claude.
        assert!(init_transcript_probe(Some("/etc/passwd")).is_none());

        let _ = fs::remove_dir_all(&tmp);
    }
}

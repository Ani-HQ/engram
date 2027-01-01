use crate::catalog::{
    catalog_with_dynamic_agents, discover_local_agents, load_catalog, refresh_catalog_from_host,
    AgentCatalogPayload, AgentLaunchSpec, DiscoveredLocalAgent,
};
use crate::handoff::{normalize_runtime_id, runtime_display_label};
use crate::cloud::{console_request, post_public_json, retire_token};
use crate::config_patch::{
    find_catalog_entry, patch_harness_with_entry, unpatch_harness_with_entry,
};
use crate::handoff::{
    canonical_repo_key, discover_terminals, discover_workspaces, fetch_active_tasks,
    focus_live_agent, handle_drain_cancel, handle_drain_force, handle_handoff_launch,
    list_active_sessions_json, list_pending_drains_json,
};
use crate::hub::HubState;
use crate::keychain::RootCredential;
use crate::remote_control::{
    approval_mode_for_harness, dismiss_local_or_cloud_question, enqueue_steer_note,
    handoff_or_dismiss_local_permission,
    ensure_runtime_approval_paired, list_local_pending_approvals_json,
    reconcile_or_keep_cloud_attention_item, remote_approvals_enabled,
    resolve_local_or_cloud_permission, revoke_runtime_approval_if_paired,
};
use crate::store::now_ms;
use engram_core::url_policy::validate_engram_endpoint;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const CATALOG_REFRESH_INTERVAL_MS: i64 = 5 * 60 * 1000;
const CLOUD_OVERVIEW_TTL_MS: i64 = 4_000;
const CLOUD_OVERVIEW_STUCK_MS: i64 = 20_000;

#[derive(Debug, Clone, Default)]
pub struct CloudOverviewCache {
    pub updated_at_ms: i64,
    pub refresh_started_at_ms: i64,
    pub refreshing: bool,
    pub host: Option<String>,
    pub companion_linked: bool,
    pub workspace: Option<Value>,
    pub spheres: Vec<Value>,
    pub remote_connections: Vec<Value>,
    pub scope_by_id: HashMap<String, (String, Vec<String>)>,
    pub review_cards: Vec<Value>,
    pub cloud_attention_items: Vec<Value>,
    pub active_tasks: Vec<Value>,
    pub cloud_error: Option<String>,
    pub agent_usage: Vec<Value>,
    pub agent_usage_updated_ms: i64,
    usage_refresh_started_ms: i64,
    pub last_usage_sync_ms: i64,
}

fn cached_agent_usage_json(
    state: &Arc<HubState>,
    home: &std::path::Path,
    discovered: &[crate::catalog::DiscoveredLocalAgent],
    remote_connections: &[Value],
) -> Vec<Value> {
    let now = now_ms();
    let agy_updated_ms = crate::usage::antigravity_quota_updated_ms();
    let Ok(mut guard) = state.cloud_overview.lock() else {
        return Vec::new();
    };
    let cached = guard.agent_usage.clone();
    if (now.saturating_sub(guard.agent_usage_updated_ms) < 20_000
        && agy_updated_ms <= guard.agent_usage_updated_ms)
        || now.saturating_sub(guard.usage_refresh_started_ms) < 20_000
    {
        return cached;
    }
    // Usage can probe the Codex CLI. Keep even the first overview independent
    // of subprocess latency and discard results after cache invalidation.
    guard.usage_refresh_started_ms = now;
    drop(guard);
    let state = Arc::clone(state);
    let home = home.to_owned();
    let discovered = discovered.to_vec();
    let connections = remote_connections.to_vec();
    thread::spawn(move || {
        let items = crate::usage::collect_agent_usage_json(
            &home,
            &state.data_dir,
            &computer_name(),
            &discovered,
            &connections,
            now,
        );
        if let Ok(mut guard) = state.cloud_overview.lock()
            && guard.usage_refresh_started_ms == now
        {
            guard.usage_refresh_started_ms = 0;
            if guard.agent_usage_updated_ms <= now {
                guard.agent_usage = items;
                guard.agent_usage_updated_ms = now;
            }
        }
    });
    cached
}

pub fn invalidate_cloud_overview(state: &HubState, clear: bool) {
    if let Ok(mut guard) = state.cloud_overview.lock() {
        if clear {
            *guard = CloudOverviewCache::default();
        } else {
            guard.updated_at_ms = 0;
        }
    }
}

pub fn trigger_cloud_overview_refresh(state: &Arc<HubState>) {
    // This also runs at hub startup, before the first overview or live catalog.
    #[cfg(target_os = "macos")]
    let _ = friendly_computer_name();
    let Some(cred) = state.credentials.load().ok().flatten() else {
        invalidate_cloud_overview(state, true);
        return;
    };
    if cred.companion_session.is_none() {
        invalidate_cloud_overview(state, true);
        return;
    }
    let now = now_ms();
    let should_spawn = {
        let Ok(mut guard) = state.cloud_overview.lock() else {
            return;
        };
        let host_changed = guard.host.as_deref() != Some(cred.host.as_str());
        if host_changed {
            *guard = CloudOverviewCache {
                host: Some(cred.host.clone()),
                ..Default::default()
            };
        }
        let stuck = guard.refreshing && now.saturating_sub(guard.refresh_started_at_ms) >= CLOUD_OVERVIEW_STUCK_MS;
        let stale = guard.updated_at_ms == 0 || now.saturating_sub(guard.updated_at_ms) >= CLOUD_OVERVIEW_TTL_MS;
        if (!guard.refreshing || stuck) && stale {
            guard.refreshing = true;
            guard.refresh_started_at_ms = now;
            guard.host = Some(cred.host.clone());
            true
        } else {
            false
        }
    };
    if !should_spawn {
        return;
    }
    let bg = Arc::clone(state);
    thread::spawn(move || {
        refresh_cloud_overview_worker(&bg, cred);
    });
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceFlowState {
    pub host: String,
    #[serde(skip_serializing)]
    pub device_code: String,
    pub user_code: String,
    pub verification_uri_complete: String,
    pub connect_all: bool,
    pub status: String,
    pub error: Option<String>,
    pub workspace_name: Option<String>,
}

fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| ".".into()))
}

fn local_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0u8; 256];
        // SAFETY: gethostname writes at most buf.len() bytes. Check for
        // termination explicitly in case the OS truncated the name.
        if unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) } == 0
            && let Some(end) = buf.iter().position(|&byte| byte == 0)
        {
            return String::from_utf8_lossy(&buf[..end]).into_owned();
        }
    }
    String::new()
}

/// Keep the original hostname normalization for pairing, routing and connection matching.
pub(crate) fn computer_name() -> String {
    if let Ok(explicit) = std::env::var("ENGRAM_DEVICE_NAME") {
        let clean = sanitize_host_id(&explicit);
        if !clean.is_empty() {
            return clean;
        }
    }
    let clean = sanitize_host_id(&local_hostname());
    if clean.is_empty() {
        "This Mac".into()
    } else {
        clean
    }
}

fn sanitize_host_id(raw: &str) -> String {
    let stripped = raw
        .trim()
        .trim_end_matches(".local")
        .trim_end_matches(".LOCAL");
    let clean: String = stripped
        .chars()
        .filter(|c| c.is_ascii() && !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    clean
}

fn sanitize_computer_name(raw: &str) -> String {
    let clean = crate::live_control::sanitize_summary(&engram_core::redact::redact_secrets(raw));
    let mut name = clean.trim_end_matches('.');
    // Drop architecture decorations from display labels only.
    for suffix in [" · aarch64", " (aarch64)", " aarch64"] {
        if let Some(base) = name.strip_suffix(suffix) {
            name = base.trim_end();
            break;
        }
    }
    while let Some((base, suffix)) = name.rsplit_once('.') {
        if !suffix.eq_ignore_ascii_case("local") && !suffix.eq_ignore_ascii_case("lan") {
            break;
        }
        name = base.trim_end();
    }
    name.chars().take(80).collect()
}

#[cfg(target_os = "macos")]
fn cached_mac_computer_name() -> Option<String> {
    static START: std::sync::Once = std::sync::Once::new();
    static NAME: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    // Never wait on scutil from overview or relay threads. Use the hostname
    // while the single lookup is in flight, or permanently if it fails.
    START.call_once(|| {
        let _ = thread::Builder::new()
            .name("edith-computer-name".into())
            .spawn(|| {
                let Some(bytes) = crate::handoff::bounded_command_output(
                    std::process::Command::new("/usr/sbin/scutil").args(["--get", "ComputerName"]),
                    Duration::from_millis(500),
                    4096,
                ) else {
                    return;
                };
                let name = sanitize_computer_name(&String::from_utf8_lossy(&bytes));
                if !name.is_empty() {
                    let _ = NAME.set(name);
                }
            });
    });
    NAME.get().cloned()
}

/// A display label only. The pairing host_id must continue using computer_name().
pub(crate) fn friendly_computer_name() -> String {
    if let Ok(explicit) = std::env::var("ENGRAM_DEVICE_NAME") {
        let clean = sanitize_computer_name(&explicit);
        if !clean.is_empty() {
            return clean;
        }
    }
    #[cfg(target_os = "macos")]
    if let Some(name) = cached_mac_computer_name() {
        return name;
    }
    let clean = sanitize_computer_name(&local_hostname());
    if clean.is_empty() {
        "This computer".into()
    } else {
        clean
    }
}

pub(crate) fn encode_uri_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

pub(crate) fn current_catalog(state: &HubState, cred: Option<&RootCredential>) -> AgentCatalogPayload {
    let now = now_ms();
    if let Some(c) = cred {
        let last = state
            .last_catalog_refresh_ms
            .load(std::sync::atomic::Ordering::Relaxed);
        if now.saturating_sub(last) >= CATALOG_REFRESH_INTERVAL_MS {
            state
                .last_catalog_refresh_ms
                .store(now, std::sync::atomic::Ordering::Relaxed);
            let data_dir = state.data_dir.clone();
            let host = c.host.clone();
            thread::spawn(move || {
                let _ = refresh_catalog_from_host(&data_dir, &host);
            });
        }
    }
    load_catalog(&state.data_dir)
}

fn current_engramd_bin() -> Option<String> {
    std::env::current_exe()
        .ok()
        .map(|p| p.to_string_lossy().to_string())
}

fn hub_mcp_url_for(state: &HubState, harness: &str) -> String {
    let port = state.http_port.unwrap_or(41937);
    format!("http://127.0.0.1:{port}/mcp/{harness}")
}

fn ensure_harness_token(
    cred: &mut RootCredential,
    session: &str,
    workspace_id: Option<i64>,
    harness: &str,
    label: &str,
    device: &str,
    state: &HubState,
) {
    if cred.harness_tokens.contains_key(harness) {
        return;
    }
    let base_name = format!("{label} on {device}");
    for attempt in 1..=8 {
        let suffix = if attempt == 1 {
            String::new()
        } else {
            format!(" ({attempt})")
        };
        let max_len = 100 - suffix.len();
        let truncated: String = base_name.chars().take(max_len).collect();
        let token_name = format!("{}{suffix}", truncated.trim_end());
        let payload = json!({
            "name": token_name,
            "canWrite": true,
            "harness": harness,
            "sourceLabel": label,
        });
        if let Ok(resp) = console_request(
            &cred.host,
            session,
            workspace_id,
            "POST",
            "/api/tokens",
            Some(&payload),
        ) {
            if resp.status == 200 || resp.status == 201 {
                if let Some(tok) = resp.body.get("token").and_then(Value::as_str) {
                    if tok.starts_with("eng_") {
                        cred.harness_tokens.insert(harness.to_string(), tok.to_string());
                        cred.updated_at_ms = now_ms() as u64;
                        let _ = state.credentials.save(cred);
                    }
                }
                return;
            }
            if resp.status != 400 {
                return;
            }
        } else {
            return;
        }
    }
}

pub fn handle_admin_request(
    state: &Arc<HubState>,
    method: &str,
    path: &str,
    body_bytes: &[u8],
) -> (u16, Value) {
    let parsed_body: Value = if body_bytes.is_empty() {
        json!({})
    } else {
        match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(_) => return (400, json!({ "error": "invalid_json" })),
        }
    };

    let result = match (method, path) {
        ("GET", "/admin/overview") => handle_overview(state),
        ("POST", "/admin/device/start") => handle_device_start(state, &parsed_body),
        ("POST", "/admin/agents/connect") => handle_agents_connect(state, &parsed_body),
        ("POST", "/admin/agents/disconnect") => handle_agents_disconnect(state, &parsed_body),
        ("POST", "/admin/permissions/scope") => handle_permissions_scope(state, &parsed_body),
        ("POST", "/admin/policies/compile") => handle_policies_compile(state, &parsed_body),
        ("POST", "/admin/policies/save") => handle_policies_save(state, &parsed_body),
        ("POST", "/admin/approvals/resolve") => handle_approvals_resolve(state, &parsed_body),
        ("POST", "/admin/handoffs/launch") => handle_handoff_launch(state, &parsed_body),
        ("POST", "/admin/handoffs/drain/force") => handle_drain_force(state, &parsed_body),
        ("POST", "/admin/handoffs/drain/cancel") => handle_drain_cancel(state, &parsed_body),
        ("POST", "/admin/sessions/steer") => handle_session_steer(state, &parsed_body),
        ("POST", "/admin/sessions/voice-steer") => handle_session_voice_steer(state, &parsed_body),
        ("POST", "/admin/sessions/dismiss") => handle_session_dismiss(state, &parsed_body),
        ("POST", "/admin/focus-agent") => focus_live_agent(state, &parsed_body),
        ("POST", "/admin/preferences/terminal") => handle_set_terminal_preference(state, &parsed_body),
        ("POST", "/admin/preferences/autocapture") => handle_set_autocapture_preference(state, &parsed_body),
        ("POST", "/admin/preferences/remote-approvals") => handle_set_remote_approvals_preference(state, &parsed_body),
        ("POST", "/admin/wal/dismiss-failed") => handle_wal_dismiss_failed(state),
        ("POST", "/admin/auth/unlink") => handle_auth_unlink(state),
        ("GET", "/admin/remote/status") => handle_remote_status(state),
        ("POST", "/admin/remote/pair") => handle_remote_pair(state, &parsed_body),
        ("POST", "/admin/remote/confirm") => handle_remote_confirm(state, &parsed_body),
        ("POST", "/admin/remote/cancel") => handle_remote_cancel(state),
        ("POST", "/admin/remote/revoke") => handle_remote_revoke(state, &parsed_body),
        ("POST", "/admin/remote/caps") => handle_remote_caps(state, body_bytes.len(), &parsed_body),
        // Local admin only (hub token, no Origin). No ControlCmd or relay frame
        // can reach these: installing shims is a persistence vector.
        ("GET", "/admin/remote/wrap") => match crate::host_catalog::home_dir() {
            Some(home) => (200, crate::wrap::status(&home, std::env::var("PATH").ok().as_deref())),
            None => (500, json!({ "error": "home_unavailable" })),
        },
        ("POST", "/admin/remote/wrap") => match crate::host_catalog::home_dir() {
            Some(home) => crate::wrap::handle_admin_post(&home, &parsed_body),
            None => (500, json!({ "error": "home_unavailable" })),
        },
        ("GET", "/admin/ide-bridge/status") => match crate::host_catalog::home_dir() {
            Some(home) => (200, crate::ide_bridge_install::status_json(&home, None)),
            None => (500, json!({ "error": "home_unavailable" })),
        },
        ("POST", "/admin/ide-bridge/install") => match crate::host_catalog::home_dir() {
            Some(home) => crate::ide_bridge_install::handle_admin_install(&home, &parsed_body),
            None => (500, json!({ "error": "home_unavailable" })),
        },
        ("GET", "/admin/desktop-bridge/status") => crate::desktop_bridge::handle_admin_status(),
        ("POST", "/admin/desktop-bridge/heartbeat") => {
            crate::desktop_bridge::handle_admin_heartbeat(&parsed_body)
        }
        ("GET", "/admin/desktop-bridge/commands") => crate::desktop_bridge::handle_admin_commands(),
        ("POST", "/admin/desktop-bridge/ack") => {
            crate::desktop_bridge::handle_admin_ack(&state.data_dir, &parsed_body)
        }
        ("POST", "/admin/super-agent/route") => handle_super_agent_route(state, &parsed_body),
        ("GET", "/admin/handoff/status") => crate::session_handoff::handle_admin_status(state),
        ("GET", "/admin/handoff/settings") => crate::session_handoff::handle_admin_get_settings(state),
        ("POST", "/admin/handoff/settings") => crate::session_handoff::handle_admin_set_settings(state, &parsed_body),
        ("GET", "/admin/handoff/targets") => crate::session_handoff::handle_admin_targets(state),
        ("POST", "/admin/handoff/dispatch") => crate::session_handoff::handle_admin_dispatch(state, &parsed_body),
        _ => (404, json!({ "error": "not_found" })),
    };

    if method == "POST"
        && result.0 < 400
        && path != "/admin/focus-agent"
        && path != "/admin/sessions/dismiss"
        && !path.starts_with("/admin/remote/")
        && !path.starts_with("/admin/ide-bridge/")
        && !path.starts_with("/admin/desktop-bridge/")
        && !path.starts_with("/admin/super-agent/")
        && !path.starts_with("/admin/handoff/")
    {
        if path == "/admin/auth/unlink" {
            invalidate_cloud_overview(state, true);
        } else {
            if path == "/admin/approvals/resolve" {
                if let Some(resolved_id) = parsed_body.get("id").and_then(Value::as_str) {
                    if let Ok(mut guard) = state.cloud_overview.lock() {
                        guard.cloud_attention_items.retain(|item| {
                            item.get("id").and_then(Value::as_str) != Some(resolved_id)
                        });
                        guard.review_cards.retain(|item| {
                            item.get("id").and_then(Value::as_str) != Some(resolved_id)
                        });
                    }
                }
            }
            invalidate_cloud_overview(state, false);
            trigger_cloud_overview_refresh(state);
        }
    }

    result
}

pub(crate) fn parse_utc_iso_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 20 || !s.ends_with('Z') {
        return None;
    }
    let y: i64 = s.get(0..4)?.parse().ok()?;
    let m: u64 = s.get(5..7)?.parse().ok()?;
    let d: u64 = s.get(8..10)?.parse().ok()?;
    let hh: i64 = s.get(11..13)?.parse().ok()?;
    let mm: i64 = s.get(14..16)?.parse().ok()?;
    let ss: i64 = s.get(17..19)?.parse().ok()?;
    let frac_part = s.get(19..s.len() - 1).unwrap_or("");
    let millis: i64 = if let Some(digits) = frac_part.strip_prefix('.') {
        let mut ms = 0i64;
        for i in 0..3 {
            let b = digits.as_bytes().get(i).copied().unwrap_or(b'0');
            if !b.is_ascii_digit() {
                return None;
            }
            ms = ms * 10 + (b - b'0') as i64;
        }
        ms
    } else if frac_part.is_empty() {
        0
    } else {
        return None;
    };
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let yr = y - if m <= 2 { 1 } else { 0 };
    let era = if yr >= 0 { yr } else { yr - 399 } / 400;
    let yoe = (yr - era * 400) as u64;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + (doe as i64) - 719_468;
    let total_secs = days * 86_400 + hh * 3600 + mm * 60 + ss;
    Some(total_secs * 1000 + millis)
}

fn conn_matches_local_agent(conn: &Value, agent: &DiscoveredLocalAgent, local_device: &str) -> bool {
    let status = conn.get("status").and_then(Value::as_str).unwrap_or("");
    let archived = conn.get("archivedAt").is_some() && !conn.get("archivedAt").unwrap().is_null();
    if status != "authorized" || archived {
        return false;
    }
    let kind = conn.get("kind").and_then(Value::as_str).unwrap_or("token");
    if kind.eq_ignore_ascii_case("oauth") {
        return false;
    }
    let name = conn.get("name").and_then(Value::as_str).unwrap_or("");
    let this_mac_prefix = format!("{} on {}", agent.label, local_device);
    if !agent.label.is_empty() && !local_device.is_empty() && name.starts_with(&this_mac_prefix) {
        return true;
    }
    if name.contains(" on ") {
        return false;
    }
    let conn_harness = conn
        .get("harness")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_ascii_lowercase();
    let agent_harness = agent.harness.to_ascii_lowercase();
    !conn_harness.is_empty()
        && (conn_harness == agent_harness
            || (agent_harness == "claude-code" && conn_harness == "claude")
            || (agent_harness == "t3-code" && matches!(conn_harness.as_str(), "t3" | "t3code"))
            || (agent_harness == "grok-bot" && matches!(conn_harness.as_str(), "grok" | "grokbot")))
}

fn short_connection_id(cid: &str) -> String {
    let tail = cid.rsplit(':').next().unwrap_or(cid);
    let compact: String = tail
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(6)
        .collect();
    if !compact.is_empty() {
        compact
    } else {
        cid.chars().take(6).collect()
    }
}

fn enrich_cloud_display_name(conn: &Value, cid: &str) -> String {
    let raw_display = conn
        .get("displayName")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let raw_name = conn
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .unwrap_or("");
    let is_generic_oauth = |s: &str| s.eq_ignore_ascii_case("OAuth connection");
    if !raw_display.is_empty() && !is_generic_oauth(raw_display) {
        return raw_display.to_string();
    }
    if !raw_name.is_empty() && !is_generic_oauth(raw_name) {
        return raw_name.to_string();
    }
    if is_generic_oauth(raw_display) || is_generic_oauth(raw_name) {
        return format!("OAuth · {}", short_connection_id(cid));
    }
    "Connection".to_string()
}

fn partition_remote_connections<'a>(
    discovered: &[DiscoveredLocalAgent],
    remote_connections: &'a [Value],
    local_device: &str,
) -> (Vec<Option<&'a Value>>, HashSet<String>) {
    let mut matched_conn_ids: HashSet<String> = HashSet::new();
    let primaries: Vec<Option<&'a Value>> = discovered
        .iter()
        .map(|agent| {
            let mut primary: Option<&'a Value> = None;
            for conn in remote_connections {
                if !conn_matches_local_agent(conn, agent, local_device) {
                    continue;
                }
                let cid = conn.get("id").and_then(Value::as_str).unwrap_or("");
                if primary.is_none() && (cid.is_empty() || !matched_conn_ids.contains(cid)) {
                    primary = Some(conn);
                }
                if !cid.is_empty() {
                    matched_conn_ids.insert(cid.to_string());
                }
            }
            primary
        })
        .collect();
    (primaries, matched_conn_ids)
}

fn build_cloud_connections_json(
    remote_connections: &[Value],
    matched_conn_ids: &HashSet<String>,
    scope_by_id: &HashMap<String, (String, Vec<String>)>,
) -> Vec<Value> {
    remote_connections
        .iter()
        .filter_map(|conn| {
            let cid = conn.get("id").and_then(Value::as_str)?;
            if matched_conn_ids.contains(cid) {
                return None;
            }
            let status = conn.get("status").and_then(Value::as_str).unwrap_or("");
            let archived =
                conn.get("archivedAt").is_some() && !conn.get("archivedAt").unwrap().is_null();
            if status != "authorized" || archived {
                return None;
            }
            let kind = conn.get("kind").and_then(Value::as_str).unwrap_or("token");
            let harness = conn.get("harness").and_then(Value::as_str).unwrap_or("");
            let (access_mode, sp) = scope_by_id.get(cid).cloned().unwrap_or_else(|| {
                let cw = conn.get("canWrite").and_then(Value::as_bool).unwrap_or(true);
                (
                    if cw { "read_write" } else { "read" }.to_string(),
                    vec!["all".to_string()],
                )
            });
            Some(json!({
                "id": cid,
                "kind": kind,
                "name": conn.get("name").and_then(Value::as_str).unwrap_or("Connection"),
                "displayName": enrich_cloud_display_name(conn, cid),
                "harness": if harness.is_empty() { Value::Null } else { json!(harness) },
                "accessMode": access_mode,
                "spheres": sp,
                "lastContactAt": conn.get("lastContactAt").and_then(Value::as_str),
            }))
        })
        .collect()
}

fn build_local_entry_json(
    agent: &DiscoveredLocalAgent,
    launch: Option<&AgentLaunchSpec>,
    matched_conn: Option<&Value>,
    scope_by_id: &HashMap<String, (String, Vec<String>)>,
) -> Value {
    let conn_id = matched_conn
        .and_then(|c| c.get("id").and_then(Value::as_str))
        .map(str::to_string);
    let token_name = matched_conn
        .and_then(|c| c.get("name").and_then(Value::as_str))
        .map(str::to_string);
    let (access_mode, spheres) = if let Some(ref cid) = conn_id {
        if let Some((am, sp)) = scope_by_id.get(cid) {
            (am.clone(), sp.clone())
        } else {
            let can_write = matched_conn
                .and_then(|c| c.get("canWrite").and_then(Value::as_bool))
                .unwrap_or(true);
            (
                if can_write { "read_write" } else { "read" }.to_string(),
                vec!["all".to_string()],
            )
        }
    } else {
        ("read_write".to_string(), vec!["all".to_string()])
    };
    let launch_mode = launch
        .map(|l| l.mode.as_str())
        .filter(|m| !m.is_empty())
        .unwrap_or("clipboard_only");
    let prompt_auto_injected = (launch_mode == "terminal_cli"
        && matches!(
            launch.and_then(|l| l.prompt_delivery.as_deref()),
            Some("positional" | "flag")
        ))
        || agent.harness == "cursor";

    let is_cloud_desktop = matches!(
        agent.harness.as_str(),
        "grok-bot" | "chatgpt" | "claude-desktop" | "capy"
    );
    let effective_connected = agent.connected || (agent.installed && is_cloud_desktop && conn_id.is_some());
    let effective_mode = if !agent.connected && effective_connected {
        "oauth"
    } else {
        agent.connection_mode.as_str()
    };

    json!({
        "harness": agent.harness,
        "label": agent.label,
        "category": agent.category,
        "group": crate::catalog::agent_group(&agent.harness, &agent.category),
        "iconSymbol": agent.icon_symbol,
        "installed": agent.installed,
        "connected": effective_connected,
        "connectionMode": effective_mode,
        "configPath": agent.config_path,
        "detectedVia": agent.detected_via,
        "connectionId": conn_id,
        "tokenName": token_name,
        "accessMode": access_mode,
        "spheres": spheres,
        "canManageScope": conn_id.is_some(),
        "launchMode": launch_mode,
        "promptAutoInjected": prompt_auto_injected,
        "supportsRemoteApprovals": approval_mode_for_harness(&agent.harness).is_some(),
    })
}

fn parse_review_cards(items: &[Value]) -> Vec<Value> {
    let mut review_cards: Vec<Value> = Vec::new();
    for item in items {
        let raw_kind = item.get("kind").and_then(Value::as_str).unwrap_or("proposal");
        let id = item.get("id").and_then(Value::as_i64).unwrap_or(0);
        if id <= 0 {
            continue;
        }
        let payload = item.get("payload").and_then(Value::as_object);
        let p_str = |k: &str| -> Option<String> {
            payload
                .and_then(|p| p.get(k))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        };
        let entry_slug = item
            .get("entrySlug")
            .or_else(|| item.get("slug"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| p_str("slug"))
            .or_else(|| p_str("topic"))
            .or_else(|| p_str("clusterSlug"));
        let other_slug = p_str("otherSlug");
        let target_sphere = p_str("proposedSphere")
            .or_else(|| p_str("targetSphere"))
            .or_else(|| {
                item.get("targetSphere")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            });
        let reason_clean = p_str("reason").map(|s| s.replace('_', " "));
        let excerpt = p_str("excerpt")
            .or_else(|| {
                item.get("entryExcerpt")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .or_else(|| p_str("text"))
            .or_else(|| p_str("otherText"))
            .map(|s| {
                let collapsed = s.split_whitespace().collect::<Vec<_>>().join(" ");
                collapsed.chars().take(220).collect::<String>()
            });
        let raw_author = item
            .get("entryAuthor")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| p_str("author"))
            .or_else(|| p_str("agent"))
            .or_else(|| p_str("provenance"));
        let agent_label = match raw_author {
            Some(ref a) => {
                let cleaned = a.split(" on ").next().unwrap_or(a).trim();
                let norm = normalize_runtime_id(cleaned);
                if norm != "generic" && cleaned.eq_ignore_ascii_case(&norm) {
                    runtime_display_label(&norm).to_string()
                } else {
                    cleaned.chars().take(40).collect()
                }
            }
            None if item.get("runId").and_then(Value::as_i64).is_some() => "Dream Review".to_string(),
            None if raw_kind == "sphere_quarantine" => "Compartment Guard".to_string(),
            None => "Memory Review".to_string(),
        };
        let (title, kind_badge, subtitle) = match raw_kind {
            "sphere_quarantine" => {
                let sp = target_sphere.as_deref().unwrap_or("personal");
                let mut parts: Vec<String> = Vec::new();
                if let Some(ref r) = reason_clean {
                    parts.push(format!("Reason: {r}"));
                }
                if let Some(ref ex) = excerpt {
                    parts.push(ex.clone());
                }
                let sub = if parts.is_empty() {
                    format!("Confirm compartment '{sp}' before indexing into shared recall.")
                } else {
                    parts.join(" — ")
                };
                (format!("Confirm compartment → {sp}"), "Quarantine", sub)
            }
            "duplicate" | "refine" | "contradict" => {
                let (t, badge) = match raw_kind {
                    "duplicate" => ("Link duplicate memory", "Duplicate"),
                    "refine" => ("Link refined memory", "Refine"),
                    _ => ("Flag contradicting memory", "Contradiction"),
                };
                let mut parts: Vec<String> = Vec::new();
                match (&entry_slug, &other_slug) {
                    (Some(a), Some(b)) => parts.push(format!("{a} ↔ {b}")),
                    (None, Some(b)) => parts.push(format!("Related to {b}")),
                    (Some(a), None) => parts.push(a.clone()),
                    _ => {}
                }
                if let Some(ref ex) = excerpt {
                    parts.push(ex.clone());
                }
                let sub = if parts.is_empty() {
                    format!("Proposed '{raw_kind}' relation between workspace memories.")
                } else {
                    parts.join(" — ")
                };
                (t.to_string(), badge, sub)
            }
            "cluster" => {
                let members: Vec<String> = payload
                    .and_then(|p| p.get("members"))
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let sub = if members.is_empty() {
                    "Group related memories into a topic cluster page.".to_string()
                } else {
                    let preview: Vec<&str> = members.iter().take(3).map(String::as_str).collect();
                    let more = if members.len() > 3 { format!(" +{} more", members.len() - 3) } else { String::new() };
                    format!("{} pages: {}{}", members.len(), preview.join(", "), more)
                };
                ("Create topic cluster".to_string(), "Cluster", sub)
            }
            "stale" | "supersede" => {
                let (t, badge) = if raw_kind == "stale" {
                    ("Tag memory as stale", "Stale")
                } else {
                    ("Mark memory superseded", "Supersede")
                };
                let sub = excerpt
                    .clone()
                    .or_else(|| entry_slug.as_ref().map(|s| format!("Review page {s} (original text stays intact).")))
                    .unwrap_or_else(|| "Review memory status update.".to_string());
                (t.to_string(), badge, sub)
            }
            _ => {
                let nice_kind = raw_kind.replace('_', " ");
                let sub = excerpt
                    .clone()
                    .or_else(|| reason_clean.clone())
                    .or_else(|| other_slug.as_ref().map(|s| format!("Related to {s}")))
                    .unwrap_or_else(|| format!("Proposed {nice_kind} update."));
                (format!("Memory proposal · {nice_kind}"), "Proposal", sub)
            }
        };
        review_cards.push(json!({
            "kind": if raw_kind == "sphere_quarantine" { "quarantine" } else { "review" },
            "id": id.to_string(),
            "title": title,
            "subtitle": subtitle,
            "agentLabel": agent_label,
            "project": entry_slug.or(other_slug),
            "tool": kind_badge,
            "targetSphere": target_sphere,
            "createdAt": item.get("createdAt").and_then(Value::as_str),
        }));
    }
    review_cards
}

fn refresh_cloud_overview_worker(state: &Arc<HubState>, mut c: RootCredential) {
    let Some(session) = c.companion_session.clone() else {
        invalidate_cloud_overview(state, true);
        return;
    };
    let home = home_dir();
    let recent_workspaces = discover_workspaces(&home, &state.store);

    let mut next_workspace: Option<Value> = c.workspace_id.map(|id| {
        json!({
            "id": id,
            "name": c.workspace_name.clone().unwrap_or_else(|| "Engram Workspace".into()),
            "role": "member",
        })
    });
    let mut next_spheres: Vec<Value> = Vec::new();
    let mut next_connections: Vec<Value> = Vec::new();
    let mut next_scopes: HashMap<String, (String, Vec<String>)> = HashMap::new();
    let mut next_reviews: Vec<Value> = Vec::new();
    let mut next_attention: Vec<Value> = Vec::new();
    let mut next_tasks: Vec<Value> = Vec::new();
    let mut next_linked = false;
    let mut next_error: Option<String> = None;

    match console_request(&c.host, &session, c.workspace_id, "GET", "/api/me", None) {
        Ok(me_resp) if me_resp.status == 200 => {
            next_linked = true;
            let org = me_resp.body.get("org");
            let ws_id = org.and_then(|o| o.get("id")).and_then(Value::as_i64);
            let ws_name = org
                .and_then(|o| o.get("name"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let role = me_resp
                .body
                .get("role")
                .and_then(Value::as_str)
                .unwrap_or("member");
            if let Some(id) = ws_id {
                next_workspace = Some(json!({
                    "id": id,
                    "name": ws_name.clone().unwrap_or_else(|| "Engram Workspace".into()),
                    "role": role,
                }));
                if c.workspace_id != Some(id) || c.workspace_name != ws_name {
                    c.workspace_id = Some(id);
                    c.workspace_name = ws_name;
                    let _ = state.credentials.save(&c);
                }
            }
            let ws = c.workspace_id;
            let host = c.host.as_str();
            let sess = session.as_str();

            // Fan out all 6 workspace overview calls in parallel over the pooled HTTP agent.
            let (conn_res, interop_res, spheres_res, review_res, attention_res, tasks_res) =
                std::thread::scope(|s| {
                    let h1 = s.spawn(|| console_request(host, sess, ws, "GET", "/api/connections", None));
                    let h2 = s.spawn(|| console_request(host, sess, ws, "GET", "/api/interop/connections", None));
                    let h3 = s.spawn(|| console_request(host, sess, ws, "GET", "/api/spheres", None));
                    let h4 = s.spawn(|| console_request(host, sess, ws, "GET", "/api/review?state=pending&limit=10", None));
                    let h5 = s.spawn(|| console_request(host, sess, ws, "GET", "/api/attention?status=pending", None));
                    let h6 = s.spawn(|| fetch_active_tasks(host, sess, ws, &recent_workspaces));
                    (
                        h1.join().unwrap_or_else(|_| Err("conn_panic".into())),
                        h2.join().unwrap_or_else(|_| Err("interop_panic".into())),
                        h3.join().unwrap_or_else(|_| Err("spheres_panic".into())),
                        h4.join().unwrap_or_else(|_| Err("review_panic".into())),
                        h5.join().unwrap_or_else(|_| Err("attention_panic".into())),
                        h6.join().unwrap_or_default(),
                    )
                });

            if let Ok(r) = conn_res {
                if r.status == 200 {
                    if let Some(list) = r.body.get("connections").and_then(Value::as_array) {
                        next_connections = list.clone();
                    }
                }
            }
            if let Ok(r) = interop_res {
                if r.status == 200 {
                    if let Some(list) = r.body.get("connections").and_then(Value::as_array) {
                        for item in list {
                            if let Some(cid) = item.get("connectionId").and_then(Value::as_str) {
                                let am = item
                                    .get("accessMode")
                                    .and_then(Value::as_str)
                                    .unwrap_or("read_write")
                                    .to_string();
                                let sp = item
                                    .get("spheres")
                                    .and_then(Value::as_array)
                                    .map(|arr| arr.iter().filter_map(Value::as_str).map(str::to_string).collect::<Vec<_>>())
                                    .unwrap_or_else(|| vec!["all".to_string()]);
                                next_scopes.insert(cid.to_string(), (am, sp));
                            }
                        }
                    }
                }
            }
            if let Ok(r) = spheres_res {
                if r.status == 200 {
                    if let Some(list) = r.body.get("spheres").and_then(Value::as_array) {
                        if !list.is_empty() {
                            next_spheres = list.clone();
                        }
                    }
                }
            }
            if let Ok(r) = review_res {
                if r.status == 200 {
                    if let Some(items) = r.body.get("items").and_then(Value::as_array) {
                        next_reviews = parse_review_cards(items);
                    }
                }
            }
            if let Ok(r) = attention_res {
                if r.status == 200 {
                    if let Some(reqs) = r.body.get("requests").and_then(Value::as_array) {
                        next_attention = reqs.clone();
                    }
                }
            }
            next_tasks = tasks_res;
        }
        Ok(me_resp) if me_resp.status == 401 => {
            c.companion_session = None;
            let _ = state.credentials.save(&c);
            next_error = Some("companion_session_expired".into());
        }
        Ok(me_resp) => {
            next_error = Some(format!("cloud_http_{}", me_resp.status));
        }
        Err(e) => {
            next_error = Some(e);
        }
    }

    let mut usage_sync_attempted: Option<(Vec<Value>, i64)> = None;
    let should_sync_usage = state
        .cloud_overview
        .lock()
        .map(|g| now_ms().saturating_sub(g.last_usage_sync_ms) >= 30_000)
        .unwrap_or(true);
    if next_linked && should_sync_usage {
        let sync_now = now_ms();
        let catalog = current_catalog(state, Some(&c));
        let discovered = discover_local_agents(&home, &catalog.harnesses);
        let usage_items = crate::usage::collect_agent_usage_json(
            &home,
            &state.data_dir,
            &computer_name(),
            &discovered,
            &next_connections,
            sync_now,
        );
        let host_name = computer_name();
        let post_res = console_request(
            &c.host,
            &session,
            c.workspace_id,
            "POST",
            "/api/agent-usage",
            Some(&json!({ "host": host_name, "agents": usage_items })),
        );
        if let Ok(resp) = post_res {
            if resp.status == 400 && resp.body.to_string().contains("Invalid quota source") {
                let compat_items: Vec<Value> = usage_items
                    .iter()
                    .map(|item| {
                        let mut cloned = item.clone();
                        if let Some(obj) = cloned.as_object_mut() {
                            let src = obj.get("source").and_then(Value::as_str).unwrap_or("none");
                            if !matches!(src, "codex-session-log" | "claude-statusline" | "none") {
                                obj.insert("source".into(), json!("none"));
                            }
                        }
                        cloned
                    })
                    .collect();
                let _ = console_request(
                    &c.host,
                    &session,
                    c.workspace_id,
                    "POST",
                    "/api/agent-usage",
                    Some(&json!({ "host": host_name, "agents": compat_items })),
                );
            }
        }
        // Advance last_usage_sync_ms on every attempt so transient errors honor
        // the 30s cadence instead of spinning in a tight retry loop.
        usage_sync_attempted = Some((usage_items, sync_now));
    }

    if let Ok(mut guard) = state.cloud_overview.lock() {
        let now = now_ms();
        guard.refreshing = false;
        guard.host = Some(c.host.clone());
        if let Some((items, sync_ts)) = usage_sync_attempted {
            guard.agent_usage = items;
            guard.agent_usage_updated_ms = sync_ts;
            guard.last_usage_sync_ms = sync_ts;
        }
        if next_linked {
            guard.updated_at_ms = now;
            guard.companion_linked = true;
            guard.workspace = next_workspace;
            if !next_spheres.is_empty() {
                guard.spheres = next_spheres;
            }
            guard.remote_connections = next_connections;
            guard.scope_by_id = next_scopes;
            guard.review_cards = next_reviews;
            guard.cloud_attention_items = next_attention;
            guard.active_tasks = next_tasks;
            guard.cloud_error = None;
        } else if next_error.as_deref() == Some("companion_session_expired") {
            guard.updated_at_ms = now;
            guard.companion_linked = false;
            guard.cloud_error = next_error;
            guard.remote_connections.clear();
            guard.review_cards.clear();
            guard.cloud_attention_items.clear();
            guard.active_tasks.clear();
        } else {
            // Transient cloud reachability blip: keep last good workspace data if any and retry on next TTL.
            guard.updated_at_ms = now;
            guard.cloud_error = next_error;
        }
    }
}

fn handle_overview(state: &Arc<HubState>) -> (u16, Value) {
    crate::handoff::sync_live_os_sessions_if_due(state);
    let cred = state.credentials.load().ok().flatten();
    let catalog = current_catalog(state, cred.as_ref());
    let home = home_dir();
    let discovered = discover_local_agents(&home, &catalog.harnesses);
    let recent_workspaces = discover_workspaces(&home, &state.store);
    let terminals = discover_terminals(&home);
    let preferred_terminal = state
        .store
        .get_preference("preferred_terminal")
        .unwrap_or_else(|| "auto".to_string());
    let auto_capture_commits = state
        .store
        .get_preference("auto_capture_commits")
        .map(|v| v != "false")
        .unwrap_or(true);
    let remote_approvals_on = remote_approvals_enabled(state);

    let stats = state.store.stats().unwrap_or(crate::store::StoreStats {
        cache_entries: 0,
        wal_pending: 0,
        wal_failed: 0,
    });
    let device_auth = state.device_flow.lock().ok().and_then(|g| g.clone());

    // Kick off non-blocking single-flight cloud sync when linked; never block the menu bar HTTP response.
    if cred.as_ref().and_then(|c| c.companion_session.as_ref()).is_some() {
        trigger_cloud_overview_refresh(state);
    } else if let Ok(mut guard) = state.cloud_overview.lock()
        && guard.host.is_some()
    {
        // Clear the previous account once. Preserve subsequent local-only usage refreshes.
        *guard = CloudOverviewCache::default();
    }

    let snapshot = state
        .cloud_overview
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();

    let has_session = cred.as_ref().and_then(|c| c.companion_session.as_ref()).is_some();
    let cloud_syncing = has_session && snapshot.refreshing && snapshot.updated_at_ms == 0;
    let companion_linked = snapshot.companion_linked
        || (has_session && snapshot.cloud_error.as_deref() != Some("companion_session_expired"));
    let workspace: Option<Value> = snapshot.workspace.clone().or_else(|| {
        cred.as_ref().and_then(|c| {
            c.workspace_id.map(|id| {
                json!({
                    "id": id,
                    "name": c.workspace_name.clone().unwrap_or_else(|| "Engram Workspace".into()),
                    "role": "member",
                })
            })
        })
    });
    let spheres: Vec<Value> = if !snapshot.spheres.is_empty() {
        snapshot.spheres.clone()
    } else {
        vec![
            json!({ "slug": "personal", "label": "Personal", "sensitivity": "restricted" }),
            json!({ "slug": "work", "label": "Work", "sensitivity": "standard" }),
            json!({ "slug": "projects", "label": "Projects", "sensitivity": "standard" }),
        ]
    };
    let remote_connections = snapshot.remote_connections.clone();
    let scope_by_id = snapshot.scope_by_id.clone();
    let (mut approvals, local_cloud_req_ids) = list_local_pending_approvals_json(state);
    let local_cloud_set: HashSet<String> = local_cloud_req_ids.into_iter().collect();
    let mut active_tasks = snapshot.active_tasks.clone();
    let cloud_error = snapshot.cloud_error.clone();

    if let Some(ref c) = cred {
        let now_for_attention = now_ms();
        for req_item in &snapshot.cloud_attention_items {
            let req_kind = req_item.get("kind").and_then(Value::as_str).unwrap_or("permission");
            let can_decide = req_item.get("canDecide").and_then(Value::as_bool).unwrap_or(false);
            let Some(id) = req_item.get("id").and_then(Value::as_str) else {
                continue;
            };
            if !id.starts_with("ear_") {
                continue;
            }
            if !can_decide && req_kind != "question" {
                continue;
            }
            if req_kind == "question" {
                let has_future_expiry = req_item
                    .get("expiresAt")
                    .and_then(Value::as_str)
                    .and_then(parse_utc_iso_ms)
                    .map(|exp| exp > now_for_attention)
                    .unwrap_or(false);
                let recent_created = req_item
                    .get("createdAt")
                    .and_then(Value::as_str)
                    .and_then(parse_utc_iso_ms)
                    .map(|cr| now_for_attention.saturating_sub(cr) <= 8 * 60 * 60 * 1000)
                    .unwrap_or(false);
                if !has_future_expiry && !recent_created {
                    continue;
                }
            }
            if !reconcile_or_keep_cloud_attention_item(state, c, &local_cloud_set, req_item) {
                continue;
            }
            let op = req_item.get("operation");
            let prod_raw = req_item.get("product").and_then(Value::as_str);
            let prod_label = prod_raw.map(|p| runtime_display_label(&normalize_runtime_id(p)));
            let req_sid = req_item.get("sessionId").and_then(Value::as_str);
            let req_cwd = op.and_then(|o| o.get("cwd")).and_then(Value::as_str);
            let matched_term = state.active_sessions.lock().ok().and_then(|g| {
                let norm_p = prod_raw.map(normalize_runtime_id);
                let want_rk = req_cwd.map(|d| canonical_repo_key(std::path::Path::new(d)));
                if let Some(sid) = req_sid.filter(|s| !s.trim().is_empty()) {
                    if let Some(exact) = g
                        .values()
                        .find(|s| s.terminal.is_some() && s.session_id.as_deref() == Some(sid))
                    {
                        return exact.terminal.clone();
                    }
                }
                let candidates: Vec<&crate::hub::TerminalFocusContext> = g
                    .values()
                    .filter(|s| {
                        s.terminal.is_some()
                            && norm_p.as_deref() == Some(s.runtime.as_str())
                            && want_rk.as_deref() == Some(s.repo_key.as_str())
                    })
                    .filter_map(|s| s.terminal.as_ref())
                    .collect();
                if candidates.len() == 1 {
                    return Some(candidates[0].clone());
                }
                if candidates.len() > 1 && candidates.windows(2).all(|w| w[0] == w[1]) {
                    return Some(candidates[0].clone());
                }
                None
            });
            let op_args = op.and_then(|o| o.get("arguments"));
            approvals.push(json!({
                "kind": if req_kind == "question" { "question" } else { "attention" },
                "id": id,
                "title": req_item.get("title").and_then(Value::as_str).unwrap_or(if req_kind == "question" { "Agent question" } else { "Runtime request" }),
                "subtitle": req_item.get("summary").and_then(Value::as_str).unwrap_or("Needs attention"),
                "harness": prod_raw,
                "agentLabel": prod_label,
                "project": req_item.get("project").and_then(Value::as_str),
                "branch": op_args.and_then(|a| a.get("branch")).and_then(Value::as_str),
                "recentTools": op_args.and_then(|a| a.get("recentTools")).cloned(),
                "options": op_args.and_then(|a| a.get("options")).cloned(),
                "nativeOptions": req_item.get("nativeOptions").cloned(),
                "sessionId": req_sid,
                "tool": op.and_then(|o| o.get("tool")).and_then(Value::as_str),
                "command": op.and_then(|o| o.get("command")).and_then(Value::as_str),
                "cwd": req_cwd,
                "operationDigest": req_item.get("operationDigest").and_then(Value::as_str),
                "reason": req_item.get("reason").and_then(Value::as_str),
                "terminal": matched_term,
                "targetSphere": Value::Null,
                "createdAt": req_item.get("createdAt").and_then(Value::as_str),
            }));
        }
    }
    approvals.extend(snapshot.review_cards);

    let local_device = computer_name();
    let (primary_matches, matched_conn_ids) =
        partition_remote_connections(&discovered, &remote_connections, &local_device);
    let effective_harnesses = catalog_with_dynamic_agents(&home, &catalog.harnesses);
    let local_agents_json: Vec<Value> = discovered
        .iter()
        .zip(primary_matches)
        .map(|(agent, matched)| {
            let launch_spec = find_catalog_entry(&effective_harnesses, &agent.harness)
                .map(|e| e.effective_launch());
            build_local_entry_json(agent, launch_spec.as_ref(), matched, &scope_by_id)
        })
        .collect();

    let cloud_connections_json =
        build_cloud_connections_json(&remote_connections, &matched_conn_ids, &scope_by_id);

    let mut active_sessions = list_active_sessions_json(state);
    let now_epoch_ms = now_ms();
    // Enrich active sessions with live activity phase + bounded recent feed lines,
    // and ensure desktop-bridged apps appear with their live generating/feed state.
    enrich_sessions_with_live_activity(&mut active_sessions, now_epoch_ms);
    let existing_live_rts: HashSet<String> = active_sessions
        .iter()
        .filter_map(|s| s.get("runtime").and_then(Value::as_str).map(normalize_runtime_id))
        .collect();
    for conn in &remote_connections {
        let status = conn.get("status").and_then(Value::as_str).unwrap_or("");
        let archived = conn.get("archivedAt").is_some() && !conn.get("archivedAt").unwrap().is_null();
        if status != "authorized" || archived {
            continue;
        }
        let Some(last_iso) = conn.get("lastContactAt").and_then(Value::as_str) else {
            continue;
        };
        let Some(seen_ms) = parse_utc_iso_ms(last_iso) else {
            continue;
        };
        if now_epoch_ms.saturating_sub(seen_ms) > 10 * 60 * 1000 {
            continue;
        }
        let raw_h = conn
            .get("harness")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .or_else(|| conn.get("displayName").and_then(Value::as_str))
            .unwrap_or("cloud-agent");
        let norm_rt = normalize_runtime_id(raw_h);
        if existing_live_rts.contains(&norm_rt) || norm_rt == "engram-menubar" {
            continue;
        }
        let label = conn
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| runtime_display_label(&norm_rt));
        let cid = conn.get("id").and_then(Value::as_str).unwrap_or("cloud");
        active_sessions.push(json!({
            "repoKey": format!("cloud::{cid}"),
            "cwd": "/cloud/remote",
            "runtime": norm_rt,
            "label": label,
            "sessionId": cid,
            "lastEvent": "CloudMcpContact",
            "lastSeenMs": seen_ms.min(now_epoch_ms),
            "recentTools": ["MCP active"],
        }));
    }
    let pending_drains = list_pending_drains_json(state);
    let agent_usage_json = cached_agent_usage_json(state, &home, &discovered, &remote_connections);
    let mut session_by_repo: HashMap<String, String> = HashMap::new();
    for s in &active_sessions {
        if let (Some(rk), Some(lbl)) = (
            s.get("repoKey").and_then(Value::as_str),
            s.get("label").and_then(Value::as_str),
        ) {
            session_by_repo.insert(rk.to_string(), lbl.to_string());
        }
    }
    for t in &mut active_tasks {
        let active_agent = t
            .get("suggestedCwd")
            .and_then(Value::as_str)
            .and_then(|cwd| session_by_repo.get(&canonical_repo_key(std::path::Path::new(cwd))))
            .cloned();
        if let (Some(obj), Some(agent)) = (t.as_object_mut(), active_agent) {
            obj.insert("activeAgent".into(), json!(agent));
        }
    }

    let cred_after = state.credentials.load().ok().flatten();
    (
        200,
        json!({
            "ok": true,
            "daemon": {
                "version": env!("CARGO_PKG_VERSION"),
                "computerName": friendly_computer_name(),
                "pid": std::process::id(),
                "backend": state.credentials.backend().as_str(),
                "cloudConfigured": cred_after.is_some(),
                "companionLinked": companion_linked,
                "host": cred_after.as_ref().map(|c| c.host.clone()),
                "cacheEntries": stats.cache_entries,
                "walPending": stats.wal_pending,
                "walFailed": stats.wal_failed,
                "catalogVersion": catalog.version,
                "attentionReconciler": state
                    .attention_reconciler
                    .lock()
                    .map(|r| r.snapshot_status())
                    .unwrap_or_else(|_| json!({ "lastTickMs": 0, "activeAlerts": 0 })),
            },
            "workspace": workspace,
            "cloudSyncing": cloud_syncing,
            "cloudError": cloud_error,
            "deviceAuth": device_auth,
            "localAgents": local_agents_json,
            "cloudConnections": cloud_connections_json,
            "spheres": spheres,
            "approvals": approvals,
            "activeTasks": active_tasks,
            "recentWorkspaces": recent_workspaces,
            "terminals": terminals,
            "preferredTerminal": preferred_terminal,
            "autoCaptureCommits": auto_capture_commits,
            "remoteApprovalsEnabled": remote_approvals_on,
            "pairedRuntimesCount": cred_after.as_ref().map(|c| c.runtime_approvals.len()).unwrap_or(0),
            "activeSessions": active_sessions,
            "pendingDrains": pending_drains,
            "agentUsage": agent_usage_json,
        }),
    )
}

fn handle_device_start(state: &Arc<HubState>, body: &Value) -> (u16, Value) {
    let raw_host = body
        .get("host")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            state
                .credentials
                .load()
                .ok()
                .flatten()
                .map(|c| c.host)
        })
        .unwrap_or_else(|| "https://engram.ani.computer".to_string());
    let valid_host = match validate_engram_endpoint(&raw_host) {
        Ok(h) => h,
        Err(e) => return (400, json!({ "error": e })),
    };

    let connect_all = body.get("connectAll").and_then(Value::as_bool).unwrap_or(true);
    let home = home_dir();
    let catalog = load_catalog(&state.data_dir);
    let discovered = discover_local_agents(&home, &catalog.harnesses);
    let target_agents: Vec<Value> = if connect_all {
        discovered
            .iter()
            .filter(|a| a.installed)
            .map(|a| json!({ "harness": a.harness, "label": a.label }))
            .collect()
    } else {
        vec![]
    };

    let device = computer_name();
    let start_payload = json!({
        "device": device,
        "companion": true,
        "agents": target_agents,
    });
    let mut resp = match post_public_json(&valid_host, "/api/device/start", &start_payload) {
        Ok(r) => r,
        Err(e) => return (502, json!({ "error": e })),
    };
    if resp.status == 400 && !target_agents.is_empty() {
        let fallback_payload = json!({
            "device": device,
            "companion": true,
            "agents": [],
        });
        if let Ok(r2) = post_public_json(&valid_host, "/api/device/start", &fallback_payload) {
            resp = r2;
        }
    }
    if resp.status != 200 {
        let msg = resp
            .body
            .get("message")
            .or_else(|| resp.body.get("error"))
            .and_then(Value::as_str)
            .unwrap_or("Could not start device authorization");
        return (resp.status, json!({ "error": msg }));
    }

    let device_code = resp.body.get("deviceCode").and_then(Value::as_str).unwrap_or("");
    let user_code = resp.body.get("userCode").and_then(Value::as_str).unwrap_or("");
    let uri_complete = resp
        .body
        .get("verificationUriComplete")
        .or_else(|| resp.body.get("verificationUri"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if device_code.is_empty() || user_code.is_empty() || !uri_complete.starts_with(&valid_host) {
        return (502, json!({ "error": "Gateway returned an invalid device verification URL." }));
    }

    let flow = DeviceFlowState {
        host: valid_host.clone(),
        device_code: device_code.to_string(),
        user_code: user_code.to_string(),
        verification_uri_complete: uri_complete.to_string(),
        connect_all,
        status: "pending".into(),
        error: None,
        workspace_name: None,
    };
    if let Ok(mut guard) = state.device_flow.lock() {
        *guard = Some(flow.clone());
    }

    let poll_state = Arc::clone(state);
    let interval_secs = resp.body.get("interval").and_then(Value::as_u64).unwrap_or(3).max(2);
    let dc_owned = device_code.to_string();
    thread::spawn(move || {
        poll_device_flow_until_done(poll_state, valid_host, dc_owned, interval_secs, connect_all);
    });

    (200, json!({ "ok": true, "deviceAuth": flow }))
}

fn poll_device_flow_until_done(
    state: Arc<HubState>,
    host: String,
    device_code: String,
    mut interval_secs: u64,
    connect_all: bool,
) {
    for _ in 0..180 {
        if state.shutdown.load(std::sync::atomic::Ordering::Relaxed) {
            return;
        }
        {
            let guard = state.device_flow.lock().ok();
            let active = guard
                .as_ref()
                .and_then(|g| g.as_ref())
                .map(|f| f.device_code == device_code && f.status == "pending")
                .unwrap_or(false);
            if !active {
                return;
            }
        }
        thread::sleep(Duration::from_secs(interval_secs));
        let poll_resp = match post_public_json(&host, "/api/device/poll", &json!({ "deviceCode": device_code })) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let status = poll_resp
            .body
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("pending");
        match status {
            "pending" => continue,
            "slow_down" => {
                interval_secs = (interval_secs + 2).min(15);
                continue;
            }
            "approved" => {
                let mut cred = state
                    .credentials
                    .load()
                    .ok()
                    .flatten()
                    .unwrap_or_else(|| RootCredential {
                        host: host.clone(),
                        ..Default::default()
                    });
                if cred.host != host {
                    cred.token.clear();
                    cred.harness_tokens.clear();
                    cred.runtime_approvals.clear();
                    cred.workspace_id = None;
                    cred.workspace_name = None;
                }
                cred.host = host.clone();
                if let Some(ws) = poll_resp.body.get("workspace") {
                    cred.workspace_id = ws.get("id").and_then(Value::as_i64);
                    cred.workspace_name = ws
                        .get("name")
                        .and_then(Value::as_str)
                        .map(str::to_string);
                }
                if let Some(sess) = poll_resp.body.get("companionSession").and_then(Value::as_str) {
                    cred.companion_session = Some(sess.to_string());
                }
                if let Some(tokens) = poll_resp.body.get("tokens").and_then(Value::as_array) {
                    for tok_entry in tokens {
                        if let (Some(h), Some(t)) = (
                            tok_entry.get("harness").and_then(Value::as_str),
                            tok_entry.get("token").and_then(Value::as_str),
                        ) {
                            cred.harness_tokens.insert(h.to_string(), t.to_string());
                            if cred.token.is_empty() {
                                cred.token = t.to_string();
                            }
                        }
                    }
                }
                cred.updated_at_ms = now_ms() as u64;
                if let Err(err) = state.credentials.save(&cred) {
                    if let Ok(mut guard) = state.device_flow.lock() {
                        if let Some(f) = guard.as_mut() {
                            f.status = "error".into();
                            f.error = Some(err);
                        }
                    }
                    return;
                }

                if connect_all {
                    let home = home_dir();
                    let catalog = load_catalog(&state.data_dir);
                    let hook_bin = current_engramd_bin();
                    let device = computer_name();
                    let sess_opt = cred.companion_session.clone();
                    let ws_opt = cred.workspace_id;
                    let effective_harnesses =
                        catalog_with_dynamic_agents(&home, &catalog.harnesses);
                    for agent in discover_local_agents(&home, &catalog.harnesses) {
                        if agent.installed || cred.harness_tokens.contains_key(&agent.harness) {
                            if let Some(ref sess) = sess_opt {
                                ensure_harness_token(
                                    &mut cred,
                                    sess,
                                    ws_opt,
                                    &agent.harness,
                                    &agent.label,
                                    &device,
                                    &state,
                                );
                                let _ = ensure_runtime_approval_paired(
                                    &mut cred,
                                    sess,
                                    ws_opt,
                                    &agent.harness,
                                    &device,
                                    &state,
                                    false,
                                );
                            }
                            if let Some(entry) =
                                find_catalog_entry(&effective_harnesses, &agent.harness)
                            {
                                let url = hub_mcp_url_for(&state, &entry.harness);
                                let _ = patch_harness_with_entry(
                                    &home,
                                    entry,
                                    &url,
                                    hook_bin.as_deref(),
                                    true,
                                );
                            }
                        }
                    }
                }
                let _ = state.store.clear_cache();
                invalidate_cloud_overview(&state, false);
                trigger_cloud_overview_refresh(&state);
                if let Ok(mut guard) = state.device_flow.lock() {
                    if let Some(f) = guard.as_mut() {
                        f.status = "approved".into();
                        f.workspace_name = cred.workspace_name.clone();
                    }
                }
                return;
            }
            terminal => {
                if let Ok(mut guard) = state.device_flow.lock() {
                    if let Some(f) = guard.as_mut() {
                        f.status = terminal.to_string();
                    }
                }
                return;
            }
        }
    }
}

fn handle_agents_connect(state: &HubState, body: &Value) -> (u16, Value) {
    let all_installed = body.get("allInstalled").and_then(Value::as_bool).unwrap_or(false);
    let single_harness = body
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());

    let catalog = load_catalog(&state.data_dir);
    let home = home_dir();
    let effective_harnesses = catalog_with_dynamic_agents(&home, &catalog.harnesses);
    let targets: Vec<String> = if all_installed {
        discover_local_agents(&home, &catalog.harnesses)
            .into_iter()
            .filter(|a| a.installed)
            .map(|a| a.harness)
            .collect()
    } else if let Some(h) = single_harness {
        vec![h.to_string()]
    } else {
        return (400, json!({ "error": "Provide harness or allInstalled." }));
    };

    let mut cred = state.credentials.load().ok().flatten();
    let session_info = cred
        .as_ref()
        .and_then(|c| c.companion_session.clone().map(|s| (s, c.workspace_id)));
    let device = computer_name();
    let hook_bin = current_engramd_bin();

    let mut results: Vec<Value> = Vec::new();
    for h in targets {
        let Some(entry) = find_catalog_entry(&effective_harnesses, &h) else {
            return (400, json!({ "error": format!("Unsupported harness '{h}'") }));
        };
        if let (Some(c), Some((sess, ws_id))) = (cred.as_mut(), session_info.as_ref()) {
            ensure_harness_token(c, sess, *ws_id, &entry.harness, &entry.label, &device, state);
            let _ = ensure_runtime_approval_paired(c, sess, *ws_id, &entry.harness, &device, state, false);
        }
        let url = hub_mcp_url_for(state, &entry.harness);
        match patch_harness_with_entry(&home, entry, &url, hook_bin.as_deref(), true) {
            Ok(plan) => results.push(json!(plan)),
            Err(err) => return (500, json!({ "error": err })),
        }
    }

    (200, json!({ "ok": true, "patched": results }))
}

fn handle_agents_disconnect(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(harness) = body
        .get("harness")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (400, json!({ "error": "Provide harness." }));
    };
    let catalog = load_catalog(&state.data_dir);
    let home = home_dir();
    let effective_harnesses = catalog_with_dynamic_agents(&home, &catalog.harnesses);
    let Some(entry) = find_catalog_entry(&effective_harnesses, harness) else {
        return (400, json!({ "error": format!("Unsupported harness '{harness}'") }));
    };
    let plan = match unpatch_harness_with_entry(&home, entry, true) {
        Ok(p) => p,
        Err(err) => return (500, json!({ "error": err })),
    };

    let revoke = body.get("revokeToken").and_then(Value::as_bool).unwrap_or(true);
    if revoke {
        if let Ok(Some(mut cred)) = state.credentials.load() {
            revoke_runtime_approval_if_paired(&mut cred, &entry.harness, state);
            if let Some(old_token) = cred.harness_tokens.remove(&entry.harness) {
                let _ = retire_token(&cred.host, &old_token);
                cred.updated_at_ms = now_ms() as u64;
                if cred.token == old_token {
                    cred.token = cred.harness_tokens.values().next().cloned().unwrap_or_default();
                }
                let _ = state.credentials.save(&cred);
            }
        }
    }
    let _ = state.store.clear_cache();
    (200, json!({ "ok": true, "unpatched": plan }))
}

fn handle_permissions_scope(state: &HubState, body: &Value) -> (u16, Value) {
    let Ok(Some(cred)) = state.credentials.load() else {
        return (401, json!({ "error": "Sign in first to manage permissions." }));
    };
    let Some(ref session) = cred.companion_session else {
        return (401, json!({ "error": "Companion session missing; link Mac in menu bar." }));
    };
    let Some(conn_id) = body.get("connectionId").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
        return (400, json!({ "error": "connectionId is required." }));
    };
    let access_mode = body
        .get("accessMode")
        .and_then(Value::as_str)
        .unwrap_or("read_write");
    let spheres = body.get("spheres").cloned().unwrap_or_else(|| json!(["all"]));

    let encoded_id = encode_uri_component(conn_id);
    let scope_payload = json!({
        "accessMode": access_mode,
        "spheres": spheres,
    });
    match console_request(
        &cred.host,
        session,
        cred.workspace_id,
        "PATCH",
        &format!("/api/interop/connections/{encoded_id}/scopes"),
        Some(&scope_payload),
    ) {
        Ok(resp) if resp.status < 300 => {
            if let Some(token_name) = body.get("tokenName").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                let can_write = access_mode != "read";
                let _ = console_request(
                    &cred.host,
                    session,
                    cred.workspace_id,
                    "POST",
                    "/api/tokens/write",
                    Some(&json!({ "name": token_name, "canWrite": can_write })),
                );
            }
            let _ = state.store.clear_cache();
            (200, resp.body)
        }
        Ok(resp) => (resp.status, resp.body),
        Err(e) => (502, json!({ "error": e })),
    }
}

fn handle_policies_compile(state: &HubState, body: &Value) -> (u16, Value) {
    let Ok(Some(cred)) = state.credentials.load() else {
        return (401, json!({ "error": "Sign in first to compile rules." }));
    };
    let Some(ref session) = cred.companion_session else {
        return (401, json!({ "error": "Companion session missing." }));
    };
    match console_request(
        &cred.host,
        session,
        cred.workspace_id,
        "POST",
        "/api/spheres/policies/compile",
        Some(body),
    ) {
        Ok(resp) => (resp.status, resp.body),
        Err(e) => (502, json!({ "error": e })),
    }
}

fn handle_policies_save(state: &HubState, body: &Value) -> (u16, Value) {
    let Ok(Some(cred)) = state.credentials.load() else {
        return (401, json!({ "error": "Sign in first to save rules." }));
    };
    let Some(ref session) = cred.companion_session else {
        return (401, json!({ "error": "Companion session missing." }));
    };
    match console_request(
        &cred.host,
        session,
        cred.workspace_id,
        "POST",
        "/api/spheres/policies",
        Some(body),
    ) {
        Ok(resp) => {
            if resp.status < 300 {
                let _ = state.store.clear_cache();
            }
            (resp.status, resp.body)
        }
        Err(e) => (502, json!({ "error": e })),
    }
}

fn handle_approvals_resolve(state: &HubState, body: &Value) -> (u16, Value) {
    let kind = body.get("kind").and_then(Value::as_str).unwrap_or("");
    let id = body.get("id").and_then(Value::as_str).unwrap_or("");
    let decision = body.get("decision").and_then(Value::as_str).unwrap_or("");
    if id.is_empty()
        || !matches!(
            decision,
            "approve" | "reject" | "deny" | "dismiss" | "steer" | "passthrough"
        )
    {
        return (400, json!({ "error": "Invalid approval decision." }));
    }

    if kind == "question" {
        let option_id = body.get("optionId").and_then(Value::as_str);
        let answer_text = body.get("answerText").and_then(Value::as_str);
        let is_interactive_local = decision != "dismiss"
            && state
                .pending_permissions
                .lock()
                .ok()
                .map(|g| {
                    g.values().any(|t| {
                        t.status == "pending"
                            && t.kind == "question"
                            && (t.interactive_answer || t.native_options.iter().any(|o| o.interactive))
                            && (t.local_id == id || t.cloud_request_id.as_deref() == Some(id))
                    })
                })
                .unwrap_or(false);
        if is_interactive_local || (decision != "dismiss" && option_id.is_some()) {
            let digest = body.get("operationDigest").and_then(Value::as_str);
            let steering_note = body.get("steeringNote").and_then(Value::as_str);
            let remember_rule = body
                .get("rememberRule")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            return resolve_local_or_cloud_permission(
                state,
                id,
                decision,
                digest,
                steering_note,
                remember_rule,
                option_id,
                answer_text,
            );
        }
        let steering_note = body.get("steeringNote").and_then(Value::as_str);
        let remember_rule = body
            .get("rememberRule")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let opened_agent = body
            .get("openedAgent")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        return dismiss_local_or_cloud_question(state, id, steering_note, remember_rule, opened_agent);
    }

    if matches!(kind, "permission" | "attention") {
        let digest = body.get("operationDigest").and_then(Value::as_str);
        let steering_note = body.get("steeringNote").and_then(Value::as_str);
        let remember_rule = body
            .get("rememberRule")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let opened_agent = body
            .get("openedAgent")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if matches!(decision, "passthrough" | "dismiss") {
            return handoff_or_dismiss_local_permission(
                state,
                id,
                steering_note,
                remember_rule,
                opened_agent,
            );
        }
        let option_id = body.get("optionId").and_then(Value::as_str);
        let answer_text = body.get("answerText").and_then(Value::as_str);
        return resolve_local_or_cloud_permission(
            state,
            id,
            decision,
            digest,
            steering_note,
            remember_rule,
            option_id,
            answer_text,
        );
    }

    let Ok(Some(cred)) = state.credentials.load() else {
        return (401, json!({ "error": "Sign in first to resolve items." }));
    };
    let Some(ref session) = cred.companion_session else {
        return (401, json!({ "error": "Companion session missing." }));
    };

    match kind {
        "quarantine" => {
            let action = if decision == "approve" { "approve" } else { "reject" };
            let mut payload = json!({ "action": action });
            if let Some(sp) = body.get("targetSphere").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                payload["targetSphere"] = json!(sp);
            }
            match console_request(
                &cred.host,
                session,
                cred.workspace_id,
                "POST",
                &format!("/api/spheres/quarantine/{id}/resolve"),
                Some(&payload),
            ) {
                Ok(resp) => (resp.status, resp.body),
                Err(e) => (502, json!({ "error": e })),
            }
        }
        "review" => {
            let act = if decision == "approve" { "approve" } else { "reject" };
            let id_num: i64 = match id.parse() {
                Ok(n) => n,
                Err(_) => return (400, json!({ "error": "Invalid review ID." })),
            };
            match console_request(
                &cred.host,
                session,
                cred.workspace_id,
                "POST",
                &format!("/api/review/{act}"),
                Some(&json!({ "id": id_num })),
            ) {
                Ok(resp) => (resp.status, resp.body),
                Err(e) => (502, json!({ "error": e })),
            }
        }
        _ => (400, json!({ "error": "Unsupported approval kind." })),
    }
}

fn enrich_sessions_with_live_activity(active_sessions: &mut Vec<Value>, now_epoch_ms: i64) {
    let desk_apps: Vec<crate::desktop_bridge::DesktopAppInfo> =
        crate::desktop_bridge::global_desktop_bridge()
            .lock()
            .map(|s| s.running_apps(now_epoch_ms))
            .unwrap_or_default();
    let desk_feeds: HashMap<String, Vec<crate::desktop_bridge::DesktopFeedItem>> =
        crate::desktop_bridge::global_desktop_bridge()
            .lock()
            .map(|s| {
                desk_apps
                    .iter()
                    .map(|a| {
                        (
                            a.runtime.clone(),
                            s.recent_feed(
                                &a.runtime,
                                crate::super_agent::MAX_ACTIVITY_FEED_LINES,
                                now_epoch_ms,
                            ),
                        )
                    })
                    .collect()
            })
            .unwrap_or_default();

    let activity_store = crate::super_agent::global_live_activity().lock().ok();
    for s in active_sessions.iter_mut() {
        let Some(obj) = s.as_object_mut() else {
            continue;
        };
        let rt = obj
            .get("runtime")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let rk = obj
            .get("repoKey")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let sid = obj.get("sessionId").and_then(Value::as_str);

        let last_event = obj.get("lastEvent").and_then(Value::as_str).unwrap_or("");
        let is_synthetic_desktop = rk.starts_with("desktop::")
            || last_event == "DesktopBridge"
            || sid.is_some_and(|s| s.starts_with("desktop-"));
        if is_synthetic_desktop && let Some(app) = desk_apps.iter().find(|a| a.runtime == rt) {
            let phase = app
                .activity_phase
                .clone()
                .unwrap_or_else(|| if app.is_generating { "generating" } else { "idle" }.to_string());
            let feed_json: Vec<Value> = desk_feeds
                .get(&app.runtime)
                .map(|items| {
                    items
                        .iter()
                        .map(|f| {
                            json!({
                                "role": "assistant",
                                "title": crate::desktop_bridge::desktop_runtime_label(&app.runtime),
                                "text": f.text,
                                "timestampMs": f.timestamp_ms,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default();
            let latest_feed = feed_json
                .last()
                .and_then(|v| v.get("text"))
                .and_then(Value::as_str)
                .map(str::to_string);
            obj.insert(
                "liveActivity".into(),
                json!({
                    "phase": phase,
                    "detail": app.activity_detail,
                    "tool": Value::Null,
                    "sinceMs": now_epoch_ms,
                    "latestFeed": latest_feed,
                }),
            );
            if !feed_json.is_empty() {
                obj.insert("recentFeed".into(), json!(feed_json));
            }
            if app.is_generating {
                obj.insert("sessionState".into(), json!("working"));
            }
            continue;
        }

        if let Some(store) = activity_store.as_ref()
            && let Some(stored) = store.lookup(&rt, &rk, sid)
        {
            obj.insert("liveActivity".into(), json!(stored.snapshot));
            if !stored.feed.is_empty() {
                obj.insert("recentFeed".into(), json!(stored.feed));
            }
            continue;
        }

        // Honest fallback from recentTools / lastSummary when no transcript feed exists yet.
        let raw_last_tool = obj
            .get("recentTools")
            .and_then(Value::as_array)
            .and_then(|a| a.last())
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (last_tool, tool_detail_override): (Option<String>, Option<String>) = match raw_last_tool {
            Some(t) if t.eq_ignore_ascii_case("mcp active") => {
                (None, Some("MCP connected".to_string()))
            }
            Some(t)
                if matches!(
                    t.to_ascii_lowercase().as_str(),
                    "running" | "working" | "idle" | "active" | "thinking" | "generating" | "waiting"
                ) =>
            {
                (None, None)
            }
            Some(t) => (Some(t.to_string()), None),
            None => (None, None),
        };
        let state_str = obj
            .get("sessionState")
            .and_then(Value::as_str)
            .unwrap_or("idle");
        let phase = match state_str {
            "blocked" | "waiting" => "waiting",
            "working" | "running" | "active" => {
                if last_tool.is_some() {
                    "running_tool"
                } else {
                    "thinking"
                }
            }
            _ => "idle",
        };
        let detail = last_tool
            .as_deref()
            .map(|t| format!("Running {t}"))
            .or_else(|| {
                obj.get("lastSummary")
                    .and_then(Value::as_str)
                    .map(|s| crate::super_agent::sanitize_activity_text(s, 120))
                    .filter(|s| !s.is_empty() && !crate::super_agent::is_trivial_feed_text(s))
            })
            .or(tool_detail_override)
            .or_else(|| {
                if matches!(state_str, "working" | "running" | "active") {
                    Some("Working…".to_string())
                } else {
                    None
                }
            });
        obj.insert(
            "liveActivity".into(),
            json!({
                "phase": phase,
                "detail": detail,
                "tool": last_tool,
                "sinceMs": obj.get("lastSeenMs").and_then(Value::as_i64).unwrap_or(now_epoch_ms),
                "latestFeed": detail,
            }),
        );
    }
    drop(activity_store);

    // Surface desktop-bridged apps that have a live composer or feed even if no hook fired yet.
    for app in desk_apps {
        let already = active_sessions.iter().any(|s| {
            s.get("runtime")
                .and_then(Value::as_str)
                .is_some_and(|r| r.eq_ignore_ascii_case(&app.runtime))
        });
        if already {
            continue;
        }
        let label = crate::desktop_bridge::desktop_runtime_label(&app.runtime);
        let phase = app
            .activity_phase
            .clone()
            .unwrap_or_else(|| if app.is_generating { "generating" } else { "idle" }.to_string());
        let feed_json: Vec<Value> = desk_feeds
            .get(&app.runtime)
            .map(|items| {
                items
                    .iter()
                    .map(|f| {
                        json!({
                            "role": "assistant",
                            "title": label,
                            "text": f.text,
                            "timestampMs": f.timestamp_ms,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let latest_feed = feed_json
            .last()
            .and_then(|v| v.get("text"))
            .and_then(Value::as_str)
            .map(str::to_string);
        active_sessions.push(json!({
            "repoKey": format!("desktop::{}", app.runtime),
            "cwd": app.window_title.clone().unwrap_or_else(|| label.to_string()),
            "runtime": app.runtime,
            "label": label,
            "sessionId": format!("desktop-{}", app.runtime),
            "lastEvent": "DesktopBridge",
            "lastSeenMs": now_epoch_ms,
            "recentTools": [],
            "sessionState": if app.is_generating { "working" } else { "idle" },
            "lastSummary": app.activity_detail,
            "liveActivity": {
                "phase": phase,
                "detail": app.activity_detail,
                "tool": Value::Null,
                "sinceMs": now_epoch_ms,
                "latestFeed": latest_feed,
            },
            "recentFeed": feed_json,
        }));
    }
}

fn handle_super_agent_route(state: &Arc<HubState>, body: &Value) -> (u16, Value) {
    let prompt = body
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let confirm = body.get("confirm").and_then(Value::as_bool).unwrap_or(false);
    let target_override = body
        .get("targetSessionId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let now = now_ms();

    crate::handoff::sync_live_os_sessions_if_due(state);
    let mut sessions_json = list_active_sessions_json(state);
    enrich_sessions_with_live_activity(&mut sessions_json, now);

    let candidates: Vec<crate::super_agent::RouteSessionCandidate> = sessions_json
        .iter()
        .filter_map(|s| {
            let rt = s.get("runtime").and_then(Value::as_str)?.to_string();
            let label = s
                .get("label")
                .and_then(Value::as_str)
                .unwrap_or(&rt)
                .to_string();
            let repo_key = s
                .get("repoKey")
                .and_then(Value::as_str)
                .unwrap_or("workspace")
                .to_string();
            let cwd = s.get("cwd").and_then(Value::as_str).unwrap_or("");
            let repo_name = std::path::Path::new(cwd)
                .file_name()
                .and_then(|n| n.to_str())
                .filter(|n| !n.is_empty())
                .unwrap_or(&repo_key)
                .to_string();
            let sid = s.get("sessionId").and_then(Value::as_str).map(str::to_string);
            let id = sid
                .as_deref()
                .map(|id| format!("{repo_key}:{rt}:{id}"))
                .unwrap_or_else(|| format!("{repo_key}:{rt}"));
            let last_event = s.get("lastEvent").and_then(Value::as_str).unwrap_or("");
            let is_desktop = repo_key.starts_with("desktop::")
                || last_event == "DesktopBridge"
                || sid.as_deref().is_some_and(|x| x.starts_with("desktop-"));
            let state_str = s
                .get("sessionState")
                .and_then(Value::as_str)
                .unwrap_or("idle")
                .to_string();
            let live = s.get("liveActivity");
            Some(crate::super_agent::RouteSessionCandidate {
                id,
                runtime: rt,
                label,
                repo_key,
                repo_name,
                session_id: sid,
                state: state_str,
                is_desktop_bridge: is_desktop,
                activity_detail: live
                    .and_then(|v| v.get("detail"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                latest_feed: live
                    .and_then(|v| v.get("latestFeed"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
            })
        })
        .collect();

    let pending: Vec<crate::super_agent::RoutePermissionCandidate> = state
        .pending_permissions
        .lock()
        .map(|g| {
            g.values()
                .filter(|t| t.status == "pending")
                .map(|t| crate::super_agent::RoutePermissionCandidate {
                    id: t.local_id.clone(),
                    runtime: t.runtime.clone(),
                    session_id: t.session_id.clone(),
                    repo_key: t.repo_key.clone(),
                    summary: t.summary.clone(),
                })
                .collect()
        })
        .unwrap_or_default();

    let route = if let Some(target_id) = target_override {
        if let Some(target) = candidates.iter().find(|c| c.id == target_id).cloned() {
            let cleaned_prompt = crate::super_agent::extract_prompt(prompt);
            crate::super_agent::SuperAgentRouteResult::Steer {
                target,
                prompt: cleaned_prompt,
                confidence: crate::super_agent::RouteConfidence::High,
            }
        } else if confirm {
            return (
                409,
                json!({ "ok": false, "dispatched": false, "error": "Target session is no longer running." }),
            );
        } else {
            crate::super_agent::route_command(prompt, &candidates, &pending)
        }
    } else if confirm {
        return (
            400,
            json!({ "ok": false, "dispatched": false, "error": "Select a target session before sending." }),
        );
    } else {
        crate::super_agent::route_command(prompt, &candidates, &pending)
    };

    if confirm
        && let crate::super_agent::SuperAgentRouteResult::Steer {
            ref target,
            prompt: ref clean_prompt,
            ..
        } = route
    {
        if target.is_desktop_bridge {
            let cmd_id = format!("sa_{}", now_ms());
            let desk_res = crate::desktop_bridge::global_desktop_bridge()
                .lock()
                .map_err(|_| "desktop_bridge_unavailable")
                .and_then(|mut s| {
                    s.enqueue_steer(
                        "menubar-super-agent",
                        &cmd_id,
                        &target.runtime,
                        target.session_id.as_deref().unwrap_or(&target.id),
                        Some(&target.repo_name),
                        None,
                        clean_prompt,
                        now,
                    )
                });
            match desk_res {
                Ok(()) => {
                    return (
                        200,
                        json!({ "ok": true, "dispatched": true, "commandId": cmd_id, "route": route }),
                    );
                }
                Err(code) => {
                    return (
                        409,
                        json!({ "ok": false, "dispatched": false, "error": crate::desktop_bridge::desktop_error_message(Some(code)), "route": route }),
                    );
                }
            }
        }
        if let Some(steer_id) = enqueue_steer_note(
            state,
            Some(&target.runtime),
            target.session_id.as_deref(),
            Some(&target.repo_key),
            Some(&target.repo_name),
            clean_prompt,
            false,
        ) {
            let _ = state.drain_wal(5);
            return (
                200,
                json!({ "ok": true, "dispatched": true, "steerId": steer_id, "route": route }),
            );
        }
        if target.runtime == "t3-code" {
            return (
                409,
                json!({ "ok": false, "dispatched": false, "error": T3_UNAVAILABLE, "route": route }),
            );
        }
        return (
            400,
            json!({ "ok": false, "dispatched": false, "error": "Steering message was empty.", "route": route }),
        );
    }

    (200, crate::super_agent::route_result_json(&route))
}

pub(crate) const T3_UNAVAILABLE: &str = "T3 Code thread unavailable or busy. Refresh and try again.";

fn handle_session_steer(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(note) = body
        .get("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (400, json!({ "error": "Enter a steering message." }));
    };
    let runtime = body.get("runtime").and_then(Value::as_str);
    let session_id = body.get("sessionId").and_then(Value::as_str);
    let repo_key = body.get("repoKey").and_then(Value::as_str);
    let project = body.get("project").and_then(Value::as_str);
    let remember_rule = body
        .get("rememberRule")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    match enqueue_steer_note(state, runtime, session_id, repo_key, project, note, remember_rule) {
        Some(steer_id) => {
            let state_ref = state;
            let _ = state_ref.drain_wal(5);
            (
                200,
                json!({
                    "ok": true,
                    "steerId": steer_id,
                    "rememberRule": remember_rule,
                }),
            )
        }
        None if runtime.is_some_and(|rt| normalize_runtime_id(rt) == "t3-code") => {
            (409, json!({ "error": T3_UNAVAILABLE }))
        }
        None => (400, json!({ "error": "Steering message was empty." })),
    }
}

fn handle_session_voice_steer(state: &HubState, body: &Value) -> (u16, Value) {
    use base64::Engine;
    let Some(b64) = body.get("audioBase64").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
        return (400, json!({ "error": "missing_audio" }));
    };
    let ext = body
        .get("ext")
        .and_then(Value::as_str)
        .map(|s| s.trim().trim_start_matches('.').to_ascii_lowercase())
        .unwrap_or_else(|| "wav".to_string());
    if !matches!(ext.as_str(), "wav" | "webm" | "m4a" | "ogg" | "mp3" | "caf") {
        return (400, json!({ "error": "unsupported_audio_extension" }));
    }
    if b64.len() > (crate::voice::MAX_AUDIO_BYTES / 3 + 2) * 4 {
        return (413, json!({ "error": "audio_too_large" }));
    }
    let Ok(audio) = base64::engine::general_purpose::STANDARD.decode(b64) else {
        return (400, json!({ "error": "invalid_base64_audio" }));
    };
    if audio.is_empty() || audio.len() > crate::voice::MAX_AUDIO_BYTES {
        return (400, json!({ "error": "invalid_audio_size" }));
    }
    let Some(transcriber) = crate::voice::LocalBinaryTranscriber::detect() else {
        return (
            503,
            json!({
                "error": "local_whisper_unavailable",
                "message": "Install whisper-cli or mlx_whisper and set EDITH_WHISPER_MODEL or EDITH_MLX_WHISPER_MODEL for offline voice steering."
            }),
        );
    };
    let session_id = body
        .get("sessionId")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("local-session");
    let mut cmd_id = [0u8; 16];
    cmd_id[..8].copy_from_slice(&(now_ms() as u64).to_le_bytes());
    let (event, cmd) = match crate::voice::transcribe_and_build_steer(
        session_id,
        cmd_id,
        &audio,
        &ext,
        edith_proto::DeviceCaps::STEER,
        edith_proto::ControlTier::NativeRpc,
        &transcriber,
    ) {
        Ok(res) => res,
        Err(e) => return (422, json!({ "error": e.to_string() })),
    };
    let edith_proto::ControlCmd::Steer { text, .. } = cmd else {
        return (500, json!({ "error": "unexpected_voice_command" }));
    };
    let runtime = body.get("runtime").and_then(Value::as_str);
    let repo_key = body.get("repoKey").and_then(Value::as_str);
    let project = body.get("project").and_then(Value::as_str);
    let steer_id = enqueue_steer_note(state, runtime, Some(session_id), repo_key, project, &text, false);
    if steer_id.is_none() && runtime.is_some_and(|rt| normalize_runtime_id(rt) == "t3-code") {
        return (409, json!({ "error": T3_UNAVAILABLE }));
    }
    (
        200,
        json!({
            "ok": true,
            "steerId": steer_id,
            "transcript": event.transcript,
            "engine": event.engine,
            "durationMs": event.duration_ms,
            "localOnly": true,
        }),
    )
}

fn handle_session_dismiss(state: &HubState, body: &Value) -> (u16, Value) {
    let mode = body.get("mode").and_then(Value::as_str);
    let repo_key = body.get("repoKey").and_then(Value::as_str);
    let runtime = body.get("runtime").and_then(Value::as_str);
    let session_id = body.get("sessionId").and_then(Value::as_str);
    let dismissed = crate::handoff::dismiss_active_sessions(state, mode, repo_key, runtime, session_id);
    (200, json!({ "ok": true, "dismissed": dismissed }))
}

fn handle_set_remote_approvals_preference(state: &HubState, body: &Value) -> (u16, Value) {
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let val = if enabled { "true" } else { "false" };
    if let Err(e) = state.store.set_preference("remote_approvals_enabled", val) {
        return (500, json!({ "error": e }));
    }
    (200, json!({ "ok": true, "remoteApprovalsEnabled": enabled }))
}

fn handle_set_terminal_preference(state: &HubState, body: &Value) -> (u16, Value) {
    let raw = body
        .get("terminal")
        .and_then(Value::as_str)
        .unwrap_or("auto")
        .trim()
        .to_ascii_lowercase();
    if !matches!(raw.as_str(), "auto" | "ghostty" | "warp" | "iterm" | "terminal") {
        return (400, json!({ "error": "Unsupported terminal preference." }));
    }
    if let Err(e) = state.store.set_preference("preferred_terminal", &raw) {
        return (500, json!({ "error": e }));
    }
    (200, json!({ "ok": true, "preferredTerminal": raw }))
}

fn handle_set_autocapture_preference(state: &HubState, body: &Value) -> (u16, Value) {
    let enabled = body
        .get("enabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let val = if enabled { "true" } else { "false" };
    if let Err(e) = state.store.set_preference("auto_capture_commits", val) {
        return (500, json!({ "error": e }));
    }
    (200, json!({ "ok": true, "autoCaptureCommits": enabled }))
}

fn handle_wal_dismiss_failed(state: &HubState) -> (u16, Value) {
    match state.store.dismiss_failed_wal() {
        Ok(dismissed) => (200, json!({ "ok": true, "dismissed": dismissed })),
        Err(e) => (500, json!({ "error": e })),
    }
}

fn handle_auth_unlink(state: &HubState) -> (u16, Value) {
    if let Ok(Some(mut cred)) = state.credentials.load() {
        cred.companion_session = None;
        cred.updated_at_ms = now_ms() as u64;
        if cred.token.is_empty() && cred.harness_tokens.is_empty() {
            let _ = state.credentials.delete();
        } else {
            let _ = state.credentials.save(&cred);
        }
    }
    if let Ok(mut guard) = state.device_flow.lock() {
        *guard = None;
    }
    let _ = state.store.clear_cache();
    (200, json!({ "ok": true, "unlinked": true }))
}

fn remote_gateway_request(
    cred: &RootCredential,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<crate::cloud::HttpJsonResponse, String> {
    if let Some(tok) = cred.token_for_harness(None) {
        crate::cloud::bearer_request(&cred.host, tok, cred.workspace_id, method, path, body)
    } else if let Some(session) = cred.companion_session.as_deref().filter(|s| !s.is_empty()) {
        console_request(&cred.host, session, cred.workspace_id, method, path, body)
    } else {
        Err("not_linked".into())
    }
}

fn handle_remote_status(state: &HubState) -> (u16, Value) {
    let cred = state.credentials.load().ok().flatten();
    let has_credentials = cred
        .as_ref()
        .map(|c| c.token_for_harness(None).is_some() || c.companion_session.is_some())
        .unwrap_or(false);
    let relay_url = cred
        .as_ref()
        .map(|c| crate::live_relay::default_relay_url(&c.host))
        .unwrap_or_default();

    let (host_ed_hex, host_x_hex, trust_devices) =
        match crate::live_control::DeviceTrustStore::open_readonly(&state.data_dir) {
            Ok(Some(store)) => {
                let (ed, x) = store.host_public_keys();
                let list: Vec<(String, String, edith_proto::DeviceCaps, edith_proto::DisplayProfile)> = store
                    .devices()
                    .iter()
                    .filter(|d| !d.revoked)
                    .map(|d| {
                        (
                            hex::encode(d.device.device_id),
                            d.device.label.clone(),
                            d.device.caps,
                            d.device.display_profile,
                        )
                    })
                    .collect();
                (Some(hex::encode(ed)), Some(hex::encode(x)), list)
            }
            _ => (None, None, Vec::new()),
        };

    let connected_ids: HashSet<String> = state
        .connected_remote_routes
        .lock()
        .map(|g| g.clone())
        .unwrap_or_default();
    let stored_routes = crate::live_relay::load_remote_routes(&state.data_dir);
    let devices: Vec<Value> = trust_devices
        .into_iter()
        .map(|(id, label, caps, profile)| {
            let route = stored_routes.iter().find(|r| r.device_id == id);
            let display_profile = match profile {
                edith_proto::DisplayProfile::Epaper296x128 => "Epaper296x128",
                edith_proto::DisplayProfile::RichMobile => "RichMobile",
            };
            json!({
                "id": id,
                "label": label,
                "displayProfile": display_profile,
                "connected": connected_ids.contains(&id),
                "hasRoute": route.is_some(),
                "relayUrl": route.map(|r| r.relay_url.as_str()).unwrap_or(""),
                "capsMask": caps.bits(),
                "caps": crate::live_control::cap_names(caps),
            })
        })
        .collect();

    let offer_snapshot = state
        .pending_remote_offer
        .lock()
        .ok()
        .and_then(|g| g.clone());

    let mut active_offer_json = Value::Null;
    let mut pending_device_json = Value::Null;
    let mut poll_error = Value::Null;

    if let Some(offer) = offer_snapshot {
        let mut keep_offer = crate::live_control::DeviceTrustStore::open_readonly(&state.data_dir)
            .ok()
            .flatten()
            .is_some_and(|s| s.has_live_pending_offer(&offer.pairing_code));
        if keep_offer {
            if let Some(ref c) = cred {
                let path = format!("/api/remote/pairing/offer/{}", offer.offer_id);
                match remote_gateway_request(c, "GET", &path, None) {
                    Ok(resp) if resp.status == 200 => {
                        let status = resp
                            .body
                            .get("status")
                            .and_then(Value::as_str)
                            .unwrap_or("pending");
                        if status == "expired" {
                            keep_offer = false;
                        } else if status == "redeemed" {
                            if let Some(dev) = resp.body.get("device").filter(|v| v.is_object()) {
                                pending_device_json = dev.clone();
                            }
                        }
                    }
                    Ok(resp) if resp.status == 404 => {
                        keep_offer = false;
                    }
                    Ok(resp) => {
                        poll_error = json!(format!("Pairing check failed (HTTP {})", resp.status));
                    }
                    Err(err) => {
                        poll_error = json!(err);
                    }
                }
            }
        }
        if keep_offer {
            active_offer_json = json!({
                "offerId": offer.offer_id,
                "pairingCode": offer.pairing_code,
                "relayUrl": offer.relay_url,
                "hostId": offer.host_id,
                "expiresAt": offer.expires_at,
            });
        } else if let Ok(mut g) = state.pending_remote_offer.lock() {
            *g = None;
        }
    }

    (
        200,
        json!({
            "relayUrl": relay_url,
            "hasCredentials": has_credentials,
            "hostEd25519PubHex": host_ed_hex,
            "hostX25519PubHex": host_x_hex,
            "activeOffer": active_offer_json,
            "pendingDevice": pending_device_json,
            "devices": devices,
            "error": poll_error,
        }),
    )
}

fn handle_remote_pair(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(cred) = state.credentials.load().ok().flatten() else {
        return (401, json!({ "error": "Link this Mac to your Edith account first." }));
    };
    let explicit_relay = body
        .get("relayUrl")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let relay_url = explicit_relay
        .map(str::to_string)
        .unwrap_or_else(|| crate::live_relay::default_relay_url(&cred.host));
    if relay_url.is_empty() {
        return (
            400,
            json!({ "error": "No relay URL configured. Set ENGRAMD_RELAY_URL or specify relayUrl." }),
        );
    }
    let host_id = computer_name();
    let mut store = match crate::live_control::DeviceTrustStore::open(&state.data_dir) {
        Ok(s) => s,
        Err(e) => return (500, json!({ "error": format!("Trust store unavailable: {e}") })),
    };
    let invitation = match store.create_pairing_offer(&friendly_computer_name(), Some(relay_url.clone()), None, 300_000) {
        Ok(i) => i,
        Err(e) => return (500, json!({ "error": format!("Could not create pairing offer: {e}") })),
    };
    let pairing_code = invitation.offer.pairing_code.clone();
    let host_ed_hex = hex::encode(invitation.offer.host_ed25519_pub);
    let host_x_hex = hex::encode(invitation.offer.host_x25519_pub);
    use sha2::{Digest, Sha256};
    let code_hash_hex = hex::encode(Sha256::digest(pairing_code.as_bytes()));
    let routing_id = crate::live_relay::derive_pairing_routing_id(&pairing_code);

    let payload = json!({
        "hostId": host_id,
        "hostEd25519PubHex": host_ed_hex,
        "hostX25519PubHex": host_x_hex,
        "relayUrl": relay_url,
        "pairingCodeHash": code_hash_hex,
    });
    let resp = match remote_gateway_request(&cred, "POST", "/api/remote/pairing/offer", Some(&payload)) {
        Ok(r) => r,
        Err(e) => return (502, json!({ "error": e })),
    };
    if resp.status >= 300 {
        let msg = resp
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Gateway rejected pairing offer");
        return (resp.status, json!({ "error": msg }));
    }
    let Some(offer_id) = resp.body.get("id").and_then(Value::as_str).map(str::to_string) else {
        return (502, json!({ "error": "Gateway response missing offer id" }));
    };
    let expires_at = resp
        .body
        .get("expiresAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();

    if let Ok(mut guard) = state.pending_remote_offer.lock() {
        *guard = Some(crate::hub::PendingRemoteOffer {
            offer_id: offer_id.clone(),
            pairing_code: pairing_code.clone(),
            routing_id,
            relay_url: relay_url.clone(),
            host_id: host_id.clone(),
            expires_at: expires_at.clone(),
        });
    }

    (
        201,
        json!({
            "ok": true,
            "offerId": offer_id,
            "pairingCode": pairing_code,
            "relayUrl": relay_url,
            "hostId": host_id,
            "expiresAt": expires_at,
        }),
    )
}

/// Publish an already-created local pairing invitation to the linked Edith gateway
/// so iOS/Web can redeem it over the relay. Returns `Ok(None)` when unlinked.
pub(crate) fn publish_gateway_pairing_offer_cli(
    data_dir: &std::path::Path,
    invitation: &crate::live_control::PairingInvitation,
    label: &str,
    explicit_relay: Option<&str>,
) -> Result<Option<Value>, String> {
    let creds = crate::keychain::CredentialStore::new(data_dir.to_path_buf());
    let Some(cred) = creds.load().map_err(|e| e.to_string())? else {
        return Ok(None);
    };
    let relay_url = explicit_relay
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| invitation.relay_url.clone())
        .unwrap_or_else(|| crate::live_relay::default_relay_url(&cred.host));
    if relay_url.is_empty() {
        return Ok(None);
    }
    let pairing_code = invitation.offer.pairing_code.clone();
    let host_ed_hex = hex::encode(invitation.offer.host_ed25519_pub);
    let host_x_hex = hex::encode(invitation.offer.host_x25519_pub);
    use sha2::{Digest, Sha256};
    let code_hash_hex = hex::encode(Sha256::digest(pairing_code.as_bytes()));
    let payload = json!({
        "hostId": label,
        "hostEd25519PubHex": host_ed_hex,
        "hostX25519PubHex": host_x_hex,
        "relayUrl": relay_url,
        "pairingCodeHash": code_hash_hex,
    });
    let resp = remote_gateway_request(&cred, "POST", "/api/remote/pairing/offer", Some(&payload))?;
    if resp.status >= 300 {
        let msg = resp
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Gateway rejected pairing offer");
        return Err(format!("Gateway pairing offer failed (HTTP {}): {msg}", resp.status));
    }
    let offer_id = resp
        .body
        .get("id")
        .and_then(Value::as_str)
        .ok_or_else(|| "Gateway response missing offer id".to_string())?;
    let expires_at = resp
        .body
        .get("expiresAt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    Ok(Some(json!({
        "offerId": offer_id,
        "relayUrl": relay_url,
        "hostId": label,
        "expiresAt": expires_at,
    })))
}

fn handle_remote_confirm(state: &HubState, body: &Value) -> (u16, Value) {
    // Optional grant chosen on the Mac; absent keeps the safe default (7).
    let requested_caps = match body.get("capsMask") {
        None | Some(Value::Null) => None,
        Some(mask) => match crate::live_control::caps_from_mask(mask) {
            Ok(caps) => {
                if let Err(e) = crate::live_control::validate_grant(
                    caps,
                    edith_proto::DisplayProfile::RichMobile,
                ) {
                    return (400, json!({ "error": e.code() }));
                }
                Some(caps)
            }
            Err(e) => return (400, json!({ "error": e.code() })),
        },
    };
    let Some(cred) = state.credentials.load().ok().flatten() else {
        return (401, json!({ "error": "Link this Mac to your Edith account first." }));
    };
    let Some(offer) = state
        .pending_remote_offer
        .lock()
        .ok()
        .and_then(|g| g.clone())
    else {
        return (400, json!({ "error": "No active pairing offer to confirm." }));
    };
    let path = format!("/api/remote/pairing/offer/{}", offer.offer_id);
    let resp = match remote_gateway_request(&cred, "GET", &path, None) {
        Ok(r) => r,
        Err(e) => return (502, json!({ "error": e })),
    };
    if resp.status >= 300 {
        let msg = resp
            .body
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("Could not verify pairing offer");
        return (resp.status, json!({ "error": msg }));
    }
    let status = resp.body.get("status").and_then(Value::as_str).unwrap_or("");
    if status != "redeemed" {
        return (
            409,
            json!({ "error": "Waiting for your phone or browser to enter the pairing code first." }),
        );
    }
    let Some(dev) = resp.body.get("device").and_then(Value::as_object) else {
        return (502, json!({ "error": "Redeemed pairing offer is missing device details." }));
    };
    let Some(device_id_hex) = dev.get("id").and_then(Value::as_str) else {
        return (502, json!({ "error": "Missing device id" }));
    };
    let Ok(device_id_bytes) = hex::decode(device_id_hex) else {
        return (502, json!({ "error": "Invalid device id hex" }));
    };
    let Ok(device_id) = <[u8; 16]>::try_from(device_id_bytes.as_slice()) else {
        return (502, json!({ "error": "Invalid device id length" }));
    };
    let label = dev
        .get("label")
        .and_then(Value::as_str)
        .unwrap_or("Remote device")
        .to_string();
    let display_profile = match dev.get("displayProfile").and_then(Value::as_str) {
        Some("Epaper296x128") => edith_proto::DisplayProfile::Epaper296x128,
        _ => edith_proto::DisplayProfile::RichMobile,
    };
    let sig_alg = match dev.get("sigAlg").and_then(Value::as_str) {
        Some("EcdsaP256") => edith_proto::SignatureAlgorithm::EcdsaP256,
        _ => edith_proto::SignatureAlgorithm::Ed25519,
    };
    let Some(verify_key_hex) = dev.get("verifyKeyHex").and_then(Value::as_str) else {
        return (502, json!({ "error": "Missing verifyKeyHex" }));
    };
    let Ok(verify_key_bytes) = hex::decode(verify_key_hex) else {
        return (502, json!({ "error": "Invalid verifyKeyHex" }));
    };
    let Some(x25519_hex) = dev.get("x25519PubHex").and_then(Value::as_str) else {
        return (502, json!({ "error": "Missing x25519PubHex" }));
    };
    let Ok(x25519_vec) = hex::decode(x25519_hex) else {
        return (502, json!({ "error": "Invalid x25519PubHex" }));
    };
    let Ok(x25519_pub) = <[u8; 32]>::try_from(x25519_vec.as_slice()) else {
        return (502, json!({ "error": "Invalid x25519PubHex length" }));
    };

    let caps = requested_caps.unwrap_or(crate::live_control::DEFAULT_REMOTE_CAPS);
    if let Err(e) = crate::live_control::validate_grant(caps, display_profile) {
        return (400, json!({ "error": e.code() }));
    }
    let enrollment = crate::live_control::DeviceEnrollment {
        device_id,
        label: label.clone(),
        display_profile,
        sig_alg,
        verify_key_bytes,
        x25519_pub,
        caps,
    };
    let mut store = match crate::live_control::DeviceTrustStore::open(&state.data_dir) {
        Ok(s) => s,
        Err(e) => return (500, json!({ "error": format!("Trust store unavailable: {e}") })),
    };
    if let Err(e) = store.enroll_device(&offer.pairing_code, enrollment, true) {
        if !store.has_live_pending_offer(&offer.pairing_code) {
            if let Ok(mut guard) = state.pending_remote_offer.lock() {
                *guard = None;
            }
            return (
                409,
                json!({ "error": "That pairing code expired. Click Pair Phone to generate a fresh QR code." }),
            );
        }
        return (409, json!({ "error": format!("Enrollment failed: {e}") }));
    }
    let route = crate::live_relay::RemoteRouteEntry {
        device_id: device_id_hex.to_string(),
        relay_url: offer.relay_url,
        routing_id_hex: hex::encode(offer.routing_id),
        host_id: offer.host_id,
        label: label.clone(),
    };
    if let Err(e) = crate::live_relay::upsert_remote_route(&state.data_dir, route) {
        return (500, json!({ "error": format!("Failed to save relay route: {e}") }));
    }
    let approve_path = format!("/api/remote/pairing/offer/{}/approve", offer.offer_id);
    let mut gateway_approved = false;
    for attempt in 0..2 {
        match remote_gateway_request(&cred, "POST", &approve_path, Some(&json!({}))) {
            Ok(r) if r.status < 300 => {
                gateway_approved = true;
                break;
            }
            Ok(r) => {
                if attempt == 1 || r.status < 500 {
                    eprintln!("[engramd] pairing offer approve returned HTTP {}", r.status);
                    break;
                }
            }
            Err(e) => {
                if attempt == 1 {
                    eprintln!("[engramd] pairing offer approve failed: {e}");
                }
            }
        }
    }
    if let Ok(mut guard) = state.pending_remote_offer.lock() {
        *guard = None;
    }
    let mirrored = mirror_device_caps(&cred, device_id_hex, caps);

    (
        200,
        json!({
            "ok": true,
            "deviceId": device_id_hex,
            "label": label,
            "gatewayApproved": gateway_approved,
            "capsMask": caps.bits(),
            "caps": crate::live_control::cap_names(caps),
            "mirrored": mirrored,
        }),
    )
}

/// Best-effort display mirror to the gateway. Never read back for authority,
/// and a failure never rolls back the local grant.
fn mirror_device_caps(cred: &RootCredential, device_id_hex: &str, caps: edith_proto::DeviceCaps) -> bool {
    let path = format!("/api/remote/devices/{device_id_hex}");
    matches!(
        remote_gateway_request(cred, "PATCH", &path, Some(&json!({ "capsMask": caps.bits() }))),
        Ok(resp) if resp.status < 300
    )
}

/// `POST /admin/remote/caps {deviceId, capsMask}`: the only way to change a
/// paired device's grant. Local admin API only (hub token, no Origin).
fn handle_remote_caps(state: &HubState, body_len: usize, body: &Value) -> (u16, Value) {
    if body_len > 1024 {
        return (400, json!({ "error": "invalid_caps_mask" }));
    }
    let device_id_hex = body.get("deviceId").and_then(Value::as_str).unwrap_or("");
    if device_id_hex.len() != 32
        || !device_id_hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        return (400, json!({ "error": "invalid_device_id" }));
    }
    let mut device_id = [0u8; 16];
    if hex::decode_to_slice(device_id_hex, &mut device_id).is_err() {
        return (400, json!({ "error": "invalid_device_id" }));
    }
    let caps = match body
        .get("capsMask")
        .ok_or(crate::live_control::GrantError::InvalidCapsMask)
        .and_then(crate::live_control::caps_from_mask)
    {
        Ok(caps) => caps,
        Err(e) => return (400, json!({ "error": e.code() })),
    };
    let mut store = match crate::live_control::DeviceTrustStore::open_readonly(&state.data_dir) {
        Ok(Some(store)) => store,
        Ok(None) => return (404, json!({ "error": "unknown_device" })),
        Err(_) => return (500, json!({ "error": "trust_store_unavailable" })),
    };
    let previous = match store.set_device_caps(device_id, caps) {
        Ok(previous) => previous,
        Err(err) => {
            if let Some(grant) = err.downcast_ref::<crate::live_control::GrantError>() {
                return (400, json!({ "error": grant.code() }));
            }
            if err.to_string() == "unknown device" {
                return (404, json!({ "error": "unknown_device" }));
            }
            return (500, json!({ "error": "trust_store_unavailable" }));
        }
    };
    let mirrored = state
        .credentials
        .load()
        .ok()
        .flatten()
        .is_some_and(|cred| mirror_device_caps(&cred, device_id_hex, caps));
    (
        200,
        json!({
            "ok": true,
            "deviceId": device_id_hex,
            "capsMask": caps.bits(),
            "previousCapsMask": previous.bits(),
            "caps": crate::live_control::cap_names(caps),
            "mirrored": mirrored,
        }),
    )
}

fn handle_remote_cancel(state: &HubState) -> (u16, Value) {
    if let Ok(mut guard) = state.pending_remote_offer.lock() {
        *guard = None;
    }
    (200, json!({ "ok": true }))
}

fn handle_remote_revoke(state: &HubState, body: &Value) -> (u16, Value) {
    let Some(device_id_hex) = body
        .get("deviceId")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return (400, json!({ "error": "missing_device_id" }));
    };
    let Ok(bytes) = hex::decode(device_id_hex) else {
        return (400, json!({ "error": "invalid_device_id" }));
    };
    let Ok(device_id) = <[u8; 16]>::try_from(bytes.as_slice()) else {
        return (400, json!({ "error": "invalid_device_id" }));
    };
    if let Ok(Some(mut store)) = crate::live_control::DeviceTrustStore::open_readonly(&state.data_dir)
    {
        let _ = store.revoke_device(device_id);
    }
    let _ = crate::live_relay::remove_remote_route(&state.data_dir, device_id_hex);
    if let Ok(mut guard) = state.connected_remote_routes.lock() {
        guard.remove(device_id_hex);
    }
    let mut cloud_revoked = false;
    if let Some(cred) = state.credentials.load().ok().flatten() {
        if let Some(session) = cred.companion_session.as_deref().filter(|s| !s.is_empty()) {
            let path = format!("/api/remote/devices/{device_id_hex}");
            if let Ok(resp) =
                console_request(&cred.host, session, cred.workspace_id, "DELETE", &path, None)
            {
                cloud_revoked = resp.status < 300;
            }
        }
    }
    (
        200,
        json!({
            "ok": true,
            "deviceId": device_id_hex,
            "cloudRevoked": cloud_revoked,
        }),
    )
}

#[cfg(test)]
mod computer_name_tests {
    use super::*;

    #[test]
    fn friendly_computer_name_strips_only_local_dns_suffixes() {
        for raw in ["Mac.lan", " Mac.LOCAL\n", "Mac.LaN.", "Mac.local.lan"] {
            assert_eq!(sanitize_computer_name(raw), "Mac");
        }
        assert_eq!(
            sanitize_computer_name("Mac.local.example"),
            "Mac.local.example"
        );
        assert_eq!(sanitize_computer_name("Mac.lan · aarch64"), "Mac");
        assert_eq!(
            sanitize_computer_name("José’s MacBook Pro"),
            "José’s MacBook Pro"
        );
        assert_eq!(sanitize_computer_name(".lan"), "");
        assert_eq!(sanitize_computer_name(&"é".repeat(90)).chars().count(), 80);
    }

    #[test]
    fn friendly_computer_name_does_not_rename_paired_hosts() {
        assert_eq!(sanitize_host_id("Mac.lan"), "Mac.lan");
        assert_eq!(sanitize_host_id("Mac.local"), "Mac");
        assert_eq!(sanitize_host_id("Mac.LoCaL"), "Mac.LoCaL");
        assert_eq!(sanitize_computer_name("Mac.LoCaL"), "Mac");
    }
}

#[cfg(test)]
mod voice_admin_tests {
    use super::*;

    #[test]
    fn voice_steer_validates_audio_and_extension_before_transcribing() {
        let dir = std::env::temp_dir().join(format!("engram-voice-admin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let state = HubState {
            data_dir: dir.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.clone()),
            store: crate::store::EncryptedLocalStore::open(&dir.join("cache.sqlite"), [3u8; 32]).unwrap(),
            socket_path: dir.join("engramd.sock"),
            http_port: None,
            local_secret: "s".into(),
            shutdown: std::sync::atomic::AtomicBool::new(false),
            device_flow: std::sync::Mutex::new(None),
            last_catalog_refresh_ms: std::sync::atomic::AtomicI64::new(0),
            active_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_drains: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_permissions: std::sync::Mutex::new(std::collections::HashMap::new()),
            attention_reconciler: std::sync::Mutex::new(Default::default()),
            pending_steers: std::sync::Mutex::new(Vec::new()),
            cloud_overview: std::sync::Mutex::new(Default::default()),
            pending_remote_offer: std::sync::Mutex::new(None),
            connected_remote_routes: std::sync::Mutex::new(std::collections::HashSet::new()),
        };
        assert_eq!(handle_session_voice_steer(&state, &json!({})).0, 400);
        assert_eq!(
            handle_session_voice_steer(&state, &json!({ "audioBase64": "AAAA", "ext": "exe" })).0,
            400
        );
        assert_eq!(
            handle_session_voice_steer(&state, &json!({ "audioBase64": "!!!", "ext": "wav" })).0,
            400
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn admin_remote_caps_status_and_confirm_validation() {
        use edith_proto::{DeviceCaps, DisplayProfile, SignatureAlgorithm};
        use std::os::unix::fs::DirBuilderExt;

        let dir = std::env::temp_dir().join(format!(
            "engram-caps-admin-{}",
            hex::encode(rand::random::<[u8; 8]>())
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .unwrap();
        let state = Arc::new(HubState {
            data_dir: dir.clone(),
            credentials: crate::keychain::CredentialStore::new_isolated_for_test(dir.clone()),
            store: crate::store::EncryptedLocalStore::open(
                &dir.join("cache.sqlite"),
                [4u8; 32],
            )
            .unwrap(),
            socket_path: dir.join("engramd.sock"),
            http_port: None,
            local_secret: "s".into(),
            shutdown: std::sync::atomic::AtomicBool::new(false),
            device_flow: std::sync::Mutex::new(None),
            last_catalog_refresh_ms: std::sync::atomic::AtomicI64::new(0),
            active_sessions: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_drains: std::sync::Mutex::new(std::collections::HashMap::new()),
            pending_permissions: std::sync::Mutex::new(std::collections::HashMap::new()),
            attention_reconciler: std::sync::Mutex::new(Default::default()),
            pending_steers: std::sync::Mutex::new(Vec::new()),
            cloud_overview: std::sync::Mutex::new(Default::default()),
            pending_remote_offer: std::sync::Mutex::new(None),
            connected_remote_routes: std::sync::Mutex::new(std::collections::HashSet::new()),
        });

        let post = |path: &str, body: Value| {
            let bytes = serde_json::to_vec(&body).unwrap();
            handle_admin_request(&state, "POST", path, &bytes)
        };

        // No trust store yet -> 404 unknown_device (must not create store).
        let phone_id = [0xaa; 16];
        let phone_hex = hex::encode(phone_id);
        assert_eq!(
            post(
                "/admin/remote/caps",
                json!({ "deviceId": phone_hex, "capsMask": 15 })
            ),
            (404, json!({ "error": "unknown_device" }))
        );
        assert!(!dir.join("remote-devices.json").exists());

        // Confirm rejects invalid/ADMIN capsMask before touching gateway.
        assert_eq!(
            post("/admin/remote/confirm", json!({ "capsMask": 32 })),
            (400, json!({ "error": "unsupported_caps" }))
        );
        assert_eq!(
            post("/admin/remote/confirm", json!({ "capsMask": "7" })),
            (400, json!({ "error": "invalid_caps_mask" }))
        );

        // Enroll a RichMobile phone and an Epaper handheld.
        let mut trust = crate::live_control::DeviceTrustStore::open(&dir).unwrap();
        let enroll = |trust: &mut crate::live_control::DeviceTrustStore,
                      id: [u8; 16],
                      label: &str,
                      profile: DisplayProfile,
                      seed: u8| {
            let secret = edith_proto::generate_static_secret(&mut rand::rngs::OsRng).unwrap();
            let vk = ed25519_dalek::SigningKey::from_bytes(&[seed; 32])
                .verifying_key()
                .to_bytes()
                .to_vec();
            let code = trust
                .create_pairing_offer("mac", None, None, 300_000)
                .unwrap()
                .offer
                .pairing_code;
            trust
                .enroll_device(
                    &code,
                    crate::live_control::DeviceEnrollment {
                        device_id: id,
                        label: label.into(),
                        display_profile: profile,
                        sig_alg: SignatureAlgorithm::Ed25519,
                        verify_key_bytes: vk,
                        x25519_pub: edith_proto::PublicKey::from(&secret).to_bytes(),
                        caps: crate::live_control::DEFAULT_REMOTE_CAPS,
                    },
                    true,
                )
                .unwrap();
        };
        let epaper_id = [0xbb; 16];
        let epaper_hex = hex::encode(epaper_id);
        enroll(&mut trust, phone_id, "iPhone", DisplayProfile::RichMobile, 21);
        enroll(
            &mut trust,
            epaper_id,
            "Epaper",
            DisplayProfile::Epaper296x128,
            22,
        );

        // Validation errors on POST /admin/remote/caps.
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": "BAD", "capsMask": 7 })),
            (400, json!({ "error": "invalid_device_id" }))
        );
        assert_eq!(
            post(
                "/admin/remote/caps",
                json!({ "deviceId": phone_hex.to_uppercase(), "capsMask": 7 })
            ),
            (400, json!({ "error": "invalid_device_id" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": -1 })),
            (400, json!({ "error": "invalid_caps_mask" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 70000 })),
            (400, json!({ "error": "invalid_caps_mask" }))
        );
        // ADMIN bit (32) and unknown bit (64) rejected.
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 32 })),
            (400, json!({ "error": "unsupported_caps" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 63 })),
            (400, json!({ "error": "unsupported_caps" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 65 })),
            (400, json!({ "error": "unsupported_caps" }))
        );
        // VIEW required.
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 0 })),
            (400, json!({ "error": "view_required" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": phone_hex, "capsMask": 2 })),
            (400, json!({ "error": "view_required" }))
        );
        // E-paper cannot receive PTY_WRITE (8) or SPAWN (16).
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": epaper_hex, "capsMask": 15 })),
            (400, json!({ "error": "profile_disallows_caps" }))
        );
        assert_eq!(
            post("/admin/remote/caps", json!({ "deviceId": epaper_hex, "capsMask": 23 })),
            (400, json!({ "error": "profile_disallows_caps" }))
        );
        // Oversized body (> 1 KiB) rejected.
        let huge = format!(
            "{{\"deviceId\":\"{phone_hex}\",\"capsMask\":7,\"pad\":\"{}\"}}",
            "x".repeat(1024)
        );
        assert_eq!(
            handle_admin_request(&state, "POST", "/admin/remote/caps", huge.as_bytes()).0,
            400
        );

        // Valid grant update 7 -> 31 persists locally even without gateway credentials.
        let (code, body) = post(
            "/admin/remote/caps",
            json!({ "deviceId": phone_hex, "capsMask": 31 }),
        );
        assert_eq!(code, 200);
        assert_eq!(body["ok"], true);
        assert_eq!(body["deviceId"], phone_hex);
        assert_eq!(body["capsMask"], 31);
        assert_eq!(body["previousCapsMask"], 7);
        assert_eq!(
            body["caps"],
            json!(["VIEW", "DECIDE", "STEER", "PTY_WRITE", "SPAWN"])
        );
        assert_eq!(body["mirrored"], false);

        // GET /admin/remote/status reports capsMask, caps[], and displayProfile.
        let (status_code, status_body) =
            handle_admin_request(&state, "GET", "/admin/remote/status", &[]);
        assert_eq!(status_code, 200);
        let devs = status_body["devices"].as_array().unwrap();
        let phone = devs.iter().find(|d| d["id"] == phone_hex).unwrap();
        assert_eq!(phone["capsMask"], 31);
        assert_eq!(
            phone["caps"],
            json!(["VIEW", "DECIDE", "STEER", "PTY_WRITE", "SPAWN"])
        );
        assert_eq!(phone["displayProfile"], "RichMobile");
        let epaper = devs.iter().find(|d| d["id"] == epaper_hex).unwrap();
        assert_eq!(epaper["capsMask"], 7);
        assert_eq!(epaper["caps"], json!(["VIEW", "DECIDE", "STEER"]));
        assert_eq!(epaper["displayProfile"], "Epaper296x128");

        // Revoked device returns 404 unknown_device.
        assert!(trust.revoke_device(phone_id).unwrap());
        assert_eq!(
            post(
                "/admin/remote/caps",
                json!({ "deviceId": phone_hex, "capsMask": 7 })
            ),
            (404, json!({ "error": "unknown_device" }))
        );
        assert_eq!(DeviceCaps::from_bits(31), Some(crate::live_control::REMOTE_GRANTABLE));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn overview_local_agent_group_preserves_category_and_launch_mode() {
        for (harness, category, group, mode) in [
            ("claude", "desktop", "personal", "clipboard_only"),
            ("openclaw", "cli", "personal", "terminal_cli"),
            ("claude-code", "cli", "coding", "terminal_cli"),
            ("t3-code", "ide", "coding", "ide_workspace"),
        ] {
            let agent = DiscoveredLocalAgent {
                harness: harness.into(),
                label: harness.into(),
                category: category.into(),
                icon_symbol: "terminal".into(),
                installed: true,
                connected: false,
                connection_mode: "none".into(),
                config_path: String::new(),
                detected_via: None,
            };
            let launch = crate::catalog::default_launch_for_harness(harness);
            let row = build_local_entry_json(&agent, Some(&launch), None, &HashMap::new());
            assert_eq!(row["group"], group);
            assert_eq!(row["category"], category);
            assert_eq!(row["launchMode"], mode);
        }
    }

    #[test]
    fn multi_token_local_harnesses_dedupe_and_oauth_display_names_enrich() {
        let local_agent = |harness: &str, label: &str| DiscoveredLocalAgent {
            harness: harness.into(),
            label: label.into(),
            category: "ide".into(),
            icon_symbol: "terminal".into(),
            installed: true,
            connected: true,
            connection_mode: "managed".into(),
            config_path: String::new(),
            detected_via: None,
        };
        let discovered = vec![
            local_agent("cursor", "Cursor"),
            local_agent("codex", "Codex"),
            local_agent("claude-code", "Claude Code"),
        ];
        let remote_connections = vec![
            json!({ "id": "token:1", "kind": "token", "status": "authorized", "harness": "cursor", "name": "Cursor on MacBook", "displayName": "Cursor" }),
            json!({ "id": "token:2", "kind": "token", "status": "authorized", "harness": "cursor", "name": "Cursor extra token", "displayName": "Cursor" }),
            json!({ "id": "token:3", "kind": "token", "status": "authorized", "harness": "codex", "name": "Codex CLI 1", "displayName": "Codex" }),
            json!({ "id": "token:4", "kind": "token", "status": "authorized", "harness": "codex", "name": "Codex CLI 2", "displayName": "Codex" }),
            json!({ "id": "token:5", "kind": "token", "status": "authorized", "harness": "claude", "name": "Claude Code primary", "displayName": "Claude Code" }),
            json!({ "id": "token:6", "kind": "token", "status": "authorized", "harness": "claude-code", "name": "Claude Code laptop", "displayName": "Claude Code" }),
            json!({ "id": "token:7", "kind": "token", "status": "authorized", "harness": "", "name": "Cursor on Work Mac", "displayName": "Work Mac" }),
            json!({
                "id": "oauth:123456abcdef9999",
                "kind": "oauth",
                "status": "authorized",
                "harness": null,
                "name": "ChatGPT Desktop",
                "displayName": "OAuth connection",
                "lastContactAt": "2026-12-25T05:00:00.000Z"
            }),
            json!({
                "id": "oauth:fedcba654321",
                "kind": "oauth",
                "status": "authorized",
                "harness": null,
                "name": "OAuth connection",
                "displayName": "OAuth connection"
            }),
        ];

        let (primaries, matched_ids) =
            partition_remote_connections(&discovered, &remote_connections, "MacBook");
        assert_eq!(primaries[0].and_then(|c| c.get("id")).and_then(Value::as_str), Some("token:1"));
        assert_eq!(primaries[1].and_then(|c| c.get("id")).and_then(Value::as_str), Some("token:3"));
        assert_eq!(primaries[2].and_then(|c| c.get("id")).and_then(Value::as_str), Some("token:5"));
        for tid in ["token:1", "token:2", "token:3", "token:4", "token:5", "token:6"] {
            assert!(matched_ids.contains(tid), "expected {tid} to be marked matched");
        }
        // Other Mac's token must NOT be suppressed by this Mac's local Cursor agent.
        assert!(!matched_ids.contains("token:7"));

        let cloud = build_cloud_connections_json(&remote_connections, &matched_ids, &HashMap::new());
        assert_eq!(cloud.len(), 3);
        assert_eq!(cloud[0]["id"], "token:7");
        assert_eq!(cloud[1]["id"], "oauth:123456abcdef9999");
        assert_eq!(cloud[1]["displayName"], "ChatGPT Desktop");
        assert_eq!(cloud[1]["lastContactAt"], "2026-12-25T05:00:00.000Z");
        assert_eq!(cloud[2]["id"], "oauth:fedcba654321");
        assert_eq!(cloud[2]["displayName"], "OAuth · fedcba");
        assert_eq!(cloud[2]["lastContactAt"], Value::Null);
    }
}

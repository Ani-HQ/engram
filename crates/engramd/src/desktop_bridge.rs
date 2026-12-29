//! Opt-in macOS Accessibility Desktop Bridge: lets `/Applications/Edith.app`
//! register running desktop agent apps (`Antigravity`, `Cursor`, `Claude Desktop`,
//! `ChatGPT`/`Codex`), report real-time Accessibility permission and lock-screen
//! status over the local-auth admin socket, drain authorized `Steer` commands,
//! and acknowledge delivery results.
//!
//! Security & truthfulness invariants:
//! - Only allowlisted desktop runtimes and exact bundle IDs are accepted.
//! - Steering is refused whenever the heartbeat is stale, the user toggle is
//!   disabled, Accessibility permission is missing, or the Mac screen is locked.
//! - Audit entries (`remote-audit.jsonl`) are metadata-only (`O_NOFOLLOW`, `0600`)
//!   and never contain prompt text or secrets.

use crate::remote_control::{self, redact_secrets};
use crate::store::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::{LazyLock, Mutex};

pub const HEARTBEAT_TTL_MS: i64 = 15_000;
pub const COMMAND_TTL_MS: i64 = 30_000;
pub const MAX_COMMANDS: usize = 32;
pub const MAX_SEEN_IDS: usize = 256;
pub const MAX_TEXT_BYTES: usize = 2_000;
pub const MAX_WINDOW_TITLE_BYTES: usize = 160;
pub const MAX_REPO_HINT_BYTES: usize = 256;
pub const MAX_SESSION_ID_BYTES: usize = 160;
pub const MAX_APPS: usize = 16;
pub const MAX_FEED_LINES: usize = 5;
pub const MAX_FEED_LINE_BYTES: usize = 240;
pub const MAX_ACTIVITY_DETAIL_BYTES: usize = 160;
pub const MAX_FEED_RING_PER_RUNTIME: usize = 24;
pub const MAX_ACTIVE_FOCUS_IDLE_SECS: u64 = 60;
const AUDIT_ROTATE_BYTES: u64 = 1024 * 1024;

const KNOWN_TERMINAL_BUNDLE_IDS: &[&str] = &[
    "dev.warp.Warp-Stable",
    "dev.warp.Warp-Preview",
    "com.googlecode.iterm2",
    "com.apple.Terminal",
    "com.mitchellh.ghostty",
    "net.kovidgoyal.kitty",
    "io.alacritty",
    "com.github.wez.wezterm",
    "co.zeit.hyper",
];

pub const ALLOWED_ACTIVITY_PHASES: &[&str] = &[
    "generating",
    "thinking",
    "running_tool",
    "responding",
    "waiting",
    "idle",
];

fn normalize_activity_phase(raw: Option<&str>, is_generating: bool) -> String {
    if let Some(phase) = raw.map(str::trim).map(|s| s.to_ascii_lowercase())
        && ALLOWED_ACTIVITY_PHASES.contains(&phase.as_str())
    {
        return phase;
    }
    if is_generating {
        "generating".to_string()
    } else {
        "idle".to_string()
    }
}

pub const SCREEN_LOCKED_REASON: &str = "Mac is locked — unlock to control desktop apps.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopRuntimeSpec {
    pub runtime: &'static str,
    pub label: &'static str,
    pub bundle_ids: &'static [&'static str],
}

pub const ALLOWED_DESKTOP_APPS: &[DesktopRuntimeSpec] = &[
    DesktopRuntimeSpec {
        runtime: "antigravity",
        label: "Antigravity",
        bundle_ids: &["com.google.antigravity"],
    },
    DesktopRuntimeSpec {
        runtime: "cursor",
        label: "Cursor",
        bundle_ids: &["com.todesktop.230313mzl4w4u92"],
    },
    DesktopRuntimeSpec {
        runtime: "claude-desktop",
        label: "Claude Desktop",
        bundle_ids: &["com.anthropic.claudefordesktop"],
    },
    DesktopRuntimeSpec {
        runtime: "chatgpt",
        label: "ChatGPT",
        bundle_ids: &["com.openai.codex", "com.openai.chat"],
    },
];

pub fn desktop_runtime_spec(runtime: &str) -> Option<&'static DesktopRuntimeSpec> {
    ALLOWED_DESKTOP_APPS.iter().find(|spec| spec.runtime == runtime)
}

pub fn is_allowed_desktop_runtime(runtime: &str) -> bool {
    desktop_runtime_spec(runtime).is_some()
}

pub fn desktop_runtime_label(runtime: &str) -> &'static str {
    desktop_runtime_spec(runtime).map_or("Desktop App", |s| s.label)
}

pub fn is_allowed_bundle_for_runtime(runtime: &str, bundle_id: &str) -> bool {
    desktop_runtime_spec(runtime).is_some_and(|spec| spec.bundle_ids.contains(&bundle_id))
}

static DESKTOP_BRIDGE_STORE: LazyLock<Mutex<DesktopBridgeStore>> =
    LazyLock::new(|| Mutex::new(DesktopBridgeStore::new()));

pub fn global_desktop_bridge() -> &'static Mutex<DesktopBridgeStore> {
    &DESKTOP_BRIDGE_STORE
}

#[cfg(test)]
std::thread_local! {
    static TEST_DESKTOP_BRIDGE_OVERRIDE: std::cell::RefCell<Option<DesktopBridgeStore>> =
        const { std::cell::RefCell::new(None) };
}

pub fn with_desktop_bridge<R>(f: impl FnOnce(&DesktopBridgeStore) -> R) -> R {
    #[cfg(test)]
    {
        let mut opt_f = Some(f);
        let result = TEST_DESKTOP_BRIDGE_OVERRIDE.with(|cell| {
            let borrow = cell.borrow();
            if let Some(store) = borrow.as_ref() {
                let func = opt_f.take().unwrap();
                Some(func(store))
            } else {
                None
            }
        });
        if let Some(res) = result {
            return res;
        }
        let func = opt_f.unwrap();
        return match global_desktop_bridge().lock() {
            Ok(guard) => func(&guard),
            Err(poison) => func(&poison.into_inner()),
        };
    }
    #[cfg(not(test))]
    match global_desktop_bridge().lock() {
        Ok(guard) => f(&guard),
        Err(poison) => f(&poison.into_inner()),
    }
}

pub fn with_desktop_bridge_mut<R>(f: impl FnOnce(&mut DesktopBridgeStore) -> R) -> R {
    #[cfg(test)]
    {
        let mut opt_f = Some(f);
        let result = TEST_DESKTOP_BRIDGE_OVERRIDE.with(|cell| {
            let mut borrow = cell.borrow_mut();
            if let Some(store) = borrow.as_mut() {
                let func = opt_f.take().unwrap();
                Some(func(store))
            } else {
                None
            }
        });
        if let Some(res) = result {
            return res;
        }
        let func = opt_f.unwrap();
        return match global_desktop_bridge().lock() {
            Ok(mut guard) => func(&mut guard),
            Err(poison) => func(&mut poison.into_inner()),
        };
    }
    #[cfg(not(test))]
    match global_desktop_bridge().lock() {
        Ok(mut guard) => f(&mut guard),
        Err(poison) => f(&mut poison.into_inner()),
    }
}

#[cfg(test)]
pub fn set_test_override(store: Option<DesktopBridgeStore>) {
    TEST_DESKTOP_BRIDGE_OVERRIDE.with(|cell| {
        *cell.borrow_mut() = store;
    });
}

fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    s[..s.floor_char_boundary(max_bytes)].to_string()
}

fn sanitize_single_line(raw: &str, max_bytes: usize) -> String {
    let redacted = redact_secrets(raw);
    let mut out = String::with_capacity(redacted.len().min(max_bytes));
    let mut last_space = false;
    for ch in redacted.chars() {
        let cp = ch as u32;
        if matches!(ch, '\n' | '\r' | '\t') {
            if !last_space && !out.is_empty() {
                out.push(' ');
                last_space = true;
            }
            continue;
        }
        if cp < 0x20 || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        out.push(ch);
        last_space = ch == ' ';
    }
    let second = redact_secrets(&out);
    truncate_utf8(second.trim(), max_bytes).trim().to_string()
}

fn sanitize_steer_text(raw: &str) -> Result<String, &'static str> {
    if raw.contains('\0') || raw.contains('\x1b') {
        return Err("invalid_steer_text");
    }
    let mut cleaned = String::with_capacity(raw.len().min(MAX_TEXT_BYTES));
    for ch in raw.chars() {
        let cp = ch as u32;
        if (cp < 0x20 && !matches!(ch, '\n' | '\r' | '\t')) || (0x7f..=0x9f).contains(&cp) {
            return Err("invalid_steer_text");
        }
        cleaned.push(ch);
    }
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        return Err("empty_steer_text");
    }
    if trimmed.len() > MAX_TEXT_BYTES {
        return Err("steer_text_too_large");
    }
    Ok(trimmed.to_string())
}

fn validate_command_id(raw: &str) -> bool {
    (1..=64).contains(&raw.len())
        && raw
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopAppInfo {
    pub runtime: String,
    pub bundle_id: String,
    pub pid: u32,
    pub window_title: Option<String>,
    pub has_composer: bool,
    #[serde(default)]
    pub is_generating: bool,
    #[serde(default)]
    pub activity_phase: Option<String>,
    #[serde(default)]
    pub activity_detail: Option<String>,
    #[serde(default)]
    pub feed_lines: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFeedItem {
    pub seq: u64,
    pub id: String,
    pub text: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopCommand {
    pub command_id: String,
    pub runtime: String,
    pub session_id: String,
    pub repo_hint: Option<String>,
    pub window_hint: Option<String>,
    pub text: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone)]
struct InflightCommandMeta {
    runtime: String,
    session_id: String,
    repo_key: Option<String>,
    timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopFocusInfo {
    pub bundle_id: String,
    pub app_name: String,
    pub pid: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_title: Option<String>,
    #[serde(default)]
    pub user_idle_seconds: u64,
}

#[derive(Debug, Default)]
pub struct DesktopBridgeStore {
    pub enabled: bool,
    pub accessibility_trusted: bool,
    pub screen_locked: bool,
    pub last_heartbeat_ms: i64,
    pub apps: Vec<DesktopAppInfo>,
    pub frontmost_focus: Option<DesktopFocusInfo>,
    feed_seq: u64,
    feed_rings: HashMap<String, VecDeque<DesktopFeedItem>>,
    commands: VecDeque<DesktopCommand>,
    seen_order: VecDeque<(String, String)>,
    seen_set: HashSet<(String, String)>,
    inflight: HashMap<String, InflightCommandMeta>,
}

/// Map a fixed desktop error code to a safe user-facing notice string.
/// Untrusted strings from IPC never pass through to mobile/web clients.
pub fn desktop_error_message(code: Option<&str>) -> &'static str {
    match code.map(str::trim) {
        Some("screen_locked") => "Mac is locked — unlock to control desktop apps.",
        Some("accessibility_denied") => {
            "Accessibility permission is required in Edith on your Mac."
        }
        Some("user_typing") => "Paused while you’re typing on your Mac — try again.",
        Some("app_not_running") => "The desktop app is no longer open on your Mac.",
        Some("window_not_focused") => {
            "Couldn’t focus the desktop app window safely — message was not sent."
        }
        Some("composer_not_found") => "Couldn’t locate the chat input in the desktop app window.",
        _ => "Couldn’t deliver message to the desktop app on your Mac.",
    }
}

fn audit_desktop_steer(data_dir: &Path, runtime: &str, result: &str) {
    let path = data_dir.join(crate::host_catalog::AUDIT_FILE);
    if let Ok(meta) = path.symlink_metadata()
        && meta.is_file()
        && meta.len() > AUDIT_ROTATE_BYTES
    {
        let _ = fs::rename(
            &path,
            data_dir.join(format!("{}.1", crate::host_catalog::AUDIT_FILE)),
        );
    }
    let line = json!({
        "ts": now_ms(),
        "action": "desktop_steer",
        "runtime": runtime,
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

impl DesktopBridgeStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_fresh(&self, now: i64) -> bool {
        self.last_heartbeat_ms > 0 && now.saturating_sub(self.last_heartbeat_ms) <= HEARTBEAT_TTL_MS
    }

    pub fn can_control_runtime(&self, runtime: &str, now: i64) -> bool {
        self.is_fresh(now)
            && self.enabled
            && self.accessibility_trusted
            && !self.screen_locked
            && self
                .apps
                .iter()
                .any(|app| app.runtime == runtime && app.has_composer)
    }

    pub fn is_screen_locked_fresh(&self, now: i64) -> bool {
        self.is_fresh(now) && self.enabled && self.accessibility_trusted && self.screen_locked
    }

    pub fn running_apps(&self, now: i64) -> Vec<DesktopAppInfo> {
        if !self.is_fresh(now) || !self.enabled {
            return Vec::new();
        }
        self.apps.clone()
    }

    /// Returns true only when the Mac heartbeat is fresh, screen is unlocked, the user has been
    /// active within `MAX_ACTIVE_FOCUS_IDLE_SECS` (60s), and the frontmost Mac app/window matches
    /// the given agent runtime (and project/tab when known).
    pub fn is_agent_focused(
        &self,
        runtime: &str,
        project: Option<&str>,
        cwd: Option<&str>,
        terminal: Option<&crate::hub::TerminalFocusContext>,
        now: i64,
    ) -> bool {
        if !self.is_fresh(now) || self.screen_locked {
            return false;
        }
        let Some(ref focus) = self.frontmost_focus else {
            return false;
        };
        if focus.user_idle_seconds >= MAX_ACTIVE_FOCUS_IDLE_SECS {
            return false;
        }
        let norm = crate::handoff::normalize_runtime_id(runtime);
        if norm.is_empty() {
            return false;
        }

        let proj_basename = project
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .and_then(|p| Path::new(p).file_name().and_then(|n| n.to_str()))
            .or_else(|| {
                cwd.map(str::trim)
                    .filter(|c| !c.is_empty() && !c.starts_with("desktop::") && !c.starts_with("grok-bot::"))
                    .and_then(|c| Path::new(c).file_name().and_then(|n| n.to_str()))
            })
            .map(|s| s.to_ascii_lowercase());

        let title = focus.window_title.as_deref().unwrap_or("").trim();
        let lower_title = title.to_ascii_lowercase();

        // 1. Direct desktop app match
        if let Some(spec) = desktop_runtime_spec(&norm)
            && spec.bundle_ids.contains(&focus.bundle_id.as_str())
        {
            if matches!(norm.as_str(), "claude-desktop" | "chatgpt") {
                return true;
            }
            if !lower_title.is_empty()
                && let Some(ref proj) = proj_basename
                && proj.len() >= 2
            {
                return lower_title.contains(proj.as_str());
            }
            return true;
        }

        // 2. Terminal-hosted CLI agent match
        if !matches!(
            norm.as_str(),
            "claude-code" | "codex" | "gemini-cli" | "antigravity" | "cursor" | "pty"
        ) {
            return false;
        }

        let host_pid = terminal.and_then(|t| t.host_pid).filter(|&p| p > 1);
        let host_app_name = terminal
            .and_then(|t| t.host_app_name.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);
        let term_program = terminal
            .and_then(|t| t.term_program.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_ascii_lowercase);

        let front_bundle_lower = focus.bundle_id.to_ascii_lowercase();
        let front_name_lower = focus.app_name.to_ascii_lowercase();
        let mut term_matches = host_pid.is_some_and(|p| p == focus.pid);
        if !term_matches && let Some(ref name) = host_app_name {
            term_matches = front_name_lower == *name
                || front_name_lower.contains(name.as_str())
                || name.contains(front_name_lower.as_str());
        }
        if !term_matches && let Some(ref tp) = term_program {
            term_matches = (tp.contains("warp") && front_bundle_lower.contains("warp"))
                || (tp.contains("iterm") && front_bundle_lower.contains("iterm"))
                || (tp.contains("apple_terminal") && front_bundle_lower == "com.apple.terminal")
                || (tp.contains("ghostty") && front_bundle_lower.contains("ghostty"))
                || (tp.contains("kitty") && front_bundle_lower.contains("kitty"))
                || (tp.contains("wezterm") && front_bundle_lower.contains("wezterm"))
                || (tp.contains("alacritty") && front_bundle_lower.contains("alacritty"));
        }
        if !term_matches
            && host_pid.is_none()
            && host_app_name.is_none()
            && term_program.is_none()
            && KNOWN_TERMINAL_BUNDLE_IDS.contains(&focus.bundle_id.as_str())
        {
            term_matches = true;
        }
        if !term_matches {
            return false;
        }

        if !lower_title.is_empty() {
            let looks_like_claude = title.starts_with('✳')
                || title.starts_with('⠂')
                || title.starts_with('⠐')
                || lower_title.contains("claude");
            let looks_like_agy = title.contains('⚑')
                || lower_title.contains("needs you")
                || lower_title.contains("agy");

            if norm == "antigravity" && looks_like_claude && !looks_like_agy {
                return false;
            }
            if norm == "claude-code" && looks_like_agy && !looks_like_claude {
                return false;
            }
            if let Some(ref proj) = proj_basename
                && proj.len() >= 2
                && lower_title.contains(proj.as_str())
            {
                return true;
            }
            return match norm.as_str() {
                "antigravity" => looks_like_agy,
                "claude-code" => looks_like_claude,
                "codex" => lower_title.contains("codex"),
                "gemini-cli" => lower_title.contains("gemini"),
                "cursor" => lower_title.contains("cursor"),
                "pty" => true,
                _ => false,
            };
        }

        host_pid.is_some_and(|p| p == focus.pid)
    }

    fn prune_expired(&mut self, now: i64) {
        self.commands
            .retain(|cmd| now.saturating_sub(cmd.timestamp_ms) <= COMMAND_TTL_MS);
        let expired_inflight: Vec<(String, InflightCommandMeta)> = self
            .inflight
            .iter()
            .filter(|(_, meta)| now.saturating_sub(meta.timestamp_ms) > COMMAND_TTL_MS * 4)
            .map(|(id, meta)| (id.clone(), meta.clone()))
            .collect();
        for (cmd_id, meta) in expired_inflight {
            self.inflight.remove(&cmd_id);
            remote_control::push_desktop_steer_failure(
                meta.session_id,
                meta.repo_key,
                cmd_id,
                desktop_error_message(Some("delivery_failed")),
            );
        }
    }

    pub fn record_heartbeat(&mut self, body: &Value, now: i64) -> Result<(), &'static str> {
        let enabled = body
            .get("enabled")
            .and_then(Value::as_bool)
            .ok_or("missing_enabled")?;
        let accessibility_trusted = body
            .get("accessibilityTrusted")
            .and_then(Value::as_bool)
            .ok_or("missing_accessibility_trusted")?;
        // Fail closed when `screenLocked` is omitted.
        let screen_locked = body
            .get("screenLocked")
            .and_then(Value::as_bool)
            .unwrap_or(true);

        let mut apps: Vec<DesktopAppInfo> = Vec::new();
        let mut seen_runtimes: HashSet<String> = HashSet::new();
        if let Some(raw_apps) = body.get("apps").and_then(Value::as_array) {
            for item in raw_apps.iter().take(MAX_APPS) {
                let Some(rt) = item.get("runtime").and_then(Value::as_str) else {
                    continue;
                };
                let Some(bundle_id) = item.get("bundleId").and_then(Value::as_str) else {
                    continue;
                };
                if !is_allowed_bundle_for_runtime(rt, bundle_id) {
                    continue;
                }
                if !seen_runtimes.insert(rt.to_string()) {
                    continue;
                }
                let pid = item
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(0);
                let window_title = item
                    .get("windowTitle")
                    .and_then(Value::as_str)
                    .map(|t| sanitize_single_line(t, MAX_WINDOW_TITLE_BYTES))
                    .filter(|t| !t.is_empty());
                // Fail closed when `hasComposer` is omitted.
                let has_composer = item
                    .get("hasComposer")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let is_generating = item
                    .get("isGenerating")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let activity_phase = normalize_activity_phase(
                    item.get("activityPhase").and_then(Value::as_str),
                    is_generating,
                );
                let activity_detail = item
                    .get("activityDetail")
                    .and_then(Value::as_str)
                    .map(|d| crate::super_agent::sanitize_activity_text(d, MAX_ACTIVITY_DETAIL_BYTES))
                    .filter(|d| !d.is_empty() && !crate::super_agent::is_trivial_feed_text(d));
                let mut feed_lines: Vec<String> = Vec::new();
                let mut seen_lines: HashSet<String> = HashSet::new();
                if let Some(raw_lines) = item.get("feedLines").and_then(Value::as_array) {
                    for line in raw_lines.iter().take(MAX_FEED_LINES * 2) {
                        if let Some(s) = line.as_str() {
                            let clean = crate::super_agent::sanitize_activity_text(s, MAX_FEED_LINE_BYTES);
                            if !clean.is_empty()
                                && !crate::super_agent::is_trivial_feed_text(&clean)
                                && seen_lines.insert(clean.to_ascii_lowercase())
                            {
                                feed_lines.push(clean);
                                if feed_lines.len() >= MAX_FEED_LINES {
                                    break;
                                }
                            }
                        }
                    }
                }
                if enabled && !screen_locked {
                    let ring = self.feed_rings.entry(rt.to_string()).or_default();
                    for line in &feed_lines {
                        let already_recent = ring
                            .iter()
                            .rev()
                            .take(MAX_FEED_LINES * 2)
                            .any(|existing| existing.text.eq_ignore_ascii_case(line));
                        if !already_recent {
                            self.feed_seq = self.feed_seq.saturating_add(1);
                            let seq = self.feed_seq;
                            if ring.len() >= MAX_FEED_RING_PER_RUNTIME {
                                ring.pop_front();
                            }
                            ring.push_back(DesktopFeedItem {
                                seq,
                                id: format!("desk-{rt}-{seq}"),
                                text: line.clone(),
                                timestamp_ms: now,
                            });
                        }
                    }
                }
                apps.push(DesktopAppInfo {
                    runtime: rt.to_string(),
                    bundle_id: bundle_id.to_string(),
                    pid,
                    window_title,
                    has_composer,
                    is_generating,
                    activity_phase: Some(activity_phase),
                    activity_detail,
                    feed_lines,
                });
            }
        }

        let frontmost_focus = if screen_locked {
            None
        } else {
            body.get("focus").and_then(Value::as_object).and_then(|f| {
                let bundle_id = f
                    .get("bundleId")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && s.len() <= 160)?
                    .to_string();
                let app_name = f
                    .get("appName")
                    .and_then(Value::as_str)
                    .map(|s| sanitize_single_line(s, 120))
                    .filter(|s| !s.is_empty())
                    .unwrap_or_else(|| bundle_id.clone());
                let pid = f
                    .get("pid")
                    .and_then(Value::as_u64)
                    .and_then(|v| u32::try_from(v).ok())
                    .unwrap_or(0);
                let window_title = f
                    .get("windowTitle")
                    .and_then(Value::as_str)
                    .map(|t| sanitize_single_line(t, MAX_WINDOW_TITLE_BYTES))
                    .filter(|t| !t.is_empty());
                let user_idle_seconds = f
                    .get("userIdleSeconds")
                    .and_then(Value::as_u64)
                    .unwrap_or(0);
                Some(DesktopFocusInfo {
                    bundle_id,
                    app_name,
                    pid,
                    window_title,
                    user_idle_seconds,
                })
            })
        };

        let can_expose_feed = enabled && accessibility_trusted && !screen_locked;
        if !can_expose_feed {
            for app in &mut apps {
                app.is_generating = false;
                app.activity_phase = Some("idle".to_string());
                app.activity_detail = None;
                app.feed_lines.clear();
            }
            self.feed_rings.clear();
            self.commands.clear();
        }
        self.enabled = enabled;
        self.accessibility_trusted = accessibility_trusted;
        self.screen_locked = screen_locked;
        self.last_heartbeat_ms = now;
        self.apps = apps;
        self.frontmost_focus = frontmost_focus;
        let active_rts: HashSet<String> = self.apps.iter().map(|a| a.runtime.clone()).collect();
        if can_expose_feed {
            self.feed_rings.retain(|rt, _| active_rts.contains(rt));
        }
        self.prune_expired(now);
        Ok(())
    }

    /// Returns new `TranscriptEntry` items observed for `runtime` after `cursor`,
    /// along with the updated monotonic cursor. Returns empty unless fresh, enabled & unlocked.
    pub fn transcripts_after(
        &self,
        runtime: &str,
        cursor: u64,
        now: i64,
    ) -> (u64, Vec<edith_proto::TranscriptEntry>) {
        if !self.is_fresh(now) || !self.enabled || !self.accessibility_trusted || self.screen_locked {
            return (cursor, Vec::new());
        }
        let Some(ring) = self.feed_rings.get(runtime) else {
            return (cursor, Vec::new());
        };
        let label = desktop_runtime_label(runtime);
        let mut max_seq = cursor;
        let mut entries = Vec::new();
        for item in ring {
            if item.seq > cursor {
                max_seq = max_seq.max(item.seq);
                entries.push(edith_proto::TranscriptEntry {
                    id: item.id.clone(),
                    role: edith_proto::TranscriptRole::Assistant,
                    title: Some(label.to_string()),
                    body: item.text.clone(),
                    is_error: false,
                    timestamp_ms: item.timestamp_ms,
                });
            }
        }
        (max_seq, entries)
    }

    /// Returns the most recent sanitized feed items (newest last) for `runtime`.
    /// Returns empty unless fresh, enabled & unlocked.
    pub fn recent_feed(&self, runtime: &str, limit: usize, now: i64) -> Vec<DesktopFeedItem> {
        if !self.is_fresh(now) || !self.enabled || !self.accessibility_trusted || self.screen_locked {
            return Vec::new();
        }
        let Some(ring) = self.feed_rings.get(runtime) else {
            return Vec::new();
        };
        let start = ring.len().saturating_sub(limit);
        ring.iter().skip(start).cloned().collect()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn enqueue_steer(
        &mut self,
        device_id_hex: &str,
        command_id_hex: &str,
        runtime: &str,
        session_id: &str,
        repo_hint: Option<&str>,
        window_hint: Option<&str>,
        text: &str,
        now: i64,
    ) -> Result<(), &'static str> {
        if !is_allowed_desktop_runtime(runtime) {
            return Err("unsupported_desktop_runtime");
        }
        if !validate_command_id(command_id_hex) {
            return Err("invalid_command_id");
        }
        self.prune_expired(now);
        if !self.is_fresh(now) || !self.enabled || !self.accessibility_trusted {
            return Err("accessibility_denied");
        }
        if self.screen_locked {
            return Err("screen_locked");
        }
        if !self.apps.iter().any(|a| a.runtime == runtime && a.has_composer) {
            return Err("composer_not_found");
        }

        let clean_text = sanitize_steer_text(text)?;
        let dedup_key = (device_id_hex.to_string(), command_id_hex.to_string());
        if self.seen_set.contains(&dedup_key) {
            return Ok(());
        }
        if self.commands.len() >= MAX_COMMANDS {
            return Err("queue_full");
        }

        let clean_sid = truncate_utf8(session_id.trim(), MAX_SESSION_ID_BYTES);
        let clean_repo = repo_hint
            .map(|r| sanitize_single_line(r, MAX_REPO_HINT_BYTES))
            .filter(|r| !r.is_empty());
        let clean_win = window_hint
            .map(|w| sanitize_single_line(w, MAX_WINDOW_TITLE_BYTES))
            .filter(|w| !w.is_empty());

        while self.seen_order.len() >= MAX_SEEN_IDS {
            if let Some(oldest) = self.seen_order.pop_front() {
                self.seen_set.remove(&oldest);
            }
        }
        self.seen_set.insert(dedup_key.clone());
        self.seen_order.push_back(dedup_key);

        self.inflight.insert(
            command_id_hex.to_string(),
            InflightCommandMeta {
                runtime: runtime.to_string(),
                session_id: clean_sid.clone(),
                repo_key: clean_repo.clone(),
                timestamp_ms: now,
            },
        );
        self.commands.push_back(DesktopCommand {
            command_id: command_id_hex.to_string(),
            runtime: runtime.to_string(),
            session_id: clean_sid,
            repo_hint: clean_repo,
            window_hint: clean_win,
            text: clean_text,
            timestamp_ms: now,
        });
        Ok(())
    }

    pub fn drain_commands(&mut self, now: i64) -> Vec<DesktopCommand> {
        self.prune_expired(now);
        if !self.enabled || !self.accessibility_trusted || self.screen_locked {
            self.commands.clear();
            return Vec::new();
        }
        self.commands.drain(..).collect()
    }

    pub fn record_ack(
        &mut self,
        data_dir: &Path,
        command_id: &str,
        ok: bool,
        error_code: Option<&str>,
    ) -> Result<(), &'static str> {
        if !validate_command_id(command_id) {
            return Err("invalid_command_id");
        }
        let Some(meta) = self.inflight.remove(command_id) else {
            return Err("unknown_command_id");
        };
        let result_tag = if ok {
            "ok"
        } else {
            match error_code.map(str::trim) {
                Some("screen_locked") => "screen_locked",
                Some("accessibility_denied") => "accessibility_denied",
                Some("user_typing") => "user_typing",
                Some("app_not_running") => "app_not_running",
                Some("window_not_focused") => "window_not_focused",
                Some("composer_not_found") => "composer_not_found",
                _ => "delivery_failed",
            }
        };
        audit_desktop_steer(data_dir, &meta.runtime, result_tag);
        if !ok {
            remote_control::push_desktop_steer_failure(
                meta.session_id,
                meta.repo_key,
                command_id.to_string(),
                desktop_error_message(error_code),
            );
        }
        Ok(())
    }

    pub fn status_json(&self, now: i64) -> Value {
        json!({
            "ok": true,
            "fresh": self.is_fresh(now),
            "enabled": self.enabled,
            "accessibilityTrusted": self.accessibility_trusted,
            "screenLocked": self.screen_locked,
            "lastHeartbeatMs": self.last_heartbeat_ms,
            "heartbeatTtlMs": HEARTBEAT_TTL_MS,
            "apps": self.apps,
            "pendingCommands": self.commands.len(),
        })
    }
}

pub fn handle_admin_status() -> (u16, Value) {
    let now = now_ms();
    match global_desktop_bridge().lock() {
        Ok(store) => (200, store.status_json(now)),
        Err(_) => (500, json!({ "error": "desktop_bridge_unavailable" })),
    }
}

pub fn handle_admin_heartbeat(body: &Value) -> (u16, Value) {
    let now = now_ms();
    match global_desktop_bridge().lock() {
        Ok(mut store) => match store.record_heartbeat(body, now) {
            Ok(()) => (200, store.status_json(now)),
            Err(code) => (400, json!({ "error": code })),
        },
        Err(_) => (500, json!({ "error": "desktop_bridge_unavailable" })),
    }
}

pub fn handle_admin_commands() -> (u16, Value) {
    let now = now_ms();
    match global_desktop_bridge().lock() {
        Ok(mut store) => {
            let cmds = store.drain_commands(now);
            (200, json!({ "ok": true, "commands": cmds }))
        }
        Err(_) => (500, json!({ "error": "desktop_bridge_unavailable" })),
    }
}

pub fn handle_admin_ack(data_dir: &Path, body: &Value) -> (u16, Value) {
    let Some(cmd_id) = body.get("commandId").and_then(Value::as_str) else {
        return (400, json!({ "error": "missing_command_id" }));
    };
    let ok = body.get("ok").and_then(Value::as_bool).unwrap_or(false);
    let error_code = body.get("error").and_then(Value::as_str);
    match global_desktop_bridge().lock() {
        Ok(mut store) => match store.record_ack(data_dir, cmd_id, ok, error_code) {
            Ok(()) => (200, json!({ "ok": true })),
            Err(code) if code == "unknown_command_id" => (404, json!({ "error": code })),
            Err(code) => (400, json!({ "error": code })),
        },
        Err(_) => (500, json!({ "error": "desktop_bridge_unavailable" })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_hb(enabled: bool, trusted: bool, locked: bool) -> Value {
        json!({
            "enabled": enabled,
            "accessibilityTrusted": trusted,
            "screenLocked": locked,
            "apps": [
                {
                    "runtime": "antigravity",
                    "bundleId": "com.google.antigravity",
                    "pid": 1234,
                    "windowTitle": "engram — Antigravity",
                    "hasComposer": true
                },
                {
                    "runtime": "claude-desktop",
                    "bundleId": "com.anthropic.claudefordesktop",
                    "pid": 2345,
                    "windowTitle": "Claude",
                    "hasComposer": true
                },
                {
                    "runtime": "evil",
                    "bundleId": "com.apple.Terminal",
                    "pid": 9999,
                    "windowTitle": "Terminal"
                },
                {
                    "runtime": "cursor",
                    "bundleId": "com.spoofed.bundle",
                    "pid": 8888,
                    "windowTitle": "Spoofed"
                }
            ]
        })
    }

    #[test]
    fn heartbeat_enforces_allowlist_bundle_ids_and_freshness() {
        let mut store = DesktopBridgeStore::new();
        let t0 = 1_700_000_000_000;
        store.record_heartbeat(&sample_hb(true, true, false), t0).unwrap();

        assert_eq!(store.apps.len(), 2);
        assert!(store.can_control_runtime("antigravity", t0));
        assert!(store.can_control_runtime("claude-desktop", t0));
        assert!(!store.can_control_runtime("cursor", t0));
        assert!(!store.can_control_runtime("evil", t0));
        assert!(!store.is_screen_locked_fresh(t0));

        // Heartbeat expiry degrades immediately.
        assert!(!store.can_control_runtime("antigravity", t0 + HEARTBEAT_TTL_MS + 1));

        // Fail closed when screenLocked or hasComposer are omitted.
        store
            .record_heartbeat(
                &json!({
                    "enabled": true,
                    "accessibilityTrusted": true,
                    "apps": [{
                        "runtime": "antigravity",
                        "bundleId": "com.google.antigravity",
                        "pid": 1234
                    }]
                }),
                t0 + 500,
            )
            .unwrap();
        assert!(store.is_screen_locked_fresh(t0 + 500));
        assert!(!store.can_control_runtime("antigravity", t0 + 500));

        // Even unlocked, missing hasComposer blocks control.
        store
            .record_heartbeat(
                &json!({
                    "enabled": true,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [{
                        "runtime": "antigravity",
                        "bundleId": "com.google.antigravity",
                        "pid": 1234
                    }]
                }),
                t0 + 600,
            )
            .unwrap();
        assert!(!store.can_control_runtime("antigravity", t0 + 600));
    }

    #[test]
    fn lock_screen_blocks_control_and_clears_pending_commands() {
        let mut store = DesktopBridgeStore::new();
        let t0 = 1_700_000_000_000;
        store.record_heartbeat(&sample_hb(true, true, false), t0).unwrap();
        store
            .enqueue_steer(
                "dev1",
                "cmd_001",
                "antigravity",
                "conv-1",
                Some("engram"),
                None,
                "Ship it",
                t0,
            )
            .unwrap();
        assert_eq!(store.commands.len(), 1);

        store.record_heartbeat(&sample_hb(true, true, true), t0 + 1000).unwrap();
        assert!(store.is_screen_locked_fresh(t0 + 1000));
        assert!(!store.can_control_runtime("antigravity", t0 + 1000));
        assert!(store.commands.is_empty());
        assert_eq!(
            store.enqueue_steer(
                "dev1",
                "cmd_002",
                "antigravity",
                "conv-1",
                Some("engram"),
                None,
                "Blocked while locked",
                t0 + 1000,
            ),
            Err("screen_locked")
        );
    }

    #[test]
    fn enqueue_dedups_sanitizes_caps_and_ack_emits_metadata_audit() {
        let _lock = remote_control::TEST_STEER_FAILURE_LOCK
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let tmp = std::env::temp_dir().join(format!("engram-desktop-bridge-{}", now_ms()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let mut store = DesktopBridgeStore::new();
        let t0 = now_ms();
        store.record_heartbeat(&sample_hb(true, true, false), t0).unwrap();

        // Reject NUL/ESC control chars and empty text.
        assert_eq!(
            store.enqueue_steer("d1", "c_bad1", "antigravity", "s1", None, None, "hi\x1b[31m", t0),
            Err("invalid_steer_text")
        );
        assert_eq!(
            store.enqueue_steer("d1", "c_bad2", "antigravity", "s1", None, None, "   ", t0),
            Err("empty_steer_text")
        );

        // Deduplicates by (device_id, command_id).
        store
            .enqueue_steer("d1", "c_dup", "antigravity", "s_desk_1", Some("engram"), None, "SECRET_PROMPT_MARKER", t0)
            .unwrap();
        store
            .enqueue_steer("d1", "c_dup", "antigravity", "s_desk_1", Some("engram"), None, "SECRET_PROMPT_MARKER", t0)
            .unwrap();
        assert_eq!(store.commands.len(), 1);

        let drained = store.drain_commands(t0);
        assert_eq!(drained.len(), 1);
        assert_eq!(drained[0].text, "SECRET_PROMPT_MARKER");

        // Failure ack emits safe static notice and writes metadata-only audit log.
        store
            .record_ack(&tmp, "c_dup", false, Some("composer_not_found"))
            .unwrap();
        let audit_text = fs::read_to_string(tmp.join(crate::host_catalog::AUDIT_FILE)).unwrap();
        assert!(audit_text.contains("\"action\":\"desktop_steer\""));
        assert!(audit_text.contains("\"result\":\"composer_not_found\""));
        assert!(!audit_text.contains("SECRET_PROMPT_MARKER"));

        let mut match_set = HashSet::new();
        match_set.insert("s_desk_1".to_string());
        let notices = remote_control::take_steer_failures_matching(&match_set);
        assert_eq!(notices.len(), 1);
        assert_eq!(notices[0].message, desktop_error_message(Some("composer_not_found")));

        // Queue cap check.
        for i in 0..MAX_COMMANDS {
            store
                .enqueue_steer("d1", &format!("cap_{i:02}"), "antigravity", "s1", None, None, "msg", t0)
                .unwrap();
        }
        assert_eq!(
            store.enqueue_steer("d1", "cap_overflow", "antigravity", "s1", None, None, "msg", t0),
            Err("queue_full")
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn heartbeat_sanitizes_redacts_and_deduplicates_feed_lines() {
        let mut store = DesktopBridgeStore::new();
        let t0 = 1_700_000_000_000;
        let hb = json!({
            "enabled": true,
            "accessibilityTrusted": true,
            "screenLocked": false,
            "apps": [{
                "runtime": "antigravity",
                "bundleId": "com.google.antigravity",
                "pid": 1234,
                "windowTitle": "engram",
                "hasComposer": true,
                "isGenerating": true,
                "activityPhase": "thinking",
                "activityDetail": "Thinking about metal shaders",
                "feedLines": [
                    "Running cargo test --workspace",
                    "token sk-1234567890abcdefghijklmnop",
                    "Running cargo test --workspace",
                    "Line 4",
                    "Line 5",
                    "Line 6",
                    "Line 7"
                ]
            }]
        });
        store.record_heartbeat(&hb, t0).unwrap();
        let app = &store.apps[0];
        assert!(app.is_generating);
        assert_eq!(app.activity_phase.as_deref(), Some("thinking"));
        assert_eq!(app.feed_lines.len(), MAX_FEED_LINES);
        assert!(!app.feed_lines.iter().any(|l| l.contains("sk-1234567890abcdefghijklmnop")));

        let (c1, entries1) = store.transcripts_after("antigravity", 0, t0);
        assert_eq!(entries1.len(), MAX_FEED_LINES);
        assert!(c1 >= MAX_FEED_LINES as u64);

        // Same heartbeat again does NOT emit duplicate transcript entries.
        store.record_heartbeat(&hb, t0 + 5_000).unwrap();
        let (c2, entries2) = store.transcripts_after("antigravity", c1, t0 + 5_000);
        assert_eq!(c2, c1);
        assert!(entries2.is_empty());

        // New line advances cursor by 1.
        let hb2 = json!({
            "enabled": true,
            "accessibilityTrusted": true,
            "screenLocked": false,
            "apps": [{
                "runtime": "antigravity",
                "bundleId": "com.google.antigravity",
                "pid": 1234,
                "windowTitle": "engram",
                "hasComposer": true,
                "isGenerating": false,
                "activityPhase": "bogus_phase",
                "feedLines": ["Finished compiling shaders"]
            }]
        });
        store.record_heartbeat(&hb2, t0 + 10_000).unwrap();
        assert_eq!(store.apps[0].activity_phase.as_deref(), Some("idle"));
        let (c3, entries3) = store.transcripts_after("antigravity", c2, t0 + 10_000);
        assert_eq!(entries3.len(), 1);
        assert_eq!(entries3[0].body, "Finished compiling shaders");
        assert!(c3 > c2);

        // Stale heartbeat returns empty feed.
        assert!(store.recent_feed("antigravity", 5, t0 + 10_000 + HEARTBEAT_TTL_MS + 1).is_empty());
        assert!(store.transcripts_after("antigravity", 0, t0 + 10_000 + HEARTBEAT_TTL_MS + 1).1.is_empty());

        // Lock clears feed rings & activity fields immediately.
        let hb_locked = json!({
            "enabled": true,
            "accessibilityTrusted": true,
            "screenLocked": true,
            "apps": [{
                "runtime": "antigravity",
                "bundleId": "com.google.antigravity",
                "pid": 1234,
                "hasComposer": true,
                "isGenerating": true,
                "activityDetail": "Should be wiped",
                "feedLines": ["Secret screen text"]
            }]
        });
        store.record_heartbeat(&hb_locked, t0 + 11_000).unwrap();
        assert!(!store.apps[0].is_generating);
        assert!(store.apps[0].activity_detail.is_none());
        assert!(store.apps[0].feed_lines.is_empty());
        assert!(!store.can_control_runtime("antigravity", t0 + 11_000));
        assert!(store.recent_feed("antigravity", 5, t0 + 11_000).is_empty());
        assert!(store.transcripts_after("antigravity", 0, t0 + 11_000).1.is_empty());
    }

    #[test]
    fn focus_matcher_suppresses_only_active_matching_agent_and_tab() {
        let mut store = DesktopBridgeStore::new();
        let t0 = 5_000_000;

        // Works even when desktop remote typing (`enabled`) is false!
        store
            .record_heartbeat(
                &json!({
                    "enabled": false,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [],
                    "focus": {
                        "bundleId": "com.google.antigravity",
                        "appName": "Antigravity",
                        "pid": 55840,
                        "windowTitle": "engram — Antigravity",
                        "userIdleSeconds": 5
                    }
                }),
                t0,
            )
            .unwrap();

        assert!(store.is_agent_focused("antigravity", Some("engram"), Some("/repos/engram"), None, t0));
        assert!(!store.is_agent_focused("antigravity", Some("inference"), Some("/repos/inference"), None, t0));
        assert!(!store.is_agent_focused("claude-code", Some("engram"), Some("/repos/engram"), None, t0));
        // Stale heartbeat never suppresses
        assert!(!store.is_agent_focused("antigravity", Some("engram"), Some("/repos/engram"), None, t0 + HEARTBEAT_TTL_MS + 1));

        // Idle >= 60s never suppresses
        store
            .record_heartbeat(
                &json!({
                    "enabled": false,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [],
                    "focus": {
                        "bundleId": "com.google.antigravity",
                        "appName": "Antigravity",
                        "pid": 55840,
                        "windowTitle": "engram — Antigravity",
                        "userIdleSeconds": 65
                    }
                }),
                t0 + 1_000,
            )
            .unwrap();
        assert!(!store.is_agent_focused("antigravity", Some("engram"), Some("/repos/engram"), None, t0 + 1_000));

        // Warp Claude tab (✳) suppresses Claude Code, NOT agy!
        store
            .record_heartbeat(
                &json!({
                    "enabled": false,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [],
                    "focus": {
                        "bundleId": "dev.warp.Warp-Stable",
                        "appName": "Warp",
                        "pid": 718,
                        "windowTitle": "✳ Agent harness v1 shadow site",
                        "userIdleSeconds": 2
                    }
                }),
                t0 + 2_000,
            )
            .unwrap();
        let warp_term = crate::hub::TerminalFocusContext {
            host_pid: Some(718),
            host_app_name: Some("Warp".into()),
            term_program: Some("WarpTerminal".into()),
            ..Default::default()
        };
        assert!(store.is_agent_focused("claude-code", Some("commerce"), Some("/repos/commerce"), Some(&warp_term), t0 + 2_000));
        assert!(!store.is_agent_focused("antigravity", Some("inference"), Some("/repos/inference"), None, t0 + 2_000));

        // Screen lock clears focus immediately
        store
            .record_heartbeat(
                &json!({
                    "enabled": false,
                    "accessibilityTrusted": true,
                    "screenLocked": true,
                    "apps": [],
                    "focus": {
                        "bundleId": "dev.warp.Warp-Stable",
                        "appName": "Warp",
                        "pid": 718,
                        "windowTitle": "✳ Agent harness v1 shadow site",
                        "userIdleSeconds": 0
                    }
                }),
                t0 + 3_000,
            )
            .unwrap();
        assert!(!store.is_agent_focused("claude-code", Some("commerce"), Some("/repos/commerce"), Some(&warp_term), t0 + 3_000));
    }
}

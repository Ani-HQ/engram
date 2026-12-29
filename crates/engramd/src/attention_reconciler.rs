//! Level-triggered Attention Reconciler.
//!
//! Instead of relying solely on edge-triggered hook events (which silently miss
//! `PreToolUse` confirmation gates, Antigravity native prompts, daemon restarts,
//! and unwrapped/PTY terminal prompts), this reconciler continuously inspects
//! authoritative waiting-state signals across every runtime:
//!   - Observer A: `active_sessions` waiting/blocked backstop (active wait events only)
//!   - Observer B: Antigravity SQLite `conversation_summaries` (`has_waiting_steps`)
//!   - Observer B2: Antigravity CLI confirmation log (`tool_confirmation_manager.go` surfacing/responding)
//!   - Observer C: Transcript tail unanswered interactive tool calls (`AskUserQuestion`,
//!     `ask_question`, `ExitPlanMode`, `request_user_input`)
//!   - Observer D: Desktop AX `activity_phase == "waiting"` & settled PTY terminal prompts
//!
//! Invariants:
//! - Idempotent & deduplicated by `(runtime, session_id)` and content fingerprint.
//! - Respects user dismissals/resolutions until the fingerprint changes or the session
//!   resumes working.
//! - Auto-settles reconciled alerts as `answered_elsewhere` when the underlying waiting
//!   condition clears.

use crate::admin::computer_name;
use crate::handoff::{canonical_repo_key, normalize_runtime_id};
use crate::hub::{ActiveSessionInfo, HubState};
use crate::live_control::LivePtyMeta;
use crate::remote_control::{
    persist_pending_alerts, publish_native_question_alert,
    publish_native_question_alert_with_options, NativeOption, QuestionAlertContext,
};
use crate::super_agent::sanitize_activity_text;
use crate::transcript_watch::discover_transcript;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, UNIX_EPOCH};

const ACTIVE_WAIT_MAX_AGE_MS: i64 = 15 * 60 * 1000;
const AGY_DB_MAX_AGE_MS: i64 = 30 * 60 * 1000;
const AGY_LOG_TAIL_BYTES: u64 = 128 * 1024;
const AGY_LOG_MAX_FILES: usize = 8;
const PTY_SETTLE_MIN_MS: i64 = 3_500;
const PTY_SETTLE_MAX_MS: i64 = 10 * 60 * 1000;
const DISMISS_TTL_MS: i64 = 8 * 60 * 60 * 1000;
const TRANSCRIPT_TAIL_BYTES: u64 = 32 * 1024;

#[derive(Debug, Clone)]
struct ActiveReconciledAlert {
    fingerprint: String,
    ticket_id: String,
    source: &'static str,
    #[allow(dead_code)]
    created_at_ms: i64,
}

#[derive(Debug, Clone)]
struct CandidateAlert {
    priority: u8,
    source: &'static str,
    runtime: String,
    session_id: String,
    cwd: Option<String>,
    project: Option<String>,
    title: String,
    summary: String,
    command: Option<String>,
    reason: Option<String>,
    options: Vec<String>,
    native_options: Vec<NativeOption>,
    pty_session_id: Option<String>,
    fingerprint: String,
    terminal: Option<crate::hub::TerminalFocusContext>,
}

#[derive(Debug, Default)]
pub struct AttentionReconciler {
    active_by_session: HashMap<(String, String), ActiveReconciledAlert>,
    dismissed_fingerprints: HashMap<(String, String), (String, i64)>,
    transcript_mtimes: HashMap<PathBuf, i64>,
    pub last_tick_ms: i64,
    pub active_count: usize,
}

impl AttentionReconciler {
    pub fn snapshot_status(&self) -> Value {
        json!({
            "lastTickMs": self.last_tick_ms,
            "activeAlerts": self.active_count,
        })
    }
}

fn stable_hash(input: &str) -> u64 {
    // FNV-1a 64-bit: deterministic across process restarts.
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn insert_candidate(map: &mut HashMap<(String, String), CandidateAlert>, cand: CandidateAlert) {
    let key = (cand.runtime.clone(), cand.session_id.clone());
    match map.get(&key) {
        Some(existing) if existing.priority <= cand.priority => {}
        _ => {
            map.insert(key, cand);
        }
    }
}

/// Parses common SQLite/RFC3339 UTC timestamp strings (e.g. `2026-12-28 09:50:05.348895+00:00`).
fn parse_sqlite_ts_ms(raw: &str) -> Option<i64> {
    let s = raw.trim();
    if s.len() < 19 {
        return None;
    }
    let bytes = s.as_bytes();
    let sep = bytes[10];
    if bytes[4] != b'-' || bytes[7] != b'-' || (sep != b' ' && sep != b'T') {
        return None;
    }
    let year: i64 = s.get(0..4)?.parse().ok()?;
    let month: u32 = s.get(5..7)?.parse().ok()?;
    let day: u32 = s.get(8..10)?.parse().ok()?;
    let hour: i64 = s.get(11..13)?.parse().ok()?;
    let min: i64 = s.get(14..16)?.parse().ok()?;
    let sec: i64 = s.get(17..19)?.parse().ok()?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days from civil date (Howard Hinnant's algorithm)
    let y = if month <= 2 { year - 1 } else { year };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let m = month as i64;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + (day as i64) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;

    let mut ms: i64 = 0;
    let rest = &s[19..];
    let after_frac = if let Some(frac) = rest.strip_prefix('.') {
        let digits: String = frac.chars().take_while(|c| c.is_ascii_digit()).collect();
        let ms_str: String = digits.chars().take(3).collect();
        if !ms_str.is_empty() {
            let scaled = match ms_str.len() {
                1 => ms_str.parse::<i64>().unwrap_or(0) * 100,
                2 => ms_str.parse::<i64>().unwrap_or(0) * 10,
                _ => ms_str.parse::<i64>().unwrap_or(0),
            };
            ms = scaled;
        }
        &frac[digits.len()..]
    } else {
        rest
    };

    let mut tz_offset_secs: i64 = 0;
    let tz = after_frac.trim();
    if let Some(sign_rest) = tz.strip_prefix('+').or_else(|| tz.strip_prefix('-')) {
        let sign = if tz.starts_with('-') { -1 } else { 1 };
        let clean = sign_rest.replace(':', "");
        if clean.len() >= 4 {
            let th: i64 = clean[0..2].parse().unwrap_or(0);
            let tm: i64 = clean[2..4].parse().unwrap_or(0);
            tz_offset_secs = sign * (th * 3600 + tm * 60);
        }
    }

    let total_secs = days * 86_400 + hour * 3_600 + min * 60 + sec - tz_offset_secs;
    Some(total_secs * 1000 + ms)
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    let meta = fs::metadata(path).ok()?;
    let modified = meta.modified().ok()?;
    let dur = modified.duration_since(UNIX_EPOCH).ok()?;
    Some(dur.as_millis().min(i64::MAX as u128) as i64)
}

fn first_workspace_path_from_uris(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(arr) = serde_json::from_str::<Vec<String>>(trimmed) {
        for uri in arr {
            if let Some(path) = uri.strip_prefix("file://") {
                if !path.is_empty() {
                    return Some(path.to_string());
                }
            }
        }
    }
    if let Some(path) = trimmed.strip_prefix("file://") {
        let first = path.split(',').next()?.trim();
        if !first.is_empty() {
            return Some(first.to_string());
        }
    }
    None
}

fn project_name_from_cwd(cwd: Option<&str>) -> Option<String> {
    let c = cwd?;
    if c.starts_with("desktop::") || c.starts_with("grok-bot::") {
        return None;
    }
    Path::new(c)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn looks_like_explicit_wait_phrase(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    [
        "waiting for approval",
        "needs approval",
        "needs your permission",
        "requires confirmation",
        "do you want to proceed",
        "allow once",
        "waiting for your input",
        "waiting for input",
    ]
    .iter()
    .any(|needle| lower.contains(needle))
}

/// Checks whether settled PTY terminal tail lines represent an interactive confirmation prompt.
pub fn looks_like_interactive_terminal_prompt(lines: &[String]) -> bool {
    if lines.is_empty() {
        return false;
    }
    let joined = lines
        .iter()
        .map(|l| l.trim().to_ascii_lowercase())
        .collect::<Vec<_>>()
        .join("\n");
    if joined.contains("do you want to proceed")
        || joined.contains("requires confirmation")
        || joined.contains("requesting permission for:")
        || joined.contains("run this command?")
        || joined.contains("yes, run command")
        || joined.contains("allow once")
        || joined.contains("press enter to continue")
        || joined.contains("[y/n]")
        || joined.contains("(y/n)")
    {
        return true;
    }
    let has_yes = joined.contains("1. yes") || joined.contains("> 1. yes");
    let has_no = joined.contains("2. no")
        || joined.contains("> 2. no")
        || joined.contains("3. no")
        || joined.contains("4. no")
        || joined.contains("no, cancel");
    if has_yes && has_no {
        return true;
    }
    let has_needs_you = joined.contains("needs you")
        && (joined.contains("⚑") || joined.contains("navigate") || joined.contains("esc to cancel"));
    has_needs_you
}

fn extract_pty_prompt_options(lines: &[String]) -> Vec<String> {
    let mut opts = Vec::new();
    for raw in lines {
        let trimmed = raw.trim().trim_start_matches(['>', '›', '▸', '•', ' ']).trim();
        let bytes = trimmed.as_bytes();
        if bytes.len() >= 4
            && bytes[0].is_ascii_digit()
            && bytes[1] == b'.'
            && bytes[2] == b' '
        {
            let label = sanitize_activity_text(trimmed[3..].trim(), 90);
            if !label.is_empty() && !opts.contains(&label) {
                opts.push(label);
                if opts.len() >= 4 {
                    break;
                }
            }
        }
    }
    opts
}

/// Observer A: active_sessions waiting/blocked backstop for active wait events only.
fn collect_active_session_waits(
    sessions: &[ActiveSessionInfo],
    now: i64,
    out: &mut HashMap<(String, String), CandidateAlert>,
) {
    for s in sessions {
        if s.dismissed_at_ms.is_some() {
            continue;
        }
        if now.saturating_sub(s.last_seen_ms) > ACTIVE_WAIT_MAX_AGE_MS {
            continue;
        }
        let is_wait_state = matches!(s.session_state.as_str(), "waiting" | "blocked");
        let is_active_wait_event = matches!(
            s.last_event.as_str(),
            "Notification" | "PreToolUse" | "PermissionRequest" | "DesktopBridge"
        );
        if !is_wait_state || !is_active_wait_event {
            continue;
        }
        let Some(ref sid) = s.session_id.as_ref().filter(|x| !x.trim().is_empty()) else {
            continue;
        };
        let norm_rt = normalize_runtime_id(&s.runtime);
        let summary_raw = s
            .last_summary
            .as_deref()
            .filter(|t| !t.trim().is_empty())
            .map(str::to_string)
            .or_else(|| {
                let rk = if s.repo_key.starts_with('/') {
                    canonical_repo_key(Path::new(&s.repo_key))
                } else {
                    s.repo_key.clone()
                };
                crate::super_agent::global_live_activity()
                    .lock()
                    .ok()
                    .and_then(|store| {
                        store
                            .lookup(&norm_rt, &rk, Some(sid.as_str()))
                            .and_then(|a| a.snapshot.detail.clone().or_else(|| a.snapshot.latest_feed.clone()))
                    })
            })
            .unwrap_or_else(|| format!("{} is waiting for your input.", s.label));
        let summary = sanitize_activity_text(&summary_raw, 400);
        // Hash ONLY stable content (event + summary), never ticking last_seen_ms.
        let fp = format!(
            "active-wait:{}:{}:{:x}",
            norm_rt,
            sid,
            stable_hash(&format!("{}:{}", s.last_event, summary))
        );
        let cwd_opt = (!s.cwd.is_empty()).then(|| s.cwd.clone());
        let title = if s.session_state == "blocked" {
            format!("{} needs approval", s.label)
        } else {
            format!("{} needs input", s.label)
        };
        insert_candidate(
            out,
            CandidateAlert {
                priority: 5,
                source: "active_session_wait",
                runtime: norm_rt,
                session_id: (*sid).clone(),
                project: project_name_from_cwd(cwd_opt.as_deref()),
                cwd: cwd_opt,
                title,
                summary,
                command: None,
                reason: None,
                options: Vec::new(),
                native_options: Vec::new(),
                pty_session_id: None,
                fingerprint: fp,
                terminal: s.terminal.clone(),
            },
        );
    }
}

fn lookup_session_terminal(
    sessions: &[ActiveSessionInfo],
    runtime: &str,
    session_id: &str,
    cwd: Option<&str>,
) -> Option<crate::hub::TerminalFocusContext> {
    if let Some(exact) = sessions.iter().find(|s| {
        normalize_runtime_id(&s.runtime) == runtime
            && s.session_id.as_deref() == Some(session_id)
            && s.terminal.is_some()
    }) {
        return exact.terminal.clone();
    }
    let want_rk = cwd.map(|c| canonical_repo_key(Path::new(c)));
    sessions
        .iter()
        .filter(|s| {
            let rt = normalize_runtime_id(&s.runtime);
            (rt == runtime || rt == "pty") && s.terminal.is_some()
        })
        .filter(|s| {
            if let Some(ref rk) = want_rk {
                let s_rk = if s.repo_key.starts_with('/') {
                    canonical_repo_key(Path::new(&s.repo_key))
                } else if !s.cwd.is_empty() {
                    canonical_repo_key(Path::new(&s.cwd))
                } else {
                    s.repo_key.clone()
                };
                s_rk == *rk
            } else {
                false
            }
        })
        .max_by_key(|s| s.last_seen_ms)
        .and_then(|s| s.terminal.clone())
}

fn match_live_pty_for_agy(cwd: Option<&str>, live_ptys: &[LivePtyMeta]) -> Option<String> {
    let want_rk = cwd.map(|c| canonical_repo_key(Path::new(c)));
    let candidates: Vec<&LivePtyMeta> = live_ptys
        .iter()
        .filter(|m| {
            let base = Path::new(&m.command)
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or(&m.command)
                .to_ascii_lowercase();
            matches!(base.as_str(), "agy" | "antigravity")
        })
        .filter(|m| match (cwd, want_rk.as_deref()) {
            (Some(c), Some(rk)) => m.cwd == c || canonical_repo_key(Path::new(&m.cwd)) == rk,
            _ => true,
        })
        .collect();
    if candidates.len() == 1 {
        return Some(candidates[0].session_id.clone());
    }
    if candidates.len() > 1 {
        // Disambiguate multiple wrapped `agy` sessions in the same repo by checking which
        // PTY screen tail actually shows an active interactive confirmation prompt.
        let mut prompting: Vec<String> = Vec::new();
        if let Ok(store) = crate::super_agent::global_live_activity().lock() {
            let all = store.snapshot_all();
            for meta in &candidates {
                if let Some(entry) = all
                    .iter()
                    .find(|e| e.runtime == "pty" && e.sid.as_deref() == Some(meta.session_id.as_str()))
                {
                    let tail: Vec<String> = if !entry.pty_tail.is_empty() {
                        entry.pty_tail.iter().rev().take(12).rev().cloned().collect()
                    } else {
                        entry
                            .feed
                            .iter()
                            .rev()
                            .take(12)
                            .rev()
                            .map(|f| f.text.clone())
                            .collect()
                    };
                    if looks_like_interactive_terminal_prompt(&tail) {
                        prompting.push(meta.session_id.clone());
                    }
                }
            }
        }
        if prompting.len() == 1 {
            return prompting.pop();
        }
    }
    None
}

fn table_has_column(conn: &rusqlite::Connection, table: &str, col: &str) -> bool {
    let sql = format!("PRAGMA table_info({table})");
    let Ok(mut stmt) = conn.prepare(&sql) else {
        return false;
    };
    let Ok(rows) = stmt.query_map([], |r| r.get::<_, String>(1)) else {
        return false;
    };
    for name in rows.flatten() {
        if name == col {
            return true;
        }
    }
    false
}

/// Observer B: Antigravity CLI & Desktop SQLite `conversation_summaries`.
fn collect_antigravity_db_waits(
    home: &Path,
    sessions: &[ActiveSessionInfo],
    now: i64,
    out: &mut HashMap<(String, String), CandidateAlert>,
) {
    let db_paths = [
        home.join(".gemini/antigravity-cli/conversation_summaries.db"),
        home.join(".gemini/antigravity/conversation_summaries.db"),
    ];
    for db_path in db_paths {
        if !db_path.is_file() {
            continue;
        }
        let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
            | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
        let Ok(conn) = rusqlite::Connection::open_with_flags(&db_path, flags) else {
            continue;
        };
        let _ = conn.busy_timeout(Duration::from_millis(50));
        let has_waiting_col = table_has_column(&conn, "conversation_summaries", "has_waiting_steps");
        let sql = if has_waiting_col {
            "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris \
             FROM conversation_summaries \
             WHERE nesting_depth = 0 AND killed = 0 AND parent_conversation_id = '' \
               AND (has_waiting_steps = 1 OR status LIKE '%WAITING%') \
             ORDER BY last_modified_time DESC LIMIT 12"
        } else {
            "SELECT conversation_id, title, preview, step_count, last_modified_time, workspace_uris \
             FROM conversation_summaries \
             WHERE nesting_depth = 0 AND killed = 0 AND parent_conversation_id = '' \
               AND status LIKE '%WAITING%' \
             ORDER BY last_modified_time DESC LIMIT 12"
        };
        let Ok(mut stmt) = conn.prepare(sql) else {
            continue;
        };
        let rows = stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1).unwrap_or_default(),
                row.get::<_, String>(2).unwrap_or_default(),
                row.get::<_, i64>(3).unwrap_or(0),
                row.get::<_, String>(4).unwrap_or_default(),
                row.get::<_, String>(5).unwrap_or_default(),
            ))
        });
        let Ok(rows) = rows else {
            continue;
        };
        for row in rows.flatten() {
            let (conv_id, title_raw, preview_raw, step_count, last_mod, ws_uris) = row;
            if conv_id.trim().is_empty() {
                continue;
            }
            if let Some(ts) = parse_sqlite_ts_ms(&last_mod) {
                if now.saturating_sub(ts) > AGY_DB_MAX_AGE_MS {
                    continue;
                }
            }
            let summary_src = if !title_raw.trim().is_empty() {
                title_raw.trim()
            } else if !preview_raw.trim().is_empty() {
                preview_raw.trim()
            } else {
                "Waiting for your approval or answer in Antigravity."
            };
            let summary = sanitize_activity_text(summary_src, 320);
            let cwd = first_workspace_path_from_uris(&ws_uris);
            let fp = format!("agy-wait:{conv_id}:{step_count}");
            let terminal = lookup_session_terminal(sessions, "antigravity", &conv_id, cwd.as_deref());
            insert_candidate(
                out,
                CandidateAlert {
                    priority: 3,
                    source: "agy_sqlite",
                    runtime: "antigravity".into(),
                    session_id: conv_id,
                    project: project_name_from_cwd(cwd.as_deref()),
                    cwd,
                    title: "Antigravity needs input".into(),
                    summary,
                    command: None,
                    reason: None,
                    options: Vec::new(),
                    native_options: Vec::new(),
                    pty_session_id: None,
                    fingerprint: fp,
                    terminal,
                },
            );
        }
    }
}

struct UnansweredToolCall {
    tool_name: String,
    summary: String,
    options: Vec<String>,
}

fn read_tail_lines(path: &Path) -> Vec<String> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return Vec::new();
    }
    if len > TRANSCRIPT_TAIL_BYTES {
        let _ = file.seek(SeekFrom::End(-(TRANSCRIPT_TAIL_BYTES as i64)));
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    if len > TRANSCRIPT_TAIL_BYTES && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

fn read_tail_lines_with_limit(path: &Path, max_bytes: u64) -> Vec<String> {
    let Ok(mut file) = File::open(path) else {
        return Vec::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return Vec::new();
    }
    if len > max_bytes {
        let _ = file.seek(SeekFrom::End(-(max_bytes as i64)));
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return Vec::new();
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<String> = text.lines().map(str::to_string).collect();
    if len > max_bytes && !lines.is_empty() {
        lines.remove(0);
    }
    lines
}

fn is_uuid_like(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 36 {
        return false;
    }
    for (i, &ch) in b.iter().enumerate() {
        if matches!(i, 8 | 13 | 18 | 23) {
            if ch != b'-' {
                return false;
            }
        } else if !ch.is_ascii_hexdigit() {
            return false;
        }
    }
    true
}

fn extract_uuid_after(line: &str, marker: &str) -> Option<String> {
    let rest = line.split_once(marker)?.1;
    let cand = rest.get(0..36)?;
    is_uuid_like(cand).then(|| cand.to_string())
}

fn parse_agy_surfacing_line(line: &str) -> Option<(String, u64)> {
    let after = line.split_once("Surfacing tool confirmation:")?.1.trim();
    let (tool, rest) = if let Some(quoted) = after.strip_prefix('"') {
        let (t, r) = quoted.split_once('"')?;
        (t.trim().to_string(), r.trim())
    } else {
        let (t, r) = after.split_once(" at step ")?;
        (t.trim().to_string(), r.trim())
    };
    let step_str = rest
        .strip_prefix("at step ")
        .unwrap_or(rest)
        .split_whitespace()
        .next()?;
    let step: u64 = step_str.parse().ok()?;
    Some((tool, step))
}

fn parse_agy_confirmation_resolved_step(line: &str) -> Option<(Option<String>, u64)> {
    if let Some(after) = line.split_once("Responding to tool confirmation:") {
        let tail = after.1;
        let conv_id = extract_uuid_after(tail, "convID=");
        let step_part = tail.split_once("stepIdx=")?.1;
        let digits: String = step_part.chars().take_while(|c| c.is_ascii_digit()).collect();
        let step: u64 = digits.parse().ok()?;
        return Some((conv_id, step));
    }
    if let Some(after) = line.split_once("Tool confirmation for conversation ") {
        let tail = after.1;
        let conv_id = tail.get(0..36).filter(|s| is_uuid_like(s)).map(str::to_string);
        let step_part = tail.split_once(" step ")?.1;
        let digits: String = step_part.chars().take_while(|c| c.is_ascii_digit()).collect();
        let step: u64 = digits.parse().ok()?;
        return Some((conv_id, step));
    }
    None
}

#[derive(Debug, Clone)]
struct AgyDbConversationRow {
    conv_id: String,
    parent_id: String,
    step_count: i64,
    status: String,
    killed: i64,
    cwd: Option<String>,
}

fn load_agy_cli_db_rows(home: &Path) -> HashMap<String, AgyDbConversationRow> {
    let mut map = HashMap::new();
    let db_path = home.join(".gemini/antigravity-cli/conversation_summaries.db");
    if !db_path.is_file() {
        return map;
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY
        | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX;
    let Ok(conn) = rusqlite::Connection::open_with_flags(&db_path, flags) else {
        return map;
    };
    let _ = conn.busy_timeout(Duration::from_millis(50));
    let Ok(mut stmt) = conn.prepare(
        "SELECT conversation_id, parent_conversation_id, step_count, status, killed, workspace_uris \
         FROM conversation_summaries \
         ORDER BY last_modified_time DESC LIMIT 40",
    ) else {
        return map;
    };
    let Ok(rows) = stmt.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1).unwrap_or_default(),
            row.get::<_, i64>(2).unwrap_or(0),
            row.get::<_, String>(3).unwrap_or_default(),
            row.get::<_, i64>(4).unwrap_or(0),
            row.get::<_, String>(5).unwrap_or_default(),
        ))
    }) else {
        return map;
    };
    for (conv_id, parent_id, step_count, status, killed, ws_uris) in rows.flatten() {
        if conv_id.is_empty() {
            continue;
        }
        let cwd = first_workspace_path_from_uris(&ws_uris);
        map.insert(
            conv_id.clone(),
            AgyDbConversationRow {
                conv_id,
                parent_id,
                step_count,
                status,
                killed,
                cwd,
            },
        );
    }
    map
}

fn unescape_agy_arg(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        if let Ok(unescaped) = serde_json::from_str::<String>(trimmed) {
            let inner = unescaped.trim();
            if !inner.is_empty() {
                return inner.to_string();
            }
        }
    } else if let Some(rest) = trimmed.strip_prefix('"') {
        // Compact transcript.jsonl can truncate long double-encoded JSON strings before the
        // closing quote, leaving a leading `"` and `\"` escapes behind.
        let cleaned = rest
            .replace("\\\"", "\"")
            .replace("\\n", " ")
            .replace("\\t", " ")
            .replace("\\\\", "\\");
        let inner = cleaned.trim();
        if !inner.is_empty() {
            return inner.to_string();
        }
    }
    trimmed.to_string()
}

fn agy_tool_matches_label(name: &str, tool_label: &str) -> bool {
    if tool_label.eq_ignore_ascii_case("bash") {
        name == "run_command" || name.eq_ignore_ascii_case("bash")
    } else {
        name.eq_ignore_ascii_case(tool_label)
            || (tool_label.eq_ignore_ascii_case("edit")
                && matches!(name, "edit_file" | "write_file" | "replace_file_content"))
    }
}

fn extract_agy_tool_call_detail(tc: &Value, tool_label: &str, require_label_match: bool) -> Option<String> {
    let name = tc.get("name").and_then(Value::as_str).unwrap_or("");
    if require_label_match && !agy_tool_matches_label(name, tool_label) {
        return None;
    }
    let args = tc.get("args").or_else(|| tc.get("arguments")).unwrap_or(&Value::Null);
    let raw_detail = args
        .get("CommandLine")
        .or_else(|| args.get("command"))
        .or_else(|| args.get("Path"))
        .or_else(|| args.get("TargetFile"))
        .or_else(|| args.get("question"))
        .or_else(|| args.get("prompt"))
        .and_then(Value::as_str)?;
    let unescaped = unescape_agy_arg(raw_detail);
    let trimmed = unescaped.trim();
    if trimmed.is_empty() {
        return None;
    }
    let redacted = crate::remote_control::redact_secrets(trimmed);
    let clean = sanitize_activity_text(&redacted, 320);
    (!clean.is_empty()).then_some(clean)
}

fn inspect_agy_transcript_for_step(
    home: &Path,
    conv_id: &str,
    step: u64,
    tool_label: &str,
) -> (bool, Option<String>) {
    let tr_path = home
        .join(".gemini/antigravity-cli/brain")
        .join(conv_id)
        .join(".system_generated/logs/transcript.jsonl");
    if !tr_path.is_file() {
        return (false, None);
    }
    let lines = read_tail_lines_with_limit(&tr_path, 64 * 1024);
    let mut step_already_finished = false;
    let mut exact_detail: Option<String> = None;
    let mut fallback_detail: Option<String> = None;

    for raw in lines.into_iter().rev() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let step_idx = obj.get("step_index").and_then(Value::as_u64);
        let status = obj.get("status").and_then(Value::as_str).unwrap_or("");
        if step_idx == Some(step) && matches!(status, "DONE" | "ERROR" | "CANCELED" | "CANCELLED") {
            step_already_finished = true;
            break;
        }
        if exact_detail.is_none()
            && obj.get("type").and_then(Value::as_str) == Some("PLANNER_RESPONSE")
        {
            if let Some(tcs) = obj.get("tool_calls").and_then(Value::as_array) {
                if let Some(p) = step_idx {
                    if p >= step {
                        continue;
                    }
                    // Each tool call in PLANNER_RESPONSE at `step_index = p` executes at
                    // `p + 1 + idx` (so `tool_calls[0]` is `p + 1`, `tool_calls[1]` is `p + 2`).
                    let idx = (step - p - 1) as usize;
                    if let Some(tc) = tcs.get(idx) {
                        if let Some(d) = extract_agy_tool_call_detail(tc, tool_label, true)
                            .or_else(|| extract_agy_tool_call_detail(tc, tool_label, false))
                        {
                            exact_detail = Some(d);
                            continue;
                        }
                    }
                    if fallback_detail.is_none() {
                        for tc in tcs {
                            if let Some(d) = extract_agy_tool_call_detail(tc, tool_label, true) {
                                fallback_detail = Some(d);
                                break;
                            }
                        }
                    }
                } else if fallback_detail.is_none() {
                    for tc in tcs.iter().rev() {
                        if let Some(d) = extract_agy_tool_call_detail(tc, tool_label, true) {
                            fallback_detail = Some(d);
                            break;
                        }
                    }
                }
            }
        }
    }
    (step_already_finished, exact_detail.or(fallback_detail))
}

/// Observer B2: Antigravity CLI tool confirmation log (`~/.gemini/antigravity-cli/log/cli-*.log`).
/// Catches `run_command` / `Bash` / `Edit` / `Write` permission prompts surfaced by
/// `tool_confirmation_manager.go` even in unwrapped `agy` CLI terminal sessions where
/// `conversation_summaries.db` leaves `has_waiting_steps = 0`.
fn collect_antigravity_cli_log_waits(
    home: &Path,
    sessions: &[ActiveSessionInfo],
    live_ptys: &[LivePtyMeta],
    now: i64,
    out: &mut HashMap<(String, String), CandidateAlert>,
) {
    let log_dir = home.join(".gemini/antigravity-cli/log");
    let Ok(entries) = fs::read_dir(&log_dir) else {
        return;
    };
    let mut fresh_logs: Vec<(i64, PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else {
            continue;
        };
        if !name_str.starts_with("cli-") || !name_str.ends_with(".log") {
            continue;
        }
        let path = entry.path();
        let Some(mtime) = file_mtime_ms(&path) else {
            continue;
        };
        if now.saturating_sub(mtime) > AGY_DB_MAX_AGE_MS {
            continue;
        }
        fresh_logs.push((mtime, path));
    }
    if fresh_logs.is_empty() {
        return;
    }
    fresh_logs.sort_by(|a, b| b.0.cmp(&a.0));
    fresh_logs.truncate(AGY_LOG_MAX_FILES);

    let db_rows = load_agy_cli_db_rows(home);

    for (_mtime, log_path) in fresh_logs {
        let lines = read_tail_lines_with_limit(&log_path, AGY_LOG_TAIL_BYTES);
        if lines.is_empty() {
            continue;
        }
        let mut pending: Option<(String, u64)> = None;
        let mut log_conv_id: Option<String> = None;

        for line in &lines {
            for marker in [
                "convID=",
                "Streaming conversation ",
                "Created conversation ",
                "Forwarding user message to conversation ",
                "Sending user message to conversation ",
                "Tool confirmation for conversation ",
            ] {
                if let Some(uid) = extract_uuid_after(line, marker) {
                    // Prefer top-level conversations so subagent confirmations don't shadow the parent.
                    let is_child = db_rows
                        .get(&uid)
                        .is_some_and(|r| !r.parent_id.is_empty());
                    if !is_child {
                        log_conv_id = Some(uid);
                    } else if log_conv_id.is_none() {
                        if let Some(parent) = db_rows
                            .get(&uid)
                            .map(|r| r.parent_id.clone())
                            .filter(|p| !p.is_empty())
                        {
                            log_conv_id = Some(parent);
                        }
                    }
                }
            }
            if line.contains("CLI store manager shutting down")
                || line.contains("Language server shutting down")
            {
                pending = None;
                continue;
            }
            if let Some((tool, step)) = parse_agy_surfacing_line(line) {
                pending = Some((tool, step));
                continue;
            }
            if let Some((resolved_conv, resolved_step)) = parse_agy_confirmation_resolved_step(line) {
                if let Some((_, p_step)) = &pending {
                    if *p_step == resolved_step {
                        pending = None;
                    }
                }
                if let Some(uid) = resolved_conv {
                    let is_child = db_rows
                        .get(&uid)
                        .is_some_and(|r| !r.parent_id.is_empty());
                    if !is_child {
                        log_conv_id = Some(uid);
                    }
                }
            }
        }

        let Some((tool_label, step)) = pending else {
            continue;
        };

        // Fallback: if conv_id wasn't in the tail window, match the top-level DB row closest to `step`.
        let conv_id = log_conv_id.or_else(|| {
            db_rows
                .values()
                .filter(|r| r.parent_id.is_empty() && r.killed == 0)
                .min_by_key(|r| (r.step_count - step as i64).abs())
                .filter(|r| (r.step_count - step as i64).abs() <= 64)
                .map(|r| r.conv_id.clone())
        });
        let Some(conv_id) = conv_id else {
            continue;
        };

        // Cross-check DB row: skip killed conversations or ones that moved past `step` and went idle.
        let db_row = db_rows.get(&conv_id);
        if let Some(row) = db_row {
            if row.killed != 0 {
                continue;
            }
            if row.status.contains("IDLE") && row.step_count > (step as i64) + 1 {
                continue;
            }
        }

        // Cross-check transcript: skip if `step` already finished; otherwise enrich command detail.
        let (step_finished, detail) =
            inspect_agy_transcript_for_step(home, &conv_id, step, &tool_label);
        if step_finished {
            continue;
        }

        let cwd = db_row.and_then(|r| r.cwd.clone());
        let project = project_name_from_cwd(cwd.as_deref());
        let is_bash = tool_label.eq_ignore_ascii_case("bash");
        let command = if is_bash { detail.clone() } else { None };
        let summary = if let Some(ref d) = detail {
            sanitize_activity_text(&format!("{tool_label} · {d}"), 340)
        } else {
            sanitize_activity_text(
                &format!("{tool_label} · Waiting for confirmation (step {step})"),
                340,
            )
        };
        let terminal = lookup_session_terminal(sessions, "antigravity", &conv_id, cwd.as_deref());
        let pty_session_id = match_live_pty_for_agy(cwd.as_deref(), live_ptys);
        let (options, native_options, reason) = if pty_session_id.is_some() {
            let approve_label = if is_bash { "Yes, run command" } else { "Allow" };
            let deny_label = if is_bash { "No, cancel" } else { "Cancel" };
            (
                vec![approve_label.to_string(), deny_label.to_string()],
                vec![
                    NativeOption {
                        id: "pty:approve".into(),
                        label: approve_label.into(),
                        description: Some("Runs in terminal".into()),
                        decision: "approve".into(),
                        tone: Some("primary".into()),
                        interactive: true,
                    },
                    NativeOption {
                        id: "pty:deny".into(),
                        label: deny_label.into(),
                        description: Some("Presses Esc".into()),
                        decision: "deny".into(),
                        tone: Some("danger".into()),
                        interactive: true,
                    },
                ],
                None,
            )
        } else {
            let host = terminal
                .as_ref()
                .and_then(|t| t.host_app_name.as_deref().or(t.term_program.as_deref()))
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("your terminal");
            (
                Vec::new(),
                Vec::new(),
                Some(format!(
                    "Approve in {host} — restart agy in a new tab to approve directly from Edith."
                )),
            )
        };
        let title = if is_bash {
            "Antigravity wants to run a command".to_string()
        } else {
            format!("Antigravity needs permission ({tool_label})")
        };
        let fp = format!("agy-cli-confirm:{conv_id}:{step}");
        insert_candidate(
            out,
            CandidateAlert {
                priority: 2,
                source: "agy_cli_confirm",
                runtime: "antigravity".into(),
                session_id: conv_id,
                project,
                cwd,
                title,
                summary,
                command,
                reason,
                options,
                native_options,
                pty_session_id,
                fingerprint: fp,
                terminal,
            },
        );
    }
}

fn extract_tool_call_summary_and_options(tool_name: &str, input: &Value) -> (String, Vec<String>) {
    let mut opts = Vec::new();
    if let Some(qs) = input.get("questions").and_then(Value::as_array) {
        if let Some(first) = qs.first() {
            let q_text = first
                .get("question")
                .and_then(Value::as_str)
                .unwrap_or("Waiting for your answer");
            if let Some(raw_opts) = first.get("options").and_then(Value::as_array) {
                for o in raw_opts.iter().take(6) {
                    if let Some(s) = o.as_str() {
                        opts.push(sanitize_activity_text(s, 80));
                    } else if let Some(lbl) = o.get("label").and_then(Value::as_str) {
                        opts.push(sanitize_activity_text(lbl, 80));
                    }
                }
            }
            return (sanitize_activity_text(q_text, 320), opts);
        }
    }
    if let Some(q) = input
        .get("question")
        .or_else(|| input.get("prompt"))
        .or_else(|| input.get("plan"))
        .and_then(Value::as_str)
    {
        return (sanitize_activity_text(q, 320), opts);
    }
    (format!("Waiting on {tool_name}"), opts)
}

/// Inspects the tail of a Claude / Codex / Antigravity transcript JSONL to detect an
/// unanswered interactive tool call (`AskUserQuestion`, `ask_question`, `ExitPlanMode`, `request_user_input`).
fn detect_unanswered_transcript_tool(path: &Path) -> Option<UnansweredToolCall> {
    let lines = read_tail_lines(path);
    let mut trailing_generic_results: usize = 0;
    for raw in lines.into_iter().rev() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let kind = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let source = obj.get("source").and_then(Value::as_str).unwrap_or("");
        if kind == "SYSTEM_MESSAGE" || source == "SYSTEM_SDK" || kind == "system" {
            continue;
        }

        // Claude Code JSONL
        if kind == "assistant" {
            if trailing_generic_results > 0 {
                return None;
            }
            if let Some(content) = obj
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for blk in content.iter().rev() {
                    if blk.get("type").and_then(Value::as_str) == Some("tool_use") {
                        let name = blk.get("name").and_then(Value::as_str).unwrap_or("");
                        if matches!(name, "AskUserQuestion" | "ask_question" | "ExitPlanMode") {
                            let input = blk.get("input").unwrap_or(&Value::Null);
                            let (summary, options) =
                                extract_tool_call_summary_and_options(name, input);
                            return Some(UnansweredToolCall {
                                tool_name: name.to_string(),
                                summary,
                                options,
                            });
                        }
                    }
                }
            }
            return None;
        }
        if kind == "user" || kind == "USER_INPUT" {
            return None;
        }
        if kind == "GENERIC" {
            // Antigravity can emit multiple tool_calls in one PLANNER_RESPONSE (e.g.
            // `[update_steps, ask_question]`) where `update_steps` already wrote a GENERIC
            // result while `ask_question` is still waiting. Count trailing GENERIC results
            // and inspect the preceding PLANNER_RESPONSE only if unanswered tool calls remain.
            trailing_generic_results = trailing_generic_results.saturating_add(1);
            if trailing_generic_results > 8 {
                return None;
            }
            continue;
        }

        // Antigravity JSONL
        if kind == "PLANNER_RESPONSE" {
            if let Some(tcs) = obj.get("tool_calls").and_then(Value::as_array) {
                if trailing_generic_results >= tcs.len() {
                    return None;
                }
                for tc in tcs.iter().skip(trailing_generic_results).rev() {
                    let name = tc.get("name").and_then(Value::as_str).unwrap_or("");
                    if matches!(name, "ask_question" | "AskUserQuestion") {
                        let args = tc
                            .get("args")
                            .or_else(|| tc.get("arguments"))
                            .unwrap_or(&Value::Null);
                        let (summary, options) =
                            extract_tool_call_summary_and_options(name, args);
                        return Some(UnansweredToolCall {
                            tool_name: name.to_string(),
                            summary,
                            options,
                        });
                    }
                }
            }
            return None;
        }

        // Codex JSONL
        if kind == "response_item" {
            if trailing_generic_results > 0 {
                return None;
            }
            if let Some(pl) = obj.get("payload") {
                let ptype = pl.get("type").and_then(Value::as_str).unwrap_or("");
                if ptype == "function_call" {
                    let name = pl.get("name").and_then(Value::as_str).unwrap_or("");
                    if matches!(
                        name,
                        "AskUserQuestion" | "ask_question" | "ExitPlanMode" | "request_user_input"
                    ) {
                        let args_val = pl
                            .get("arguments")
                            .and_then(|a| {
                                if let Some(s) = a.as_str() {
                                    serde_json::from_str::<Value>(s).ok()
                                } else {
                                    Some(a.clone())
                                }
                            })
                            .unwrap_or(Value::Null);
                        let (summary, options) =
                            extract_tool_call_summary_and_options(name, &args_val);
                        return Some(UnansweredToolCall {
                            tool_name: name.to_string(),
                            summary,
                            options,
                        });
                    }
                    return None;
                }
                if ptype == "function_call_output" || ptype == "message" {
                    return None;
                }
            }
        }
    }
    None
}

/// Observer C: Transcript unanswered interactive tool calls.
fn collect_transcript_tool_waits(
    home: &Path,
    sessions: &[ActiveSessionInfo],
    now: i64,
    prev_mtimes: &mut HashMap<PathBuf, i64>,
    prev_active: &HashMap<(String, String), ActiveReconciledAlert>,
    out: &mut HashMap<(String, String), CandidateAlert>,
) {
    let mut seen_paths = HashSet::new();
    for s in sessions {
        if s.dismissed_at_ms.is_some() || now.saturating_sub(s.last_seen_ms) > ACTIVE_WAIT_MAX_AGE_MS {
            continue;
        }
        let norm_rt = normalize_runtime_id(&s.runtime);
        if !matches!(norm_rt.as_str(), "claude-code" | "codex" | "antigravity") {
            continue;
        }
        let Some(ref sid) = s.session_id.as_ref().filter(|x| !x.trim().is_empty()) else {
            continue;
        };
        if s.cwd.is_empty() || s.cwd.starts_with("desktop::") {
            continue;
        }
        let Some(path) = discover_transcript(home, &norm_rt, &s.cwd, sid) else {
            continue;
        };
        seen_paths.insert(path.clone());
        let Some(mtime) = file_mtime_ms(&path) else {
            continue;
        };
        let key = (norm_rt.clone(), (*sid).clone());
        let is_tracked_here = prev_active
            .get(&key)
            .is_some_and(|a| a.source == "transcript_tool");
        if prev_mtimes.get(&path) == Some(&mtime) && !is_tracked_here {
            continue;
        }
        prev_mtimes.insert(path.clone(), mtime);
        if let Some(call) = detect_unanswered_transcript_tool(&path) {
            let fp = format!(
                "transcript-tool:{}:{}:{:x}",
                sid,
                call.tool_name,
                stable_hash(&call.summary)
            );
            insert_candidate(
                out,
                CandidateAlert {
                    priority: 1,
                    source: "transcript_tool",
                    runtime: norm_rt,
                    session_id: (*sid).clone(),
                    project: project_name_from_cwd(Some(s.cwd.as_str())),
                    cwd: Some(s.cwd.clone()),
                    title: format!("{} asked a question", s.label),
                    summary: call.summary,
                    command: None,
                    reason: None,
                    options: call.options,
                    native_options: Vec::new(),
                    pty_session_id: None,
                    fingerprint: fp,
                    terminal: s.terminal.clone(),
                },
            );
        }
    }
    prev_mtimes.retain(|p, _| seen_paths.contains(p));
}

/// Observer D: Desktop AX waiting state & settled PTY terminal prompts.
fn collect_desktop_and_pty_waits(
    sessions: &[ActiveSessionInfo],
    live_ptys: &[LivePtyMeta],
    now: i64,
    out: &mut HashMap<(String, String), CandidateAlert>,
) {
    // D1. Desktop AX waiting state
    if let Ok(bridge) = crate::desktop_bridge::global_desktop_bridge().lock() {
        for app in bridge.running_apps(now) {
            if app.is_generating || app.activity_phase.as_deref() != Some("waiting") {
                continue;
            }
            let detail = app
                .activity_detail
                .clone()
                .or_else(|| app.feed_lines.last().cloned())
                .unwrap_or_else(|| "Waiting for your input.".to_string());
            let clean_detail = sanitize_activity_text(&detail, 320);
            if !looks_like_explicit_wait_phrase(&clean_detail) {
                continue;
            }
            let label = crate::desktop_bridge::desktop_runtime_label(&app.runtime);
            let fp = format!("desktop-wait:{}:{:x}", app.runtime, stable_hash(&clean_detail));
            insert_candidate(
                out,
                CandidateAlert {
                    priority: 4,
                    source: "desktop_wait",
                    runtime: app.runtime.clone(),
                    session_id: format!("desktop-{}", app.runtime),
                    project: app.window_title.clone(),
                    cwd: None,
                    title: format!("{label} needs input"),
                    summary: clean_detail,
                    command: None,
                    reason: None,
                    options: Vec::new(),
                    native_options: Vec::new(),
                    pty_session_id: None,
                    fingerprint: fp,
                    terminal: None,
                },
            );
        }
    }

    // D2. Settled PTY interactive prompts
    if let Ok(store) = crate::super_agent::global_live_activity().lock() {
        for entry in store.snapshot_all() {
            if entry.runtime != "pty" || (entry.feed.is_empty() && entry.pty_tail.is_empty()) {
                continue;
            }
            let last_output_ms = entry
                .feed
                .last()
                .map(|f| f.timestamp_ms)
                .filter(|&ts| ts > 0)
                .unwrap_or(entry.snapshot.since_ms);
            let age = now.saturating_sub(last_output_ms);
            if !(PTY_SETTLE_MIN_MS..=PTY_SETTLE_MAX_MS).contains(&age) {
                continue;
            }
            let tail_lines: Vec<String> = if !entry.pty_tail.is_empty() {
                entry
                    .pty_tail
                    .iter()
                    .rev()
                    .take(12)
                    .rev()
                    .cloned()
                    .collect()
            } else {
                entry
                    .feed
                    .iter()
                    .rev()
                    .take(12)
                    .rev()
                    .map(|f| f.text.clone())
                    .collect()
            };
            if !looks_like_interactive_terminal_prompt(&tail_lines) {
                continue;
            }
            let sid = entry
                .sid
                .clone()
                .unwrap_or_else(|| format!("pty-{}", entry.repo_key));
            let parsed_options = extract_pty_prompt_options(&tail_lines);
            let summary = sanitize_activity_text(&tail_lines.join(" · "), 360);
            let fp = format!("pty-prompt:{sid}:{:x}", stable_hash(&summary));
            let cwd = entry.repo_key.starts_with('/').then(|| entry.repo_key.clone());
            let terminal = lookup_session_terminal(sessions, "pty", &sid, cwd.as_deref());
            let is_live_pty = live_ptys.iter().any(|m| m.session_id == sid);
            let (pty_session_id, options, native_options, reason) = if is_live_pty {
                let approve_label = parsed_options
                    .first()
                    .cloned()
                    .unwrap_or_else(|| "Yes, continue".into());
                let deny_label = parsed_options
                    .iter()
                    .rev()
                    .find(|o| {
                        let lower = o.to_ascii_lowercase();
                        lower.contains("no") || lower.contains("cancel") || lower.contains("deny")
                    })
                    .cloned()
                    .unwrap_or_else(|| "No, cancel".into());
                (
                    Some(sid.clone()),
                    vec![approve_label.clone(), deny_label.clone()],
                    vec![
                        NativeOption {
                            id: "pty:approve".into(),
                            label: approve_label,
                            description: Some("Runs in terminal".into()),
                            decision: "approve".into(),
                            tone: Some("primary".into()),
                            interactive: true,
                        },
                        NativeOption {
                            id: "pty:deny".into(),
                            label: deny_label,
                            description: Some("Presses Esc".into()),
                            decision: "deny".into(),
                            tone: Some("danger".into()),
                            interactive: true,
                        },
                    ],
                    None,
                )
            } else {
                (
                    None,
                    Vec::new(),
                    Vec::new(),
                    Some("Review and confirm directly in your terminal.".into()),
                )
            };
            insert_candidate(
                out,
                CandidateAlert {
                    priority: 2,
                    source: "pty_prompt",
                    runtime: "pty".into(),
                    session_id: sid,
                    project: project_name_from_cwd(Some(entry.repo_key.as_str()))
                        .or_else(|| Some(entry.repo_key.clone())),
                    cwd,
                    title: "Terminal needs confirmation".into(),
                    summary,
                    command: None,
                    reason,
                    options,
                    native_options,
                    pty_session_id,
                    fingerprint: fp,
                    terminal,
                },
            );
        }
    }
}

/// Runs one deterministic reconciliation pass across all 4 observers.
pub fn reconcile_attention_once(state: &Arc<HubState>, home: &Path, now: i64) {
    let sessions: Vec<ActiveSessionInfo> = state
        .active_sessions
        .lock()
        .map(|g| g.values().cloned().collect())
        .unwrap_or_default();

    let (prev_active, mut prev_mtimes, mut dismissed) = match state.attention_reconciler.lock() {
        Ok(mut rec) => {
            rec.dismissed_fingerprints
                .retain(|_, (_, ts)| now.saturating_sub(*ts) <= DISMISS_TTL_MS);
            (
                rec.active_by_session.clone(),
                rec.transcript_mtimes.clone(),
                rec.dismissed_fingerprints.clone(),
            )
        }
        Err(_) => return,
    };

    let live_ptys = crate::live_control::discover_live_pty_sessions(&state.data_dir);
    let mut candidates: HashMap<(String, String), CandidateAlert> = HashMap::new();
    collect_active_session_waits(&sessions, now, &mut candidates);
    collect_antigravity_db_waits(home, &sessions, now, &mut candidates);
    collect_antigravity_cli_log_waits(home, &sessions, &live_ptys, now, &mut candidates);
    collect_transcript_tool_waits(home, &sessions, now, &mut prev_mtimes, &prev_active, &mut candidates);
    collect_desktop_and_pty_waits(&sessions, &live_ptys, now, &mut candidates);

    // Clear dismissal markers when a session leaves waiting state or fingerprint changes.
    dismissed.retain(|key, (fp, _)| {
        candidates
            .get(key)
            .is_some_and(|cand| cand.fingerprint == *fp)
    });

    // Snapshot current pending_permissions status by ticket_id and live pending sessions.
    let mut next_active: HashMap<(String, String), ActiveReconciledAlert> = HashMap::new();
    let mut settled_any = false;
    let mut live_pending_sessions: HashSet<(String, String)> = HashSet::new();
    let mut live_pending_repos: HashSet<String> = HashSet::new();
    let mut tickets_status: HashMap<String, String> = HashMap::new();

    if let Ok(guard) = state.pending_permissions.lock() {
        for t in guard.values() {
            tickets_status.insert(t.local_id.clone(), t.status.clone());
            if t.status == "pending" && t.expires_at_ms > now {
                live_pending_sessions.insert((normalize_runtime_id(&t.runtime), t.session_id.clone()));
                if let Some(ref rk) = t.repo_key.as_ref().filter(|s| !s.is_empty()) {
                    live_pending_repos.insert((*rk).clone());
                }
                if let Some(ref cwd) = t.cwd.as_ref().filter(|s| !s.is_empty()) {
                    live_pending_repos.insert(canonical_repo_key(Path::new(cwd)));
                }
            }
        }
    }

    // Reconcile existing tracked alerts (respect dismissals & auto-settle cleared signals).
    for (key, alert) in prev_active {
        let cur_status = tickets_status.get(&alert.ticket_id).map(String::as_str);
        match candidates.get(&key) {
            Some(cand) if cand.fingerprint == alert.fingerprint => {
                if cur_status == Some("pending") {
                    next_active.insert(key, alert);
                } else {
                    // User resolved or dismissed this exact prompt -> suppress re-emission.
                    dismissed.insert(key, (alert.fingerprint, now));
                }
            }
            _ => {
                // Signal cleared or changed (e.g., new step_count / resumed working) -> auto-settle old ticket.
                if cur_status == Some("pending") {
                    if let Ok(mut guard) = state.pending_permissions.lock() {
                        if let Some(t) = guard.get_mut(&alert.ticket_id) {
                            if t.status == "pending" {
                                t.status = "answered_elsewhere".into();
                                settled_any = true;
                            }
                        }
                    }
                    live_pending_sessions.remove(&key);
                }
            }
        }
    }

    if settled_any {
        persist_pending_alerts(state);
    }

    // Publish new alerts for any candidate without a live pending ticket and not dismissed.
    let device_name = computer_name();
    for (key, cand) in candidates {
        if next_active.contains_key(&key) || live_pending_sessions.contains(&key) {
            continue;
        }
        // Avoid double-alerting when a wrapped PTY session (`runtime = "pty"`) already has an
        // active hook/log/transcript alert for the same repo.
        if cand.source == "pty_prompt"
            && cand
                .cwd
                .as_deref()
                .map(|c| canonical_repo_key(Path::new(c)))
                .is_some_and(|rk| live_pending_repos.contains(&rk))
        {
            continue;
        }
        if dismissed
            .get(&key)
            .is_some_and(|(fp, _)| *fp == cand.fingerprint)
        {
            continue;
        }
        let ctx = QuestionAlertContext {
            reason: cand.reason.clone(),
            branch: None,
            recent_tools: Vec::new(),
            terminal: cand.terminal.clone(),
            command: cand.command.clone(),
            pty_session_id: cand.pty_session_id.clone(),
        };
        let ticket_id_opt = if !cand.native_options.is_empty()
            || matches!(cand.source, "agy_cli_confirm" | "pty_prompt")
        {
            publish_native_question_alert_with_options(
                Some(state),
                state,
                &cand.runtime,
                "AttentionReconciler",
                Some(&cand.session_id),
                cand.cwd.as_deref(),
                cand.project.as_deref(),
                cand.source,
                &cand.title,
                &cand.summary,
                cand.options,
                cand.native_options,
                ctx,
                &device_name,
            )
        } else {
            publish_native_question_alert(
                Some(state),
                state,
                &cand.runtime,
                "AttentionReconciler",
                Some(&cand.session_id),
                cand.cwd.as_deref(),
                cand.project.as_deref(),
                cand.source,
                &cand.title,
                &cand.summary,
                cand.options,
                ctx,
                &device_name,
            )
        };
        if let Some(ticket_id) = ticket_id_opt {
            next_active.insert(
                key.clone(),
                ActiveReconciledAlert {
                    fingerprint: cand.fingerprint,
                    ticket_id,
                    source: cand.source,
                    created_at_ms: now,
                },
            );
            live_pending_sessions.insert(key);
        }
    }

    if let Ok(mut rec) = state.attention_reconciler.lock() {
        rec.active_count = next_active.len();
        rec.active_by_session = next_active;
        rec.dismissed_fingerprints = dismissed;
        rec.transcript_mtimes = prev_mtimes;
        rec.last_tick_ms = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keychain::CredentialStore;
    use crate::store::{now_ms, EncryptedLocalStore};
    use std::sync::atomic::{AtomicBool, AtomicI64};
    use std::sync::Mutex;

    fn make_test_state(label: &str) -> (Arc<HubState>, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "engram-reconciler-{label}-{}-{}",
            std::process::id(),
            now_ms()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let data_dir = dir.join("data");
        fs::create_dir_all(&data_dir).unwrap();
        let store = EncryptedLocalStore::open(&data_dir.join("cache.sqlite"), [7u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: data_dir.clone(),
            credentials: CredentialStore::new(data_dir),
            store,
            socket_path: dir.join("engramd.sock"),
            http_port: None,
            local_secret: "tok".into(),
            shutdown: AtomicBool::new(false),
            device_flow: Mutex::new(None),
            last_catalog_refresh_ms: AtomicI64::new(0),
            active_sessions: Mutex::new(HashMap::new()),
            pending_drains: Mutex::new(HashMap::new()),
            pending_permissions: Mutex::new(HashMap::new()),
            attention_reconciler: Mutex::new(AttentionReconciler::default()),
            pending_steers: Mutex::new(Vec::new()),
            cloud_overview: Mutex::new(Default::default()),
            pending_remote_offer: Mutex::new(None),
            connected_remote_routes: Mutex::new(HashSet::new()),
        });
        (state, dir)
    }

    #[test]
    fn antigravity_sqlite_waiting_alerts_dedups_settles_and_rearms() {
        let (state, dir) = make_test_state("agy-sql");
        let db_dir = dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(&db_dir).unwrap();
        let db_path = db_dir.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                preview TEXT NOT NULL DEFAULT '',
                step_count INTEGER NOT NULL DEFAULT 0,
                last_modified_time TEXT NOT NULL,
                workspace_uris TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT '',
                parent_conversation_id TEXT NOT NULL DEFAULT '',
                nesting_depth INTEGER NOT NULL DEFAULT 0,
                killed INTEGER NOT NULL DEFAULT 0,
                has_waiting_steps INTEGER NOT NULL DEFAULT 0
            )",
            [],
        )
        .unwrap();
        let now = now_ms();
        let iso = "2099-01-01 00:00:00.000000+00:00";
        conn.execute(
            "INSERT INTO conversation_summaries VALUES ('conv-1','Need choice','Approve bash',12,?1,'[\"file:///repos/engram\"]','CASCADE_RUN_STATUS_RUNNING','',0,0,1)",
            rusqlite::params![iso],
        )
        .unwrap();

        reconcile_attention_once(&state, &dir, now);
        reconcile_attention_once(&state, &dir, now + 3_000);
        {
            let guard = state.pending_permissions.lock().unwrap();
            let pending: Vec<_> = guard.values().filter(|t| t.status == "pending").collect();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].runtime, "antigravity");
            assert_eq!(pending[0].session_id, "conv-1");
        }

        // Flip waiting off -> auto-settles
        conn.execute("UPDATE conversation_summaries SET has_waiting_steps = 0 WHERE conversation_id = 'conv-1'", []).unwrap();
        reconcile_attention_once(&state, &dir, now + 6_000);
        {
            let guard = state.pending_permissions.lock().unwrap();
            assert_eq!(guard.values().filter(|t| t.status == "pending").count(), 0);
            assert_eq!(guard.values().filter(|t| t.status == "answered_elsewhere").count(), 1);
        }

        // Flip waiting back on with incremented step_count -> re-arms cleanly
        conn.execute("UPDATE conversation_summaries SET has_waiting_steps = 1, step_count = 15 WHERE conversation_id = 'conv-1'", []).unwrap();
        reconcile_attention_once(&state, &dir, now + 9_000);
        {
            let guard = state.pending_permissions.lock().unwrap();
            assert_eq!(guard.values().filter(|t| t.status == "pending").count(), 1);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn transcript_unanswered_ask_question_alerts_and_settles_on_result() {
        let (state, dir) = make_test_state("transcript");
        let cwd = dir.join("repo");
        fs::create_dir_all(&cwd).unwrap();
        let slug = cwd.to_string_lossy().replace('/', "-");
        let proj = dir.join(".claude/projects").join(slug);
        fs::create_dir_all(&proj).unwrap();
        let tr = proj.join("sess-tr-1.jsonl");
        let line1 = json!({
            "type": "assistant",
            "message": {
                "content": [{
                    "type": "tool_use",
                    "id": "tu_1",
                    "name": "AskUserQuestion",
                    "input": {
                        "questions": [{
                            "question": "Ship this patch?",
                            "options": [{"label": "Yes"}, {"label": "No"}]
                        }]
                    }
                }]
            }
        });
        fs::write(&tr, format!("{line1}\n")).unwrap();
        let now = now_ms();
        state.active_sessions.lock().unwrap().insert(
            "k1".into(),
            ActiveSessionInfo {
                repo_key: cwd.to_string_lossy().to_string(),
                cwd: cwd.to_string_lossy().to_string(),
                runtime: "claude-code".into(),
                label: "Claude Code".into(),
                session_id: Some("sess-tr-1".into()),
                last_event: "PostToolUse".into(),
                last_seen_ms: now,
                recent_tools: vec![],
                last_head_sha: None,
                terminal: None,
                session_state: "working".into(),
                last_summary: None,
                subagent_count: 0,
                dismissed_at_ms: None,
            },
        );

        reconcile_attention_once(&state, &dir, now);
        assert_eq!(
            state.pending_permissions.lock().unwrap().values().filter(|t| t.status == "pending").count(),
            1
        );

        // Append user tool_result -> auto-settles
        std::thread::sleep(Duration::from_millis(20));
        let line2 = json!({
            "type": "user",
            "message": {"content": [{"type": "tool_result", "tool_use_id": "tu_1", "content": "Yes"}]}
        });
        let mut content = fs::read_to_string(&tr).unwrap();
        content.push_str(&format!("{line2}\n"));
        fs::write(&tr, content).unwrap();
        reconcile_attention_once(&state, &dir, now + 5_000);
        assert_eq!(
            state.pending_permissions.lock().unwrap().values().filter(|t| t.status == "pending").count(),
            0
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pty_settled_prompt_detector_and_reconciler_ignore_ordinary_build_output() {
        assert!(looks_like_interactive_terminal_prompt(&[
            "Hook PreToolUse:Bash requires confirmation for this command:".into(),
            "Do you want to proceed?".into(),
            "> 1. Yes".into(),
        ]));
        assert!(looks_like_interactive_terminal_prompt(&[
            "1. Yes".into(),
            "2. No".into(),
        ]));
        assert!(!looks_like_interactive_terminal_prompt(&[
            "Compiling engramd v0.1.0".into(),
            "Finished dev profile in 4.2s".into(),
        ]));

        let (state, dir) = make_test_state("pty");
        let now = now_ms();
        let pty_sid = format!("pty-test-{}", now);
        {
            let mut store = crate::super_agent::global_live_activity().lock().unwrap();
            store.record(
                format!("pty::/repos/commerce::{pty_sid}"),
                "pty".into(),
                "/repos/commerce".into(),
                Some(pty_sid.clone()),
                crate::super_agent::LiveActivitySnapshot {
                    phase: "thinking".into(),
                    detail: Some("Do you want to proceed?".into()),
                    tool: None,
                    since_ms: now - 6_000,
                    latest_feed: Some("Do you want to proceed?".into()),
                    mac_focused: false,
                },
                vec![
                    crate::super_agent::LiveFeedLine {
                        role: "tool_result".into(),
                        title: Some("Terminal".into()),
                        text: "Hook PreToolUse:Bash requires confirmation for this command:".into(),
                        timestamp_ms: now - 6_000,
                    },
                    crate::super_agent::LiveFeedLine {
                        role: "tool_result".into(),
                        title: Some("Terminal".into()),
                        text: "Do you want to proceed?".into(),
                        timestamp_ms: now - 5_000,
                    },
                ],
                now,
            );
        }
        reconcile_attention_once(&state, &dir, now);
        let found = state
            .pending_permissions
            .lock()
            .unwrap()
            .values()
            .filter(|t| t.status == "pending" && t.session_id == pty_sid)
            .count();
        assert_eq!(found, 1);

        // Clean up global store entry so other tests are unaffected
        if let Ok(mut store) = crate::super_agent::global_live_activity().lock() {
            store.prune_stale(now + 10_000_000, 1);
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn desktop_ax_waiting_alerts_and_settles_when_generating() {
        let (state, dir) = make_test_state("desktop");
        let now = now_ms();
        // Isolate global desktop bridge state so later e2e tests don't see synthetic cursor sessions.
        {
            let mut bridge = crate::desktop_bridge::global_desktop_bridge().lock().unwrap();
            bridge.record_heartbeat(
                &json!({
                    "enabled": true,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [{
                        "runtime": "cursor",
                        "bundleId": "com.todesktop.230313mzl4w4u92",
                        "pid": 1234,
                        "hasComposer": true,
                        "isGenerating": false,
                        "activityPhase": "waiting",
                        "activityDetail": "Waiting for approval to run npm test",
                        "feedLines": ["Waiting for approval to run npm test"]
                    }]
                }),
                now,
            ).unwrap();
        }
        reconcile_attention_once(&state, &dir, now);
        assert_eq!(
            state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .filter(|t| t.status == "pending" && t.runtime == "cursor")
                .count(),
            1
        );

        // Resume generating -> auto-settles
        {
            let mut bridge = crate::desktop_bridge::global_desktop_bridge().lock().unwrap();
            bridge.record_heartbeat(
                &json!({
                    "enabled": true,
                    "accessibilityTrusted": true,
                    "screenLocked": false,
                    "apps": [{
                        "runtime": "cursor",
                        "bundleId": "com.todesktop.230313mzl4w4u92",
                        "pid": 1234,
                        "hasComposer": true,
                        "isGenerating": true,
                        "activityPhase": "generating",
                        "activityDetail": "Running npm test",
                        "feedLines": []
                    }]
                }),
                now + 3_000,
            ).unwrap();
        }
        reconcile_attention_once(&state, &dir, now + 3_000);
        assert_eq!(
            state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .filter(|t| t.status == "pending" && t.runtime == "cursor")
                .count(),
            0
        );

        // Bare code mention containing "permission" must NOT trigger a desktop_wait alert.
        {
            let mut bridge = crate::desktop_bridge::global_desktop_bridge().lock().unwrap();
            bridge
                .record_heartbeat(
                    &json!({
                        "enabled": true,
                        "accessibilityTrusted": true,
                        "screenLocked": false,
                        "apps": [{
                            "runtime": "antigravity",
                            "bundleId": "com.google.antigravity",
                            "pid": 5678,
                            "hasComposer": true,
                            "isGenerating": false,
                            "activityPhase": "waiting",
                            "activityDetail": "Notification(permission_prompt)",
                            "feedLines": ["Notification(permission_prompt)"]
                        }]
                    }),
                    now + 3_500,
                )
                .unwrap();
        }
        reconcile_attention_once(&state, &dir, now + 3_500);
        assert_eq!(
            state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .filter(|t| t.status == "pending" && t.runtime == "antigravity")
                .count(),
            0
        );

        if let Ok(mut bridge) = crate::desktop_bridge::global_desktop_bridge().lock() {
            let _ = bridge.record_heartbeat(
                &json!({
                    "enabled": false,
                    "accessibilityTrusted": false,
                    "screenLocked": false,
                    "apps": []
                }),
                now + 4_000,
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn dismissal_suppresses_re_emission_until_fingerprint_changes() {
        let (state, dir) = make_test_state("dismiss");
        let now = now_ms();
        state.active_sessions.lock().unwrap().insert(
            "d1".into(),
            ActiveSessionInfo {
                repo_key: "/repos/commerce".into(),
                cwd: "/repos/commerce".into(),
                runtime: "claude-code".into(),
                label: "Claude Code".into(),
                session_id: Some("sess-dis-1".into()),
                last_event: "Notification".into(),
                last_seen_ms: now,
                recent_tools: vec![],
                last_head_sha: None,
                terminal: None,
                session_state: "waiting".into(),
                last_summary: Some("Approve bash rm -r".into()),
                subagent_count: 0,
                dismissed_at_ms: None,
            },
        );
        reconcile_attention_once(&state, &dir, now);
        let tid = state
            .pending_permissions
            .lock()
            .unwrap()
            .values()
            .find(|t| t.status == "pending")
            .unwrap()
            .local_id
            .clone();

        // User dismisses/resolves ticket
        state.pending_permissions.lock().unwrap().get_mut(&tid).unwrap().status = "decided".into();
        reconcile_attention_once(&state, &dir, now + 3_000);
        // Next tick with same summary MUST NOT re-emit
        reconcile_attention_once(&state, &dir, now + 6_000);
        assert_eq!(
            state.pending_permissions.lock().unwrap().values().filter(|t| t.status == "pending").count(),
            0
        );

        // New prompt summary -> MUST re-emit
        state.active_sessions.lock().unwrap().get_mut("d1").unwrap().last_summary =
            Some("Approve git push".into());
        reconcile_attention_once(&state, &dir, now + 9_000);
        assert_eq!(
            state.pending_permissions.lock().unwrap().values().filter(|t| t.status == "pending").count(),
            1
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn persisted_alerts_survive_reload_and_downgrade_blocking_permissions() {
        let (state, dir) = make_test_state("persist");
        let now = now_ms();
        state.pending_permissions.lock().unwrap().insert(
            "lpr_1".into(),
            crate::remote_control::LocalPermissionTicket {
                local_id: "lpr_1".into(),
                native_request_id: "nat_1".into(),
                kind: "permission".into(),
                runtime: "claude-code".into(),
                agent_label: "Claude Code".into(),
                event: "PermissionRequest".into(),
                session_id: "sid-p1".into(),
                cwd: Some("/repos/commerce".into()),
                repo_key: Some("/repos/commerce".into()),
                project: Some("commerce".into()),
                title: "Approve Bash".into(),
                summary: "rm -r __pycache__".into(),
                tool_name: "Bash".into(),
                command: Some("rm -r __pycache__".into()),
                operation: json!({"tool": "Bash"}),
                operation_digest: "abc".into(),
                cloud_request_id: None,
                cloud_decision_id: None,
                cloud_runtime_product: None,
                status: "pending".into(),
                decision: None,
                steering_note: None,
                remember_rule: false,
                created_at_ms: now,
                expires_at_ms: now + 60_000,
                decided_at_ms: None,
                reason: None,
                terminal: None,
                native_options: Vec::new(),
                permission_suggestions: Vec::new(),
                raw_tool_input: None,
                interactive_question_key: None,
                selected_option_id: None,
                custom_answer_text: None,
                interactive_answer: true,
                pty_session_id: None,
            },
        );
        persist_pending_alerts(&state);
        let loaded = crate::remote_control::load_persisted_alerts(&state.data_dir);
        let restored = loaded.get("lpr_1").expect("ticket restored");
        assert_eq!(restored.kind, "question");
        assert!(!restored.interactive_answer);
        assert!(restored.reason.as_deref().unwrap_or("").contains("restart"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn notification_permission_prompt_alerts_without_prior_ticket_and_dedups_with_one() {
        let (state, dir) = make_test_state("notif-perm");
        let cwd = dir.join("commerce");
        fs::create_dir_all(&cwd).unwrap();
        let body = json!({
            "runtime": "claude-code",
            "event": "Notification",
            "session_id": "sess-gstack-1",
            "cwd": cwd.to_string_lossy(),
            "notification_type": "permission_prompt",
            "message": "Claude needs your permission to use Bash",
            "last_assistant_message": "Only the empty-summary test needs updating."
        });
        let (status, _) = state.handle_hook(&serde_json::to_vec(&body).unwrap());
        assert_eq!(status, 200);
        {
            let guard = state.pending_permissions.lock().unwrap();
            let pending: Vec<_> = guard.values().filter(|t| t.status == "pending").collect();
            assert_eq!(pending.len(), 1);
            assert_eq!(pending[0].title, "Approval needed");
            assert!(pending[0].summary.contains("Claude needs your permission to use Bash"));
            assert!(!pending[0].summary.contains("empty-summary test"));
        }

        // Now simulate a live PermissionRequest ticket already existing within 95s for another session.
        let now = now_ms();
        state.pending_permissions.lock().unwrap().insert(
            "lpr_live_perm".into(),
            crate::remote_control::LocalPermissionTicket {
                local_id: "lpr_live_perm".into(),
                native_request_id: "nat_live_perm".into(),
                kind: "permission".into(),
                runtime: "claude-code".into(),
                agent_label: "Claude Code".into(),
                event: "PermissionRequest".into(),
                session_id: "sess-gstack-2".into(),
                cwd: Some(cwd.to_string_lossy().to_string()),
                repo_key: Some(cwd.to_string_lossy().to_string()),
                project: Some("commerce".into()),
                title: "Approve Bash".into(),
                summary: "git status".into(),
                tool_name: "Bash".into(),
                command: Some("git status".into()),
                operation: json!({"tool": "Bash"}),
                operation_digest: "def".into(),
                cloud_request_id: None,
                cloud_decision_id: None,
                cloud_runtime_product: None,
                status: "pending".into(),
                decision: None,
                steering_note: None,
                remember_rule: false,
                created_at_ms: now,
                expires_at_ms: now + 95_000,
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
        let body2 = json!({
            "runtime": "claude-code",
            "event": "Notification",
            "session_id": "sess-gstack-2",
            "cwd": cwd.to_string_lossy(),
            "notification_type": "permission_prompt",
            "message": "Claude needs your permission to use Bash",
        });
        let (status2, _) = state.handle_hook(&serde_json::to_vec(&body2).unwrap());
        assert_eq!(status2, 200);
        let count_s2 = state
            .pending_permissions
            .lock()
            .unwrap()
            .values()
            .filter(|t| t.status == "pending" && t.session_id == "sess-gstack-2")
            .count();
        assert_eq!(count_s2, 1, "must not double-alert when PermissionRequest ticket is already live");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agy_cli_log_confirmation_detects_enriches_and_auto_settles() {
        let (state, dir) = make_test_state("agy-cli-log");
        let now = now_ms();
        let conv_id = "568dd87f-577c-47bb-bbcc-84c2a1bfb224";
        let sub_id = "b4ee365c-55bf-4936-932f-450a6e104bad";

        // 1. Create Antigravity CLI DB with parent + subagent rows
        let agy_dir = dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(agy_dir.join("log")).unwrap();
        let tr_dir = agy_dir.join("brain").join(conv_id).join(".system_generated/logs");
        fs::create_dir_all(&tr_dir).unwrap();
        let db_path = agy_dir.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT,
                title TEXT,
                preview TEXT,
                step_count INTEGER,
                last_modified_time TEXT,
                workspace_uris TEXT,
                status TEXT,
                parent_conversation_id TEXT,
                nesting_depth INTEGER,
                killed INTEGER,
                has_waiting_steps INTEGER
            )",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, 'Inference', '', 6534, '2026-12-29 05:40:52+00:00', '[\"file:///repos/inference\"]', 'CASCADE_RUN_STATUS_RUNNING', '', 0, 0, 0)",
            [conv_id],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, 'Sub', '', 140, '2026-12-29 05:40:50+00:00', '[\"file:///repos/inference\"]', 'CASCADE_RUN_STATUS_RUNNING', ?2, 1, 0, 0)",
            [sub_id, conv_id],
        )
        .unwrap();
        drop(conn);

        // 2. Write transcript with PLANNER_RESPONSE containing update_steps + run_command
        let tr_path = tr_dir.join("transcript.jsonl");
        let planner = json!({
            "step_index": 6532,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {"name": "update_steps", "args": {"steps": "[]"}},
                {"name": "run_command", "args": {"CommandLine": "cd /repos/inference && git diff origin/main > /tmp/r14.diff"}}
            ]
        });
        let generic_ok = json!({
            "step_index": 6533,
            "source": "MODEL",
            "type": "GENERIC",
            "status": "DONE",
            "content": "OK"
        });
        fs::write(&tr_path, format!("{planner}\n{generic_ok}\n")).unwrap();

        // 3. Write cli log with surfaced Bash confirmation at step 6534 (plus unrelated subagent step)
        let log_path = agy_dir.join("log/cli-20261220_073418.log");
        let log_open = format!(
            "I1229 11:05:24.066 server.go:3539] Tool confirmation for conversation {conv_id} step 6506 (approved=true)\n\
             I1229 11:10:53.605 tool_confirmation_manager.go:299] Surfacing tool confirmation: \"Bash\" at step 6534\n\
             I1229 11:10:54.100 server.go:3539] Tool confirmation for conversation {sub_id} step 140 (approved=true)\n"
        );
        fs::write(&log_path, &log_open).unwrap();

        reconcile_attention_once(&state, &dir, now);
        {
            let guard = state.pending_permissions.lock().unwrap();
            let pending: Vec<_> = guard.values().filter(|t| t.status == "pending").collect();
            assert_eq!(pending.len(), 1, "expected 1 pending agy confirmation alert");
            assert_eq!(pending[0].runtime, "antigravity");
            assert_eq!(pending[0].session_id, conv_id);
            assert!(
                pending[0].summary.contains("git diff origin/main"),
                "expected enriched command in summary, got: {}",
                pending[0].summary
            );
            assert_eq!(
                pending[0].command.as_deref(),
                Some("cd /repos/inference && git diff origin/main > /tmp/r14.diff")
            );
            // Unwrapped agy session must NEVER show fake clickable confirmation buttons!
            assert!(
                pending[0].native_options.is_empty(),
                "unwrapped agy confirmation must not expose fake option rows"
            );
            assert!(!pending[0].interactive_answer);
            assert!(pending[0].pty_session_id.is_none());
            assert!(
                pending[0]
                    .reason
                    .as_deref()
                    .unwrap_or("")
                    .contains("restart agy in a new tab")
            );
        }

        // 4. Append user response for step 6534 -> auto-settles
        let mut log_closed = log_open;
        log_closed.push_str(&format!(
            "I1229 11:12:46.688 input_loop.go:1310] Responding to tool confirmation: convID={conv_id}, stepIdx=6534, approved=true\n"
        ));
        fs::write(&log_path, &log_closed).unwrap();

        reconcile_attention_once(&state, &dir, now + 3_000);
        assert_eq!(
            state
                .pending_permissions
                .lock()
                .unwrap()
                .values()
                .filter(|t| t.status == "pending")
                .count(),
            0,
            "confirmation alert must auto-settle once Responding line appears"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agy_cli_log_matches_exact_parallel_step_and_unescapes_command() {
        let dir = std::env::temp_dir().join(format!("engram-agy-par-{}", now_ms()));
        let _ = fs::remove_dir_all(&dir);
        let conv_id = "568dd87f-577c-47bb-bbcc-84c2a1bfb224";
        let tr_dir = dir
            .join(".gemini/antigravity-cli/brain")
            .join(conv_id)
            .join(".system_generated/logs");
        fs::create_dir_all(&tr_dir).unwrap();

        // Real-world Antigravity transcript shape: PLANNER_RESPONSE at step 7700 with TWO parallel
        // run_command calls (7701 = claude -p, 7702 = codex exec) whose CommandLine strings are
        // double-JSON-encoded with `\"` escapes inside outer quotes.
        let planner = json!({
            "step_index": 7700,
            "source": "MODEL",
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {
                    "name": "run_command",
                    "args": {
                        "CommandLine": "\"cd /repos/inference && claude -p --tools \\\"Read,Grep,Glob\\\" < /tmp/p.txt > /tmp/opus.md\""
                    }
                },
                {
                    "name": "run_command",
                    "args": {
                        "CommandLine": "\"codex exec --sandbox read-only -o /tmp/codex.md \\\"$(cat /tmp/p.txt)\\\" < /dev/null\""
                    }
                }
            ]
        });
        fs::write(tr_dir.join("transcript.jsonl"), format!("{planner}\n")).unwrap();

        // Step 7701 MUST resolve to tool_calls[0] (`claude -p`), NOT tool_calls[1] (`codex exec`)!
        let (done_1, detail_1) = inspect_agy_transcript_for_step(&dir, conv_id, 7701, "Bash");
        assert!(!done_1);
        let cmd_1 = detail_1.expect("step 7701 command extracted");
        assert!(
            cmd_1.contains("claude -p --tools \"Read,Grep,Glob\""),
            "expected cleanly unescaped claude command, got: {cmd_1}"
        );
        assert!(
            !cmd_1.contains("codex exec") && !cmd_1.starts_with('"') && !cmd_1.contains("\\\""),
            "must not mix sibling tool call or leak JSON escapes: {cmd_1}"
        );

        // Step 7702 MUST resolve to tool_calls[1] (`codex exec`) cleanly unescaped!
        let (done_2, detail_2) = inspect_agy_transcript_for_step(&dir, conv_id, 7702, "Bash");
        assert!(!done_2);
        let cmd_2 = detail_2.expect("step 7702 command extracted");
        assert!(
            cmd_2.contains("codex exec --sandbox read-only") && cmd_2.contains("\"$(cat /tmp/p.txt)\""),
            "expected cleanly unescaped codex command, got: {cmd_2}"
        );
        assert!(!cmd_2.starts_with('"') && !cmd_2.contains("\\\""));

        // Truncated double-encoded CommandLine (compact transcript) must also strip leading quote & escapes.
        assert_eq!(
            unescape_agy_arg("\"codex exec \\\"$(cat /tmp/p.txt)\\\" < /dev/null >..."),
            "codex exec \"$(cat /tmp/p.txt)\" < /dev/null >..."
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agy_cli_log_wrapped_pty_sends_real_approve_and_cancel_keystrokes() {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;

        // Use a short /tmp path to stay well under macOS 104-byte Unix sun_path limit.
        let dir = PathBuf::from(format!("/tmp/eg-agy-pty-{}-{}", std::process::id(), now_ms() % 100_000));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let data_dir = dir.join("d");
        fs::create_dir_all(&data_dir).unwrap();

        let store = EncryptedLocalStore::open(&data_dir.join("cache.sqlite"), [9u8; 32]).unwrap();
        let state = Arc::new(HubState {
            data_dir: data_dir.clone(),
            credentials: CredentialStore::new(data_dir.clone()),
            store,
            socket_path: data_dir.join("engramd.sock"),
            http_port: None,
            local_secret: crate::load_or_create_hub_token(&data_dir).unwrap(),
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
            connected_remote_routes: Mutex::new(HashSet::new()),
        });

        let repo_dir = dir.join("repo");
        fs::create_dir_all(&repo_dir).unwrap();
        let repo_str = repo_dir.to_string_lossy().to_string();

        // Create a live fake `edith-pty` holder socket + sidecar for `agy` in `repo_dir`.
        let pty_dir = edith_pty::pty_socket_dir(&data_dir);
        fs::create_dir_all(&pty_dir).unwrap();
        fs::set_permissions(&pty_dir, fs::Permissions::from_mode(0o700)).unwrap();
        let pty_sid = "0123456789abcdef0123456789abcdef";
        let sock_path = edith_pty::socket_path(&data_dir, pty_sid).unwrap();
        let listener = UnixListener::bind(&sock_path).unwrap();
        fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600)).unwrap();
        let meta = LivePtyMeta {
            session_id: pty_sid.into(),
            command: "/usr/local/bin/agy".into(),
            cwd: repo_str.clone(),
            started_at_ms: now_ms(),
            origin: Some("wrapped".into()),
            spawned_by: None,
            holder_proto: 2,
        };
        let meta_path = sock_path.with_extension("meta.json");
        fs::write(&meta_path, serde_json::to_vec(&meta).unwrap()).unwrap();
        fs::set_permissions(&meta_path, fs::Permissions::from_mode(0o600)).unwrap();

        let received = Arc::new(Mutex::new(Vec::<Vec<u8>>::new()));
        let received_bg = received.clone();
        let server_handle = std::thread::spawn(move || {
            // Expect: (1) discover_live_pty_sessions probe, (2) approve Input, (3) probe 2, (4) cancel Input
            listener.set_nonblocking(false).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(5);
            for _ in 0..8 {
                if std::time::Instant::now() > deadline {
                    break;
                }
                let Ok((mut conn, _)) = listener.accept() else {
                    break;
                };
                let _ = conn.set_read_timeout(Some(Duration::from_millis(250)));
                if let Ok(Some(edith_pty::ControlMessage::Input { bytes })) =
                    edith_pty::read_frame(&mut conn)
                {
                    received_bg.lock().unwrap().push(bytes);
                    if received_bg.lock().unwrap().len() >= 2 {
                        break;
                    }
                }
            }
        });

        // Set up Antigravity CLI DB + transcript + log
        let conv_id = "11111111-2222-3333-4444-555555555555";
        let agy_dir = dir.join(".gemini/antigravity-cli");
        fs::create_dir_all(agy_dir.join("log")).unwrap();
        let tr_dir = agy_dir.join("brain").join(conv_id).join(".system_generated/logs");
        fs::create_dir_all(&tr_dir).unwrap();
        let db_path = agy_dir.join("conversation_summaries.db");
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "CREATE TABLE conversation_summaries (
                conversation_id TEXT, title TEXT, preview TEXT, step_count INTEGER,
                last_modified_time TEXT, workspace_uris TEXT, status TEXT,
                parent_conversation_id TEXT, nesting_depth INTEGER, killed INTEGER, has_waiting_steps INTEGER
            )",
            [],
        )
        .unwrap();
        let ws_uri = format!("[\"file://{repo_str}\"]");
        conn.execute(
            "INSERT INTO conversation_summaries VALUES (?1, 'Repo', '', 11, '2026-12-29 12:00:00+00:00', ?2, 'CASCADE_RUN_STATUS_RUNNING', '', 0, 0, 0)",
            [conv_id, ws_uri.as_str()],
        )
        .unwrap();
        drop(conn);

        let planner = json!({
            "step_index": 10,
            "type": "PLANNER_RESPONSE",
            "status": "DONE",
            "tool_calls": [
                {"name": "run_command", "args": {"CommandLine": "\"cargo test\""}},
                {"name": "run_command", "args": {"CommandLine": "\"git status\""}}
            ]
        });
        fs::write(tr_dir.join("transcript.jsonl"), format!("{planner}\n")).unwrap();

        let log_path = agy_dir.join("log/cli-20261229_120000.log");
        fs::write(
            &log_path,
            format!(
                "I1229 12:00:01.000 server.go:1] Streaming conversation {conv_id}\n\
                 I1229 12:00:02.000 tool_confirmation_manager.go:299] Surfacing tool confirmation: \"Bash\" at step 11\n"
            ),
        )
        .unwrap();

        // 1. Reconcile -> should link pty_session_id and expose 2 interactive pty options!
        let now = now_ms();
        reconcile_attention_once(&state, &dir, now);
        let tid_1 = {
            let guard = state.pending_permissions.lock().unwrap();
            let t = guard.values().find(|t| t.status == "pending").expect("ticket 1 created");
            assert_eq!(t.pty_session_id.as_deref(), Some(pty_sid));
            assert_eq!(t.command.as_deref(), Some("cargo test"));
            assert!(t.interactive_answer);
            assert_eq!(t.native_options.len(), 2);
            assert_eq!(t.native_options[0].id, "pty:approve");
            assert!(t.native_options[0].interactive);
            assert_eq!(t.native_options[1].id, "pty:deny");
            assert!(t.native_options[1].interactive);
            t.local_id.clone()
        };

        // 2. Click "Yes, run command" -> sends `\r` over the live PTY socket and decides ticket!
        let (code_ok, _) = crate::remote_control::resolve_local_or_cloud_permission(
            &state,
            &tid_1,
            "approve",
            None,
            None,
            false,
            Some("pty:approve"),
            None,
        );
        assert_eq!(code_ok, 200);
        assert_eq!(
            state.pending_permissions.lock().unwrap().get(&tid_1).unwrap().status,
            "decided"
        );

        // 3. Step 12 surfaces -> click "No, cancel" -> sends `\x1b` over live PTY socket!
        fs::write(
            &log_path,
            format!(
                "I1229 12:00:01.000 server.go:1] Streaming conversation {conv_id}\n\
                 I1229 12:00:03.000 tool_confirmation_manager.go:299] Surfacing tool confirmation: \"Bash\" at step 12\n"
            ),
        )
        .unwrap();
        reconcile_attention_once(&state, &dir, now + 2_000);
        let tid_2 = {
            let guard = state.pending_permissions.lock().unwrap();
            let t = guard.values().find(|t| t.status == "pending").expect("ticket 2 created");
            assert_eq!(t.command.as_deref(), Some("git status"));
            t.local_id.clone()
        };
        let (code_deny, _) = crate::remote_control::resolve_local_or_cloud_permission(
            &state,
            &tid_2,
            "deny",
            None,
            None,
            false,
            Some("pty:deny"),
            None,
        );
        assert_eq!(code_deny, 200);
        let _ = server_handle.join();

        let got = received.lock().unwrap().clone();
        assert_eq!(got, vec![vec![b'\r'], vec![0x1b]]);

        // 4. If the PTY socket has vanished, resolving must fail honestly (409) and keep ticket pending!
        let _ = fs::remove_file(&sock_path);
        state.pending_permissions.lock().unwrap().get_mut(&tid_2).unwrap().status = "pending".into();
        let (code_gone, body_gone) = crate::remote_control::resolve_local_or_cloud_permission(
            &state,
            &tid_2,
            "approve",
            None,
            None,
            false,
            Some("pty:approve"),
            None,
        );
        assert_eq!(code_gone, 409);
        assert!(body_gone["error"].as_str().unwrap_or("").contains("terminal"));
        assert_eq!(
            state.pending_permissions.lock().unwrap().get(&tid_2).unwrap().status,
            "pending"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn agy_pty_prompt_and_multi_tool_ask_question_are_detected() {
        assert!(looks_like_interactive_terminal_prompt(&[
            "Requesting permission for:".into(),
            "  cd /repos/inference && git diff origin/main".into(),
            "Run this command?".into(),
            "> 1. Yes, run command".into(),
            "  2. Yes, and always allow in this conversation".into(),
            "  4. No, cancel".into(),
            "↑/↓ Navigate · tab Amend · esc to cancel".into(),
            "accept-edits · Gemini Neon · xhigh · ⚑ 1 needs you · alt+[ agents".into(),
        ]));
        let opts = extract_pty_prompt_options(&[
            "> 1. Yes, run command".into(),
            "  4. No, cancel".into(),
        ]);
        assert_eq!(opts, vec!["Yes, run command", "No, cancel"]);

        // Multi-tool PLANNER_RESPONSE where first tool (update_steps) already emitted GENERIC
        // while second tool (ask_question) is still awaiting user input.
        let dir = std::env::temp_dir().join(format!("engram-agy-multi-{}", now_ms()));
        fs::create_dir_all(&dir).unwrap();
        let tr = dir.join("transcript.jsonl");
        let p = json!({
            "type": "PLANNER_RESPONSE",
            "tool_calls": [
                {"name": "update_steps", "args": {"steps": "[]"}},
                {"name": "ask_question", "args": {"questions": [{"question": "Ship now?", "options": ["Yes", "Later"]}]}}
            ]
        });
        let g = json!({"type": "GENERIC", "status": "DONE", "content": "OK"});
        fs::write(&tr, format!("{p}\n{g}\n")).unwrap();
        let call = detect_unanswered_transcript_tool(&tr).expect("must detect trailing ask_question");
        assert_eq!(call.tool_name, "ask_question");
        assert_eq!(call.summary, "Ship now?");
        assert_eq!(call.options, vec!["Yes", "Later"]);
        let _ = fs::remove_dir_all(&dir);
    }
}

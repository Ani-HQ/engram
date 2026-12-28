//! Level-triggered Attention Reconciler.
//!
//! Instead of relying solely on edge-triggered hook events (which silently miss
//! `PreToolUse` confirmation gates, Antigravity native prompts, daemon restarts,
//! and unwrapped/PTY terminal prompts), this reconciler continuously inspects
//! authoritative waiting-state signals across every runtime:
//!   - Observer A: `active_sessions` waiting/blocked backstop (active wait events only)
//!   - Observer B: Antigravity SQLite `conversation_summaries` (`has_waiting_steps`)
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
use crate::remote_control::{
    persist_pending_alerts, publish_native_question_alert, QuestionAlertContext,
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
    options: Vec<String>,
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
        || joined.contains("allow once")
        || joined.contains("press enter to continue")
        || joined.contains("[y/n]")
        || joined.contains("(y/n)")
    {
        return true;
    }
    let has_yes = joined.contains("1. yes") || joined.contains("> 1. yes");
    let has_no = joined.contains("2. no") || joined.contains("> 2. no");
    has_yes && has_no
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
                options: Vec::new(),
                fingerprint: fp,
                terminal: s.terminal.clone(),
            },
        );
    }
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
                    options: Vec::new(),
                    fingerprint: fp,
                    terminal: None,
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
        if kind == "user" || kind == "USER_INPUT" || kind == "GENERIC" {
            return None;
        }

        // Antigravity JSONL
        if kind == "PLANNER_RESPONSE" {
            if let Some(tcs) = obj.get("tool_calls").and_then(Value::as_array) {
                for tc in tcs.iter().rev() {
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
                    options: call.options,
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
                    options: Vec::new(),
                    fingerprint: fp,
                    terminal: None,
                },
            );
        }
    }

    // D2. Settled PTY interactive prompts
    if let Ok(store) = crate::super_agent::global_live_activity().lock() {
        for entry in store.snapshot_all() {
            if entry.runtime != "pty" || entry.feed.is_empty() {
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
            let tail_lines: Vec<String> = entry
                .feed
                .iter()
                .rev()
                .take(3)
                .rev()
                .map(|f| f.text.clone())
                .collect();
            if !looks_like_interactive_terminal_prompt(&tail_lines) {
                continue;
            }
            let sid = entry
                .sid
                .clone()
                .unwrap_or_else(|| format!("pty-{}", entry.repo_key));
            let summary = sanitize_activity_text(&tail_lines.join("\n"), 360);
            let fp = format!("pty-prompt:{sid}:{:x}", stable_hash(&summary));
            insert_candidate(
                out,
                CandidateAlert {
                    priority: 2,
                    source: "pty_prompt",
                    runtime: "pty".into(),
                    session_id: sid,
                    project: project_name_from_cwd(Some(entry.repo_key.as_str()))
                        .or_else(|| Some(entry.repo_key.clone())),
                    cwd: entry.repo_key.starts_with('/').then(|| entry.repo_key.clone()),
                    title: "Terminal needs confirmation".into(),
                    summary,
                    options: Vec::new(),
                    fingerprint: fp,
                    terminal: None,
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

    let mut candidates: HashMap<(String, String), CandidateAlert> = HashMap::new();
    collect_active_session_waits(&sessions, now, &mut candidates);
    collect_antigravity_db_waits(home, now, &mut candidates);
    collect_transcript_tool_waits(home, &sessions, now, &mut prev_mtimes, &prev_active, &mut candidates);
    collect_desktop_and_pty_waits(now, &mut candidates);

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
    let mut tickets_status: HashMap<String, String> = HashMap::new();

    if let Ok(guard) = state.pending_permissions.lock() {
        for t in guard.values() {
            tickets_status.insert(t.local_id.clone(), t.status.clone());
            if t.status == "pending" && t.expires_at_ms > now {
                live_pending_sessions.insert((normalize_runtime_id(&t.runtime), t.session_id.clone()));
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
        if dismissed
            .get(&key)
            .is_some_and(|(fp, _)| *fp == cand.fingerprint)
        {
            continue;
        }
        let ctx = QuestionAlertContext {
            reason: None,
            branch: None,
            recent_tools: Vec::new(),
            terminal: cand.terminal.clone(),
        };
        if let Some(ticket_id) = publish_native_question_alert(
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
        ) {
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
}

//! Safe, bounded, incremental JSONL transcript tailing for unwrapped
//! Claude Code and Codex sessions.
//!
//! Emits `edith_proto::TranscriptBatch` payloads for `RichMobile` peers with
//! `DeviceCaps::VIEW`. All paths are validated against canonical roots and
//! symlink escapes; all titles and bodies are secret-redacted and bounded to
//! the wire limits.

use crate::remote_control::redact_secrets;
use crate::store::now_ms;
use edith_proto::{
    self as proto, MAX_RICH_FRAME_BYTES, MAX_TRANSCRIPT_BATCH, MAX_TRANSCRIPT_BODY_BYTES,
    MAX_TRANSCRIPT_ID_BYTES, MAX_TRANSCRIPT_TITLE_BYTES, TranscriptBatch, TranscriptEntry,
    TranscriptRole,
};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};

/// Max bytes read from EOF on initial attach or per incremental poll.
const MAX_TAIL_BYTES: u64 = 256 * 1024;
/// Upper bound when expanding backward on initial attach to recover real turns
/// in metadata-heavy JSONL logs (e.g. long Claude Code sessions with attachments).
const MAX_INITIAL_SCAN_BYTES: u64 = 2 * 1024 * 1024;
/// Max entries returned on initial attach (most recent N in chronological order).
const INITIAL_MAX_ENTRIES: usize = 24;
/// Max directory recursion depth when searching `~/.codex/sessions`.
const MAX_CODEX_DEPTH: usize = 5;
/// Bound total directory entries inspected during discovery so huge archives cannot stall polls.
const MAX_DISCOVERY_ENTRIES: usize = 4096;
/// Max cached `tool_use_id`/`call_id` -> tool name entries per watched session.
const MAX_TOOL_NAMES: usize = 256;
/// Conservative envelope + header + session_id overhead budget for RichMobile frames.
const FRAME_OVERHEAD_BUDGET: usize = 512;

/// Validate a provider session ID strictly as `[A-Za-z0-9_-]{1,128}`.
pub fn validate_session_id(sid: &str) -> bool {
    (1..=128).contains(&sid.len())
        && sid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// Truncate `s` to at most `max_bytes` bytes on a UTF-8 char boundary.
pub fn truncate_utf8(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    s[..s.floor_char_boundary(max_bytes)].to_string()
}

/// Redact secrets, strip ANSI CSI escapes and control characters, and truncate
/// to `MAX_TRANSCRIPT_TITLE_BYTES`.
pub fn sanitize_title(raw: &str) -> Option<String> {
    let first_pass = redact_secrets(raw);
    let mut cleaned = String::with_capacity(first_pass.len().min(MAX_TRANSCRIPT_TITLE_BYTES));
    let mut last_space = false;
    let mut chars = first_pass.chars().peekable();
    while let Some(ch) = chars.next() {
        let cp = ch as u32;
        if ch == '\x1b' {
            // Skip CSI escape sequence (e.g. `\x1b[31m`) so color codes neither
            // leak into titles nor glue onto adjacent secret tokens.
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        if ch == '\n' || ch == '\r' || ch == '\t' {
            if !last_space && !cleaned.is_empty() {
                cleaned.push(' ');
                last_space = true;
            }
            continue;
        }
        if cp < 0x20 || (0x7f..=0x9f).contains(&cp) {
            continue;
        }
        cleaned.push(ch);
        last_space = ch == ' ';
    }
    let redacted = redact_secrets(&cleaned);
    let trimmed = redacted.trim();
    if trimmed.is_empty() {
        return None;
    }
    let truncated = truncate_utf8(trimmed, MAX_TRANSCRIPT_TITLE_BYTES);
    let final_trimmed = truncated.trim();
    if final_trimmed.is_empty() {
        None
    } else {
        Some(final_trimmed.to_string())
    }
}

/// Redact secrets and truncate to `MAX_TRANSCRIPT_BODY_BYTES` on a UTF-8 char boundary.
pub fn sanitize_body(raw: &str) -> String {
    let redacted = redact_secrets(raw);
    truncate_utf8(&redacted, MAX_TRANSCRIPT_BODY_BYTES)
}

fn sanitize_id(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(MAX_TRANSCRIPT_ID_BYTES));
    for b in raw.bytes() {
        if (0x21..=0x7e).contains(&b) {
            out.push(b as char);
            if out.len() == MAX_TRANSCRIPT_ID_BYTES {
                break;
            }
        }
    }
    if out.is_empty() {
        "entry".to_string()
    } else {
        out
    }
}

fn is_unified_diff(text: &str) -> bool {
    let trimmed = text.trim_start();
    if trimmed.starts_with("diff --git ") {
        return true;
    }
    let has_hunk = trimmed.starts_with("@@ ") || trimmed.contains("\n@@ ");
    let has_headers = (trimmed.starts_with("--- ") || trimmed.contains("\n--- "))
        && (trimmed.starts_with("+++ ") || trimmed.contains("\n+++ "));
    has_hunk && has_headers
}

/// Verify `candidate` exists as a regular non-symlink file, contains no symlink
/// components below `canonical_root`, and canonicalizes inside `canonical_root`.
fn verify_contained_regular_file(canonical_root: &Path, candidate: &Path) -> Option<PathBuf> {
    // Reject symlink components anywhere strictly below the root.
    let rel = candidate.strip_prefix(canonical_root).ok()?;
    let mut cursor = canonical_root.to_path_buf();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(part) => {
                cursor.push(part);
                let meta = cursor.symlink_metadata().ok()?;
                if meta.file_type().is_symlink() {
                    return None;
                }
            }
            _ => return None,
        }
    }
    let meta = cursor.symlink_metadata().ok()?;
    if !meta.is_file() {
        return None;
    }
    let canonical = fs::canonicalize(&cursor).ok()?;
    if !canonical.starts_with(canonical_root) {
        return None;
    }
    Some(canonical)
}

/// Locate a Claude Code JSONL transcript under `$HOME/.claude/projects/`.
pub fn discover_claude_transcript(home: &Path, repo_or_cwd: &str, sid: &str) -> Option<PathBuf> {
    if !validate_session_id(sid) {
        return None;
    }
    let root = home.join(".claude").join("projects");
    let canonical_root = fs::canonicalize(&root).ok()?;
    if !canonical_root.is_dir() {
        return None;
    }
    let filename = format!("{sid}.jsonl");

    // First try deterministic encoded-cwd directories.
    if !repo_or_cwd.is_empty() {
        let encoded_slash = repo_or_cwd.replace('/', "-");
        let encoded_strict: String = repo_or_cwd
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '-' {
                    c
                } else {
                    '-'
                }
            })
            .collect();
        for dir_name in [encoded_slash.as_str(), encoded_strict.as_str()] {
            if dir_name.is_empty() || dir_name.contains("..") || dir_name.contains('/') {
                continue;
            }
            let candidate = canonical_root.join(dir_name).join(&filename);
            if let Some(verified) = verify_contained_regular_file(&canonical_root, &candidate) {
                return Some(verified);
            }
        }
    }

    // Fallback: scan immediate non-symlink subdirectories of `~/.claude/projects`.
    let entries = fs::read_dir(&canonical_root).ok()?;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in entries.take(MAX_DISCOVERY_ENTRIES).flatten() {
        let Ok(ft) = entry.file_type() else { continue };
        if ft.is_symlink() || !ft.is_dir() {
            continue;
        }
        let candidate = entry.path().join(&filename);
        let Some(verified) = verify_contained_regular_file(&canonical_root, &candidate) else {
            continue;
        };
        let modified = verified
            .symlink_metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(t, _)| modified > *t) {
            best = Some((modified, verified));
        }
    }
    best.map(|(_, p)| p)
}

/// Locate a Codex JSONL transcript under `$HOME/.codex/sessions/` (max depth 5).
pub fn discover_codex_transcript(home: &Path, sid: &str) -> Option<PathBuf> {
    if !validate_session_id(sid) {
        return None;
    }
    let root = home.join(".codex").join("sessions");
    let canonical_root = fs::canonicalize(&root).ok()?;
    if !canonical_root.is_dir() {
        return None;
    }

    let mut stack: Vec<(PathBuf, usize)> = vec![(canonical_root.clone(), 0)];
    let mut visited = 0usize;
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;

    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > MAX_DISCOVERY_ENTRIES {
                return best.map(|(_, p)| p);
            }
            let Ok(ft) = entry.file_type() else { continue };
            if ft.is_symlink() {
                continue;
            }
            let path = entry.path();
            if ft.is_dir() {
                if depth < MAX_CODEX_DEPTH {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }
            let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if !codex_filename_matches_sid(name, sid) {
                continue;
            }
            let Some(verified) = verify_contained_regular_file(&canonical_root, &path) else {
                continue;
            };
            let modified = verified
                .symlink_metadata()
                .and_then(|m| m.modified())
                .unwrap_or(std::time::UNIX_EPOCH);
            if best.as_ref().is_none_or(|(t, _)| modified > *t) {
                best = Some((modified, verified));
            }
        }
    }
    best.map(|(_, p)| p)
}

fn codex_filename_matches_sid(name: &str, sid: &str) -> bool {
    let Some(stem) = name.strip_suffix(".jsonl") else {
        return false;
    };
    if stem == sid {
        return true;
    }
    // Only match exact `<sid>.jsonl` or Codex's `rollout-<timestamp>-<sid>.jsonl`,
    // never arbitrary prefixed siblings like `other-<sid>.jsonl`.
    if let Some(rest) = stem.strip_prefix("rollout-") {
        if let Some(prefix) = rest.strip_suffix(&format!("-{sid}")) {
            return !prefix.is_empty()
                && prefix.bytes().all(|b| b.is_ascii_digit() || matches!(b, b'-' | b'_' | b'T' | b'Z' | b':' | b'.'));
        }
    }
    false
}

/// Locate an Antigravity JSONL transcript across `$HOME/.gemini/<variant>/brain/<sid>/`.
pub fn discover_antigravity_transcript(home: &Path, sid: &str) -> Option<PathBuf> {
    if !validate_session_id(sid) {
        return None;
    }
    const VARIANTS: &[&str] = &[
        "antigravity",
        "antigravity-cli",
        "antigravity-ide",
        "antigravity-unified-session",
    ];
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for variant in VARIANTS {
        let root = home.join(".gemini").join(variant).join("brain");
        let Ok(canonical_root) = fs::canonicalize(&root) else {
            continue;
        };
        if !canonical_root.is_dir() {
            continue;
        }
        let candidate = canonical_root
            .join(sid)
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        let Some(verified) = verify_contained_regular_file(&canonical_root, &candidate) else {
            continue;
        };
        let modified = verified
            .symlink_metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::UNIX_EPOCH);
        if best.as_ref().is_none_or(|(t, _)| modified > *t) {
            best = Some((modified, verified));
        }
    }
    best.map(|(_, p)| p)
}

pub fn discover_transcript(
    home: &Path,
    runtime: &str,
    repo_or_cwd: &str,
    sid: &str,
) -> Option<PathBuf> {
    match runtime {
        "claude-code" => discover_claude_transcript(home, repo_or_cwd, sid),
        "codex" => discover_codex_transcript(home, sid),
        "antigravity" => discover_antigravity_transcript(home, sid),
        _ => None,
    }
}

fn strip_xml_envelope(text: &str, open: &str, close: &str) -> Option<String> {
    let start = text.find(open)?;
    let after = &text[start + open.len()..];
    let end = after.find(close)?;
    Some(after[..end].trim().to_string())
}

fn strip_antigravity_metadata_lines(text: &str) -> String {
    let mut lines = text.lines().peekable();
    while let Some(line) = lines.peek() {
        let trimmed = line.trim();
        if trimmed.starts_with("Created At:")
            || trimmed.starts_with("Completed At:")
            || trimmed.is_empty()
        {
            lines.next();
        } else {
            break;
        }
    }
    lines.collect::<Vec<_>>().join("\n")
}

/// Parse a single Antigravity `transcript.jsonl` record into zero or one sanitized entry.
pub fn parse_antigravity_line(
    line: &[u8],
    generation: u64,
    line_offset: u64,
) -> Vec<TranscriptEntry> {
    let Ok(record) = serde_json::from_slice::<Value>(line) else {
        return Vec::new();
    };
    let source = record.get("source").and_then(Value::as_str).unwrap_or("");
    let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
    if source == "SYSTEM_SDK" || kind == "SYSTEM_MESSAGE" {
        return Vec::new();
    }
    let content = match record.get("content").and_then(Value::as_str) {
        Some(c) if !c.trim().is_empty() => c,
        _ => return Vec::new(),
    };
    let ts = record
        .get("created_at")
        .and_then(Value::as_str)
        .and_then(parse_iso8601_ms)
        .unwrap_or_else(now_ms);
    let id = make_entry_id("ag", generation, line_offset, 0);

    match kind {
        "USER_INPUT" => {
            let extracted = strip_xml_envelope(content, "<USER_REQUEST>", "</USER_REQUEST>")
                .unwrap_or_else(|| {
                    if let Some(idx) = content.find("<ADDITIONAL_METADATA>") {
                        content[..idx].trim().to_string()
                    } else {
                        content.trim().to_string()
                    }
                });
            if extracted.is_empty() {
                return Vec::new();
            }
            vec![TranscriptEntry {
                id,
                role: TranscriptRole::User,
                title: None,
                body: sanitize_body(&extracted),
                is_error: false,
                timestamp_ms: ts,
            }]
        }
        "PLANNER_RESPONSE" => vec![TranscriptEntry {
            id,
            role: TranscriptRole::Assistant,
            title: None,
            body: sanitize_body(content.trim()),
            is_error: false,
            timestamp_ms: ts,
        }],
        "GENERIC" => {
            let cleaned = strip_antigravity_metadata_lines(content);
            if cleaned.trim().is_empty() {
                return Vec::new();
            }
            let body = sanitize_body(&cleaned);
            if let Some(exit_code) = record.get("exit_code").and_then(Value::as_i64) {
                let is_error = exit_code != 0;
                let raw_title = if is_error {
                    format!("Command (exit {exit_code})")
                } else {
                    "Command".to_string()
                };
                vec![TranscriptEntry {
                    id,
                    role: TranscriptRole::ToolResult,
                    title: sanitize_title(&raw_title),
                    body,
                    is_error,
                    timestamp_ms: ts,
                }]
            } else if is_unified_diff(&body) {
                vec![TranscriptEntry {
                    id,
                    role: TranscriptRole::Diff,
                    title: sanitize_title("Diff"),
                    body,
                    is_error: false,
                    timestamp_ms: ts,
                }]
            } else {
                let label = if cleaned.trim_start().starts_with("Showing lines") {
                    "Read file"
                } else {
                    "Tool output"
                };
                vec![TranscriptEntry {
                    id,
                    role: TranscriptRole::ToolResult,
                    title: sanitize_title(label),
                    body,
                    is_error: false,
                    timestamp_ms: ts,
                }]
            }
        }
        _ => Vec::new(),
    }
}

/// Convert a proleptic Gregorian date to days since Unix epoch (1970-01-01).
fn days_from_civil(year: i64, month: u32, day: u32) -> Option<i64> {
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = (y - era * 400) as u64;
    let m = u64::from(month);
    let d = u64::from(day);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146_097 + doe as i64 - 719_468)
}

/// Parse an ISO-8601 UTC/offset timestamp string into epoch milliseconds.
fn parse_iso8601_ms(s: &str) -> Option<i64> {
    let bytes = s.trim().as_bytes();
    if bytes.len() < 19 || bytes[4] != b'-' || bytes[7] != b'-' || !matches!(bytes[10], b'T' | b' ')
    {
        return None;
    }
    let year: i64 = std::str::from_utf8(&bytes[0..4]).ok()?.parse().ok()?;
    let month: u32 = std::str::from_utf8(&bytes[5..7]).ok()?.parse().ok()?;
    let day: u32 = std::str::from_utf8(&bytes[8..10]).ok()?.parse().ok()?;
    let hour: i64 = std::str::from_utf8(&bytes[11..13]).ok()?.parse().ok()?;
    let min: i64 = std::str::from_utf8(&bytes[14..16]).ok()?.parse().ok()?;
    let sec: i64 = std::str::from_utf8(&bytes[17..19]).ok()?.parse().ok()?;
    if hour > 23 || min > 59 || sec > 60 {
        return None;
    }
    let mut idx = 19;
    let mut millis = 0i64;
    if idx < bytes.len() && bytes[idx] == b'.' {
        idx += 1;
        let start = idx;
        while idx < bytes.len() && bytes[idx].is_ascii_digit() {
            idx += 1;
        }
        let frac = &bytes[start..idx];
        let mut scale = 100i64;
        for &d in frac.iter().take(3) {
            millis += i64::from(d - b'0') * scale;
            scale /= 10;
        }
    }
    let mut offset_ms = 0i64;
    if idx < bytes.len() && bytes[idx] != b'Z' && bytes[idx] != b'z' {
        let sign = match bytes[idx] {
            b'+' => 1i64,
            b'-' => -1i64,
            _ => return None,
        };
        idx += 1;
        if idx + 2 > bytes.len() {
            return None;
        }
        let oh: i64 = std::str::from_utf8(&bytes[idx..idx + 2]).ok()?.parse().ok()?;
        idx += 2;
        if idx < bytes.len() && bytes[idx] == b':' {
            idx += 1;
        }
        let om: i64 = if idx + 2 <= bytes.len() {
            std::str::from_utf8(&bytes[idx..idx + 2]).ok()?.parse().ok()?
        } else {
            0
        };
        offset_ms = sign * (oh * 3600 + om * 60) * 1000;
    }
    let days = days_from_civil(year, month, day)?;
    let secs = days.checked_mul(86_400)? + hour * 3600 + min * 60 + sec;
    secs.checked_mul(1000)?
        .checked_add(millis)?
        .checked_sub(offset_ms)
}

fn record_timestamp_ms(record: &Value) -> i64 {
    for key in ["timestamp_ms", "timestamp", "ts"] {
        if let Some(v) = record.get(key) {
            if let Some(n) = v.as_i64() {
                if n > 0 && n < 10_000_000_000 {
                    return n.saturating_mul(1000);
                }
                if n > 0 {
                    return n;
                }
            }
            if let Some(s) = v.as_str()
                && let Some(parsed) = parse_iso8601_ms(s)
            {
                return parsed;
            }
        }
    }
    now_ms()
}

fn extract_text_content(val: &Value) -> String {
    match val {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|item| {
                item.get("text")
                    .and_then(Value::as_str)
                    .or_else(|| item.as_str())
            })
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(map) => {
            if let Some(s) = map.get("text").and_then(Value::as_str) {
                s.to_string()
            } else {
                serde_json::to_string(val).unwrap_or_default()
            }
        }
        _ => String::new(),
    }
}

fn basename_or_full(path: &str) -> &str {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(path)
}

fn format_edit_diff(input: &Value) -> Option<(String, String)> {
    let old_s = input.get("old_string").and_then(Value::as_str)?;
    let new_s = input.get("new_string").and_then(Value::as_str)?;
    let file_path = input
        .get("file_path")
        .or_else(|| input.get("path"))
        .and_then(Value::as_str)
        .unwrap_or("file");
    let mut diff = String::new();
    diff.push_str(&format!("--- {file_path}\n+++ {file_path}\n@@\n"));
    for line in old_s.lines() {
        diff.push('-');
        diff.push_str(line);
        diff.push('\n');
    }
    for line in new_s.lines() {
        diff.push('+');
        diff.push_str(line);
        diff.push('\n');
    }
    let title = format!("Edit {}", basename_or_full(file_path));
    Some((title, diff))
}

fn format_tool_use_body(name: &str, input: &Value) -> (String, String) {
    let lower = name.to_ascii_lowercase();
    if let Some(cmd) = input
        .get("command")
        .or_else(|| input.get("cmd"))
        .and_then(Value::as_str)
    {
        return (name.to_string(), cmd.to_string());
    }
    if lower == "read" || lower == "write" || lower == "notebookedit" {
        if let Some(fp) = input
            .get("file_path")
            .or_else(|| input.get("path"))
            .or_else(|| input.get("notebook_path"))
            .and_then(Value::as_str)
        {
            let title = format!("{name} {}", basename_or_full(fp));
            let body = input
                .get("content")
                .and_then(Value::as_str)
                .map(|c| {
                    if !c.is_empty() && !is_unified_diff(c) {
                        format!("{fp}\n{c}")
                    } else {
                        c.to_string()
                    }
                })
                .unwrap_or_else(|| fp.to_string());
            return (title, body);
        }
    }
    let body = match input {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        _ => serde_json::to_string(input).unwrap_or_default(),
    };
    (name.to_string(), body)
}

fn remember_tool_name(tool_names: &mut HashMap<String, String>, id: &str, name: &str) {
    if id.is_empty() || name.is_empty() {
        return;
    }
    if tool_names.len() >= MAX_TOOL_NAMES {
        tool_names.clear();
    }
    tool_names.insert(id.to_string(), name.to_string());
}

fn make_entry_id(prefix: &str, generation: u64, line_offset: u64, block_idx: usize) -> String {
    let raw = if generation == 0 {
        format!("{prefix}-{line_offset}-{block_idx}")
    } else {
        format!("{prefix}-g{generation}-{line_offset}-{block_idx}")
    };
    sanitize_id(&raw)
}

const OPERATOR_STEER_PREFIX: &str = "[Operator steering via Engram]: ";

fn strip_operator_steer_prefix(text: &str) -> &str {
    text.strip_prefix(OPERATOR_STEER_PREFIX).unwrap_or(text)
}

/// Parse a single Claude Code JSONL record into zero or more sanitized entries.
pub fn parse_claude_line(
    line: &[u8],
    generation: u64,
    line_offset: u64,
    tool_names: &mut HashMap<String, String>,
) -> Vec<TranscriptEntry> {
    let Ok(record) = serde_json::from_slice::<Value>(line) else {
        return Vec::new();
    };
    let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
    let ts = record_timestamp_ms(&record);
    let mut entries = Vec::new();

    match kind {
        "user" => {
            let content = &record["message"]["content"];
            match content {
                Value::String(text) => {
                    let clean_text = strip_operator_steer_prefix(text);
                    if !clean_text.trim().is_empty() {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cc", generation, line_offset, entries.len()),
                            role: TranscriptRole::User,
                            title: None,
                            body: sanitize_body(clean_text),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                Value::Array(blocks) => {
                    for block in blocks {
                        let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                        match btype {
                            "text" => {
                                if let Some(text) = block.get("text").and_then(Value::as_str)
                                {
                                    let clean_text = strip_operator_steer_prefix(text);
                                    if !clean_text.trim().is_empty() {
                                        entries.push(TranscriptEntry {
                                            id: make_entry_id(
                                                "cc",
                                                generation,
                                                line_offset,
                                                entries.len(),
                                            ),
                                            role: TranscriptRole::User,
                                            title: None,
                                            body: sanitize_body(clean_text),
                                            is_error: false,
                                            timestamp_ms: ts,
                                        });
                                    }
                                }
                            }
                            "tool_result" => {
                                let tool_id = block
                                    .get("tool_use_id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                let tool_name = tool_names
                                    .get(tool_id)
                                    .map(String::as_str)
                                    .unwrap_or("Tool result");
                                let is_error = block
                                    .get("is_error")
                                    .and_then(Value::as_bool)
                                    .unwrap_or(false);
                                let raw_body = extract_text_content(&block["content"]);
                                let body = sanitize_body(&raw_body);
                                let role = if !is_error && is_unified_diff(&body) {
                                    TranscriptRole::Diff
                                } else {
                                    TranscriptRole::ToolResult
                                };
                                entries.push(TranscriptEntry {
                                    id: make_entry_id("cc", generation, line_offset, entries.len()),
                                    role,
                                    title: sanitize_title(tool_name),
                                    body,
                                    is_error,
                                    timestamp_ms: ts,
                                });
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        "assistant" => {
            let content = &record["message"]["content"];
            match content {
                Value::String(text) => {
                    if !text.trim().is_empty() {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cc", generation, line_offset, entries.len()),
                            role: TranscriptRole::Assistant,
                            title: None,
                            body: sanitize_body(text),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                Value::Array(blocks) => {
                    for block in blocks {
                        let btype = block.get("type").and_then(Value::as_str).unwrap_or("");
                        match btype {
                            "text" => {
                                if let Some(text) = block.get("text").and_then(Value::as_str)
                                    && !text.trim().is_empty()
                                {
                                    entries.push(TranscriptEntry {
                                        id: make_entry_id(
                                            "cc",
                                            generation,
                                            line_offset,
                                            entries.len(),
                                        ),
                                        role: TranscriptRole::Assistant,
                                        title: None,
                                        body: sanitize_body(text),
                                        is_error: false,
                                        timestamp_ms: ts,
                                    });
                                }
                            }
                            "thinking" => {
                                if let Some(text) = block.get("thinking").and_then(Value::as_str)
                                    && !text.trim().is_empty()
                                {
                                    entries.push(TranscriptEntry {
                                        id: make_entry_id(
                                            "cc",
                                            generation,
                                            line_offset,
                                            entries.len(),
                                        ),
                                        role: TranscriptRole::Thinking,
                                        title: sanitize_title("Thinking"),
                                        body: sanitize_body(text),
                                        is_error: false,
                                        timestamp_ms: ts,
                                    });
                                }
                            }
                            "tool_use" => {
                                let name = block
                                    .get("name")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Tool");
                                let tool_id = block
                                    .get("id")
                                    .and_then(Value::as_str)
                                    .unwrap_or("");
                                remember_tool_name(tool_names, tool_id, name);
                                let input = &block["input"];
                                if name == "Edit"
                                    && let Some((title, diff)) = format_edit_diff(input)
                                {
                                    entries.push(TranscriptEntry {
                                        id: make_entry_id(
                                            "cc",
                                            generation,
                                            line_offset,
                                            entries.len(),
                                        ),
                                        role: TranscriptRole::Diff,
                                        title: sanitize_title(&title),
                                        body: sanitize_body(&diff),
                                        is_error: false,
                                        timestamp_ms: ts,
                                    });
                                } else {
                                    let (title, raw_body) = format_tool_use_body(name, input);
                                    let body = sanitize_body(&raw_body);
                                    let role = if is_unified_diff(&body) {
                                        TranscriptRole::Diff
                                    } else {
                                        TranscriptRole::ToolUse
                                    };
                                    entries.push(TranscriptEntry {
                                        id: make_entry_id(
                                            "cc",
                                            generation,
                                            line_offset,
                                            entries.len(),
                                        ),
                                        role,
                                        title: sanitize_title(&title),
                                        body,
                                        is_error: false,
                                        timestamp_ms: ts,
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
                _ => {}
            }
        }
        "system" => {
            let text = record
                .get("content")
                .or_else(|| record.get("message"))
                .map(extract_text_content)
                .unwrap_or_default();
            if !text.trim().is_empty() {
                entries.push(TranscriptEntry {
                    id: make_entry_id("cc", generation, line_offset, entries.len()),
                    role: TranscriptRole::System,
                    title: sanitize_title("System"),
                    body: sanitize_body(&text),
                    is_error: record
                        .get("is_error")
                        .and_then(Value::as_bool)
                        .unwrap_or(false),
                    timestamp_ms: ts,
                });
            }
        }
        _ => {}
    }

    entries
}

fn parse_codex_function_call(
    obj: &Value,
    generation: u64,
    line_offset: u64,
    ts: i64,
    tool_names: &mut HashMap<String, String>,
    entries: &mut Vec<TranscriptEntry>,
) {
    let name = obj
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("function_call");
    let call_id = obj.get("call_id").and_then(Value::as_str).unwrap_or("");
    remember_tool_name(tool_names, call_id, name);
    let raw_args = obj
        .get("arguments")
        .or_else(|| obj.get("input"))
        .unwrap_or(&Value::Null);
    let parsed_args = raw_args
        .as_str()
        .and_then(|s| serde_json::from_str::<Value>(s).ok());
    let arg_val = parsed_args.as_ref().unwrap_or(raw_args);
    let (title, raw_body) = format_tool_use_body(name, arg_val);
    let body = sanitize_body(&raw_body);
    let role = if is_unified_diff(&body) {
        TranscriptRole::Diff
    } else {
        TranscriptRole::ToolUse
    };
    entries.push(TranscriptEntry {
        id: make_entry_id("cx", generation, line_offset, entries.len()),
        role,
        title: sanitize_title(&title),
        body,
        is_error: false,
        timestamp_ms: ts,
    });
}

fn parse_codex_function_output(
    obj: &Value,
    generation: u64,
    line_offset: u64,
    ts: i64,
    tool_names: &HashMap<String, String>,
    entries: &mut Vec<TranscriptEntry>,
) {
    let call_id = obj.get("call_id").and_then(Value::as_str).unwrap_or("");
    let tool_name = tool_names
        .get(call_id)
        .map(String::as_str)
        .unwrap_or("Tool output");
    let output = obj.get("output").unwrap_or(&Value::Null);
    let mut is_error = obj
        .get("is_error")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let raw_body = match output {
        Value::String(s) => {
            if let Ok(parsed) = serde_json::from_str::<Value>(s) {
                if parsed
                    .pointer("/metadata/exit_code")
                    .or_else(|| parsed.get("exit_code"))
                    .and_then(Value::as_i64)
                    .is_some_and(|code| code != 0)
                {
                    is_error = true;
                }
                parsed
                    .get("output")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| s.clone())
            } else {
                s.clone()
            }
        }
        Value::Object(_) => {
            if output
                .pointer("/metadata/exit_code")
                .or_else(|| output.get("exit_code"))
                .and_then(Value::as_i64)
                .is_some_and(|code| code != 0)
            {
                is_error = true;
            }
            output
                .get("output")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| serde_json::to_string(output).unwrap_or_default())
        }
        _ => extract_text_content(output),
    };
    let body = sanitize_body(&raw_body);
    let role = if !is_error && is_unified_diff(&body) {
        TranscriptRole::Diff
    } else {
        TranscriptRole::ToolResult
    };
    entries.push(TranscriptEntry {
        id: make_entry_id("cx", generation, line_offset, entries.len()),
        role,
        title: sanitize_title(tool_name),
        body,
        is_error,
        timestamp_ms: ts,
    });
}

/// Parse a single Codex JSONL record into zero or more sanitized entries.
pub fn parse_codex_line(
    line: &[u8],
    generation: u64,
    line_offset: u64,
    tool_names: &mut HashMap<String, String>,
) -> Vec<TranscriptEntry> {
    let Ok(record) = serde_json::from_slice::<Value>(line) else {
        return Vec::new();
    };
    let kind = record.get("type").and_then(Value::as_str).unwrap_or("");
    let ts = record_timestamp_ms(&record);
    let mut entries = Vec::new();

    match kind {
        "response_item" => {
            let payload = &record["payload"];
            let ptype = payload.get("type").and_then(Value::as_str).unwrap_or("");
            match ptype {
                "function_call" | "custom_tool_call" => {
                    parse_codex_function_call(
                        payload,
                        generation,
                        line_offset,
                        ts,
                        tool_names,
                        &mut entries,
                    );
                }
                "function_call_output" | "custom_tool_call_output" => {
                    parse_codex_function_output(
                        payload,
                        generation,
                        line_offset,
                        ts,
                        tool_names,
                        &mut entries,
                    );
                }
                "reasoning" => {
                    let raw = payload
                        .get("summary")
                        .map(extract_text_content)
                        .filter(|s| !s.trim().is_empty())
                        .or_else(|| {
                            payload
                                .get("content")
                                .map(extract_text_content)
                                .filter(|s| !s.trim().is_empty())
                        });
                    if let Some(text) = raw {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cx", generation, line_offset, entries.len()),
                            role: TranscriptRole::Thinking,
                            title: sanitize_title("Thinking"),
                            body: sanitize_body(&text),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                "message" | "" => {
                    let role_str = payload.get("role").and_then(Value::as_str).unwrap_or("");
                    let role = match role_str {
                        "user" => TranscriptRole::User,
                        "assistant" => TranscriptRole::Assistant,
                        "developer" | "system" => TranscriptRole::System,
                        _ => return entries,
                    };
                    let raw = extract_text_content(&payload["content"]);
                    if !raw.trim().is_empty() {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cx", generation, line_offset, entries.len()),
                            role,
                            title: None,
                            body: sanitize_body(&raw),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                _ => {}
            }
        }
        "function_call" | "custom_tool_call" => {
            parse_codex_function_call(
                &record,
                generation,
                line_offset,
                ts,
                tool_names,
                &mut entries,
            );
        }
        "function_call_output" | "custom_tool_call_output" => {
            parse_codex_function_output(
                &record,
                generation,
                line_offset,
                ts,
                tool_names,
                &mut entries,
            );
        }
        "agent_message" => {
            let raw = record
                .get("message")
                .or_else(|| record.get("content"))
                .map(extract_text_content)
                .unwrap_or_default();
            if !raw.trim().is_empty() {
                entries.push(TranscriptEntry {
                    id: make_entry_id("cx", generation, line_offset, entries.len()),
                    role: TranscriptRole::Assistant,
                    title: None,
                    body: sanitize_body(&raw),
                    is_error: false,
                    timestamp_ms: ts,
                });
            }
        }
        "event_msg" => {
            let payload = &record["payload"];
            match payload.get("type").and_then(Value::as_str).unwrap_or("") {
                "agent_message" => {
                    let raw = payload
                        .get("message")
                        .map(extract_text_content)
                        .unwrap_or_default();
                    if !raw.trim().is_empty() {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cx", generation, line_offset, entries.len()),
                            role: TranscriptRole::Assistant,
                            title: None,
                            body: sanitize_body(&raw),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                "user_message" => {
                    let raw = payload
                        .get("message")
                        .map(extract_text_content)
                        .unwrap_or_default();
                    if !raw.trim().is_empty() {
                        entries.push(TranscriptEntry {
                            id: make_entry_id("cx", generation, line_offset, entries.len()),
                            role: TranscriptRole::User,
                            title: None,
                            body: sanitize_body(&raw),
                            is_error: false,
                            timestamp_ms: ts,
                        });
                    }
                }
                _ => {}
            }
        }
        _ => {}
    }

    entries
}

/// Split entries into valid `TranscriptBatch` payloads respecting both
/// `MAX_TRANSCRIPT_BATCH` (32), unique IDs per batch, and `MAX_RICH_FRAME_BYTES`.
pub fn split_into_batches(cursor: u64, entries: Vec<TranscriptEntry>) -> Vec<TranscriptBatch> {
    if entries.is_empty() {
        return Vec::new();
    }
    let positioned = entries.into_iter().map(|e| (cursor, e)).collect();
    split_positioned_into_batches(positioned)
}

fn split_positioned_into_batches(entries: Vec<(u64, TranscriptEntry)>) -> Vec<TranscriptBatch> {
    if entries.is_empty() {
        return Vec::new();
    }
    let max_batch_bytes = MAX_RICH_FRAME_BYTES.saturating_sub(FRAME_OVERHEAD_BUDGET);
    let mut batches = Vec::new();
    let mut current: Vec<TranscriptEntry> = Vec::new();
    let mut current_cursor: u64 = 0;
    let mut seen_ids: HashSet<String> = HashSet::new();

    for (entry_cursor, mut entry) in entries {
        // Enforce strict wire constraints defensively.
        entry.id = sanitize_id(&entry.id);
        entry.title = entry.title.as_deref().and_then(sanitize_title);
        entry.body = truncate_utf8(&entry.body, MAX_TRANSCRIPT_BODY_BYTES);

        // Deduplicate ID within the current batch if needed.
        if seen_ids.contains(&entry.id) {
            let mut suffix = 1usize;
            loop {
                let tag = format!("-{suffix}");
                let base_max = MAX_TRANSCRIPT_ID_BYTES.saturating_sub(tag.len());
                let candidate = format!("{}{tag}", truncate_utf8(&entry.id, base_max));
                if !seen_ids.contains(&candidate) {
                    entry.id = candidate;
                    break;
                }
                suffix += 1;
            }
        }

        let would_overflow_count = current.len() >= MAX_TRANSCRIPT_BATCH;
        let would_overflow_bytes = if !current.is_empty() {
            let probe = TranscriptBatch {
                cursor: entry_cursor,
                entries: {
                    let mut v = current.clone();
                    v.push(entry.clone());
                    v
                },
            };
            postcard_size_exceeds(&probe, max_batch_bytes)
        } else {
            false
        };

        if !current.is_empty() && (would_overflow_count || would_overflow_bytes) {
            batches.push(TranscriptBatch {
                cursor: current_cursor,
                entries: std::mem::take(&mut current),
            });
            seen_ids.clear();
        }

        seen_ids.insert(entry.id.clone());
        current_cursor = entry_cursor;
        current.push(entry);
    }

    if !current.is_empty() {
        batches.push(TranscriptBatch {
            cursor: current_cursor,
            entries: current,
        });
    }
    batches
}

fn postcard_size_exceeds(batch: &TranscriptBatch, limit: usize) -> bool {
    // Estimate serialized JSON/wire size conservatively using serde_json length as an
    // upper-ish bound for variable-length strings plus postcard framing margin, since
    // `engramd` does not depend on `postcard` directly.
    let approx = batch.entries.iter().fold(32usize, |acc, e| {
        acc.saturating_add(e.id.len() + 4)
            .saturating_add(e.title.as_deref().map_or(1, |t| t.len() + 4))
            .saturating_add(e.body.len() + 4)
            .saturating_add(16)
    });
    approx > limit
}

struct SessionTailState {
    path: Option<PathBuf>,
    file_id: Option<(u64, u64)>,
    offset: u64,
    checkpoint: Vec<u8>,
    skipping: bool,
    initialized: bool,
    generation: u64,
    tool_names: HashMap<String, String>,
    /// Canonical `response_item` saw user/assistant messages; suppress duplicate `event_msg` echoes.
    saw_response_item_msg: bool,
    /// Bounded recent entries for live-activity phase inference & feed summaries.
    recent_entries: std::collections::VecDeque<TranscriptEntry>,
}

impl SessionTailState {
    fn new() -> Self {
        Self {
            path: None,
            file_id: None,
            offset: 0,
            checkpoint: Vec::new(),
            skipping: false,
            initialized: false,
            generation: 0,
            tool_names: HashMap::new(),
            saw_response_item_msg: false,
            recent_entries: std::collections::VecDeque::new(),
        }
    }

    fn push_recent(&mut self, entry: &TranscriptEntry) {
        if self.recent_entries.len() >= 12 {
            self.recent_entries.pop_front();
        }
        self.recent_entries.push_back(entry.clone());
    }
}

const CHECKPOINT_BYTES: usize = 64;

fn read_checkpoint(file: &mut std::fs::File, offset: u64) -> Vec<u8> {
    if offset == 0 {
        return Vec::new();
    }
    let len = offset.min(CHECKPOINT_BYTES as u64) as usize;
    let start = offset - len as u64;
    if file.seek(SeekFrom::Start(start)).is_err() {
        return Vec::new();
    }
    let mut buf = vec![0u8; len];
    if file.read_exact(&mut buf).is_ok() {
        buf
    } else {
        Vec::new()
    }
}

fn offset_starts_mid_line(file: &mut std::fs::File, offset: u64) -> bool {
    if offset == 0 {
        return false;
    }
    if file.seek(SeekFrom::Start(offset - 1)).is_err() {
        return true;
    }
    let mut prev = [0u8; 1];
    match file.read_exact(&mut prev) {
        Ok(()) => prev[0] != b'\n',
        Err(_) => true,
    }
}

/// Incremental, bounded JSONL transcript watcher keyed by `HubMux` wire session ID.
#[derive(Default)]
pub struct TranscriptWatcher {
    sessions: HashMap<String, SessionTailState>,
}

impl TranscriptWatcher {
    pub fn new() -> Self {
        Self::default()
    }

    /// Remove tail state for wire session IDs that are no longer active.
    pub fn retain_sessions(&mut self, active_wire_ids: &HashSet<String>) {
        self.sessions.retain(|id, _| active_wire_ids.contains(id));
    }

    /// Poll a single session's transcript file.
    ///
    /// When `initial` is `true` (fresh connect or newly observed session), reads at
    /// most `MAX_TAIL_BYTES` from EOF and returns up to `INITIAL_MAX_ENTRIES` most
    /// recent entries in chronological order. Subsequent polls with `initial = false`
    /// emit only newly appended complete lines.
    pub fn poll(
        &mut self,
        home: &Path,
        wire_id: &str,
        runtime: &str,
        repo_or_cwd: &str,
        sid: &str,
        initial: bool,
    ) -> Vec<TranscriptBatch> {
        if !matches!(runtime, "claude-code" | "codex" | "antigravity") || !validate_session_id(sid) {
            return Vec::new();
        }
        let state = self
            .sessions
            .entry(wire_id.to_string())
            .or_insert_with(SessionTailState::new);

        if initial {
            state.initialized = false;
            state.file_id = None;
            state.offset = 0;
            state.checkpoint.clear();
            state.skipping = false;
            state.tool_names.clear();
            state.saw_response_item_msg = false;
        }

        // Resolve or re-resolve transcript path if missing.
        let path = match state.path.clone() {
            Some(p) if p.symlink_metadata().is_ok_and(|m| m.is_file()) => p,
            _ => match discover_transcript(home, runtime, repo_or_cwd, sid) {
                Some(p) => {
                    state.path = Some(p.clone());
                    state.file_id = None;
                    state.offset = 0;
                    state.checkpoint.clear();
                    state.skipping = false;
                    state.saw_response_item_msg = false;
                    p
                }
                None => {
                    state.path = None;
                    return Vec::new();
                }
            },
        };

        let Ok(mut file) = OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(&path)
        else {
            state.path = None;
            return Vec::new();
        };
        let Ok(meta) = file.metadata() else {
            return Vec::new();
        };
        if !meta.is_file() {
            state.path = None;
            return Vec::new();
        }

        let file_len = meta.len();
        let file_id = Some((meta.dev(), meta.ino()));
        let is_initial_read = !state.initialized;
        let checkpoint_changed = state.initialized
            && !is_initial_read
            && file_id == state.file_id
            && state.offset > 0
            && file_len >= state.offset
            && !state.checkpoint.is_empty()
            && read_checkpoint(&mut file, state.offset) != state.checkpoint;
        let rotated_or_truncated = state.initialized
            && (file_id != state.file_id || file_len < state.offset || checkpoint_changed);

        if is_initial_read {
            state.file_id = file_id;
            state.offset = file_len.saturating_sub(MAX_TAIL_BYTES);
            state.skipping = offset_starts_mid_line(&mut file, state.offset);
            state.initialized = true;
            state.checkpoint.clear();
        } else if rotated_or_truncated {
            state.file_id = file_id;
            state.generation = state.generation.saturating_add(1);
            state.tool_names.clear();
            state.saw_response_item_msg = false;
            if file_len > MAX_TAIL_BYTES {
                state.offset = file_len.saturating_sub(MAX_TAIL_BYTES);
                state.skipping = offset_starts_mid_line(&mut file, state.offset);
            } else {
                state.offset = 0;
                state.skipping = false;
            }
            state.checkpoint.clear();
        }

        if file.seek(SeekFrom::Start(state.offset)).is_err() {
            return Vec::new();
        }
        let mut buf = Vec::new();
        if let Err(err) = (&mut file).take(MAX_TAIL_BYTES).read_to_end(&mut buf) {
            if err.kind() == io::ErrorKind::NotFound {
                state.path = None;
            }
            return Vec::new();
        }
        if buf.is_empty() {
            return Vec::new();
        }

        let mut parsed: Vec<(u64, TranscriptEntry)> = Vec::new();
        for line in buf.split_inclusive(|b| *b == b'\n') {
            let complete = line.ends_with(b"\n");
            if !complete && !state.skipping && (line.len() as u64) < MAX_TAIL_BYTES {
                // Leave partial trailing line for the next poll.
                break;
            }
            let line_offset = state.offset;
            state.offset = state.offset.saturating_add(line.len() as u64);
            let line_end = state.offset;
            if state.skipping || !complete {
                state.skipping = !complete;
                continue;
            }
            let entries = match runtime {
                "claude-code" => {
                    parse_claude_line(line, state.generation, line_offset, &mut state.tool_names)
                }
                "codex" => {
                    if let Ok(rec) = serde_json::from_slice::<Value>(line) {
                        let rtype = rec.get("type").and_then(Value::as_str).unwrap_or("");
                        if rtype == "response_item"
                            && matches!(
                                rec.get("payload").and_then(|p| p.get("type")).and_then(Value::as_str),
                                Some("message") | Some("") | None
                            )
                        {
                            state.saw_response_item_msg = true;
                        } else if rtype == "event_msg"
                            && state.saw_response_item_msg
                            && matches!(
                                rec.get("payload").and_then(|p| p.get("type")).and_then(Value::as_str),
                                Some("agent_message") | Some("user_message")
                            )
                        {
                            continue;
                        }
                    }
                    parse_codex_line(line, state.generation, line_offset, &mut state.tool_names)
                }
                "antigravity" => parse_antigravity_line(line, state.generation, line_offset),
                _ => Vec::new(),
            };
            for entry in entries {
                parsed.push((line_end, entry));
            }
        }
        // Adaptive backward expansion on initial attach: if a large JSONL has
        // heavy non-display metadata (e.g. Claude attachments/api-request rows)
        // in the final 256 KiB, walk further back up to 2 MiB to fill ~24 turns.
        if is_initial_read
            && parsed.len() < INITIAL_MAX_ENTRIES
            && file_len > MAX_TAIL_BYTES
        {
            let final_offset = state.offset;
            for window in [512 * 1024u64, 1024 * 1024u64, MAX_INITIAL_SCAN_BYTES] {
                let start = file_len.saturating_sub(window);
                let mut scan_offset = start;
                let mut skipping = offset_starts_mid_line(&mut file, scan_offset);
                if file.seek(SeekFrom::Start(scan_offset)).is_err() {
                    break;
                }
                let to_read = final_offset.saturating_sub(scan_offset);
                if to_read == 0 {
                    break;
                }
                let mut wider_buf = Vec::new();
                if (&mut file).take(to_read).read_to_end(&mut wider_buf).is_err() {
                    break;
                }
                let mut wider_parsed: Vec<(u64, TranscriptEntry)> = Vec::new();
                let mut tmp_tools: HashMap<String, String> = HashMap::new();
                let mut saw_resp_msg = false;
                for line in wider_buf.split_inclusive(|b| *b == b'\n') {
                    let complete = line.ends_with(b"\n");
                    let lo = scan_offset;
                    scan_offset = scan_offset.saturating_add(line.len() as u64);
                    let le = scan_offset;
                    if skipping || !complete {
                        skipping = !complete;
                        continue;
                    }
                    let entries = match runtime {
                        "claude-code" => {
                            parse_claude_line(line, state.generation, lo, &mut tmp_tools)
                        }
                        "codex" => {
                            if let Ok(rec) = serde_json::from_slice::<Value>(line) {
                                let rtype = rec.get("type").and_then(Value::as_str).unwrap_or("");
                                if rtype == "response_item"
                                    && matches!(
                                        rec.get("payload").and_then(|p| p.get("type")).and_then(Value::as_str),
                                        Some("message") | Some("") | None
                                    )
                                {
                                    saw_resp_msg = true;
                                } else if rtype == "event_msg"
                                    && saw_resp_msg
                                    && matches!(
                                        rec.get("payload").and_then(|p| p.get("type")).and_then(Value::as_str),
                                        Some("agent_message") | Some("user_message")
                                    )
                                {
                                    continue;
                                }
                            }
                            parse_codex_line(line, state.generation, lo, &mut tmp_tools)
                        }
                        "antigravity" => parse_antigravity_line(line, state.generation, lo),
                        _ => Vec::new(),
                    };
                    for entry in entries {
                        wider_parsed.push((le, entry));
                    }
                }
                if wider_parsed.len() >= parsed.len() {
                    parsed = wider_parsed;
                    state.tool_names = tmp_tools;
                    state.saw_response_item_msg = saw_resp_msg;
                }
                if parsed.len() >= INITIAL_MAX_ENTRIES || start == 0 {
                    break;
                }
            }
            state.offset = final_offset;
        }
        state.checkpoint = read_checkpoint(&mut file, state.offset);

        if is_initial_read && parsed.len() > INITIAL_MAX_ENTRIES {
            let start = parsed.len() - INITIAL_MAX_ENTRIES;
            parsed = parsed.split_off(start);
        }
        for (_, entry) in &parsed {
            state.push_recent(entry);
        }

        split_positioned_into_batches(parsed)
    }

    /// Returns the most recent sanitized entries (oldest to newest, capped at `limit`)
    /// observed for `wire_id`, for live-activity phase & feed derivation.
    pub fn recent_entries(&self, wire_id: &str, limit: usize) -> Vec<TranscriptEntry> {
        let Some(state) = self.sessions.get(wire_id) else {
            return Vec::new();
        };
        let start = state.recent_entries.len().saturating_sub(limit);
        state.recent_entries.iter().skip(start).cloned().collect()
    }

    #[cfg(test)]
    fn cursor_for(&self, wire_id: &str) -> Option<u64> {
        self.sessions.get(wire_id).map(|s| s.offset)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use edith_proto::{DisplayProfile, Envelope, MessageBody, TranscriptExt};
    use std::io::Write;
    use std::os::unix::fs::symlink;

    struct TempDir(PathBuf);
    impl TempDir {
        fn new(label: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "engram-tw-{label}-{}-{}",
                std::process::id(),
                rand::random::<u64>()
            ));
            fs::create_dir_all(&p).unwrap();
            Self(p)
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn path_traversal_and_symlink_escape_rejected() {
        for bad in [
            "",
            "../secret",
            "a/b",
            "a\\b",
            "abc\0def",
            "has space",
            "dot.dot",
            &"a".repeat(129),
        ] {
            assert!(!validate_session_id(bad), "expected reject for {bad:?}");
        }
        assert!(validate_session_id("abc-123_XYZ"));
        assert!(validate_session_id(&"a".repeat(128)));

        let home = TempDir::new("symlink");
        let outside = TempDir::new("outside");
        let secret_file = outside.0.join("secret.jsonl");
        fs::write(&secret_file, "{\"type\":\"user\",\"message\":{\"content\":\"secret\"}}\n")
            .unwrap();

        let claude_proj = home.0.join(".claude/projects/-Users-dev-repo");
        fs::create_dir_all(&claude_proj).unwrap();
        // Direct symlink file pointing outside root.
        symlink(&secret_file, claude_proj.join("escape-file.jsonl")).unwrap();
        assert!(
            discover_claude_transcript(&home.0, "/Users/dev/repo", "escape-file").is_none(),
            "symlink file must be rejected"
        );
        // Symlinked directory pointing outside root.
        symlink(&outside.0, home.0.join(".claude/projects/-Users-dev-link")).unwrap();
        assert!(
            discover_claude_transcript(&home.0, "/Users/dev/link", "secret").is_none(),
            "symlink subdir must be rejected"
        );
        // Valid regular file inside root is discovered.
        let valid_file = claude_proj.join("valid-sid_1.jsonl");
        fs::write(&valid_file, "{}\n").unwrap();
        let found = discover_claude_transcript(&home.0, "/Users/dev/repo", "valid-sid_1")
            .expect("valid file should be found");
        assert_eq!(found, fs::canonicalize(&valid_file).unwrap());
        // Fallback scan when cwd doesn't match encoded directory.
        let fallback = discover_claude_transcript(&home.0, "/other/path", "valid-sid_1")
            .expect("fallback scan should find valid file");
        assert_eq!(fallback, fs::canonicalize(&valid_file).unwrap());

        // Codex symlink escape rejected and regular nested file discovered.
        let codex_dir = home.0.join(".codex/sessions/2026/12/25");
        fs::create_dir_all(&codex_dir).unwrap();
        symlink(&secret_file, codex_dir.join("rollout-escape-cx.jsonl")).unwrap();
        assert!(discover_codex_transcript(&home.0, "escape-cx").is_none());
        let codex_file = codex_dir.join("rollout-2026-cx-valid-42.jsonl");
        fs::write(&codex_file, "{}\n").unwrap();
        let found_cx = discover_codex_transcript(&home.0, "cx-valid-42")
            .expect("codex file should be found");
        assert_eq!(found_cx, fs::canonicalize(&codex_file).unwrap());
    }

    #[test]
    fn secret_redaction_in_title_and_body() {
        let sk = "sk-1234567890abcdefghijklmnop";
        let ghp = "ghp_1234567890ABCDEFGHIJKLMNOP";
        let title_raw = format!("Run\nwith\x07\t{sk} and\x1b[31m{ghp}");
        let title = sanitize_title(&title_raw).unwrap();
        assert!(!title.contains(sk));
        assert!(!title.contains(ghp));
        assert!(title.contains("REDACTED"));
        assert!(!title.chars().any(|c| (c as u32) < 0x20 || (0x7f..=0x9f).contains(&(c as u32))));
        assert!(title.len() <= MAX_TRANSCRIPT_TITLE_BYTES);

        // Multi-byte UTF-8 truncation boundary.
        let emoji_title = "🦀".repeat(60);
        let t = sanitize_title(&emoji_title).unwrap();
        assert!(t.len() <= MAX_TRANSCRIPT_TITLE_BYTES);

        let body_raw = format!(
            "Authorization: Bearer abcdefghijklmnopqrstuvwx\nOPENAI_API_KEY=supersecretvalue123\n{}",
            "🦀".repeat(2500)
        );
        let body = sanitize_body(&body_raw);
        assert!(!body.contains("abcdefghijklmnopqrstuvwx"));
        assert!(!body.contains("supersecretvalue123"));
        assert!(body.contains("REDACTED"));
        assert!(body.len() <= MAX_TRANSCRIPT_BODY_BYTES);
    }

    #[test]
    fn claude_code_jsonl_parsing_diff_and_truncation() {
        let mut names = HashMap::new();
        let user = br#"{"type":"user","timestamp":"2026-12-25T08:00:00.123Z","message":{"role":"user","content":"Fix the bug"}}"#;
        let e_user = parse_claude_line(user, 0, 0, &mut names);
        assert_eq!(e_user.len(), 1);
        assert_eq!(e_user[0].role, TranscriptRole::User);
        assert_eq!(e_user[0].body, "Fix the bug");
        assert!(e_user[0].timestamp_ms > 0);

        let assistant = br#"{"type":"assistant","timestamp":"2026-12-25T08:00:01Z","message":{"content":[{"type":"thinking","thinking":"Inspecting code"},{"type":"text","text":"I will run tests."},{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"cargo test"}},{"type":"tool_use","id":"toolu_2","name":"Edit","input":{"file_path":"/tmp/foo.rs","old_string":"let a = 1;","new_string":"let a = 2;"}}]}}"#;
        let e_asst = parse_claude_line(assistant, 0, 100, &mut names);
        assert_eq!(e_asst.len(), 4);
        assert_eq!(e_asst[0].role, TranscriptRole::Thinking);
        assert_eq!(e_asst[1].role, TranscriptRole::Assistant);
        assert_eq!(e_asst[2].role, TranscriptRole::ToolUse);
        assert_eq!(e_asst[2].title.as_deref(), Some("Bash"));
        assert_eq!(e_asst[2].body, "cargo test");
        assert_eq!(e_asst[3].role, TranscriptRole::Diff);
        assert_eq!(e_asst[3].title.as_deref(), Some("Edit foo.rs"));
        assert!(e_asst[3].body.contains("-let a = 1;"));
        assert!(e_asst[3].body.contains("+let a = 2;"));

        let err_res = br#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","is_error":true,"content":"test failed"}]}}"#;
        let e_err = parse_claude_line(err_res, 0, 200, &mut names);
        assert_eq!(e_err.len(), 1);
        assert_eq!(e_err[0].role, TranscriptRole::ToolResult);
        assert_eq!(e_err[0].title.as_deref(), Some("Bash"));
        assert!(e_err[0].is_error);

        let diff_res = br#"{"type":"user","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new"}]}}"#;
        let e_diff = parse_claude_line(diff_res, 0, 300, &mut names);
        assert_eq!(e_diff.len(), 1);
        assert_eq!(e_diff[0].role, TranscriptRole::Diff);
    }

    #[test]
    fn codex_jsonl_parsing_and_batch_splitting() {
        let mut names = HashMap::new();
        let user = br#"{"type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Check git status"}]}}"#;
        let e_user = parse_codex_line(user, 0, 0, &mut names);
        assert_eq!(e_user.len(), 1);
        assert_eq!(e_user[0].role, TranscriptRole::User);

        let fc = br#"{"type":"function_call","name":"shell","call_id":"call_1","arguments":"{\"command\":\"git diff\"}"}"#;
        let e_fc = parse_codex_line(fc, 0, 50, &mut names);
        assert_eq!(e_fc.len(), 1);
        assert_eq!(e_fc[0].role, TranscriptRole::ToolUse);
        assert_eq!(e_fc[0].title.as_deref(), Some("shell"));
        assert_eq!(e_fc[0].body, "git diff");

        let fco = br#"{"type":"function_call_output","call_id":"call_1","output":"diff --git a/a.rs b/a.rs\n--- a/a.rs\n+++ b/a.rs\n@@ -1 +1 @@\n-x\n+y"}"#;
        let e_fco = parse_codex_line(fco, 0, 100, &mut names);
        assert_eq!(e_fco.len(), 1);
        assert_eq!(e_fco[0].role, TranscriptRole::Diff);
        assert_eq!(e_fco[0].title.as_deref(), Some("shell"));

        let am = br#"{"type":"agent_message","message":"All clean."}"#;
        let e_am = parse_codex_line(am, 0, 150, &mut names);
        assert_eq!(e_am.len(), 1);
        assert_eq!(e_am[0].role, TranscriptRole::Assistant);
        assert_eq!(e_am[0].body, "All clean.");

        // Batch splitting: 40 entries -> 2 batches (32 + 8), both valid on the wire.
        let many: Vec<TranscriptEntry> = (0..40)
            .map(|i| TranscriptEntry {
                id: format!("dup-id"),
                role: TranscriptRole::Assistant,
                title: Some("Note".into()),
                body: format!("entry {i}"),
                is_error: false,
                timestamp_ms: i,
            })
            .collect();
        let batches = split_into_batches(999, many);
        assert_eq!(batches.len(), 2);
        assert_eq!(batches[0].entries.len(), 32);
        assert_eq!(batches[1].entries.len(), 8);
        for batch in batches {
            let env = Envelope {
                session_id: "s".repeat(96),
                session_epoch: 1,
                seq: 1,
                timestamp_ms: 1,
                body: MessageBody::Transcript(TranscriptExt::Batch(batch)),
            };
            assert!(proto::encode_envelope(&env, DisplayProfile::RichMobile).is_ok());
        }

        // Size budget splitting: 10 x 8 KiB entries must split across multiple frames (< 48 KiB each).
        let huge: Vec<TranscriptEntry> = (0..10)
            .map(|i| TranscriptEntry {
                id: format!("big-{i}"),
                role: TranscriptRole::Assistant,
                title: None,
                body: "x".repeat(MAX_TRANSCRIPT_BODY_BYTES),
                is_error: false,
                timestamp_ms: i,
            })
            .collect();
        let huge_batches = split_into_batches(5000, huge);
        assert!(huge_batches.len() >= 2);
        for batch in huge_batches {
            let env = Envelope {
                session_id: "s".repeat(96),
                session_epoch: 1,
                seq: 1,
                timestamp_ms: 1,
                body: MessageBody::Transcript(TranscriptExt::Batch(batch)),
            };
            assert!(proto::encode_envelope(&env, DisplayProfile::RichMobile).is_ok());
        }
    }

    #[test]
    fn incremental_tail_cursor_and_file_truncation_reset() {
        let home = TempDir::new("tail");
        let proj = home.0.join(".claude/projects/-tmp-demo");
        fs::create_dir_all(&proj).unwrap();
        let file_path = proj.join("sess-1.jsonl");
        let mut watcher = TranscriptWatcher::new();

        // Missing file is quietly swallowed.
        assert!(watcher
            .poll(&home.0, "w1", "claude-code", "/tmp/demo", "missing-sid", true)
            .is_empty());

        // Write 30 entries -> initial read returns last 24 in chronological order.
        let mut f = File::create(&file_path).unwrap();
        for i in 0..30 {
            writeln!(
                f,
                r#"{{"type":"assistant","message":{{"content":"msg-{i}"}}}}"#
            )
            .unwrap();
        }
        drop(f);

        let initial = watcher.poll(&home.0, "w1", "claude-code", "/tmp/demo", "sess-1", true);
        let initial_entries: Vec<_> = initial.into_iter().flat_map(|b| b.entries).collect();
        assert_eq!(initial_entries.len(), INITIAL_MAX_ENTRIES);
        assert_eq!(initial_entries.first().unwrap().body, "msg-6");
        assert_eq!(initial_entries.last().unwrap().body, "msg-29");
        let cursor1 = watcher.cursor_for("w1").unwrap();

        // No change -> empty.
        assert!(watcher
            .poll(&home.0, "w1", "claude-code", "/tmp/demo", "sess-1", false)
            .is_empty());

        // Append partial line -> ignored until newline completes it.
        let mut f = OpenOptions::new().append(true).open(&file_path).unwrap();
        f.write_all(br#"{"type":"assistant","message":{"content":"msg-30"}}"#)
            .unwrap();
        drop(f);
        assert!(watcher
            .poll(&home.0, "w1", "claude-code", "/tmp/demo", "sess-1", false)
            .is_empty());

        let mut f = OpenOptions::new().append(true).open(&file_path).unwrap();
        f.write_all(b"\n").unwrap();
        drop(f);
        let inc = watcher.poll(&home.0, "w1", "claude-code", "/tmp/demo", "sess-1", false);
        assert_eq!(inc.len(), 1);
        assert_eq!(inc[0].entries.len(), 1);
        assert_eq!(inc[0].entries[0].body, "msg-30");
        assert!(inc[0].cursor > cursor1);

        // Truncate/rewrite file smaller than offset -> resets to 0 with new generation ID.
        fs::write(
            &file_path,
            r#"{"type":"assistant","message":{"content":"fresh-after-truncate"}}"#.to_string()
                + "\n",
        )
        .unwrap();
        let after_trunc = watcher.poll(&home.0, "w1", "claude-code", "/tmp/demo", "sess-1", false);
        assert_eq!(after_trunc.len(), 1);
        assert_eq!(after_trunc[0].entries.len(), 1);
        assert_eq!(after_trunc[0].entries[0].body, "fresh-after-truncate");
        assert!(after_trunc[0].entries[0].id.contains("-g1-"));
    }

    #[test]
    fn codex_sid_boundary_and_same_inode_rewrite_and_dedup() {
        assert!(codex_filename_matches_sid("rollout-2026-cx-valid-42.jsonl", "cx-valid-42"));
        assert!(codex_filename_matches_sid("rollout-2026-12-25T10-00-00-cx-valid-42.jsonl", "cx-valid-42"));
        assert!(codex_filename_matches_sid("cx-valid-42.jsonl", "cx-valid-42"));
        assert!(!codex_filename_matches_sid("other-cx-valid-42.jsonl", "cx-valid-42"));
        assert!(!codex_filename_matches_sid("rollout-2026-other-cx-valid-42.jsonl", "cx-valid-42"));
        assert!(!codex_filename_matches_sid("rollout-2026-cx-valid-421.jsonl", "cx-valid-42"));
        assert!(!codex_filename_matches_sid("rollout-2026-cx-valid-42-extra.jsonl", "cx-valid-42"));

        let home = TempDir::new("codex-edge");
        let dir = home.0.join(".codex/sessions/2026/12/25");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-2026-cx-valid-42.jsonl");
        let line1 = r#"{"type":"response_item","timestamp":10,"payload":{"type":"message","role":"assistant","content":"hello"}}"#;
        let line2 = r#"{"type":"event_msg","timestamp":11,"payload":{"type":"agent_message","message":"hello"}}"#;
        fs::write(&path, format!("{line1}\n{line2}\n")).unwrap();

        let mut watcher = TranscriptWatcher::new();
        let first = watcher.poll(&home.0, "w-cx", "codex", "/tmp", "cx-valid-42", true);
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].entries.len(), 1);
        assert_eq!(first[0].entries[0].body, "hello");

        // Same-inode overwrite to equal/greater length triggers checkpoint mismatch & generation bump.
        let replacement = format!(
            "{}\n{}\n",
            r#"{"type":"response_item","timestamp":20,"payload":{"type":"message","role":"assistant","content":"completely-different-content-0123456789"}}"#,
            r#"{"type":"response_item","timestamp":21,"payload":{"type":"message","role":"assistant","content":"second-turn-after-same-inode-overwrite-0123456789"}}"#,
        );
        assert!(replacement.len() > line1.len() + line2.len() + 2);
        let mut f = OpenOptions::new()
            .write(true)
            .truncate(true)
            .open(&path)
            .unwrap();
        f.write_all(replacement.as_bytes()).unwrap();
        drop(f);
        let second = watcher.poll(&home.0, "w-cx", "codex", "/tmp", "cx-valid-42", false);
        assert_eq!(second.len(), 1);
        assert_eq!(second[0].entries.len(), 2);
        assert!(second[0].entries[0].id.contains("-g1-"));
    }

    #[test]
    fn antigravity_transcript_discovery_parsing_and_adaptive_initial_scan() {
        let home = TempDir::new("agy");
        let log_dir = home
            .0
            .join(".gemini/antigravity/brain/agy-sess-1/.system_generated/logs");
        fs::create_dir_all(&log_dir).unwrap();
        let path = log_dir.join("transcript.jsonl");
        let lines = [
            r#"{"source":"SYSTEM_SDK","type":"SYSTEM_MESSAGE","content":"ignore me","created_at":"2026-12-27T04:00:00Z"}"#,
            r#"{"source":"USER_EXPLICIT","type":"USER_INPUT","content":"<USER_REQUEST>\nFix streaming\n</USER_REQUEST>\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>","created_at":"2026-12-27T04:00:01Z"}"#,
            r#"{"source":"MODEL","type":"PLANNER_RESPONSE","content":"Checking sk-1234567890abcdefghijklmnop now.","created_at":"2026-12-27T04:00:02Z"}"#,
            r#"{"source":"MODEL","type":"GENERIC","exit_code":1,"content":"Created At: 2026-12-27\nCompleted At: 2026-12-27\nCommand failed","created_at":"2026-12-27T04:00:03Z"}"#,
        ];
        fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();

        let mut watcher = TranscriptWatcher::new();
        let batches = watcher.poll(&home.0, "w-agy", "antigravity", "/repo", "agy-sess-1", true);
        assert_eq!(batches.len(), 1);
        let entries = &batches[0].entries;
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].role, TranscriptRole::User);
        assert_eq!(entries[0].body, "Fix streaming");
        assert_eq!(entries[1].role, TranscriptRole::Assistant);
        assert!(!entries[1].body.contains("sk-1234567890abcdefghijklmnop"));
        assert_eq!(entries[2].role, TranscriptRole::ToolResult);
        assert!(entries[2].is_error);
        assert_eq!(entries[2].title.as_deref(), Some("Command (exit 1)"));

        // Adaptive backward scan recovers real Claude turns hidden behind >300 KiB of metadata.
        let cc_dir = home.0.join(".claude/projects/-repo");
        fs::create_dir_all(&cc_dir).unwrap();
        let cc_path = cc_dir.join("cc-big-1.jsonl");
        let mut content = String::new();
        content.push_str(
            r#"{"type":"user","timestamp":"2026-12-27T04:00:00Z","message":{"role":"user","content":"Earlier user question"}}"#,
        );
        content.push('\n');
        content.push_str(
            r#"{"type":"assistant","timestamp":"2026-12-27T04:00:01Z","message":{"role":"assistant","content":[{"type":"text","text":"Earlier assistant reply"}]}}"#,
        );
        content.push('\n');
        let filler = format!(
            "{{\"type\":\"attachment\",\"pad\":\"{}\"}}\n",
            "x".repeat(2000)
        );
        for _ in 0..170 {
            content.push_str(&filler);
        }
        fs::write(&cc_path, content).unwrap();
        let recovered = watcher.poll(&home.0, "w-cc-big", "claude-code", "/repo", "cc-big-1", true);
        assert_eq!(recovered.len(), 1);
        assert_eq!(recovered[0].entries.len(), 2);
        assert_eq!(recovered[0].entries[0].body, "Earlier user question");
        assert_eq!(recovered[0].entries[1].body, "Earlier assistant reply");
    }

    #[test]
    fn antigravity_discovery_checks_cli_and_ide_variants_and_rejects_symlinks() {
        let home = TempDir::new("agy-variants");
        let sid = "568dd87f-577c-47bb-bbcc-84c2a1bfb224";
        let cli_logs = home
            .0
            .join(format!(".gemini/antigravity-cli/brain/{sid}/.system_generated/logs"));
        fs::create_dir_all(&cli_logs).unwrap();
        let cli_path = cli_logs.join("transcript.jsonl");
        fs::write(&cli_path, "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"from cli\"}\n").unwrap();

        let found = discover_antigravity_transcript(&home.0, sid).unwrap();
        assert_eq!(found, fs::canonicalize(&cli_path).unwrap());

        // A second variant with a newer mtime wins.
        let ide_logs = home
            .0
            .join(format!(".gemini/antigravity-ide/brain/{sid}/.system_generated/logs"));
        fs::create_dir_all(&ide_logs).unwrap();
        let ide_path = ide_logs.join("transcript.jsonl");
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(&ide_path, "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"from ide\"}\n").unwrap();
        let newer = discover_antigravity_transcript(&home.0, sid).unwrap();
        assert_eq!(newer, fs::canonicalize(&ide_path).unwrap());

        // Path traversal session IDs are rejected.
        assert!(discover_antigravity_transcript(&home.0, "../escape").is_none());

        // Symlinked transcript files are rejected.
        #[cfg(unix)]
        {
            let target = home.0.join("outside.jsonl");
            fs::write(&target, "{\"type\":\"PLANNER_RESPONSE\",\"content\":\"outside\"}\n").unwrap();
            let sym_logs = home
                .0
                .join(".gemini/antigravity/brain/sym-sid/.system_generated/logs");
            fs::create_dir_all(&sym_logs).unwrap();
            std::os::unix::fs::symlink(&target, sym_logs.join("transcript.jsonl")).unwrap();
            assert!(discover_antigravity_transcript(&home.0, "sym-sid").is_none());
        }
    }

    #[test]
    fn parse_claude_line_strips_operator_steer_prefix() {
        let mut tools = HashMap::new();
        let line_str = r#"{"type":"user","timestamp":"2026-12-27T06:00:00Z","message":{"content":"[Operator steering via Engram]: run cargo test"}}"#;
        let entries = parse_claude_line(line_str.as_bytes(), 1, 10, &mut tools);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].role, TranscriptRole::User);
        assert_eq!(entries[0].body, "run cargo test");

        let line_arr = r#"{"type":"user","timestamp":"2026-12-27T06:00:01Z","message":{"content":[{"type":"text","text":"[Operator steering via Engram]: fix lint"}]}}"#;
        let entries2 = parse_claude_line(line_arr.as_bytes(), 1, 20, &mut tools);
        assert_eq!(entries2.len(), 1);
        assert_eq!(entries2[0].body, "fix lint");
    }
}

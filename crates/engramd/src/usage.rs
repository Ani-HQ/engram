use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::time::{Instant, UNIX_EPOCH};

use crate::catalog::DiscoveredLocalAgent;
use crate::handoff::{normalize_runtime_id, runtime_display_label};
use crate::keychain::write_private_bytes;
use crate::remote_control::format_utc_iso_ms;
use crate::store::now_ms;

const MAX_SCAN_FILES: usize = 20;
const TAIL_BYTES: u64 = 262_144;
const TOKEN_TAIL_BYTES: u64 = 524_288;
const MAX_CLAUDE_STATUSLINE_BYTES: u64 = 65_536;
const CLAUDE_QUOTA_MAX_AGE_MS: i64 = 7 * 86_400_000;
const SCAN_BUDGET_MS: u128 = 160;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct QuotaWindow {
    pub id: String,
    pub label: String,
    pub used_percent: f64,
    pub remaining_percent: f64,
    pub window_minutes: Option<i64>,
    pub resets_at: Option<String>,
    pub expired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentUsageSnapshot {
    pub harness: String,
    pub label: String,
    pub host: Option<String>,
    pub quota_supported: bool,
    pub source: String,
    pub plan_type: Option<String>,
    pub windows: Vec<QuotaWindow>,
    pub today_tokens: Option<u64>,
    pub session_cost_usd: Option<f64>,
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, Default)]
pub struct CodexQuotaReading {
    pub plan_type: Option<String>,
    pub windows: Vec<QuotaWindow>,
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct ClaudeQuotaFile {
    pub observed_at_ms: i64,
    pub five_hour: Option<ClaudeWindowFile>,
    pub seven_day: Option<ClaudeWindowFile>,
    pub session_cost_usd: Option<f64>,
    pub model: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClaudeWindowFile {
    pub used_percentage: f64,
    pub resets_at: Option<i64>,
}

#[derive(Debug, Clone, Default)]
pub struct ClaudeQuotaReading {
    pub windows: Vec<QuotaWindow>,
    pub session_cost_usd: Option<f64>,
    pub observed_at: Option<String>,
}

fn round_one(val: f64) -> f64 {
    (val.clamp(0.0, 100.0) * 10.0).round() / 10.0
}

fn clean_window(
    id: String,
    label: String,
    used_percent: f64,
    window_minutes: Option<i64>,
    resets_at_secs: Option<i64>,
    now_epoch_ms: i64,
) -> Option<QuotaWindow> {
    if !used_percent.is_finite() || !(0.0..=100.0).contains(&used_percent) {
        return None;
    }
    let used = round_one(used_percent);
    let remaining = round_one(100.0 - used);
    let (resets_at, expired) = match resets_at_secs.filter(|s| *s > 946_684_800) {
        Some(secs) => {
            let ms = secs.saturating_mul(1000);
            (Some(format_utc_iso_ms(ms)), ms <= now_epoch_ms)
        }
        None => (None, false),
    };
    Some(QuotaWindow {
        id,
        label,
        used_percent: used,
        remaining_percent: remaining,
        window_minutes,
        resets_at,
        expired,
    })
}

fn collect_recent_files(root: &Path, suffix: &str, max_depth: usize, files: &mut Vec<(i64, PathBuf)>) {
    if max_depth == 0 || !root.is_dir() {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let p = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_recent_files(&p, suffix, max_depth - 1, files);
        } else if meta.is_file()
            && p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(suffix))
                .unwrap_or(false)
        {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            files.push((mtime, p));
        }
    }
}

fn read_tail_text(path: &Path, max_bytes: u64) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(max_bytes);
    if start > 0 {
        file.seek(SeekFrom::Start(start)).ok()?;
    }
    let mut buf = Vec::with_capacity((len - start) as usize);
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf);
    if start > 0 {
        if let Some(pos) = text.find('\n') {
            return Some(text[pos + 1..].to_string());
        }
    }
    Some(text.into_owned())
}

fn codex_window_meta(slot: &str, window_minutes: Option<i64>) -> (String, String) {
    match window_minutes {
        Some(m) if m <= 360 => ("five_hour".to_string(), "5-hour window".to_string()),
        Some(m) if m >= 10_000 => ("weekly".to_string(), "Weekly limit".to_string()),
        Some(m) if m >= 1_440 => (slot.to_string(), format!("{}d window", m / 1_440)),
        Some(m) if m > 0 => (slot.to_string(), format!("{}h window", (m + 59) / 60)),
        _ => (
            slot.to_string(),
            if slot == "secondary" {
                "Weekly limit".to_string()
            } else {
                "Current limit".to_string()
            },
        ),
    }
}

fn parse_codex_window(
    obj: &Value,
    slot: &str,
    seen_ids: &mut HashSet<String>,
    now_epoch_ms: i64,
) -> Option<QuotaWindow> {
    let w = obj.as_object()?;
    let used = w.get("used_percent").and_then(Value::as_f64)?;
    let mins = w
        .get("window_minutes")
        .and_then(Value::as_i64)
        .filter(|m| *m > 0 && *m <= 525_600);
    let resets = w.get("resets_at").and_then(Value::as_i64);
    let (mut id, label) = codex_window_meta(slot, mins);
    if !seen_ids.insert(id.clone()) {
        id = format!("{id}_{slot}");
        seen_ids.insert(id.clone());
    }
    clean_window(id, label, used, mins, resets, now_epoch_ms)
}

pub fn read_codex_quota(home: &Path, now_epoch_ms: i64) -> Option<CodexQuotaReading> {
    let sessions_dir = home.join(".codex").join("sessions");
    let mut files = Vec::new();
    collect_recent_files(&sessions_dir, ".jsonl", 5, &mut files);
    files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut fallback_plan: Option<String> = None;

    for (_mtime, path) in files.into_iter().take(MAX_SCAN_FILES) {
        let Some(tail) = read_tail_text(&path, TAIL_BYTES) else {
            continue;
        };
        for line in tail.lines().rev() {
            if !line.contains("rate_limits") {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let rl = obj
                .get("payload")
                .and_then(|p| p.get("rate_limits"))
                .or_else(|| obj.get("rate_limits"));
            let Some(rl_obj) = rl.and_then(Value::as_object) else {
                continue;
            };
            let plan = rl_obj
                .get("plan_type")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 40)
                .map(str::to_string);
            if fallback_plan.is_none() {
                fallback_plan = plan.clone();
            }
            let mut seen_ids = HashSet::new();
            let mut windows = Vec::new();
            if let Some(p) = rl_obj.get("primary") {
                if let Some(win) = parse_codex_window(p, "primary", &mut seen_ids, now_epoch_ms) {
                    windows.push(win);
                }
            }
            if let Some(s) = rl_obj.get("secondary") {
                if let Some(win) = parse_codex_window(s, "secondary", &mut seen_ids, now_epoch_ms) {
                    windows.push(win);
                }
            }
            if !windows.is_empty() {
                let observed_at = obj
                    .get("timestamp")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .or_else(|| Some(format_utc_iso_ms(now_epoch_ms)));
                return Some(CodexQuotaReading {
                    plan_type: plan.or(fallback_plan),
                    windows,
                    observed_at,
                });
            }
        }
    }
    fallback_plan.map(|plan| CodexQuotaReading {
        plan_type: Some(plan),
        windows: Vec::new(),
        observed_at: None,
    })
}

pub fn handle_claude_statusline_input(data_dir: &Path, raw: &str, observed_at_ms: i64) -> Result<(), String> {
    if raw.trim().is_empty() {
        return Ok(());
    }
    let Ok(val) = serde_json::from_str::<Value>(raw) else {
        return Ok(());
    };
    let Some(rl) = val.get("rate_limits").and_then(Value::as_object) else {
        return Ok(());
    };
    let extract_win = |key: &str| -> Option<ClaudeWindowFile> {
        let obj = rl.get(key)?.as_object()?;
        let used = obj.get("used_percentage").and_then(Value::as_f64)?;
        if !used.is_finite() || !(0.0..=100.0).contains(&used) {
            return None;
        }
        Some(ClaudeWindowFile {
            used_percentage: round_one(used),
            resets_at: obj.get("resets_at").and_then(Value::as_i64),
        })
    };
    let five_hour = extract_win("five_hour");
    let seven_day = extract_win("seven_day");
    if five_hour.is_none() && seven_day.is_none() {
        return Ok(());
    }
    let session_cost_usd = val
        .get("cost")
        .and_then(|c| c.get("total_cost_usd"))
        .and_then(Value::as_f64)
        .filter(|v| v.is_finite() && *v >= 0.0 && *v <= 100_000.0)
        .map(|v| (v * 100.0).round() / 100.0);
    let model = val
        .get("model")
        .and_then(|m| {
            m.get("id")
                .and_then(Value::as_str)
                .or_else(|| m.as_str())
        })
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 80)
        .map(str::to_string);

    let record = ClaudeQuotaFile {
        observed_at_ms,
        five_hour,
        seven_day,
        session_cost_usd,
        model,
    };
    let rendered = serde_json::to_string_pretty(&record).map_err(|e| e.to_string())?;
    write_private_bytes(&data_dir.join("claude-quota.json"), rendered.as_bytes())
}

pub fn handle_claude_statusline(data_dir: &Path) -> Result<(), String> {
    let mut buf = Vec::new();
    let _ = io::stdin()
        .take(MAX_CLAUDE_STATUSLINE_BYTES)
        .read_to_end(&mut buf);
    let raw = String::from_utf8_lossy(&buf);
    handle_claude_statusline_input(data_dir, &raw, now_ms())
}

pub fn read_claude_quota(data_dir: &Path, now_epoch_ms: i64) -> Option<ClaudeQuotaReading> {
    let raw = fs::read_to_string(data_dir.join("claude-quota.json")).ok()?;
    let file: ClaudeQuotaFile = serde_json::from_str(&raw).ok()?;
    if file.observed_at_ms <= 0 || now_epoch_ms.saturating_sub(file.observed_at_ms) > CLAUDE_QUOTA_MAX_AGE_MS {
        return None;
    }
    let mut windows = Vec::new();
    if let Some(fh) = file.five_hour {
        if let Some(w) = clean_window(
            "five_hour".into(),
            "5-hour window".into(),
            fh.used_percentage,
            Some(300),
            fh.resets_at,
            now_epoch_ms,
        ) {
            windows.push(w);
        }
    }
    if let Some(sd) = file.seven_day {
        if let Some(w) = clean_window(
            "weekly".into(),
            "Weekly limit".into(),
            sd.used_percentage,
            Some(10_080),
            sd.resets_at,
            now_epoch_ms,
        ) {
            windows.push(w);
        }
    }
    if windows.is_empty() {
        return None;
    }
    Some(ClaudeQuotaReading {
        windows,
        session_cost_usd: file.session_cost_usd,
        observed_at: Some(format_utc_iso_ms(file.observed_at_ms)),
    })
}

pub fn read_local_today_tokens(home: &Path, now_epoch_ms: i64) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    let started = Instant::now();
    let today_utc_ms = (now_epoch_ms / 86_400_000) * 86_400_000;
    let today_prefix = format_utc_iso_ms(today_utc_ms)
        .chars()
        .take(10)
        .collect::<String>();

    // 1. Codex session logs modified today
    let mut codex_files = Vec::new();
    collect_recent_files(&home.join(".codex").join("sessions"), ".jsonl", 5, &mut codex_files);
    codex_files.retain(|(mtime, _)| *mtime >= today_utc_ms);
    codex_files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut codex_total = 0u64;
    for (_m, path) in codex_files.into_iter().take(15) {
        if started.elapsed().as_millis() > SCAN_BUDGET_MS {
            break;
        }
        let Some(tail) = read_tail_text(&path, TOKEN_TAIL_BYTES) else {
            continue;
        };
        let mut session_before_today: Option<u64> = None;
        let mut session_today_max: Option<u64> = None;
        for line in tail.lines() {
            if !line.contains("total_token_usage") {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let ts = obj.get("timestamp").and_then(Value::as_str).unwrap_or("");
            let tot = obj
                .get("payload")
                .and_then(|p| p.get("info"))
                .and_then(|i| i.get("total_token_usage"))
                .and_then(|u| u.get("total_tokens"))
                .and_then(Value::as_u64);
            let Some(val) = tot else {
                continue;
            };
            if ts.starts_with(&today_prefix) {
                session_today_max = Some(session_today_max.map_or(val, |m| m.max(val)));
            } else if !ts.is_empty() && ts < today_prefix.as_str() {
                session_before_today = Some(session_before_today.map_or(val, |m| m.max(val)));
            }
        }
        if let Some(max_today) = session_today_max {
            codex_total = codex_total.saturating_add(max_today.saturating_sub(session_before_today.unwrap_or(0)));
        }
    }
    if codex_total > 0 {
        out.insert("codex".into(), codex_total);
    }

    // 2. Claude Code project transcripts modified today
    let mut claude_files = Vec::new();
    collect_recent_files(&home.join(".claude").join("projects"), ".jsonl", 4, &mut claude_files);
    claude_files.retain(|(mtime, _)| *mtime >= today_utc_ms);
    claude_files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut claude_total = 0u64;
    let mut seen_msg_ids: HashSet<String> = HashSet::new();
    for (_m, path) in claude_files.into_iter().take(20) {
        if started.elapsed().as_millis() > SCAN_BUDGET_MS {
            break;
        }
        let Some(tail) = read_tail_text(&path, TOKEN_TAIL_BYTES) else {
            continue;
        };
        for line in tail.lines() {
            if !line.contains(&today_prefix) || !line.contains("\"usage\"") {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let ts = obj.get("timestamp").and_then(Value::as_str).unwrap_or("");
            if !ts.starts_with(&today_prefix) {
                continue;
            }
            let Some(msg) = obj.get("message").and_then(Value::as_object) else {
                continue;
            };
            if let Some(mid) = msg.get("id").and_then(Value::as_str) {
                if !seen_msg_ids.insert(mid.to_string()) {
                    continue;
                }
            }
            let Some(usage) = msg.get("usage").and_then(Value::as_object) else {
                continue;
            };
            let sum = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"]
                .iter()
                .filter_map(|k| usage.get(*k).and_then(Value::as_u64))
                .sum::<u64>();
            claude_total = claude_total.saturating_add(sum);
        }
    }
    if claude_total > 0 {
        out.insert("claude-code".into(), claude_total);
    }

    // 3. Antigravity transcripts modified today
    let mut ag_files = Vec::new();
    collect_recent_files(
        &home.join(".gemini").join("antigravity").join("brain"),
        "transcript.jsonl",
        4,
        &mut ag_files,
    );
    collect_recent_files(
        &home.join(".gemini").join("antigravity-cli").join("brain"),
        "transcript.jsonl",
        4,
        &mut ag_files,
    );
    ag_files.retain(|(mtime, _)| *mtime >= today_utc_ms);
    ag_files.sort_by(|a, b| b.0.cmp(&a.0));
    let mut ag_total = 0u64;
    let mut seen_ag_ids: HashSet<String> = HashSet::new();
    for (_m, path) in ag_files.into_iter().take(15) {
        if started.elapsed().as_millis() > SCAN_BUDGET_MS {
            break;
        }
        let Some(tail) = read_tail_text(&path, TOKEN_TAIL_BYTES) else {
            continue;
        };
        for line in tail.lines() {
            if !line.contains(&today_prefix) || !line.contains("Tokens") && !line.contains("tokens") {
                continue;
            }
            let Ok(obj) = serde_json::from_str::<Value>(line) else {
                continue;
            };
            let ts = obj.get("timestamp").and_then(Value::as_str).unwrap_or("");
            if !ts.starts_with(&today_prefix) {
                continue;
            }
            let stats = obj
                .get("modelUsageStats")
                .or_else(|| obj.get("ModelUsageStats"))
                .or_else(|| obj.get("usage"))
                .and_then(Value::as_object);
            let Some(st) = stats else {
                continue;
            };
            if let Some(cid) = obj.get("model_api_content_id").and_then(Value::as_str) {
                if !seen_ag_ids.insert(cid.to_string()) {
                    continue;
                }
            }
            let sum = [
                "inputTokens",
                "outputTokens",
                "cacheReadInputTokens",
                "cacheCreationInputTokens",
                "input_tokens",
                "output_tokens",
                "cache_read_input_tokens",
                "cache_creation_input_tokens",
            ]
            .iter()
            .filter_map(|k| st.get(*k).and_then(Value::as_u64))
            .sum::<u64>();
            ag_total = ag_total.saturating_add(sum);
        }
    }
    if ag_total > 0 {
        out.insert("antigravity".into(), ag_total);
    }

    out
}

pub fn collect_agent_usage(
    home: &Path,
    data_dir: &Path,
    host: &str,
    discovered: &[DiscoveredLocalAgent],
    remote_connections: &[Value],
    now_epoch_ms: i64,
) -> Vec<AgentUsageSnapshot> {
    let codex_quota = read_codex_quota(home, now_epoch_ms);
    let claude_quota = read_claude_quota(data_dir, now_epoch_ms);
    let today_tokens = read_local_today_tokens(home, now_epoch_ms);

    let mut harnesses: HashMap<String, String> = HashMap::new();
    for agent in discovered {
        if agent.installed || agent.connected {
            let norm = normalize_runtime_id(&agent.harness);
            if norm != "engram-menubar" {
                harnesses
                    .entry(norm.clone())
                    .or_insert_with(|| agent.label.clone());
            }
        }
    }
    for conn in remote_connections {
        let status = conn.get("status").and_then(Value::as_str).unwrap_or("");
        let archived = conn
            .get("archivedAt")
            .map(|v| !v.is_null())
            .unwrap_or(false);
        if status != "authorized" || archived {
            continue;
        }
        let raw_h = conn
            .get("harness")
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
            .or_else(|| conn.get("displayName").and_then(Value::as_str))
            .unwrap_or("");
        if raw_h.is_empty() {
            continue;
        }
        let norm = normalize_runtime_id(raw_h);
        if norm == "engram-menubar" || norm.is_empty() {
            continue;
        }
        let label = runtime_display_label(&norm);
        harnesses.entry(norm).or_insert(label);
    }
    if codex_quota.is_some() || home.join(".codex").is_dir() {
        harnesses
            .entry("codex".into())
            .or_insert_with(|| "Codex".into());
    }
    if claude_quota.is_some() || home.join(".claude").is_dir() {
        harnesses
            .entry("claude-code".into())
            .or_insert_with(|| "Claude Code".into());
    }

    let mut items: Vec<AgentUsageSnapshot> = harnesses
        .into_iter()
        .map(|(harness, label)| {
            let tok = today_tokens.get(&harness).copied();
            if harness == "codex" {
                let q = codex_quota.clone().unwrap_or_default();
                AgentUsageSnapshot {
                    harness,
                    label,
                    host: Some(host.to_string()),
                    quota_supported: true,
                    source: "codex-session-log".into(),
                    plan_type: q.plan_type,
                    windows: q.windows,
                    today_tokens: tok,
                    session_cost_usd: None,
                    observed_at: q.observed_at.or_else(|| Some(format_utc_iso_ms(now_epoch_ms))),
                }
            } else if harness == "claude-code" {
                let q = claude_quota.clone().unwrap_or_default();
                AgentUsageSnapshot {
                    harness,
                    label,
                    host: Some(host.to_string()),
                    quota_supported: true,
                    source: "claude-statusline".into(),
                    plan_type: None,
                    windows: q.windows,
                    today_tokens: tok,
                    session_cost_usd: q.session_cost_usd,
                    observed_at: q.observed_at.or_else(|| Some(format_utc_iso_ms(now_epoch_ms))),
                }
            } else {
                AgentUsageSnapshot {
                    harness,
                    label,
                    host: Some(host.to_string()),
                    quota_supported: false,
                    source: "none".into(),
                    plan_type: None,
                    windows: Vec::new(),
                    today_tokens: tok,
                    session_cost_usd: None,
                    observed_at: Some(format_utc_iso_ms(now_epoch_ms)),
                }
            }
        })
        .collect();

    sort_snapshots(&mut items);
    items
}

pub fn sort_snapshots(items: &mut [AgentUsageSnapshot]) {
    let lowest = |item: &AgentUsageSnapshot| -> Option<f64> {
        let mut min: Option<f64> = None;
        for w in &item.windows {
            if !w.expired {
                min = Some(min.map_or(w.remaining_percent, |m| m.min(w.remaining_percent)));
            }
        }
        min
    };
    items.sort_by(|a, b| match (lowest(a), lowest(b)) {
        (Some(ra), Some(rb)) => ra
            .partial_cmp(&rb)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.label.cmp(&b.label)),
        (Some(_), None) => std::cmp::Ordering::Less,
        (None, Some(_)) => std::cmp::Ordering::Greater,
        (None, None) => b
            .quota_supported
            .cmp(&a.quota_supported)
            .then_with(|| {
                let ta = a.today_tokens.unwrap_or(0);
                let tb = b.today_tokens.unwrap_or(0);
                tb.cmp(&ta)
            })
            .then_with(|| a.label.cmp(&b.label)),
    });
}

pub fn collect_agent_usage_json(
    home: &Path,
    data_dir: &Path,
    host: &str,
    discovered: &[DiscoveredLocalAgent],
    remote_connections: &[Value],
    now_epoch_ms: i64,
) -> Vec<Value> {
    collect_agent_usage(home, data_dir, host, discovered, remote_connections, now_epoch_ms)
        .into_iter()
        .filter_map(|item| serde_json::to_value(item).ok())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("engram-usage-{name}-{}", now_ms()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn codex_session_reader_prefers_latest_non_null_rate_limits_and_flags_expired() {
        let home = temp_dir("codex");
        let sess_dir = home.join(".codex/sessions/2026/12/18");
        fs::create_dir_all(&sess_dir).unwrap();
        let file = sess_dir.join("rollout-1.jsonl");
        let lines = concat!(
            r#"{"timestamp":"2026-12-18T04:10:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":125000}},"rate_limits":{"limit_id":"codex","plan_type":"pro","primary":{"used_percent":92.0,"window_minutes":10080,"resets_at":1798000000},"secondary":{"used_percent":35.5,"window_minutes":300,"resets_at":1797500000}}}}"#,
            "\n",
            r#"{"timestamp":"2026-12-18T04:15:00Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"limit_id":"premium","plan_type":"pro","primary":null,"secondary":null}}}"#,
            "\n"
        );
        fs::write(&file, lines).unwrap();

        let now = 1_797_560_000_000i64;
        let reading = read_codex_quota(&home, now).unwrap();
        assert_eq!(reading.plan_type.as_deref(), Some("pro"));
        assert_eq!(reading.windows.len(), 2);
        assert_eq!(reading.windows[0].id, "weekly");
        assert_eq!(reading.windows[0].remaining_percent, 8.0);
        assert!(!reading.windows[0].expired);
        assert_eq!(reading.windows[1].id, "five_hour");
        assert_eq!(reading.windows[1].remaining_percent, 64.5);
        assert!(reading.windows[1].expired);

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn claude_statusline_writes_and_reads_private_quota_file() {
        let data = temp_dir("claude");
        let input = r#"{"model":{"id":"claude-opus-4-6"},"cost":{"total_cost_usd":1.234},"rate_limits":{"five_hour":{"used_percentage":24.0,"resets_at":1798000000},"seven_day":{"used_percentage":42.5,"resets_at":1798500000}}}"#;
        let now = 1_797_560_000_000i64;
        handle_claude_statusline_input(&data, input, now).unwrap();

        let reading = read_claude_quota(&data, now + 60_000).unwrap();
        assert_eq!(reading.session_cost_usd, Some(1.23));
        assert_eq!(reading.windows.len(), 2);
        assert_eq!(reading.windows[0].id, "five_hour");
        assert_eq!(reading.windows[0].remaining_percent, 76.0);
        assert_eq!(reading.windows[1].id, "weekly");
        assert_eq!(reading.windows[1].remaining_percent, 57.5);

        // Stale > 7d reading is ignored
        assert!(read_claude_quota(&data, now + CLAUDE_QUOTA_MAX_AGE_MS + 1000).is_none());
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn sort_snapshots_orders_lowest_remaining_then_quota_supported_then_tokens() {
        let mut items = vec![
            AgentUsageSnapshot {
                harness: "cursor".into(),
                label: "Cursor".into(),
                host: Some("Mac".into()),
                quota_supported: false,
                source: "none".into(),
                plan_type: None,
                windows: vec![],
                today_tokens: Some(45_000),
                session_cost_usd: None,
                observed_at: None,
            },
            AgentUsageSnapshot {
                harness: "claude-code".into(),
                label: "Claude Code".into(),
                host: Some("Mac".into()),
                quota_supported: true,
                source: "claude-statusline".into(),
                plan_type: None,
                windows: vec![QuotaWindow {
                    id: "five_hour".into(),
                    label: "5-hour window".into(),
                    used_percent: 30.0,
                    remaining_percent: 70.0,
                    window_minutes: Some(300),
                    resets_at: None,
                    expired: false,
                }],
                today_tokens: None,
                session_cost_usd: None,
                observed_at: None,
            },
            AgentUsageSnapshot {
                harness: "codex".into(),
                label: "Codex".into(),
                host: Some("Mac".into()),
                quota_supported: true,
                source: "codex-session-log".into(),
                plan_type: Some("pro".into()),
                windows: vec![QuotaWindow {
                    id: "weekly".into(),
                    label: "Weekly limit".into(),
                    used_percent: 92.0,
                    remaining_percent: 8.0,
                    window_minutes: Some(10080),
                    resets_at: None,
                    expired: false,
                }],
                today_tokens: None,
                session_cost_usd: None,
                observed_at: None,
            },
        ];
        sort_snapshots(&mut items);
        assert_eq!(items[0].harness, "codex");
        assert_eq!(items[1].harness, "claude-code");
        assert_eq!(items[2].harness, "cursor");
    }
}

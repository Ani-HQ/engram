use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{mpsc, Mutex, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::catalog::{find_binary, DiscoveredLocalAgent};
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
const CODEX_LIVE_CACHE_TTL_MS: i64 = 60_000;
const CODEX_LIVE_FAIL_CACHE_TTL_MS: i64 = 10_000;
const CODEX_LIVE_PROBE_TIMEOUT_MS: u64 = 4_000;
const AGY_LIVE_CACHE_TTL_MS: i64 = 120_000;
const AGY_LIVE_FAIL_CACHE_TTL_MS: i64 = 30_000;
const AGY_LIVE_PROBE_TIMEOUT_MS: u64 = 15_000;
const AGY_QUOTA_MAX_AGE_MS: i64 = 7 * 86_400_000;

#[derive(Default)]
struct CodexLiveCache {
    home: Option<PathBuf>,
    auth_mtime_ms: Option<i64>,
    probed_at_ms: i64,
    reading: Option<CodexQuotaReading>,
}

static CODEX_LIVE_CACHE: OnceLock<Mutex<CodexLiveCache>> = OnceLock::new();

#[derive(Default)]
struct AgyLiveCache {
    home: Option<PathBuf>,
    probed_at_ms: i64,
    in_flight: bool,
    reading: Option<AntigravityQuotaReading>,
}

static AGY_LIVE_CACHE: OnceLock<Mutex<AgyLiveCache>> = OnceLock::new();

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

#[derive(Debug, Clone, Default)]
pub struct AntigravityQuotaReading {
    pub windows: Vec<QuotaWindow>,
    pub observed_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AntigravityQuotaFile {
    pub observed_at_ms: i64,
    pub windows: Vec<QuotaWindow>,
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

fn parse_iso_utc_ms(raw: &str) -> Option<i64> {
    let trimmed = raw.trim();
    let core = trimmed
        .strip_suffix('Z')
        .or_else(|| trimmed.strip_suffix("+00:00"))?;
    let (date_str, time_str) = core.split_once('T')?;
    let mut dparts = date_str.split('-');
    let year: i64 = dparts.next()?.parse().ok()?;
    let month: i64 = dparts.next()?.parse().ok()?;
    let day: i64 = dparts.next()?.parse().ok()?;
    if dparts.next().is_some() || !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }

    let (hms, frac) = match time_str.split_once('.') {
        Some((h, f)) => (h, f),
        None => (time_str, ""),
    };
    let mut tparts = hms.split(':');
    let hour: i64 = tparts.next()?.parse().ok()?;
    let minute: i64 = tparts.next()?.parse().ok()?;
    let second: i64 = tparts.next()?.parse().ok()?;
    if tparts.next().is_some()
        || !(0..=23).contains(&hour)
        || !(0..=59).contains(&minute)
        || !(0..=59).contains(&second)
    {
        return None;
    }
    let millis: i64 = if frac.is_empty() {
        0
    } else {
        let mut ms = 0i64;
        for (idx, b) in frac.as_bytes().iter().take(3).enumerate() {
            if !b.is_ascii_digit() {
                return None;
            }
            let mult = match idx {
                0 => 100,
                1 => 10,
                _ => 1,
            };
            ms += i64::from(b - b'0') * mult;
        }
        ms
    };

    let y = year - if month <= 2 { 1 } else { 0 };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let m_adj = month + if month > 2 { -3 } else { 9 };
    let doy = (153 * m_adj + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let secs = days * 86_400 + hour * 3_600 + minute * 60 + second;
    Some(secs.saturating_mul(1_000).saturating_add(millis))
}

fn file_mtime_ms(path: &Path) -> Option<i64> {
    fs::metadata(path)
        .ok()?
        .modified()
        .ok()?
        .duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn parse_codex_window(
    obj: &Value,
    slot: &str,
    seen_ids: &mut HashSet<String>,
    now_epoch_ms: i64,
) -> Option<QuotaWindow> {
    let w = obj.as_object()?;
    let used = w
        .get("used_percent")
        .or_else(|| w.get("usedPercent"))
        .and_then(Value::as_f64)?;
    let mins = w
        .get("window_minutes")
        .or_else(|| w.get("windowDurationMins"))
        .and_then(Value::as_i64)
        .filter(|m| *m > 0 && *m <= 525_600);
    let resets = w
        .get("resets_at")
        .or_else(|| w.get("resetsAt"))
        .and_then(Value::as_i64);
    let (mut id, label) = codex_window_meta(slot, mins);
    if !seen_ids.insert(id.clone()) {
        id = format!("{id}_{slot}");
        seen_ids.insert(id.clone());
    }
    clean_window(id, label, used, mins, resets, now_epoch_ms)
}

fn extract_codex_windows(rl_obj: &serde_json::Map<String, Value>, now_epoch_ms: i64) -> (Option<String>, Vec<QuotaWindow>) {
    let plan = rl_obj
        .get("plan_type")
        .or_else(|| rl_obj.get("planType"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 40)
        .map(str::to_string);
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
    (plan, windows)
}

pub fn parse_codex_app_server_rate_limits(val: &Value, now_epoch_ms: i64) -> Option<CodexQuotaReading> {
    let res = val.get("result")?;
    let rl_val = res
        .get("rateLimits")
        .filter(|v| !v.is_null())
        .or_else(|| {
            res.get("rateLimitsByLimitId")
                .and_then(|m| m.get("codex"))
                .filter(|v| !v.is_null())
        })?;
    let rl_obj = rl_val.as_object()?;
    let (plan_type, windows) = extract_codex_windows(rl_obj, now_epoch_ms);
    if windows.is_empty() && plan_type.is_none() {
        return None;
    }
    Some(CodexQuotaReading {
        plan_type,
        windows,
        observed_at: Some(format_utc_iso_ms(now_epoch_ms)),
    })
}

fn build_probe_path(bin: &Path, home: &Path) -> std::ffi::OsString {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(parent) = bin.parent() {
        dirs.push(parent.to_path_buf());
    }
    dirs.push(home.join(".local/bin"));
    dirs.push(home.join(".local/share/fnm/aliases/default/bin"));
    dirs.push(PathBuf::from("/opt/homebrew/bin"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }
    std::env::join_paths(dirs).unwrap_or_default()
}

fn probe_codex_live_quota(home: &Path, now_epoch_ms: i64) -> Option<(i64, CodexQuotaReading)> {
    let auth_path = home.join(".codex").join("auth.json");
    if !auth_path.is_file() {
        return None;
    }
    let auth_mtime_ms = file_mtime_ms(&auth_path);
    let cache_lock = CODEX_LIVE_CACHE.get_or_init(|| Mutex::new(CodexLiveCache::default()));

    if let Ok(guard) = cache_lock.lock() {
        let same_home = guard.home.as_deref() == Some(home);
        let same_auth = guard.auth_mtime_ms == auth_mtime_ms;
        let age = now_epoch_ms - guard.probed_at_ms;
        let ttl = if guard.reading.is_some() {
            CODEX_LIVE_CACHE_TTL_MS
        } else {
            CODEX_LIVE_FAIL_CACHE_TTL_MS
        };
        if same_home && same_auth && (0..ttl).contains(&age) {
            return guard.reading.clone().map(|r| (guard.probed_at_ms, r));
        }
    }

    let mut probed: Option<CodexQuotaReading> = None;
    if let Some(codex_bin) = find_binary("codex", home) {
        let path_env = build_probe_path(&codex_bin, home);
        if let Ok(mut child) = Command::new(&codex_bin)
            .args(["app-server", "--stdio"])
            .env("PATH", path_env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
        {
            // Keep stdin open until the RPC reply arrives; codex app-server exits on stdin EOF.
            let mut stdin_guard = child.stdin.take();
            let write_ok = if let Some(ref mut stdin) = stdin_guard {
                let payload = concat!(
                    r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"engram","version":"0.1.0"}}}"#,
                    "\n",
                    r#"{"jsonrpc":"2.0","method":"initialized","params":{}}"#,
                    "\n",
                    r#"{"jsonrpc":"2.0","id":2,"method":"account/rateLimits/read","params":null}"#,
                    "\n"
                );
                stdin.write_all(payload.as_bytes()).is_ok() && stdin.flush().is_ok()
            } else {
                false
            };

            if write_ok {
                if let Some(stdout) = child.stdout.take() {
                    let (tx, rx) = mpsc::channel();
                    std::thread::spawn(move || {
                        let reader = BufReader::new(stdout);
                        for line_res in reader.lines() {
                            let Ok(line) = line_res else {
                                break;
                            };
                            let Ok(val) = serde_json::from_str::<Value>(&line) else {
                                continue;
                            };
                            if val.get("id").and_then(Value::as_i64) == Some(2) {
                                let _ = tx.send(val);
                                break;
                            }
                        }
                    });
                    if let Ok(resp) = rx.recv_timeout(Duration::from_millis(CODEX_LIVE_PROBE_TIMEOUT_MS)) {
                        probed = parse_codex_app_server_rate_limits(&resp, now_epoch_ms);
                    }
                }
            }
            drop(stdin_guard);
            let _ = child.kill();
            let _ = child.wait();
        }
    }

    if let Ok(mut guard) = cache_lock.lock() {
        guard.home = Some(home.to_path_buf());
        guard.auth_mtime_ms = auth_mtime_ms;
        guard.probed_at_ms = now_epoch_ms;
        guard.reading = probed.clone();
    }
    probed.map(|r| (now_epoch_ms, r))
}

fn read_codex_quota_from_sessions(home: &Path, now_epoch_ms: i64) -> Option<(i64, CodexQuotaReading)> {
    let sessions_dir = home.join(".codex").join("sessions");
    let mut files = Vec::new();
    collect_recent_files(&sessions_dir, ".jsonl", 5, &mut files);
    files.sort_by(|a, b| b.0.cmp(&a.0));

    let mut fallback_plan: Option<String> = None;
    let mut best: Option<(i64, CodexQuotaReading)> = None;

    for (mtime_ms, path) in files.into_iter().take(MAX_SCAN_FILES) {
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
            let (plan, windows) = extract_codex_windows(rl_obj, now_epoch_ms);
            if fallback_plan.is_none() {
                fallback_plan = plan.clone();
            }
            if windows.is_empty() {
                continue;
            }
            let ts_str = obj
                .get("timestamp")
                .and_then(Value::as_str)
                .map(str::to_string);
            let event_ms = ts_str
                .as_deref()
                .and_then(parse_iso_utc_ms)
                .unwrap_or(mtime_ms);
            let reading = CodexQuotaReading {
                plan_type: plan.or_else(|| fallback_plan.clone()),
                windows,
                observed_at: ts_str.or_else(|| Some(format_utc_iso_ms(event_ms))),
            };
            if best.as_ref().map(|(best_ms, _)| event_ms > *best_ms).unwrap_or(true) {
                best = Some((event_ms, reading));
            }
            break;
        }
    }

    best.or_else(|| {
        fallback_plan.map(|plan| {
            (
                0,
                CodexQuotaReading {
                    plan_type: Some(plan),
                    windows: Vec::new(),
                    observed_at: None,
                },
            )
        })
    })
}

pub fn read_codex_quota(home: &Path, now_epoch_ms: i64) -> Option<CodexQuotaReading> {
    let live = probe_codex_live_quota(home, now_epoch_ms);
    let session = read_codex_quota_from_sessions(home, now_epoch_ms);

    match (live, session) {
        (Some((live_ms, live_r)), Some((sess_ms, sess_r))) => {
            if !live_r.windows.is_empty() && (live_ms >= sess_ms || live_r.plan_type != sess_r.plan_type) {
                Some(live_r)
            } else if !sess_r.windows.is_empty() {
                Some(sess_r)
            } else {
                Some(live_r)
            }
        }
        (Some((_, live_r)), None) => Some(live_r),
        (None, Some((_, sess_r))) => Some(sess_r),
        (None, None) => None,
    }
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

fn sanitize_window_id(raw: &str, fallback: &str) -> String {
    let mut out = String::with_capacity(raw.len().min(32));
    for ch in raw.chars() {
        let lower = ch.to_ascii_lowercase();
        if lower.is_ascii_alphanumeric() || lower == '_' || lower == '-' {
            out.push(lower);
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
        if out.len() >= 32 {
            break;
        }
    }
    let trimmed = out.trim_matches(|c| c == '-' || c == '_');
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    let fb: String = fallback
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .take(32)
        .collect();
    if fb.is_empty() {
        "quota".into()
    } else {
        fb.to_ascii_lowercase()
    }
}

fn agy_group_prefix(name: &str) -> String {
    let trimmed = name.trim();
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("gemini") {
        "Gemini".into()
    } else if lower.contains("claude") || lower.contains("gpt") {
        "Claude/GPT".into()
    } else if trimmed.is_empty() {
        "Quota".into()
    } else {
        trimmed.chars().take(24).collect()
    }
}

pub fn parse_antigravity_usage_json(val: &Value, now_epoch_ms: i64) -> Option<AntigravityQuotaReading> {
    let groups = val
        .get("command")
        .and_then(|c| c.get("data"))
        .and_then(|d| d.get("groups"))
        .and_then(Value::as_array)?;

    let mut seen_ids = HashSet::new();
    let mut windows = Vec::new();

    for group in groups {
        let group_name = group.get("name").and_then(Value::as_str).unwrap_or("");
        let group_prefix = agy_group_prefix(group_name);
        let Some(raw_buckets) = group.get("buckets").and_then(Value::as_array) else {
            continue;
        };

        let mut buckets: Vec<&Value> = raw_buckets.iter().collect();
        buckets.sort_by_key(|b| match b.get("window").and_then(Value::as_str) {
            Some("5h") => 0u8,
            Some("weekly") => 1u8,
            _ => 2u8,
        });

        for bucket in buckets {
            if windows.len() >= 4 {
                break;
            }
            let remaining_fraction = bucket.get("remaining_fraction").and_then(Value::as_f64)?;
            if !remaining_fraction.is_finite() || !(0.0..=1.0).contains(&remaining_fraction) {
                continue;
            }
            let used_percent = (1.0 - remaining_fraction) * 100.0;
            let window_key = bucket.get("window").and_then(Value::as_str).unwrap_or("").trim();
            let bucket_name = bucket.get("name").and_then(Value::as_str).unwrap_or("").trim();
            let (window_label, window_minutes) = match window_key {
                "5h" => ("5h".to_string(), Some(300)),
                "weekly" => ("Weekly".to_string(), Some(10_080)),
                other if !other.is_empty() => (other.to_string(), None),
                _ if !bucket_name.is_empty() => (bucket_name.to_string(), None),
                _ => ("Limit".to_string(), None),
            };
            let label: String = format!("{group_prefix} · {window_label}")
                .chars()
                .take(60)
                .collect();
            let raw_id = bucket.get("id").and_then(Value::as_str).unwrap_or("");
            let fallback_id = format!("{group_prefix}-{window_key}");
            let mut id = sanitize_window_id(raw_id, &fallback_id);
            if !seen_ids.insert(id.clone()) {
                let mut suffix = 2u32;
                loop {
                    let s = format!("_{suffix}");
                    let base: String = id.chars().take(32usize.saturating_sub(s.len())).collect();
                    let candidate = format!("{base}{s}");
                    if seen_ids.insert(candidate.clone()) {
                        id = candidate;
                        break;
                    }
                    suffix += 1;
                }
            }
            let resets_at_secs = bucket
                .get("reset_time")
                .and_then(Value::as_str)
                .and_then(parse_iso_utc_ms)
                .map(|ms| ms / 1_000);
            if let Some(win) = clean_window(id, label, used_percent, window_minutes, resets_at_secs, now_epoch_ms) {
                windows.push(win);
            }
        }
        if windows.len() >= 4 {
            break;
        }
    }

    if windows.is_empty() {
        return None;
    }
    Some(AntigravityQuotaReading {
        windows,
        observed_at: Some(format_utc_iso_ms(now_epoch_ms)),
    })
}

fn read_antigravity_quota_file(data_dir: &Path, now_epoch_ms: i64) -> Option<AntigravityQuotaReading> {
    let raw = fs::read_to_string(data_dir.join("antigravity-quota.json")).ok()?;
    let file: AntigravityQuotaFile = serde_json::from_str(&raw).ok()?;
    if file.observed_at_ms <= 0 || now_epoch_ms.saturating_sub(file.observed_at_ms) > AGY_QUOTA_MAX_AGE_MS {
        return None;
    }
    let mut windows = file.windows;
    for w in &mut windows {
        w.expired = w
            .resets_at
            .as_deref()
            .and_then(parse_iso_utc_ms)
            .map(|ms| ms <= now_epoch_ms)
            .unwrap_or(false);
    }
    if windows.is_empty() {
        return None;
    }
    Some(AntigravityQuotaReading {
        windows,
        observed_at: Some(format_utc_iso_ms(file.observed_at_ms)),
    })
}

fn write_antigravity_quota_file(data_dir: &Path, reading: &AntigravityQuotaReading, observed_at_ms: i64) {
    let file = AntigravityQuotaFile {
        observed_at_ms,
        windows: reading.windows.clone(),
    };
    if let Ok(rendered) = serde_json::to_string_pretty(&file) {
        let _ = write_private_bytes(&data_dir.join("antigravity-quota.json"), rendered.as_bytes());
    }
}

pub fn antigravity_quota_updated_ms() -> i64 {
    AGY_LIVE_CACHE
        .get_or_init(|| Mutex::new(AgyLiveCache::default()))
        .lock()
        .map(|g| g.probed_at_ms)
        .unwrap_or(0)
}

fn has_antigravity_dir(home: &Path) -> bool {
    home.join(".gemini").join("antigravity").is_dir()
        || home.join(".gemini").join("antigravity-cli").is_dir()
}

fn refresh_antigravity_reading_expiry(mut reading: AntigravityQuotaReading, now_epoch_ms: i64) -> AntigravityQuotaReading {
    for w in &mut reading.windows {
        w.expired = w
            .resets_at
            .as_deref()
            .and_then(parse_iso_utc_ms)
            .map(|ms| ms <= now_epoch_ms)
            .unwrap_or(false);
    }
    reading
}

pub fn read_antigravity_quota(home: &Path, data_dir: &Path, now_epoch_ms: i64) -> Option<AntigravityQuotaReading> {
    let has_ag_dir = has_antigravity_dir(home);
    let cache_lock = AGY_LIVE_CACHE.get_or_init(|| Mutex::new(AgyLiveCache::default()));

    let (should_spawn, cached_reading) = if let Ok(mut guard) = cache_lock.lock() {
        let same_home = guard.home.as_deref() == Some(home);
        let age = now_epoch_ms.saturating_sub(guard.probed_at_ms);
        let ttl = if guard.reading.is_some() {
            AGY_LIVE_CACHE_TTL_MS
        } else {
            AGY_LIVE_FAIL_CACHE_TTL_MS
        };
        let due = has_ag_dir && !guard.in_flight && (!same_home || guard.probed_at_ms <= 0 || age >= ttl);
        let cached = if same_home {
            guard.reading.clone()
        } else {
            None
        };
        if due {
            guard.in_flight = true;
        }
        (due, cached)
    } else {
        (false, None)
    };

    if should_spawn {
        if let Some(agy_bin) = find_binary("agy", home) {
            let home_buf = home.to_path_buf();
            let data_buf = data_dir.to_path_buf();
            std::thread::spawn(move || {
                let mut probed: Option<AntigravityQuotaReading> = None;
                let path_env = build_probe_path(&agy_bin, &home_buf);
                if let Ok(mut child) = Command::new(&agy_bin)
                    .args(["usage", "--json"])
                    .env("PATH", path_env)
                    .stdin(Stdio::null())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                {
                    if let Some(mut stdout) = child.stdout.take() {
                        let (tx, rx) = mpsc::channel();
                        std::thread::spawn(move || {
                            let mut buf = Vec::new();
                            let _ = stdout.read_to_end(&mut buf);
                            let _ = tx.send(buf);
                        });
                        if let Ok(bytes) = rx.recv_timeout(Duration::from_millis(AGY_LIVE_PROBE_TIMEOUT_MS)) {
                            let done_ms = now_ms();
                            if let Ok(val) = serde_json::from_slice::<Value>(&bytes) {
                                probed = parse_antigravity_usage_json(&val, done_ms);
                            }
                        }
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                }

                let done_ms = now_ms();
                if let Some(ref reading) = probed {
                    write_antigravity_quota_file(&data_buf, reading, done_ms);
                }
                let lock = AGY_LIVE_CACHE.get_or_init(|| Mutex::new(AgyLiveCache::default()));
                if let Ok(mut guard) = lock.lock() {
                    let same_home = guard.home.as_deref() == Some(home_buf.as_path());
                    guard.in_flight = false;
                    guard.home = Some(home_buf);
                    guard.probed_at_ms = done_ms;
                    if probed.is_some() || guard.reading.is_none() || !same_home {
                        guard.reading = probed;
                    }
                }
            });
        } else if let Ok(mut guard) = cache_lock.lock() {
            guard.in_flight = false;
            guard.home = Some(home.to_path_buf());
            guard.probed_at_ms = now_epoch_ms;
        }
    }

    cached_reading
        .map(|r| refresh_antigravity_reading_expiry(r, now_epoch_ms))
        .or_else(|| read_antigravity_quota_file(data_dir, now_epoch_ms))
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

fn is_valid_harness_id(s: &str) -> bool {
    let bytes = s.as_bytes();
    if bytes.is_empty() || bytes.len() > 40 {
        return false;
    }
    if !(bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit()) {
        return false;
    }
    bytes[1..]
        .iter()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-'))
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
    let antigravity_quota = read_antigravity_quota(home, data_dir, now_epoch_ms);
    let today_tokens = read_local_today_tokens(home, now_epoch_ms);

    let mut harnesses: HashMap<String, String> = HashMap::new();
    for agent in discovered {
        if agent.installed || agent.connected {
            let norm = normalize_runtime_id(&agent.harness);
            if norm != "engram-menubar" && is_valid_harness_id(&norm) {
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
        let Some(raw_h) = conn
            .get("harness")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        else {
            continue;
        };
        let norm = normalize_runtime_id(raw_h);
        if norm == "engram-menubar" || !is_valid_harness_id(&norm) {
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
    let has_ag_dir = has_antigravity_dir(home);
    if antigravity_quota.is_some() || has_ag_dir {
        harnesses
            .entry("antigravity".into())
            .or_insert_with(|| "Antigravity".into());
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
            } else if harness == "antigravity" {
                let q = antigravity_quota.clone().unwrap_or_default();
                let has_agy = !q.windows.is_empty() || (has_ag_dir && find_binary("agy", home).is_some());
                AgentUsageSnapshot {
                    harness,
                    label,
                    host: Some(host.to_string()),
                    quota_supported: has_agy,
                    source: if has_agy {
                        "antigravity-cli".into()
                    } else {
                        "none".into()
                    },
                    plan_type: None,
                    windows: q.windows,
                    today_tokens: tok,
                    session_cost_usd: None,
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
    items.truncate(20);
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

    #[test]
    fn collect_agent_usage_skips_display_name_only_remote_connections() {
        let home = temp_dir("usage-filter");
        let data = temp_dir("usage-filter-data");
        let remote = vec![
            serde_json::json!({
                "status": "authorized",
                "archivedAt": null,
                "harness": null,
                "displayName": "Antigravity on this Mac"
            }),
            serde_json::json!({
                "status": "authorized",
                "archivedAt": null,
                "harness": "codex",
                "displayName": "Codex on Mac"
            }),
            serde_json::json!({
                "status": "authorized",
                "archivedAt": null,
                "harness": "bad harness name!",
                "displayName": "Invalid"
            }),
        ];
        let items = collect_agent_usage(&home, &data, "Mac", &[], &remote, 1_797_560_000_000);
        assert!(items.iter().any(|item| item.harness == "codex"));
        assert!(items.iter().all(|item| is_valid_harness_id(&item.harness)));
        assert!(items.iter().all(|item| !item.harness.contains(' ')));
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn codex_session_scan_prefers_newest_event_timestamp_over_file_mtime() {
        let home = temp_dir("codex-ts-order");
        let old_dir = home.join(".codex/sessions/2026/12/12");
        let new_dir = home.join(".codex/sessions/2026/12/17");
        fs::create_dir_all(&old_dir).unwrap();
        fs::create_dir_all(&new_dir).unwrap();

        let newer_event_file = new_dir.join("rollout-newer.jsonl");
        fs::write(
            &newer_event_file,
            r#"{"timestamp":"2026-12-16T22:04:05.761Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"plan_type":"pro","primary":{"used_percent":100.0,"window_minutes":10080,"resets_at":1798000000}}}}"#,
        )
        .unwrap();

        std::thread::sleep(Duration::from_millis(25));
        let touched_older_file = old_dir.join("rollout-older-touched.jsonl");
        fs::write(
            &touched_older_file,
            concat!(
                r#"{"timestamp":"2026-12-16T07:48:39.079Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"plan_type":"pro","primary":{"used_percent":77.0,"window_minutes":10080,"resets_at":1798000000}}}}"#,
                "\n",
                r#"{"timestamp":"2026-12-18T09:08:19.123Z","type":"event_msg","payload":{"type":"thread_settings_applied"}}"#,
                "\n"
            ),
        )
        .unwrap();

        let reading = read_codex_quota(&home, 1_797_560_000_000i64).unwrap();
        assert_eq!(reading.windows.len(), 1);
        assert_eq!(reading.windows[0].remaining_percent, 0.0);
        assert_eq!(reading.observed_at.as_deref(), Some("2026-12-16T22:04:05.761Z"));

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_codex_app_server_rate_limits_response() {
        let json: Value = serde_json::from_str(
            r#"{
              "id": 2,
              "result": {
                "rateLimits": {
                  "limitId": "codex",
                  "primary": { "usedPercent": 0, "windowDurationMins": 10080, "resetsAt": 1798188959 },
                  "secondary": null,
                  "planType": "promax"
                }
              }
            }"#,
        )
        .unwrap();

        let reading = parse_codex_app_server_rate_limits(&json, 1_797_590_000_000i64).unwrap();
        assert_eq!(reading.plan_type.as_deref(), Some("promax"));
        assert_eq!(reading.windows.len(), 1);
        assert_eq!(reading.windows[0].id, "weekly");
        assert_eq!(reading.windows[0].used_percent, 0.0);
        assert_eq!(reading.windows[0].remaining_percent, 100.0);
        assert_eq!(reading.windows[0].window_minutes, Some(10080));
        assert_eq!(reading.windows[0].resets_at.as_deref(), Some("2026-12-25T08:55:59.000Z"));
    }

    #[test]
    fn antigravity_usage_json_parses_groups_windows_and_resets() {
        let json: Value = serde_json::from_str(
            r#"{
              "conversation_id": "",
              "status": "SUCCESS",
              "command": {
                "name": "usage",
                "data": {
                  "groups": [
                    {
                      "name": "Gemini Models",
                      "buckets": [
                        {
                          "id": "gemini-weekly",
                          "name": "Weekly Limit Remaining",
                          "window": "weekly",
                          "remaining_fraction": 0.8782,
                          "reset_time": "2026-12-24T08:50:39Z"
                        },
                        {
                          "id": "gemini-5h",
                          "name": "Five Hour Limit Remaining",
                          "window": "5h",
                          "remaining_fraction": 0.9742,
                          "reset_time": "2026-12-20T08:52:58Z"
                        }
                      ]
                    },
                    {
                      "name": "Claude and GPT models",
                      "buckets": [
                        {
                          "id": "3p-weekly",
                          "name": "Weekly Limit Remaining",
                          "window": "weekly",
                          "remaining_fraction": 1
                        },
                        {
                          "id": "3p-5h",
                          "name": "Five Hour Limit Remaining",
                          "window": "5h",
                          "remaining_fraction": 1
                        }
                      ]
                    }
                  ]
                }
              }
            }"#,
        )
        .unwrap();

        let now = parse_iso_utc_ms("2026-12-21T04:15:00Z").unwrap();
        let reading = parse_antigravity_usage_json(&json, now).unwrap();
        assert_eq!(reading.windows.len(), 4);

        assert_eq!(reading.windows[0].id, "gemini-5h");
        assert_eq!(reading.windows[0].label, "Gemini · 5h");
        assert_eq!(reading.windows[0].window_minutes, Some(300));
        assert_eq!(reading.windows[0].remaining_percent, 97.4);
        assert_eq!(reading.windows[0].used_percent, 2.6);
        assert!(reading.windows[0].expired);

        assert_eq!(reading.windows[1].id, "gemini-weekly");
        assert_eq!(reading.windows[1].label, "Gemini · Weekly");
        assert_eq!(reading.windows[1].window_minutes, Some(10_080));
        assert_eq!(reading.windows[1].remaining_percent, 87.8);
        assert!(!reading.windows[1].expired);

        assert_eq!(reading.windows[2].id, "3p-5h");
        assert_eq!(reading.windows[2].label, "Claude/GPT · 5h");
        assert_eq!(reading.windows[2].remaining_percent, 100.0);
        assert!(!reading.windows[2].expired);

        assert_eq!(reading.windows[3].id, "3p-weekly");
        assert_eq!(reading.windows[3].label, "Claude/GPT · Weekly");
        assert_eq!(reading.windows[3].remaining_percent, 100.0);
        assert!(!reading.windows[3].expired);
    }

    #[test]
    fn antigravity_quota_file_roundtrip_and_expiry() {
        let data = temp_dir("agy-file");
        let now = parse_iso_utc_ms("2026-12-21T04:15:00Z").unwrap();
        let reading = AntigravityQuotaReading {
            windows: vec![QuotaWindow {
                id: "gemini-5h".into(),
                label: "Gemini · 5h".into(),
                used_percent: 2.6,
                remaining_percent: 97.4,
                window_minutes: Some(300),
                resets_at: Some("2026-12-21T08:52:58.000Z".into()),
                expired: false,
            }],
            observed_at: Some(format_utc_iso_ms(now)),
        };

        write_antigravity_quota_file(&data, &reading, now);
        let fresh = read_antigravity_quota_file(&data, now + 60_000).unwrap();
        assert_eq!(fresh.windows.len(), 1);
        assert!(!fresh.windows[0].expired);
        assert_eq!(fresh.windows[0].remaining_percent, 97.4);

        // Past reset time marks window expired dynamically
        let past_reset = parse_iso_utc_ms("2026-12-21T09:00:00Z").unwrap();
        let after_reset = read_antigravity_quota_file(&data, past_reset).unwrap();
        assert!(after_reset.windows[0].expired);

        // Stale > 7d reading is ignored
        assert!(read_antigravity_quota_file(&data, now + AGY_QUOTA_MAX_AGE_MS + 1_000).is_none());
        let _ = fs::remove_dir_all(&data);
    }
}

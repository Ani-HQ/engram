//! Deterministic multi-agent "Super Agent" intent router over live sessions,
//! desktop-bridged apps, and pending permission tickets.
//!
//! Security & honesty invariants:
//! - Never silently executes destructive approvals or dispatches to an ambiguous
//!   target: callers receive structured intent + confidence and must pass
//!   `confirm: true` to execute steering.
//! - Permission approvals are NEVER auto-executed from this router; the client
//!   must present the exact pending ticket and route through the existing
//!   decision flow (including P-256 signing on paired controllers).

use crate::remote_control::redact_secrets;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::{LazyLock, Mutex};

pub const MAX_ACTIVITY_FEED_LINES: usize = 5;
pub const MAX_ACTIVITY_DETAIL_BYTES: usize = 160;
pub const MAX_ACTIVITY_FEED_TEXT_BYTES: usize = 240;
pub const MAX_LIVE_ACTIVITY_SESSIONS: usize = 128;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveFeedLine {
    pub role: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub text: String,
    pub timestamp_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivitySnapshot {
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    pub since_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_feed: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mac_focused: bool,
}

#[derive(Debug, Clone)]
pub struct StoredSessionActivity {
    pub runtime: String,
    pub repo_key: String,
    pub sid: Option<String>,
    pub snapshot: LiveActivitySnapshot,
    pub feed: Vec<LiveFeedLine>,
    pub pty_tail: Vec<String>,
    pub updated_at_ms: i64,
}

#[derive(Debug, Default)]
pub struct LiveActivityStore {
    by_session: HashMap<String, StoredSessionActivity>,
    order: VecDeque<String>,
}

impl LiveActivityStore {
    pub fn record(
        &mut self,
        key: String,
        runtime: String,
        repo_key: String,
        sid: Option<String>,
        snapshot: LiveActivitySnapshot,
        feed: Vec<LiveFeedLine>,
        now_ms: i64,
    ) {
        self.record_with_pty_tail(key, runtime, repo_key, sid, snapshot, feed, Vec::new(), now_ms);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn record_with_pty_tail(
        &mut self,
        key: String,
        runtime: String,
        repo_key: String,
        sid: Option<String>,
        snapshot: LiveActivitySnapshot,
        feed: Vec<LiveFeedLine>,
        pty_tail: Vec<String>,
        now_ms: i64,
    ) {
        if !self.by_session.contains_key(&key) {
            while self.by_session.len() >= MAX_LIVE_ACTIVITY_SESSIONS {
                if let Some(oldest) = self.order.pop_front() {
                    self.by_session.remove(&oldest);
                } else {
                    break;
                }
            }
            self.order.push_back(key.clone());
        }
        self.by_session.insert(
            key,
            StoredSessionActivity {
                runtime,
                repo_key,
                sid,
                snapshot,
                feed: feed.into_iter().take(MAX_ACTIVITY_FEED_LINES).collect(),
                pty_tail: pty_tail.into_iter().take(16).collect(),
                updated_at_ms: now_ms,
            },
        );
    }

    pub fn lookup(
        &self,
        runtime: &str,
        repo_key: &str,
        sid: Option<&str>,
    ) -> Option<&StoredSessionActivity> {
        if let Some(sid) = sid.filter(|s| !s.is_empty()) {
            let exact = format!("{runtime}::{repo_key}::{sid}");
            if let Some(hit) = self.by_session.get(&exact) {
                return Some(hit);
            }
            if let Some(hit) = self
                .by_session
                .values()
                .find(|v| v.sid.as_deref() == Some(sid) && runtime_matches(&v.runtime, runtime))
            {
                return Some(hit);
            }
        }
        self.by_session
            .values()
            .filter(|v| runtime_matches(&v.runtime, runtime) && v.repo_key == repo_key)
            .max_by_key(|v| v.updated_at_ms)
    }

    pub fn prune_stale(&mut self, now_ms: i64, max_age_ms: i64) {
        let keep: HashMap<String, StoredSessionActivity> = self
            .by_session
            .drain()
            .filter(|(_, v)| now_ms.saturating_sub(v.updated_at_ms) <= max_age_ms)
            .collect();
        self.order.retain(|k| keep.contains_key(k));
        self.by_session = keep;
    }

    pub fn snapshot_all(&self) -> Vec<StoredSessionActivity> {
        self.by_session.values().cloned().collect()
    }
}

static LIVE_ACTIVITY_STORE: LazyLock<Mutex<LiveActivityStore>> =
    LazyLock::new(|| Mutex::new(LiveActivityStore::default()));

pub fn global_live_activity() -> &'static Mutex<LiveActivityStore> {
    &LIVE_ACTIVITY_STORE
}

pub(crate) fn strip_markdown_inline(raw: &str) -> String {
    let mut s = raw.trim().to_string();
    // Strip leading heading hashes or blockquote markers
    loop {
        let next = if let Some(rest) = s.strip_prefix('#') {
            rest.trim_start_matches('#').trim_start()
        } else if let Some(rest) = s.strip_prefix('>') {
            rest.trim_start()
        } else {
            break;
        };
        s = next.to_string();
    }
    // Convert markdown links [label](url) -> label
    let mut out = String::with_capacity(s.len());
    let mut rest = s.as_str();
    while let Some(open_bracket) = rest.find('[') {
        out.push_str(&rest[..open_bracket]);
        let after_open = &rest[open_bracket + 1..];
        if let Some(close_bracket) = after_open.find("](") {
            let label = &after_open[..close_bracket];
            let after_paren = &after_open[close_bracket + 2..];
            if let Some(close_paren) = after_paren.find(')') {
                out.push_str(label);
                rest = &after_paren[close_paren + 1..];
                continue;
            }
        }
        out.push('[');
        rest = after_open;
    }
    out.push_str(rest);
    // Strip inline emphasis / code delimiters (`**`, `__`, `` ` ``)
    out.replace("**", "")
        .replace("__", "")
        .replace('`', "")
}

pub(crate) fn is_trivial_feed_text(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.chars().count() < 3 {
        return true;
    }
    let lower = trimmed
        .trim_end_matches(|c: char| matches!(c, '.' | '!' | ',' | ':'))
        .to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "ok" | "done" | "true" | "false" | "null" | "{}" | "[]"
    )
}

pub fn sanitize_activity_text(raw: &str, max_bytes: usize) -> String {
    let redacted = redact_secrets(raw);
    // Strip ANSI CSI escape sequences and control chars before collapsing whitespace.
    let mut cleaned = String::with_capacity(redacted.len());
    let mut chars = redacted.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\x1b' {
            if chars.peek() == Some(&'[') {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            cleaned.push(' ');
            continue;
        }
        if matches!(ch, '\n' | '\r' | '\t') {
            cleaned.push(' ');
            continue;
        }
        let cp = ch as u32;
        if cp >= 0x20 && !(0x7f..=0x9f).contains(&cp) {
            cleaned.push(ch);
        }
    }
    let stripped = strip_markdown_inline(&cleaned);
    let trimmed = stripped.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.len() <= max_bytes {
        trimmed
    } else {
        trimmed[..trimmed.floor_char_boundary(max_bytes)].to_string()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RouteSessionCandidate {
    pub id: String,
    pub runtime: String,
    pub label: String,
    pub repo_key: String,
    pub repo_name: String,
    pub session_id: Option<String>,
    pub state: String,
    pub is_desktop_bridge: bool,
    pub activity_detail: Option<String>,
    pub latest_feed: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoutePermissionCandidate {
    pub id: String,
    pub runtime: String,
    pub session_id: String,
    pub repo_key: Option<String>,
    pub summary: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RouteConfidence {
    High,
    Medium,
    Ambiguous,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum SuperAgentRouteResult {
    Summary {
        headline: String,
        lines: Vec<String>,
        working_count: usize,
        waiting_count: usize,
    },
    Steer {
        target: RouteSessionCandidate,
        prompt: String,
        confidence: RouteConfidence,
    },
    DecideGate {
        ticket: RoutePermissionCandidate,
        approve: bool,
        confidence: RouteConfidence,
    },
    Ambiguous {
        prompt: String,
        message: String,
        candidates: Vec<RouteSessionCandidate>,
    },
    Empty {
        message: String,
    },
}

const RUNTIME_ALIASES: &[(&str, &[&str])] = &[
    ("antigravity", &["antigravity", "agy", "anti gravity"]),
    ("claude-desktop", &["claude desktop"]),
    ("claude-code", &["claude code", "claude"]),
    ("codex", &["codex"]),
    ("chatgpt", &["chatgpt", "gpt"]),
    ("cursor", &["cursor app", "cursor desktop", "cursor"]),
    ("cursor-agent", &["cursor-agent", "cursor agent"]),
    ("gemini", &["gemini cli", "gemini"]),
];

fn normalize_text(raw: &str) -> String {
    raw.trim()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn is_summary_query(lower: &str) -> bool {
    let trimmed = lower.trim_matches(|c: char| matches!(c, '?' | '!' | '.' | ','));
    matches!(
        trimmed,
        "status"
            | "summary"
            | "updates"
            | "update"
            | "fleet"
            | "agents"
            | "what's running"
            | "whats running"
            | "what is running"
            | "what's happening"
            | "whats happening"
            | "what is happening"
            | "who is waiting"
            | "who's waiting"
            | "whos waiting"
            | "anything waiting"
            | "list sessions"
            | "show sessions"
    ) || trimmed.starts_with("what's running")
        || trimmed.starts_with("what is running")
        || trimmed.starts_with("status of")
}

fn strip_leading_verb<'a>(s: &'a str) -> &'a str {
    let lower = s.to_ascii_lowercase();
    for prefix in [
        "hey edith,",
        "hey edith",
        "edith,",
        "edith",
        "tell ",
        "ask ",
        "send to ",
        "message ",
        "ping ",
        "have ",
        "route to ",
    ] {
        if lower.starts_with(prefix) && s.len() >= prefix.len() {
            let rest = s[prefix.len()..].trim_start();
            if prefix.contains("edith") {
                return strip_leading_verb(rest);
            }
            return rest;
        }
    }
    s
}

pub(crate) fn extract_prompt(raw: &str) -> String {
    let cleaned = normalize_text(raw);
    let (_, extracted) = detect_runtime_and_prompt(&cleaned);
    if extracted.is_empty() {
        cleaned
    } else {
        extracted
    }
}

fn detect_runtime_and_prompt(raw: &str) -> (Option<&'static str>, String) {
    let stripped = strip_leading_verb(raw.trim());
    let without_at = stripped.strip_prefix('@').unwrap_or(stripped);
    let lower = without_at.to_ascii_lowercase();

    for (runtime, aliases) in RUNTIME_ALIASES {
        for alias in *aliases {
            if let Some(rest) = lower.strip_prefix(alias) {
                let boundary_ok = rest.is_empty()
                    || matches!(
                        rest.as_bytes()[0],
                        b' ' | b':' | b',' | b'.' | b'-'
                    );
                if boundary_ok {
                    let mut prompt = without_at[alias.len()..].trim_start();
                    for connector in [":", ",", "to ", "that ", "- ", "— "] {
                        if prompt.to_ascii_lowercase().starts_with(connector) {
                            prompt = prompt[connector.len()..].trim_start();
                        }
                    }
                    return (Some(*runtime), prompt.to_string());
                }
            }
        }
    }

    // Also match trailing "to <agent>" or "in <agent>" when nothing matched up front.
    for (runtime, aliases) in RUNTIME_ALIASES {
        for alias in *aliases {
            let needle = format!(" {alias}");
            if let Some(idx) = lower.find(&needle) {
                let after = idx + needle.len();
                let boundary_ok = after == lower.len()
                    || matches!(lower.as_bytes()[after], b' ' | b',' | b'.' | b'?' | b'!');
                if boundary_ok {
                    return (Some(*runtime), raw.trim().to_string());
                }
            }
        }
    }

    (None, stripped.to_string())
}

fn detect_gate_action(lower: &str) -> Option<(bool, &'static str)> {
    for (approve, verbs) in [
        (true, &["approve ", "allow ", "confirm ", "accept "][..]),
        (false, &["deny ", "reject ", "decline ", "block "][..]),
    ] {
        for verb in verbs {
            if lower.starts_with(verb) {
                return Some((approve, verb));
            }
        }
    }
    None
}

fn runtime_matches(candidate_rt: &str, wanted_rt: &str) -> bool {
    let norm = candidate_rt.to_ascii_lowercase();
    if norm == wanted_rt {
        return true;
    }
    match wanted_rt {
        "claude-code" => norm == "claude" || norm == "claude-code",
        "antigravity" => norm == "antigravity" || norm == "agy",
        "cursor" => norm == "cursor",
        "cursor-agent" => norm == "cursor-agent",
        "chatgpt" => norm == "chatgpt" || norm == "codex-app",
        _ => false,
    }
}

fn match_repo_hint<'a>(
    candidates: &'a [RouteSessionCandidate],
    lower_prompt: &str,
) -> Option<&'a RouteSessionCandidate> {
    candidates.iter().find(|c| {
        let repo = c.repo_name.trim().to_ascii_lowercase();
        !repo.is_empty() && repo != "workspace" && lower_prompt.contains(&repo)
    })
}

pub fn build_summary(sessions: &[RouteSessionCandidate], pending: &[RoutePermissionCandidate]) -> SuperAgentRouteResult {
    let working_count = sessions
        .iter()
        .filter(|s| matches!(s.state.as_str(), "working" | "generating" | "running" | "running_tool" | "thinking"))
        .count();
    let waiting_count = pending.len()
        + sessions
            .iter()
            .filter(|s| s.state == "waiting" || s.state == "blocked")
            .count();

    if sessions.is_empty() && pending.is_empty() {
        return SuperAgentRouteResult::Summary {
            headline: "No active agents right now".to_string(),
            lines: vec!["Start a session on your Mac or open a desktop agent app.".to_string()],
            working_count: 0,
            waiting_count: 0,
        };
    }

    let headline = match (working_count, waiting_count) {
        (0, 0) => format!("{} session{} connected", sessions.len(), if sessions.len() == 1 { "" } else { "s" }),
        (w, 0) => format!("{w} working · none waiting"),
        (0, p) => format!("{p} waiting for you"),
        (w, p) => format!("{w} working · {p} waiting for you"),
    };

    let mut lines: Vec<String> = Vec::new();
    for ticket in pending.iter().take(3) {
        lines.push(format!(
            "Needs approval · {} — {}",
            ticket.runtime,
            redact_secrets(&ticket.summary)
        ));
    }
    for s in sessions.iter().take(5) {
        let detail = s
            .activity_detail
            .as_deref()
            .or(s.latest_feed.as_deref())
            .map(redact_secrets)
            .unwrap_or_else(|| s.state.clone());
        lines.push(format!("{} · {} — {}", s.label, s.repo_name, detail));
    }
    SuperAgentRouteResult::Summary {
        headline,
        lines,
        working_count,
        waiting_count,
    }
}

pub fn route_command(
    raw_prompt: &str,
    sessions: &[RouteSessionCandidate],
    pending: &[RoutePermissionCandidate],
) -> SuperAgentRouteResult {
    let cleaned = normalize_text(raw_prompt);
    if cleaned.is_empty() {
        return SuperAgentRouteResult::Empty {
            message: "Ask what’s running, approve a request, or tell an agent what to do."
                .to_string(),
        };
    }
    let lower = cleaned.to_ascii_lowercase();

    if is_summary_query(&lower) {
        return build_summary(sessions, pending);
    }

    if let Some((approve, verb)) = detect_gate_action(&lower) {
        let target_text = lower[verb.len()..].trim();
        let (wanted_rt, _) = detect_runtime_and_prompt(target_text);
        let matches: Vec<&RoutePermissionCandidate> = pending
            .iter()
            .filter(|t| {
                if let Some(rt) = wanted_rt {
                    runtime_matches(&t.runtime, rt)
                } else {
                    target_text.is_empty()
                        || target_text == "it"
                        || target_text == "this"
                        || t.runtime.to_ascii_lowercase().contains(target_text)
                        || t.summary.to_ascii_lowercase().contains(target_text)
                }
            })
            .collect();
        if let Some(first) = matches.first() {
            let confidence = if matches.len() == 1 {
                RouteConfidence::High
            } else {
                RouteConfidence::Medium
            };
            return SuperAgentRouteResult::DecideGate {
                ticket: (*first).clone(),
                approve,
                confidence,
            };
        }
        return SuperAgentRouteResult::Empty {
            message: "No matching pending approval found right now.".to_string(),
        };
    }

    if sessions.is_empty() {
        return SuperAgentRouteResult::Empty {
            message: "No running sessions to route to yet.".to_string(),
        };
    }

    let (wanted_rt, extracted_prompt) = detect_runtime_and_prompt(&cleaned);
    let final_prompt = if extracted_prompt.is_empty() {
        cleaned.clone()
    } else {
        extracted_prompt
    };

    if let Some(rt) = wanted_rt {
        let rt_matches: Vec<RouteSessionCandidate> = sessions
            .iter()
            .filter(|s| runtime_matches(&s.runtime, rt))
            .cloned()
            .collect();
        if rt_matches.len() == 1 {
            return SuperAgentRouteResult::Steer {
                target: rt_matches[0].clone(),
                prompt: final_prompt,
                confidence: RouteConfidence::High,
            };
        }
        if rt_matches.len() > 1 {
            if let Some(repo_match) = match_repo_hint(&rt_matches, &lower) {
                return SuperAgentRouteResult::Steer {
                    target: repo_match.clone(),
                    prompt: final_prompt,
                    confidence: RouteConfidence::High,
                };
            }
            return SuperAgentRouteResult::Ambiguous {
                prompt: final_prompt,
                message: format!("Multiple {} sessions are running — pick one.", rt_matches[0].label),
                candidates: rt_matches,
            };
        }
    }

    if let Some(repo_match) = match_repo_hint(sessions, &lower) {
        return SuperAgentRouteResult::Steer {
            target: repo_match.clone(),
            prompt: final_prompt,
            confidence: RouteConfidence::Medium,
        };
    }

    if sessions.len() == 1 {
        return SuperAgentRouteResult::Steer {
            target: sessions[0].clone(),
            prompt: final_prompt,
            confidence: RouteConfidence::Medium,
        };
    }

    SuperAgentRouteResult::Ambiguous {
        prompt: final_prompt,
        message: "Which agent should receive this?".to_string(),
        candidates: sessions.iter().take(6).cloned().collect(),
    }
}

pub fn route_result_json(result: &SuperAgentRouteResult) -> Value {
    json!({
        "ok": true,
        "route": result,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_sessions() -> Vec<RouteSessionCandidate> {
        vec![
            RouteSessionCandidate {
                id: "s-agy".into(),
                runtime: "antigravity".into(),
                label: "Antigravity".into(),
                repo_key: "engram".into(),
                repo_name: "engram".into(),
                session_id: Some("agy-1".into()),
                state: "working".into(),
                is_desktop_bridge: true,
                activity_detail: Some("Compiling Metal shaders".into()),
                latest_feed: Some("Edited EdithGlassShaders.metal".into()),
            },
            RouteSessionCandidate {
                id: "s-claude-1".into(),
                runtime: "claude-code".into(),
                label: "Claude Code".into(),
                repo_key: "commerce".into(),
                repo_name: "commerce".into(),
                session_id: Some("cc-1".into()),
                state: "waiting".into(),
                is_desktop_bridge: false,
                activity_detail: None,
                latest_feed: None,
            },
            RouteSessionCandidate {
                id: "s-claude-2".into(),
                runtime: "claude-code".into(),
                label: "Claude Code".into(),
                repo_key: "inference".into(),
                repo_name: "inference".into(),
                session_id: Some("cc-2".into()),
                state: "idle".into(),
                is_desktop_bridge: false,
                activity_detail: None,
                latest_feed: None,
            },
        ]
    }

    #[test]
    fn routes_summary_steer_repo_disambiguation_and_gates() {
        let sessions = sample_sessions();
        let pending = vec![RoutePermissionCandidate {
            id: "perm-1".into(),
            runtime: "claude-code".into(),
            session_id: "cc-1".into(),
            repo_key: Some("commerce".into()),
            summary: "Run cargo test".into(),
        }];

        match route_command("what's running?", &sessions, &pending) {
            SuperAgentRouteResult::Summary {
                working_count,
                waiting_count,
                lines,
                ..
            } => {
                assert_eq!(working_count, 1);
                assert_eq!(waiting_count, 2);
                assert!(!lines.is_empty());
            }
            other => panic!("expected summary, got {other:?}"),
        }

        match route_command("Tell Antigravity to run the iOS tests", &sessions, &pending) {
            SuperAgentRouteResult::Steer {
                target,
                prompt,
                confidence,
            } => {
                assert_eq!(target.runtime, "antigravity");
                assert_eq!(prompt, "run the iOS tests");
                assert_eq!(confidence, RouteConfidence::High);
            }
            other => panic!("expected high-confidence steer, got {other:?}"),
        }

        // Disambiguates two Claude sessions by repo name.
        match route_command("ask claude on commerce to check the migration", &sessions, &pending) {
            SuperAgentRouteResult::Steer {
                target,
                confidence,
                ..
            } => {
                assert_eq!(target.id, "s-claude-1");
                assert_eq!(confidence, RouteConfidence::High);
            }
            other => panic!("expected repo-disambiguated steer, got {other:?}"),
        }

        // Ambiguous when two Claude sessions match with no repo hint.
        match route_command("tell claude to check logs", &sessions, &pending) {
            SuperAgentRouteResult::Ambiguous { candidates, .. } => {
                assert_eq!(candidates.len(), 2);
            }
            other => panic!("expected ambiguous, got {other:?}"),
        }

        // Gate approval returns ticket for confirmation, never auto-executes.
        match route_command("approve claude", &sessions, &pending) {
            SuperAgentRouteResult::DecideGate {
                ticket,
                approve,
                confidence,
            } => {
                assert_eq!(ticket.id, "perm-1");
                assert!(approve);
                assert_eq!(confidence, RouteConfidence::High);
            }
            other => panic!("expected gate decision preview, got {other:?}"),
        }
    }

    #[test]
    fn sanitizes_markdown_ansi_and_detects_trivial_feed_text() {
        assert_eq!(
            sanitize_activity_text("### **Updated** [FleetView](https://example.com) with `Canvas`", 120),
            "Updated FleetView with Canvas"
        );
        assert_eq!(
            sanitize_activity_text("> __Note__: \x1b[32mgreen output\x1b[0m\nnext line", 120),
            "Note: green output next line"
        );
        assert!(is_trivial_feed_text("OK"));
        assert!(is_trivial_feed_text("done."));
        assert!(is_trivial_feed_text("true"));
        assert!(is_trivial_feed_text("false"));
        assert!(is_trivial_feed_text("null"));
        assert!(is_trivial_feed_text("{}"));
        assert!(is_trivial_feed_text("[]"));
        assert!(is_trivial_feed_text("hi"));
        assert!(!is_trivial_feed_text("Compiling engramd v0.1.0"));
    }
}

use engram_core::{git_verify::inspect_git_fast, redact::redact_secrets};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::net::UnixStream;

const MAX_STDIN_BYTES: usize = 128 * 1024;
const SOCKET_TIMEOUT_FAST_MS: u64 = 120;
const SOCKET_TIMEOUT_STARTUP_MS: u64 = 450;
const SOCKET_TIMEOUT_PERMISSION_MS: u64 = 90_000;

fn is_startup_event(event: &str) -> bool {
    matches!(
        event,
        "SessionStart" | "sessionStart" | "PreInvocation" | "BeforeAgent" | "agent.start"
    )
}

fn is_permission_event(event: &str) -> bool {
    matches!(
        event,
        "PermissionRequest" | "beforeShellExecution" | "BeforeTool" | "PreToolUse"
    )
}

fn socket_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("ENGRAMD_SOCKET") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit);
        }
    }
    if let Ok(data_dir) = std::env::var("ENGRAMD_DATA_DIR") {
        if !data_dir.trim().is_empty() {
            return PathBuf::from(data_dir).join("engramd.sock");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".into());
    PathBuf::from(home).join(".local/share/engram/engramd.sock")
}

#[cfg(unix)]
fn post_to_daemon(sock: &Path, path: &str, payload: &Value, timeout_ms: u64) -> Option<Value> {
    let mut stream = UnixStream::connect(sock).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(timeout_ms)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(timeout_ms.min(5_000))));
    let body = payload.to_string();
    let req = format!(
        "POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        body.len(),
        body
    );
    stream.write_all(req.as_bytes()).ok()?;
    let _ = stream.flush();

    let mut raw = Vec::with_capacity(2048);
    let _ = stream.read_to_end(&mut raw);
    let text = String::from_utf8(raw).ok()?;
    let (_headers, resp_body) = text.split_once("\r\n\r\n")?;
    serde_json::from_str::<Value>(resp_body).ok()
}

#[cfg(not(unix))]
fn post_to_daemon(_sock: &Path, _path: &str, _payload: &Value, _timeout_ms: u64) -> Option<Value> {
    None
}

fn read_stdin_bounded() -> String {
    let mut buf = Vec::with_capacity(4096);
    let _ = io::stdin().take(MAX_STDIN_BYTES as u64).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn render_injected_context(runtime: &str, event: &str, safe_text: &str) -> Value {
    if runtime == "windsurf" {
        return json!({});
    }
    if runtime == "cursor" {
        if matches!(event, "sessionStart" | "postToolUse" | "beforeSubmitPrompt") {
            return json!({ "additional_context": safe_text });
        }
        return json!({});
    }
    if runtime == "antigravity" {
        if matches!(event, "SessionStart" | "PreInvocation" | "PostToolUse") {
            return json!({
                "injectSteps": [{
                    "systemMessage": {
                        "systemMessage": safe_text
                    }
                }]
            });
        }
        return json!({});
    }
    if matches!(
        runtime,
        "claude-code" | "claude" | "codex" | "gemini" | "gemini-cli" | "devin"
    ) {
        return json!({
            "hookSpecificOutput": {
                "hookEventName": event,
                "additionalContext": safe_text,
            }
        });
    }
    json!({ "context": safe_text })
}

fn format_permission_output(runtime: &str, event: &str, daemon_resp: Option<&Value>) -> Value {
    let decision = daemon_resp
        .and_then(|r| r.get("decision"))
        .and_then(Value::as_str)
        .unwrap_or("passthrough");
    if !matches!(decision, "approve" | "deny") {
        return json!({});
    }

    let steering = daemon_resp
        .and_then(|r| r.get("steeringNote"))
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(redact_secrets);

    if event == "beforeShellExecution" || runtime == "cursor" {
        return if decision == "approve" {
            match steering {
                Some(s) => json!({
                    "permission": "allow",
                    "agent_message": format!("Approved in Engram. Operator steering note: {s}"),
                }),
                None => json!({ "permission": "allow" }),
            }
        } else {
            let agent_msg = match steering {
                Some(s) => format!("Denied in Engram. Operator steering instruction: {s}"),
                None => "This command was denied by the operator in Engram.".to_string(),
            };
            json!({
                "permission": "deny",
                "user_message": "Denied via Engram Remote Control",
                "agent_message": agent_msg,
            })
        };
    }

    if event == "BeforeTool" || matches!(runtime, "gemini-cli" | "gemini") {
        return if decision == "approve" {
            match steering {
                Some(s) => json!({
                    "decision": "allow",
                    "systemMessage": format!("Operator steering note via Engram: {s}"),
                }),
                None => json!({ "decision": "allow" }),
            }
        } else {
            let reason = match steering {
                Some(s) => format!("Denied in Engram. Operator steering instruction: {s}"),
                None => "This tool call was denied by the operator in Engram.".to_string(),
            };
            json!({
                "decision": "deny",
                "reason": reason,
                "systemMessage": reason,
            })
        };
    }

    if event == "PreToolUse" {
        return if decision == "approve" {
            let mut inner = json!({
                "hookEventName": "PreToolUse",
                "permissionDecision": "allow",
            });
            if let (Some(obj), Some(s)) = (inner.as_object_mut(), steering) {
                obj.insert(
                    "additionalContext".into(),
                    Value::String(format!("Operator steering note via Engram: {s}")),
                );
            }
            json!({ "hookSpecificOutput": inner })
        } else {
            let reason = match steering {
                Some(s) => format!("Denied in Engram. Operator steering instruction: {s}"),
                None => "This operation was denied by the operator in Engram.".to_string(),
            };
            json!({
                "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": reason,
                }
            })
        };
    }

    // Claude Code & Codex CLI `PermissionRequest` wire contract:
    // On `allow`, emit no extra fields for Codex (Codex fails closed on extra fields; any steering
    // note is queued in `engramd` for the immediately following `PostToolUse`). For Claude Code,
    // pass through server-validated `updatedPermissions` / `updatedInput` when requested.
    if decision == "approve" {
        let mut decision_obj = json!({
            "behavior": "allow"
        });
        if matches!(runtime, "claude-code" | "claude") {
            if let Some(obj) = decision_obj.as_object_mut() {
                if let Some(perms) = daemon_resp
                    .and_then(|r| r.get("updatedPermissions"))
                    .and_then(Value::as_array)
                    .filter(|arr| !arr.is_empty())
                {
                    obj.insert("updatedPermissions".into(), Value::Array(perms.clone()));
                }
                if let Some(updated_input) = daemon_resp
                    .and_then(|r| r.get("updatedInput"))
                    .filter(|v| v.is_object())
                {
                    obj.insert("updatedInput".into(), updated_input.clone());
                }
            }
        }
        json!({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": decision_obj,
            }
        })
    } else {
        let msg = match steering {
            Some(s) => format!("Denied in Engram. Operator steering instruction: {s}"),
            None => "This operation was denied by the operator in Engram.".to_string(),
        };
        json!({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {
                    "behavior": "deny",
                    "message": msg,
                }
            }
        })
    }
}

fn format_output(
    runtime: &str,
    event: &str,
    daemon_resp: Option<&Value>,
    git: Option<&engram_core::git_verify::GitSnapshot>,
) -> Value {
    if runtime == "windsurf" {
        return json!({});
    }
    if let Some(directive) = daemon_resp
        .and_then(|r| r.get("handoffDirective"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        let safe_dir = redact_secrets(directive);
        let block_stop = daemon_resp
            .and_then(|r| r.get("blockStopOnce"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        if matches!(event, "Stop" | "stop")
            && block_stop
            && matches!(runtime, "claude-code" | "claude")
        {
            return json!({
                "decision": "block",
                "reason": safe_dir,
            });
        }
        return render_injected_context(runtime, event, &safe_dir);
    }

    let steer = daemon_resp
        .and_then(|r| r.get("steerDirective"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let cached = daemon_resp
        .and_then(|r| r.get("cachedContext"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());

    match (steer, cached) {
        (Some(st), Some(ctx)) => {
            let combined = format!("{}\n\n{}", redact_secrets(st), redact_secrets(ctx));
            return render_injected_context(runtime, event, &combined);
        }
        (Some(st), None) => {
            return render_injected_context(runtime, event, &redact_secrets(st));
        }
        (None, Some(ctx)) => {
            return render_injected_context(runtime, event, &redact_secrets(ctx));
        }
        (None, None) => {}
    }

    // Fail open cleanly with empty object so agent prompts are never delayed or broken.
    let _ = git;
    json!({})
}

fn extract_session_id(parsed: &Value) -> Option<&str> {
    parsed
        .get("session_id")
        .or_else(|| parsed.get("sessionId"))
        .or_else(|| parsed.get("sessionID"))
        .or_else(|| parsed.get("conversationId"))
        .or_else(|| parsed.get("conversation_id"))
        .or_else(|| parsed.get("trajectory_id"))
        .or_else(|| parsed.get("generation_id"))
        .and_then(Value::as_str)
}

fn extract_cwd(parsed: &Value) -> Option<PathBuf> {
    if let Some(s) = parsed
        .get("cwd")
        .or_else(|| parsed.get("workspaceDir"))
        .or_else(|| parsed.get("directory"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(PathBuf::from(s));
    }
    if let Some(s) = parsed
        .get("workspace_roots")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(PathBuf::from(s));
    }
    if let Some(s) = parsed
        .get("workspacePaths")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    {
        return Some(PathBuf::from(s));
    }
    if let Ok(devin_dir) = std::env::var("DEVIN_PROJECT_DIR") {
        if !devin_dir.trim().is_empty() {
            return Some(PathBuf::from(devin_dir));
        }
    }
    std::env::current_dir().ok()
}

fn clean_env_val(key: &str, max_len: usize) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| {
            !s.is_empty()
                && s.len() <= max_len
                && !s.chars().any(|c| (c as u32) < 0x20 || c == '\u{7f}')
        })
}

fn validate_warp_focus_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("warp://session/") {
        if !rest.is_empty()
            && rest.len() <= 96
            && rest
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
        {
            return Some(trimmed.to_string());
        }
    }
    None
}

fn resolve_term_program(
    raw_term_program: Option<&str>,
    host_app_name: Option<&str>,
    has_warp_focus: bool,
    has_iterm: bool,
    has_kitty: bool,
    has_wezterm: bool,
) -> Option<String> {
    let clean_tp = raw_term_program
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let is_multiplexer = clean_tp
        .map(|s| s.eq_ignore_ascii_case("tmux") || s.eq_ignore_ascii_case("screen"))
        .unwrap_or(false);
    if let Some(tp) = clean_tp.filter(|_| !is_multiplexer) {
        return Some(tp.to_string());
    }
    if let Some(app_name) = host_app_name.map(str::trim).filter(|s| !s.is_empty()) {
        return Some(app_name.to_string());
    }
    if has_warp_focus {
        Some("WarpTerminal".to_string())
    } else if has_iterm {
        Some("iTerm.app".to_string())
    } else if has_kitty {
        Some("kitty".to_string())
    } else if has_wezterm {
        Some("WezTerm".to_string())
    } else {
        clean_tp.map(str::to_string)
    }
}

fn capture_terminal_context() -> Option<Value> {
    let focus_url = clean_env_val("WARP_FOCUS_URL", 160)
        .and_then(|v| validate_warp_focus_url(&v))
        .or_else(|| {
            clean_env_val("WARP_TERMINAL_SESSION_UUID", 96)
                .map(|uuid| format!("warp://session/{uuid}"))
                .and_then(|u| validate_warp_focus_url(&u))
        });
    let raw_term_program = clean_env_val("TERM_PROGRAM", 80);
    let tmux_pane = clean_env_val("TMUX_PANE", 64);
    let ancestor = engram_core::host_app::discover_ancestor_host_and_tty(
        std::process::id(),
        tmux_pane.as_deref(),
    );
    let has_iterm = clean_env_val("ITERM_SESSION_ID", 120).is_some();
    let has_kitty = clean_env_val("KITTY_WINDOW_ID", 64).is_some();
    let has_wezterm = clean_env_val("WEZTERM_PANE", 64).is_some();
    let term_program = resolve_term_program(
        raw_term_program.as_deref(),
        ancestor.host_app.as_ref().map(|h| h.app_name.as_str()),
        focus_url.is_some(),
        has_iterm,
        has_kitty,
        has_wezterm,
    );
    let term_session_id = clean_env_val("WARP_TERMINAL_SESSION_UUID", 120)
        .or_else(|| clean_env_val("ITERM_SESSION_ID", 120))
        .or_else(|| clean_env_val("TERM_SESSION_ID", 120))
        .or_else(|| clean_env_val("WEZTERM_PANE", 64))
        .or_else(|| clean_env_val("KITTY_WINDOW_ID", 64));
    let tty = ancestor.tty;

    if focus_url.is_none()
        && term_program.is_none()
        && term_session_id.is_none()
        && tmux_pane.is_none()
        && tty.is_none()
        && ancestor.host_app.is_none()
    {
        return None;
    }

    let mut obj = serde_json::Map::new();
    if let Some(host) = ancestor.host_app {
        obj.insert("hostAppPath".into(), Value::String(host.app_path));
        obj.insert("hostAppName".into(), Value::String(host.app_name));
        obj.insert("hostPid".into(), Value::Number(host.host_pid.into()));
    }
    if let Some(u) = focus_url {
        obj.insert("focusUrl".into(), Value::String(u));
    }
    if let Some(tp) = term_program {
        obj.insert("termProgram".into(), Value::String(tp));
    }
    if let Some(sid) = term_session_id {
        obj.insert("termSessionId".into(), Value::String(sid));
    }
    if let Some(pane) = tmux_pane {
        obj.insert("tmuxPane".into(), Value::String(pane));
    }
    if let Some(t) = tty {
        obj.insert("tty".into(), Value::String(t));
    }
    Some(Value::Object(obj))
}

#[derive(Default)]
struct TranscriptTailExtract {
    last_message: Option<String>,
    question_header: Option<String>,
    question_options: Vec<String>,
    recent_tools: Vec<String>,
    context_note: Option<String>,
}

fn is_allowed_transcript_path(p: &Path) -> bool {
    let ext_ok = p.extension().and_then(|e| e.to_str()) == Some("jsonl");
    if !ext_ok || !p.is_file() {
        return false;
    }
    let s = p.to_string_lossy();
    s.contains("/.claude/") || s.contains("/.codex/") || s.contains("/.gemini/")
}

fn extract_transcript_tail_context(path_str: &str) -> TranscriptTailExtract {
    let mut out = TranscriptTailExtract::default();
    let p = Path::new(path_str);
    if !is_allowed_transcript_path(p) {
        return out;
    }
    let Ok(mut file) = File::open(p) else {
        return out;
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    if len == 0 {
        return out;
    }
    const TAIL_BYTES: u64 = 65_536;
    if len > TAIL_BYTES {
        let _ = file.seek(SeekFrom::End(-(TAIL_BYTES as i64)));
    }
    let mut buf = Vec::new();
    if file.read_to_end(&mut buf).is_err() {
        return out;
    }
    let text = String::from_utf8_lossy(&buf);
    let mut lines: Vec<&str> = text.lines().collect();
    if len > TAIL_BYTES && !lines.is_empty() {
        lines.remove(0); // drop potentially split first line
    }

    let mut recent_tools: Vec<String> = Vec::new();
    let mut prior_text_snippet: Option<String> = None;

    for raw in lines.into_iter().rev() {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };

        // 1. Claude Code JSONL (`type == "assistant"`)
        if obj.get("type").and_then(Value::as_str) == Some("assistant") {
            if let Some(content) = obj
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                let mut text_parts: Vec<String> = Vec::new();
                for blk in content {
                    let btype = blk.get("type").and_then(Value::as_str).unwrap_or("");
                    if btype == "tool_use" {
                        if let Some(name) = blk.get("name").and_then(Value::as_str) {
                            if name == "AskUserQuestion" && out.last_message.is_none() {
                                if let Some(qs) = blk
                                    .get("input")
                                    .and_then(|i| i.get("questions"))
                                    .and_then(Value::as_array)
                                {
                                    if let Some(first) = qs.first() {
                                        if let Some(h) = first.get("header").and_then(Value::as_str) {
                                            out.question_header = Some(redact_secrets(h.trim()));
                                        }
                                        if let Some(q) = first.get("question").and_then(Value::as_str) {
                                            out.last_message = Some(redact_secrets(q.trim()));
                                        }
                                        if let Some(opts) = first.get("options").and_then(Value::as_array) {
                                            for o in opts.iter().take(6) {
                                                if let Some(lbl) = o.get("label").and_then(Value::as_str) {
                                                    out.question_options.push(redact_secrets(lbl.trim()));
                                                }
                                            }
                                        }
                                    }
                                }
                            } else if recent_tools.len() < 4 && !recent_tools.iter().any(|t| t == name) {
                                recent_tools.push(name.to_string());
                            }
                        }
                    } else if btype == "text" {
                        if let Some(t) = blk.get("text").and_then(Value::as_str) {
                            let tr = t.trim();
                            if !tr.is_empty() {
                                text_parts.push(tr.to_string());
                            }
                        }
                    }
                }
                if !text_parts.is_empty() {
                    let joined = text_parts.join("\n");
                    if out.last_message.is_none() {
                        let chars: Vec<char> = joined.chars().collect();
                        let tail: String = if chars.len() > 1400 {
                            chars[chars.len() - 1400..].iter().collect()
                        } else {
                            joined
                        };
                        out.last_message = Some(redact_secrets(&tail));
                    } else if prior_text_snippet.is_none() {
                        let first_line = joined
                            .lines()
                            .map(str::trim)
                            .find(|l| !l.is_empty() && !l.starts_with("```"))
                            .unwrap_or("");
                        if !first_line.is_empty() {
                            prior_text_snippet = Some(redact_secrets(
                                &first_line.chars().take(240).collect::<String>(),
                            ));
                        }
                    }
                }
            }
            if out.last_message.is_some() && recent_tools.len() >= 2 {
                break;
            }
            continue;
        }

        // 2. Codex JSONL (`event_msg` `task_complete` or `response_item` assistant `message`)
        if obj.get("type").and_then(Value::as_str) == Some("event_msg") {
            if let Some(pl) = obj.get("payload") {
                if pl.get("type").and_then(Value::as_str) == Some("task_complete")
                    && out.last_message.is_none()
                {
                    if let Some(msg) = pl
                        .get("last_agent_message")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        let chars: Vec<char> = msg.chars().collect();
                        let tail: String = if chars.len() > 1400 {
                            chars[chars.len() - 1400..].iter().collect()
                        } else {
                            msg.to_string()
                        };
                        out.last_message = Some(redact_secrets(&tail));
                    }
                }
            }
        } else if obj.get("type").and_then(Value::as_str) == Some("response_item") {
            if let Some(pl) = obj.get("payload") {
                if pl.get("type").and_then(Value::as_str) == Some("message")
                    && pl.get("role").and_then(Value::as_str) == Some("assistant")
                    && out.last_message.is_none()
                {
                    if let Some(content) = pl.get("content").and_then(Value::as_array) {
                        let parts: Vec<&str> = content
                            .iter()
                            .filter_map(|c| c.get("text").and_then(Value::as_str))
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .collect();
                        if !parts.is_empty() {
                            let joined = parts.join("\n");
                            let chars: Vec<char> = joined.chars().collect();
                            let tail: String = if chars.len() > 1400 {
                                chars[chars.len() - 1400..].iter().collect()
                            } else {
                                joined
                            };
                            out.last_message = Some(redact_secrets(&tail));
                        }
                    }
                }
            }
        }

        // 3. Antigravity JSONL (`type == "PLANNER_RESPONSE"`, bounded by `USER_INPUT`)
        if obj.get("type").and_then(Value::as_str) == Some("USER_INPUT") {
            break;
        }
        if obj.get("type").and_then(Value::as_str) == Some("PLANNER_RESPONSE") {
            if let Some(tcs) = obj.get("tool_calls").and_then(Value::as_array) {
                for tc in tcs.iter().rev() {
                    if let Some(name) = tc.get("name").and_then(Value::as_str).filter(|s| !s.is_empty()) {
                        if recent_tools.len() < 4 && !recent_tools.iter().any(|t| t == name) {
                            recent_tools.push(name.to_string());
                        }
                    }
                }
            }
            if let Some(content) = obj
                .get("content")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if out.last_message.is_none() {
                    let chars: Vec<char> = content.chars().collect();
                    let tail: String = if chars.len() > 1400 {
                        chars[chars.len() - 1400..].iter().collect()
                    } else {
                        content.to_string()
                    };
                    out.last_message = Some(redact_secrets(&tail));
                } else if prior_text_snippet.is_none() {
                    let first_line = content
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty() && !l.starts_with("```"))
                        .unwrap_or("");
                    if !first_line.is_empty() {
                        prior_text_snippet = Some(redact_secrets(
                            &first_line.chars().take(240).collect::<String>(),
                        ));
                    }
                }
            }
        }
    }

    recent_tools.reverse();
    out.recent_tools = recent_tools;
    out.context_note = prior_text_snippet;
    out
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().map(String::as_str) == Some("--version") {
        println!("engram-hook {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let runtime = args.first().map(String::as_str).unwrap_or("generic");
    let cli_event = args.get(1).map(String::as_str);

    let stdin_raw = read_stdin_bounded();
    let parsed: Value = serde_json::from_str(stdin_raw.trim()).unwrap_or_else(|_| json!({}));

    let event = cli_event
        .or_else(|| parsed.get("hook_event_name").and_then(Value::as_str))
        .or_else(|| parsed.get("agent_action_name").and_then(Value::as_str))
        .or_else(|| parsed.get("event").and_then(Value::as_str))
        .unwrap_or("unknown");

    let cwd = extract_cwd(&parsed);
    let sock = socket_path();
    let terminal = capture_terminal_context();

    if is_permission_event(event) {
        let tool_name_val = parsed
            .get("tool_name")
            .or_else(|| parsed.get("toolCall").and_then(|t| t.get("name")))
            .and_then(Value::as_str);
        let tool_input_val = parsed
            .get("tool_input")
            .or_else(|| parsed.get("toolCall").and_then(|t| t.get("args")));
        let mut perm_payload = json!({
            "runtime": runtime,
            "event": event,
            "session_id": extract_session_id(&parsed),
            "turn_id": parsed.get("turn_id").and_then(Value::as_str),
            "tool_name": tool_name_val,
            "tool_input": tool_input_val,
            "command": parsed.get("command").and_then(Value::as_str),
            "cwd": cwd.as_ref().map(|p| p.to_string_lossy().to_string()),
        });
        if let (Some(obj), Some(term)) = (perm_payload.as_object_mut(), terminal) {
            obj.insert("terminal".into(), term);
        }
        if let Some(obj) = perm_payload.as_object_mut() {
            if let Some(sugg) = parsed.get("permission_suggestions").filter(|v| v.is_array()) {
                obj.insert("permission_suggestions".into(), sugg.clone());
            }
            if let Some(mode) = parsed.get("permission_mode").and_then(Value::as_str) {
                obj.insert("permission_mode".into(), Value::String(mode.to_string()));
            }
            if let Some(tp) = parsed.get("transcript_path").and_then(Value::as_str) {
                obj.insert("transcript_path".into(), Value::String(tp.to_string()));
            }
        }
        let tool_name = tool_name_val.unwrap_or("");
        let is_fast_question_tool = matches!(tool_name, "AskUserQuestion" | "ask_question" | "ExitPlanMode")
            && !(event == "PermissionRequest" && matches!(runtime, "claude-code" | "claude"));
        let timeout_ms = if is_fast_question_tool {
            SOCKET_TIMEOUT_STARTUP_MS
        } else {
            SOCKET_TIMEOUT_PERMISSION_MS
        };
        let resp = if sock.exists() {
            post_to_daemon(&sock, "/hook/permission", &perm_payload, timeout_ms)
        } else {
            None
        };
        let output = format_permission_output(runtime, event, resp.as_ref());
        println!("{output}");
        return;
    }

    let git = cwd.as_deref().and_then(inspect_git_fast);

    // Redact any secrets in prompt/summary BEFORE sending over local socket.
    let summary = parsed
        .get("summary")
        .or_else(|| parsed.get("tool_name"))
        .and_then(Value::as_str)
        .map(redact_secrets);

    let notification_type = if event == "Notification" {
        parsed
            .get("notification_type")
            .or_else(|| parsed.get("type"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(64).collect::<String>())
    } else {
        None
    };
    let notification_title = if event == "Notification" {
        parsed
            .get("title")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| redact_secrets(s).chars().take(160).collect::<String>())
    } else {
        None
    };
    let notification_message = if event == "Notification" {
        parsed
            .get("message")
            .or_else(|| parsed.get("body"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| redact_secrets(s).chars().take(600).collect::<String>())
    } else {
        None
    };
    let mut last_assistant_message = if matches!(event, "Stop" | "stop" | "AfterAgent" | "Notification") {
        parsed
            .get("last_assistant_message")
            .or_else(|| parsed.get("lastAssistantMessage"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| {
                // Keep only the redacted trailing window needed to detect a direct closing question.
                let chars: Vec<char> = s.chars().collect();
                let tail: String = if chars.len() > 1400 {
                    chars[chars.len() - 1400..].iter().collect()
                } else {
                    s.to_string()
                };
                redact_secrets(&tail)
            })
    } else {
        None
    };

    let mut question_header: Option<String> = None;
    let mut question_options: Vec<String> = Vec::new();
    let mut recent_tools: Vec<String> = Vec::new();
    let mut context_note: Option<String> = None;

    if matches!(event, "Notification" | "Stop" | "stop" | "AfterAgent") && last_assistant_message.is_none() {
        if let Some(tp) = parsed
            .get("transcript_path")
            .or_else(|| parsed.get("transcriptPath"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let tail_ctx = extract_transcript_tail_context(tp);
            if tail_ctx.last_message.is_some() {
                last_assistant_message = tail_ctx.last_message;
            }
            question_header = tail_ctx.question_header;
            question_options = tail_ctx.question_options;
            recent_tools = tail_ctx.recent_tools;
            context_note = tail_ctx.context_note;
        }
    }

    let mut daemon_payload = json!({
        "runtime": runtime,
        "event": event,
        "session_id": extract_session_id(&parsed),
        "tool_name": parsed.get("tool_name").and_then(Value::as_str),
        "cwd": cwd.as_ref().map(|p| p.to_string_lossy().to_string()),
        "summary": summary,
        "requestId": parsed.get("requestId").and_then(Value::as_str),
        "git": git,
    });
    if let Some(obj) = daemon_payload.as_object_mut() {
        if let Some(term) = terminal {
            obj.insert("terminal".into(), term);
        }
        if let Some(nt) = notification_type {
            obj.insert("notification_type".into(), Value::String(nt));
        }
        if let Some(t) = notification_title {
            obj.insert("title".into(), Value::String(t));
        }
        if let Some(m) = notification_message {
            obj.insert("message".into(), Value::String(m));
        }
        if let Some(lam) = last_assistant_message {
            obj.insert("last_assistant_message".into(), Value::String(lam));
        }
        if let Some(qh) = question_header {
            obj.insert("question_header".into(), Value::String(qh));
        }
        if !question_options.is_empty() {
            obj.insert(
                "question_options".into(),
                Value::Array(question_options.into_iter().map(Value::String).collect()),
            );
        }
        if !recent_tools.is_empty() {
            obj.insert(
                "recent_tools".into(),
                Value::Array(recent_tools.into_iter().map(Value::String).collect()),
            );
        }
        if let Some(cn) = context_note {
            obj.insert("context_note".into(), Value::String(cn));
        }
        if let Some(tr) = parsed
            .get("terminationReason")
            .or_else(|| parsed.get("termination_reason"))
            .and_then(Value::as_str)
            .filter(|s| !s.trim().is_empty())
        {
            obj.insert("termination_reason".into(), Value::String(tr.trim().to_string()));
        }
        if let Some(fi) = parsed.get("fullyIdle").and_then(Value::as_bool) {
            obj.insert("fully_idle".into(), Value::Bool(fi));
        }
        if let Some(parent_id) = parsed
            .get("parent_conversation_id")
            .or_else(|| parsed.get("parentConversationId"))
            .or_else(|| parsed.get("parent_session_id"))
            .or_else(|| parsed.get("parentSessionId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert("parent_conversation_id".into(), Value::String(parent_id.to_string()));
        }
        if let Some(depth) = parsed
            .get("nesting_depth")
            .or_else(|| parsed.get("nestingDepth"))
            .and_then(Value::as_u64)
        {
            obj.insert("nesting_depth".into(), json!(depth));
        }
        if let Some(is_sub) = parsed
            .get("is_subagent")
            .or_else(|| parsed.get("isSubagent"))
            .and_then(Value::as_bool)
        {
            obj.insert("is_subagent".into(), Value::Bool(is_sub));
        }
        if let Some(agent_id) = parsed
            .get("agent_id")
            .or_else(|| parsed.get("agentId"))
            .or_else(|| parsed.get("subagent_id"))
            .or_else(|| parsed.get("subagentId"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert("agent_id".into(), Value::String(agent_id.to_string()));
        }
        if let Some(agent_name) = parsed
            .get("agent_name")
            .or_else(|| parsed.get("agentName"))
            .or_else(|| parsed.get("subagent_type"))
            .or_else(|| parsed.get("subagentType"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            obj.insert("agent_name".into(), Value::String(agent_name.to_string()));
        }
    }

    let timeout_ms = if is_startup_event(event) {
        SOCKET_TIMEOUT_STARTUP_MS
    } else {
        SOCKET_TIMEOUT_FAST_MS
    };
    let daemon_resp = if sock.exists() {
        post_to_daemon(&sock, "/hook", &daemon_payload, timeout_ms)
    } else {
        None
    };

    let output = format_output(runtime, event, daemon_resp.as_ref(), git.as_ref());
    println!("{output}");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_graceful_handoff_directive_for_post_tool_use_and_one_shot_stop() {
        let post = format_output(
            "claude-code",
            "PostToolUse",
            Some(&json!({
                "handoffDirective": "Save checkpoint_task and hand off to Codex.",
                "blockStopOnce": false,
            })),
            None,
        );
        assert_eq!(
            post["hookSpecificOutput"]["hookEventName"].as_str(),
            Some("PostToolUse")
        );
        assert_eq!(
            post["hookSpecificOutput"]["additionalContext"].as_str(),
            Some("Save checkpoint_task and hand off to Codex.")
        );

        let stop_block = format_output(
            "claude-code",
            "Stop",
            Some(&json!({
                "handoffDirective": "Save checkpoint_task before stopping.",
                "blockStopOnce": true,
            })),
            None,
        );
        assert_eq!(stop_block["decision"].as_str(), Some("block"));
        assert_eq!(
            stop_block["reason"].as_str(),
            Some("Save checkpoint_task before stopping.")
        );

        let cursor_ctx = format_output(
            "cursor",
            "postToolUse",
            Some(&json!({
                "cachedContext": "Engram project context (engram): 2 open tasks.",
            })),
            None,
        );
        assert_eq!(
            cursor_ctx["additional_context"].as_str(),
            Some("Engram project context (engram): 2 open tasks.")
        );

        let ag_ctx = format_output(
            "antigravity",
            "SessionStart",
            Some(&json!({
                "cachedContext": "Engram project context (engram).",
            })),
            None,
        );
        assert_eq!(
            ag_ctx["injectSteps"][0]["systemMessage"]["systemMessage"].as_str(),
            Some("Engram project context (engram).")
        );
    }

    #[test]
    fn formats_native_permission_outputs_for_codex_claude_cursor_gemini_and_devin() {
        // Codex / Claude allow -> strict allow wire schema (no extra keys that fail closed)
        let codex_allow = format_permission_output(
            "codex",
            "PermissionRequest",
            Some(&json!({ "decision": "approve", "steeringNote": "Run fast tests next" })),
        );
        assert_eq!(
            codex_allow,
            json!({
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": { "behavior": "allow" }
                }
            })
        );

        // Codex / Claude deny with steer -> message carries steering instruction
        let codex_deny = format_permission_output(
            "codex",
            "PermissionRequest",
            Some(&json!({ "decision": "deny", "steeringNote": "Use bun test instead" })),
        );
        assert_eq!(
            codex_deny["hookSpecificOutput"]["decision"]["behavior"].as_str(),
            Some("deny")
        );
        assert!(codex_deny["hookSpecificOutput"]["decision"]["message"]
            .as_str()
            .unwrap()
            .contains("Use bun test instead"));

        // Cursor beforeShellExecution deny with steer -> permission + agent_message
        let cursor_deny = format_permission_output(
            "cursor",
            "beforeShellExecution",
            Some(&json!({ "decision": "deny", "steeringNote": "Use --dry-run first" })),
        );
        assert_eq!(cursor_deny["permission"].as_str(), Some("deny"));
        assert!(cursor_deny["agent_message"]
            .as_str()
            .unwrap()
            .contains("Use --dry-run first"));

        // Gemini CLI BeforeTool deny with steer -> decision + reason + systemMessage
        let gemini_deny = format_permission_output(
            "gemini-cli",
            "BeforeTool",
            Some(&json!({ "decision": "deny", "steeringNote": "Check branch first" })),
        );
        assert_eq!(gemini_deny["decision"].as_str(), Some("deny"));
        assert!(gemini_deny["reason"]
            .as_str()
            .unwrap()
            .contains("Check branch first"));

        // Passthrough -> empty object so native prompt stays authoritative
        assert_eq!(
            format_permission_output(
                "codex",
                "PermissionRequest",
                Some(&json!({ "decision": "passthrough" }))
            ),
            json!({})
        );

        // Claude Code PermissionRequest forwards updatedPermissions & updatedInput
        let sugg = json!([{
            "type": "addRules",
            "behavior": "allow",
            "destination": "localSettings",
            "rules": [{ "toolName": "Bash", "ruleContent": "npm test" }]
        }]);
        let upd_input = json!({
            "questions": [{ "question": "Deploy?", "options": [{ "label": "Yes" }] }],
            "answers": { "Deploy?": "Yes" }
        });
        let claude_allow = format_permission_output(
            "claude-code",
            "PermissionRequest",
            Some(&json!({
                "decision": "approve",
                "updatedPermissions": sugg,
                "updatedInput": upd_input,
            })),
        );
        assert_eq!(
            claude_allow["hookSpecificOutput"]["decision"]["updatedPermissions"],
            sugg
        );
        assert_eq!(
            claude_allow["hookSpecificOutput"]["decision"]["updatedInput"],
            upd_input
        );

        // Codex PermissionRequest must strip updatedPermissions & updatedInput (fails closed otherwise)
        let codex_stripped = format_permission_output(
            "codex",
            "PermissionRequest",
            Some(&json!({
                "decision": "approve",
                "updatedPermissions": sugg,
                "updatedInput": upd_input,
            })),
        );
        assert_eq!(
            codex_stripped,
            json!({
                "hookSpecificOutput": {
                    "hookEventName": "PermissionRequest",
                    "decision": { "behavior": "allow" }
                }
            })
        );
    }

    #[test]
    fn resolves_host_app_agnostic_term_program_directly_and_through_tmux() {
        assert_eq!(
            resolve_term_program(Some("ghostty"), Some("Ghostty"), false, false, false, false).as_deref(),
            Some("ghostty")
        );
        assert_eq!(
            resolve_term_program(None, Some("Rio"), false, false, false, false).as_deref(),
            Some("Rio")
        );
        assert_eq!(
            resolve_term_program(Some("tmux"), Some("Alacritty"), false, false, false, false).as_deref(),
            Some("Alacritty")
        );
        assert_eq!(
            resolve_term_program(Some("tmux"), None, false, false, false, false).as_deref(),
            Some("tmux")
        );
    }

    #[test]
    fn extracts_antigravity_planner_response_bounded_by_user_input() {
        let dir = std::env::temp_dir().join(format!("engram-hook-agy-test-{}", std::process::id()));
        let gem = dir.join(".gemini").join("antigravity");
        std::fs::create_dir_all(&gem).unwrap();
        let tp = gem.join("transcript.jsonl");
        let content = [
            json!({ "type": "PLANNER_RESPONSE", "content": "Old turn question?" }).to_string(),
            json!({ "type": "USER_INPUT", "content": "go ahead" }).to_string(),
            json!({ "type": "PLANNER_RESPONSE", "content": "Checking files first.", "tool_calls": [{ "name": "read_file" }, { "name": "run_command" }] }).to_string(),
            json!({ "type": "PLANNER_RESPONSE", "content": "Done! Should I deploy this now?" }).to_string(),
        ].join("\n");
        std::fs::write(&tp, content).unwrap();

        let extracted = extract_transcript_tail_context(tp.to_str().unwrap());
        assert_eq!(extracted.last_message.as_deref(), Some("Done! Should I deploy this now?"));
        assert_eq!(extracted.context_note.as_deref(), Some("Checking files first."));
        assert_eq!(extracted.recent_tools, vec!["read_file", "run_command"]);

        // Ensure a turn with only USER_INPUT does not leak the previous turn's question.
        let content2 = [
            json!({ "type": "PLANNER_RESPONSE", "content": "Old question?" }).to_string(),
            json!({ "type": "USER_INPUT", "content": "working on it" }).to_string(),
        ].join("\n");
        std::fs::write(&tp, content2).unwrap();
        let extracted2 = extract_transcript_tail_context(tp.to_str().unwrap());
        assert_eq!(extracted2.last_message, None);

        let _ = std::fs::remove_dir_all(&dir);
    }
}

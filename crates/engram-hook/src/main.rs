use engram_core::{git_verify::inspect_git_fast, redact::redact_secrets};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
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
    // On `allow`, emit no extra fields (Codex fails closed on extra fields; any steering note is
    // queued in `engramd` for the immediately following `PostToolUse`).
    if decision == "approve" {
        json!({
            "hookSpecificOutput": {
                "hookEventName": "PermissionRequest",
                "decision": {
                    "behavior": "allow"
                }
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

    if is_permission_event(event) {
        let perm_payload = json!({
            "runtime": runtime,
            "event": event,
            "session_id": extract_session_id(&parsed),
            "turn_id": parsed.get("turn_id").and_then(Value::as_str),
            "tool_name": parsed.get("tool_name").and_then(Value::as_str),
            "tool_input": parsed.get("tool_input"),
            "command": parsed.get("command").and_then(Value::as_str),
            "cwd": cwd.as_ref().map(|p| p.to_string_lossy().to_string()),
        });
        let resp = if sock.exists() {
            post_to_daemon(&sock, "/hook/permission", &perm_payload, SOCKET_TIMEOUT_PERMISSION_MS)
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
    let last_assistant_message = if matches!(event, "Stop" | "stop" | "AfterAgent") {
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
    }
}

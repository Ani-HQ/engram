use engram_core::{git_verify::inspect_git_fast, redact::redact_secrets};
use serde_json::{json, Value};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::net::UnixStream;

const MAX_STDIN_BYTES: usize = 128 * 1024;
const SOCKET_TIMEOUT_MS: u64 = 120;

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
fn post_hook_to_daemon(sock: &Path, payload: &Value) -> Option<Value> {
    let mut stream = UnixStream::connect(sock).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(SOCKET_TIMEOUT_MS)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(SOCKET_TIMEOUT_MS)));
    let body = payload.to_string();
    let req = format!(
        "POST /hook HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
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
fn post_hook_to_daemon(_sock: &Path, _payload: &Value) -> Option<Value> {
    None
}

fn read_stdin_bounded() -> String {
    let mut buf = Vec::with_capacity(4096);
    let _ = io::stdin().take(MAX_STDIN_BYTES as u64).read_to_end(&mut buf);
    String::from_utf8_lossy(&buf).into_owned()
}

fn format_output(runtime: &str, event: &str, daemon_resp: Option<&Value>, git: Option<&engram_core::git_verify::GitSnapshot>) -> Value {
    let cached = daemon_resp
        .and_then(|r| r.get("cachedContext"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());

    if let Some(ctx) = cached {
        let safe_ctx = redact_secrets(ctx);
        if matches!(runtime, "claude-code" | "codex" | "gemini" | "antigravity") {
            return json!({
                "hookSpecificOutput": {
                    "hookEventName": event,
                    "additionalContext": safe_ctx,
                }
            });
        }
        return json!({ "context": safe_ctx });
    }

    // Fail open cleanly with empty object so agent prompts are never delayed or broken.
    let _ = git;
    json!({})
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
        .or_else(|| parsed.get("event").and_then(Value::as_str))
        .unwrap_or("unknown");

    let cwd = parsed
        .get("cwd")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .or_else(|| std::env::current_dir().ok());

    let git = cwd.as_deref().and_then(inspect_git_fast);

    // Redact any secrets in prompt/summary BEFORE sending over local socket.
    let summary = parsed
        .get("summary")
        .or_else(|| parsed.get("tool_name"))
        .and_then(Value::as_str)
        .map(redact_secrets);

    let daemon_payload = json!({
        "runtime": runtime,
        "event": event,
        "cwd": cwd.as_ref().map(|p| p.to_string_lossy().to_string()),
        "summary": summary,
        "requestId": parsed.get("requestId").and_then(Value::as_str),
        "git": git,
    });

    let sock = socket_path();
    let daemon_resp = if sock.exists() {
        post_hook_to_daemon(&sock, &daemon_payload)
    } else {
        None
    };

    let output = format_output(runtime, event, daemon_resp.as_ref(), git.as_ref());
    println!("{output}");
}

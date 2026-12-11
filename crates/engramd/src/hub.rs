use crate::cloud::{call_cloud_tool, forward_mcp_jsonrpc};
use crate::keychain::CredentialStore;
use crate::store::{now_ms, EncryptedLocalStore};
use engram_core::{
    git_verify::inspect_git_fast,
    redact::{redact_secrets, repo_page_slug},
};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener};
use std::path::{Path, PathBuf};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
use std::thread;
use std::time::Duration;

#[cfg(unix)]
use std::os::unix::net::UnixListener;

const MAX_HTTP_BODY: usize = 512 * 1024;
const CACHE_TTL_MS: i64 = 15 * 60 * 1000;

pub struct HubState {
    pub credentials: CredentialStore,
    pub store: EncryptedLocalStore,
    pub socket_path: PathBuf,
    pub http_port: Option<u16>,
    pub local_secret: String,
    pub shutdown: AtomicBool,
}

impl HubState {
    pub fn drain_wal(&self, limit: i64) -> (usize, usize) {
        let Ok(Some(cred)) = self.credentials.load() else {
            return (0, 0);
        };
        let Ok(items) = self.store.due_wal_items(limit) else {
            return (0, 0);
        };
        let mut sent = 0usize;
        let mut failed = 0usize;
        for item in items {
            let args: Value = serde_json::from_str(&item.arguments_json).unwrap_or_else(|_| json!({}));
            match call_cloud_tool(&cred, &item.tool_name, args) {
                Ok(res) => {
                    let has_rpc_error = res.get("error").is_some();
                    let has_tool_error = res
                        .get("result")
                        .and_then(|r| r.get("isError"))
                        .and_then(Value::as_bool)
                        .unwrap_or(false);
                    if !has_rpc_error && !has_tool_error {
                        let _ = self.store.mark_wal_sent(item.id);
                        sent += 1;
                    } else {
                        let msg = res
                            .get("error")
                            .and_then(|e| e.get("message"))
                            .and_then(Value::as_str)
                            .or_else(|| {
                                res.get("result")
                                    .and_then(|r| r.get("content"))
                                    .and_then(Value::as_array)
                                    .and_then(|arr| arr.first())
                                    .and_then(|c| c.get("text"))
                                    .and_then(Value::as_str)
                            })
                            .unwrap_or("mcp_tool_error");
                        let _ = self.store.mark_wal_retry(item.id, msg);
                        failed += 1;
                    }
                }
                Err(err) => {
                    let _ = self.store.mark_wal_retry(item.id, &err);
                    failed += 1;
                }
            }
        }
        (sent, failed)
    }

    pub fn handle_request(&self, method: &str, path: &str, body_bytes: &[u8]) -> (u16, Value) {
        match (method, path) {
            ("GET", "/health") | ("GET", "/status") => {
                let stats = self.store.stats().unwrap_or(crate::store::StoreStats {
                    cache_entries: 0,
                    wal_pending: 0,
                    wal_failed: 0,
                });
                let cred = self.credentials.load().ok().flatten();
                (
                    200,
                    json!({
                        "ok": true,
                        "daemon": "engramd",
                        "version": env!("CARGO_PKG_VERSION"),
                        "pid": std::process::id(),
                        "backend": self.credentials.backend().as_str(),
                        "cloudConfigured": cred.is_some(),
                        "host": cred.as_ref().map(|c| c.host.clone()),
                        "socketPath": self.socket_path.to_string_lossy(),
                        "httpPort": self.http_port,
                        "cacheEntries": stats.cache_entries,
                        "walPending": stats.wal_pending,
                        "walFailed": stats.wal_failed,
                    }),
                )
            }
            ("POST", "/sync") => {
                let (sent, failed) = self.drain_wal(25);
                let stats = self.store.stats().ok();
                (
                    200,
                    json!({
                        "ok": true,
                        "sent": sent,
                        "failed": failed,
                        "walPending": stats.as_ref().map(|s| s.wal_pending).unwrap_or(0),
                    }),
                )
            }
            ("POST", "/hook") => self.handle_hook(body_bytes),
            ("POST", "/mcp") => self.handle_mcp_proxy(body_bytes),
            ("GET", "/mcp") => (405, json!({ "error": "method_not_allowed" })),
            _ => (404, json!({ "error": "not_found" })),
        }
    }

    fn handle_hook(&self, body_bytes: &[u8]) -> (u16, Value) {
        let payload: Value = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(_) => return (400, json!({ "error": "invalid_json" })),
        };
        let event = payload
            .get("event")
            .or_else(|| payload.get("hook_event_name"))
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let cwd = payload.get("cwd").and_then(Value::as_str);
        let git = cwd.and_then(|dir| inspect_git_fast(Path::new(dir)));
        let repo_slug = git.as_ref().map(|g| repo_page_slug(g.repo.as_deref()));

        // Serve hot-cached context immediately (<2ms) on SessionStart / UserPromptSubmit.
        let cached_context = if matches!(event, "SessionStart" | "UserPromptSubmit" | "agent.start") {
            repo_slug
                .as_deref()
                .and_then(|slug| self.store.get_latest_for_repo(slug).ok().flatten())
        } else {
            None
        };

        // Redact & enqueue compact session/handoff receipts to the offline WAL for async sync.
        let mut wal_id: Option<i64> = None;
        if let Some(note) = payload.get("summary").and_then(Value::as_str) {
            let safe_summary = redact_secrets(note);
            let req_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("hook_{}_{}", now_ms(), std::process::id()));
            let mut args = json!({
                "tool": format!("hook.{event}"),
                "summary": safe_summary,
                "status": "completed",
                "actionKey": req_id,
                "eventId": req_id,
            });
            if let Some(obj) = args.as_object_mut() {
                if let Some(rt) = payload.get("runtime").and_then(Value::as_str).filter(|s| !s.trim().is_empty()) {
                    obj.insert("harness".into(), Value::String(rt.to_string()));
                }
                if let Some(repo) = git.as_ref().and_then(|g| g.repo.as_ref()) {
                    obj.insert("resource".into(), Value::String(repo.clone()));
                }
                if let Some(branch) = git.as_ref().and_then(|g| g.branch.as_ref()) {
                    obj.insert("detail".into(), Value::String(format!("branch: {branch}")));
                }
            }
            wal_id = self
                .store
                .enqueue_wal(&req_id, "record_action", &args.to_string())
                .ok();
        } else if let Some(session_id) = payload
            .get("session_id")
            .and_then(Value::as_str)
            .filter(|_| matches!(event, "UserPromptSubmit" | "PostToolUse" | "Stop" | "SessionEnd"))
        {
            let safe_sid: String = session_id
                .chars()
                .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
                .take(48)
                .collect();
            let sid_part = if safe_sid.is_empty() { "session" } else { safe_sid.as_str() };
            let run_id = format!("claude_{sid_part}");
            let project_label = git
                .as_ref()
                .and_then(|g| g.repo.as_deref())
                .or_else(|| {
                    cwd.and_then(|dir| Path::new(dir).file_name().and_then(|s| s.to_str()))
                })
                .filter(|s| !s.trim().is_empty())
                .unwrap_or("workspace");
            let tool_used = payload.get("tool_name").and_then(Value::as_str);
            let (status, summary, current_step): (&str, String, Option<String>) = match event {
                "Stop" | "SessionEnd" => (
                    "completed",
                    format!("Completed turn in {project_label}"),
                    None,
                ),
                "PostToolUse" => (
                    "running",
                    format!("Active in {project_label}"),
                    Some(format!("Ran {}", tool_used.unwrap_or("tool"))),
                ),
                _ => (
                    "running",
                    format!("Active in {project_label}"),
                    Some("Processing prompt".to_string()),
                ),
            };
            let ts = now_ms();
            let req_id = payload
                .get("requestId")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("hook_{ts}_{}", std::process::id()));
            let mut args = json!({
                "tool": "agent.session",
                "summary": summary,
                "status": status,
                "taskTitle": format!("Claude Code — {project_label}"),
                "runId": run_id,
                "actionKey": format!("act_{sid_part}_{ts}"),
                "eventId": req_id,
            });
            if let Some(obj) = args.as_object_mut() {
                let rt = payload
                    .get("runtime")
                    .and_then(Value::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or("claude-code");
                obj.insert("harness".into(), Value::String(rt.to_string()));
                if let Some(repo) = git.as_ref().and_then(|g| g.repo.as_ref()) {
                    obj.insert("resource".into(), Value::String(repo.clone()));
                }
                if let Some(branch) = git.as_ref().and_then(|g| g.branch.as_ref()) {
                    obj.insert("detail".into(), Value::String(format!("branch: {branch}")));
                }
                if let Some(step) = current_step {
                    obj.insert("currentStep".into(), Value::String(step));
                }
            }
            wal_id = self
                .store
                .enqueue_wal(&req_id, "record_action", &args.to_string())
                .ok();
        }

        (
            200,
            json!({
                "ok": true,
                "event": event,
                "git": git,
                "cachedContext": cached_context,
                "walQueuedId": wal_id,
            }),
        )
    }

    fn handle_mcp_proxy(&self, body_bytes: &[u8]) -> (u16, Value) {
        let msg: Value = match serde_json::from_slice(body_bytes) {
            Ok(v) => v,
            Err(_) => {
                return (
                    400,
                    json!({"jsonrpc":"2.0","id":null,"error":{"code":-32700,"message":"Parse error"}}),
                )
            }
        };
        let id = msg.get("id").cloned().unwrap_or(Value::Null);
        let is_notification = msg.get("id").is_none() || msg.get("id") == Some(&Value::Null);
        let cred = self.credentials.load().ok().flatten();
        if is_notification {
            if let Some(ref c) = cred {
                let _ = forward_mcp_jsonrpc(c, &msg);
            }
            return (202, Value::Null);
        }
        let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
        let tool_name = msg
            .get("params")
            .and_then(|p| p.get("name"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let args = msg
            .get("params")
            .and_then(|p| p.get("arguments"))
            .cloned()
            .unwrap_or_else(|| json!({}));

        let cache_key = if method == "tools/call" && matches!(tool_name, "recall" | "find_tasks" | "resume_task") {
            Some(format!("{tool_name}:{}", args))
        } else {
            None
        };
        let repo_hint = args
            .get("repo")
            .or_else(|| args.get("project"))
            .and_then(Value::as_str)
            .map(|r| repo_page_slug(Some(r)));

        if let Some(ref c) = cred {
            match forward_mcp_jsonrpc(c, &msg) {
                Ok(res) => {
                    if let Some(ref key) = cache_key {
                        if let Ok(serialized) = serde_json::to_string(&res) {
                            let _ = self.store.put_cache(key, repo_hint.as_deref(), &serialized, CACHE_TTL_MS);
                        }
                    }
                    return (200, res);
                }
                Err(_) => { /* Fall through to offline hot cache / WAL below. */ }
            }
        }

        // Offline fallback 1: serve warm encrypted hot cache for reads.
        if let Some(ref key) = cache_key {
            if let Ok(Some(hit)) = self.store.get_cache(key) {
                if let Ok(mut parsed) = serde_json::from_str::<Value>(&hit) {
                    if let Some(obj) = parsed.as_object_mut() {
                        obj.insert("id".into(), id);
                        obj.insert("_engram_offline_cache".into(), Value::Bool(true));
                    }
                    return (200, parsed);
                }
            }
        }

        // Offline fallback 2: persist write tools into the encrypted durable WAL.
        if method == "tools/call" && matches!(tool_name, "remember" | "checkpoint_task" | "record_action" | "put_page") {
            let safe_args = redact_secrets(&args.to_string());
            let req_id = args
                .get("requestId")
                .and_then(Value::as_str)
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("wal_{}_{}", tool_name, now_ms()));
            if let Ok(wal_id) = self.store.enqueue_wal(&req_id, tool_name, &safe_args) {
                return (
                    200,
                    json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "result": {
                            "content": [{
                                "type": "text",
                                "text": json!({
                                    "ok": true,
                                    "queuedOffline": true,
                                    "walId": wal_id,
                                    "requestId": req_id,
                                    "note": "Engram Cloud is unreachable; saved to encrypted local WAL for automatic sync."
                                }).to_string()
                            }]
                        }
                    }),
                );
            }
        }

        (
            503,
            json!({
                "jsonrpc": "2.0",
                "id": id,
                "error": {
                    "code": -32000,
                    "message": if cred.is_some() {
                        "Engram Cloud is temporarily unreachable and no cached entry matched."
                    } else {
                        "engramd is not signed in yet. Run `engramd auth login`."
                    }
                }
            }),
        )
    }
}

fn serve_http_stream<S: Read + Write>(mut stream: S, state: &Arc<HubState>, require_bearer: bool) {
    let mut reader = BufReader::new(&mut stream);
    let mut request_line = String::new();
    if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
        return;
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 2 {
        return;
    }
    let method = parts[0].to_string();
    let path = parts[1].split('?').next().unwrap_or("/").to_string();

    let mut content_length = 0usize;
    let mut auth_header: Option<String> = None;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            break;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                content_length = v.trim().parse().unwrap_or(0);
            } else if k.eq_ignore_ascii_case("authorization") {
                auth_header = Some(v.trim().to_string());
            }
        }
    }

    if content_length > MAX_HTTP_BODY {
        let resp = "HTTP/1.1 413 Payload Too Large\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes());
        return;
    }

    let mut body = vec![0u8; content_length];
    if content_length > 0 && reader.read_exact(&mut body).is_err() {
        return;
    }
    drop(reader);

    if require_bearer && path != "/health" {
        let expected = format!("Bearer {}", state.local_secret);
        if auth_header.as_deref() != Some(expected.as_str()) {
            let msg = r#"{"error":"unauthorized"}"#;
            let resp = format!(
                "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                msg.len(),
                msg
            );
            let _ = stream.write_all(resp.as_bytes());
            return;
        }
    }

    let (status, json_body) = state.handle_request(&method, &path, &body);
    if status == 202 {
        let resp = "HTTP/1.1 202 Accepted\r\nCache-Control: no-store\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        let _ = stream.write_all(resp.as_bytes());
        let _ = stream.flush();
        return;
    }
    let reason = match status {
        200 => "OK",
        202 => "Accepted",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        405 => "Method Not Allowed",
        503 => "Service Unavailable",
        _ => "Error",
    };
    let rendered = json_body.to_string();
    let response = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        rendered.len(),
        rendered
    );
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();

    if method == "POST"
        && path == "/hook"
        && json_body.get("walQueuedId").and_then(Value::as_i64).is_some()
    {
        let flush_state = Arc::clone(state);
        thread::spawn(move || {
            let _ = flush_state.drain_wal(5);
        });
    }
}

pub fn run_hub(state: Arc<HubState>) -> Result<(), String> {
    // Background WAL sync loop
    let bg_state = Arc::clone(&state);
    thread::spawn(move || {
        while !bg_state.shutdown.load(Ordering::Relaxed) {
            thread::sleep(Duration::from_secs(15));
            if bg_state.shutdown.load(Ordering::Relaxed) {
                break;
            }
            let _ = bg_state.drain_wal(10);
        }
    });

    // Optional loopback-only TCP HTTP listener (requires local bearer except /health)
    if let Some(port) = state.http_port {
        let addr: SocketAddr = ([127, 0, 0, 1], port).into();
        let listener = TcpListener::bind(addr).map_err(|e| format!("Failed to bind {addr}: {e}"))?;
        let tcp_state = Arc::clone(&state);
        thread::spawn(move || {
            for incoming in listener.incoming() {
                if tcp_state.shutdown.load(Ordering::Relaxed) {
                    break;
                }
                if let Ok(stream) = incoming {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                    let st = Arc::clone(&tcp_state);
                    thread::spawn(move || serve_http_stream(stream, &st, false));
                }
            }
        });
    }

    #[cfg(unix)]
    {
        if let Some(parent) = state.socket_path.parent() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        if state.socket_path.exists() {
            let _ = std::fs::remove_file(&state.socket_path);
        }
        let listener = UnixListener::bind(&state.socket_path)
            .map_err(|e| format!("Failed to bind Unix socket {}: {e}", state.socket_path.display()))?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&state.socket_path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;

        eprintln!(
            "[engramd] listening on unix://{} (http: {:?})",
            state.socket_path.display(),
            state.http_port
        );
        for incoming in listener.incoming() {
            if state.shutdown.load(Ordering::Relaxed) {
                break;
            }
            if let Ok(stream) = incoming {
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
                let st = Arc::clone(&state);
                thread::spawn(move || serve_http_stream(stream, &st, false));
            }
        }
        let _ = std::fs::remove_file(&state.socket_path);
        Ok(())
    }

    #[cfg(not(unix))]
    {
        loop {
            if state.shutdown.load(Ordering::Relaxed) {
                break;
            }
            thread::sleep(Duration::from_secs(1));
        }
        Ok(())
    }
}

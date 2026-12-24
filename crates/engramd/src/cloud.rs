use crate::keychain::RootCredential;
use serde_json::{json, Value};
use std::sync::OnceLock;
use std::time::Duration;

const CLOUD_CONNECT_TIMEOUT_SECS: u64 = 4;
const CLOUD_TIMEOUT_SECS: u64 = 8;

pub struct HttpJsonResponse {
    pub status: u16,
    pub body: Value,
}

fn agent() -> &'static ureq::Agent {
    static CLOUD_AGENT: OnceLock<ureq::Agent> = OnceLock::new();
    CLOUD_AGENT.get_or_init(|| {
        ureq::AgentBuilder::new()
            .timeout_connect(Duration::from_secs(CLOUD_CONNECT_TIMEOUT_SECS))
            .timeout(Duration::from_secs(CLOUD_TIMEOUT_SECS))
            .redirects(0)
            .build()
    })
}

pub fn forward_mcp_jsonrpc(
    cred: &RootCredential,
    harness: Option<&str>,
    body: &Value,
) -> Result<Value, String> {
    let token = cred
        .token_for_harness(harness)
        .ok_or_else(|| "no_mcp_token_configured".to_string())?;
    let endpoint = format!("{}/mcp", cred.host.trim_end_matches('/'));
    let res = agent()
        .post(&endpoint)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_json(body.clone())
        .map_err(|e| format!("cloud_unreachable: {e}"))?;
    res.into_json::<Value>()
        .map_err(|e| format!("cloud_invalid_json: {e}"))
}

pub fn call_cloud_tool(cred: &RootCredential, tool_name: &str, arguments: Value) -> Result<Value, String> {
    call_cloud_tool_for_harness(cred, None, tool_name, arguments)
}

pub fn call_cloud_tool_for_harness(
    cred: &RootCredential,
    harness: Option<&str>,
    tool_name: &str,
    arguments: Value,
) -> Result<Value, String> {
    let req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        }
    });
    forward_mcp_jsonrpc(cred, harness, &req)
}

pub fn call_cloud_tool_fast(
    cred: &RootCredential,
    harness: Option<&str>,
    tool_name: &str,
    arguments: Value,
    timeout_ms: u64,
) -> Result<Value, String> {
    let token = cred
        .token_for_harness(harness)
        .ok_or_else(|| "no_mcp_token_configured".to_string())?;
    let endpoint = format!("{}/mcp", cred.host.trim_end_matches('/'));
    let fast_agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(timeout_ms))
        .redirects(0)
        .build();
    let req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        }
    });
    let res = fast_agent
        .post(&endpoint)
        .set("Authorization", &format!("Bearer {token}"))
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_json(req)
        .map_err(|e| format!("cloud_unreachable: {e}"))?;
    res.into_json::<Value>()
        .map_err(|e| format!("cloud_invalid_json: {e}"))
}

pub fn post_public_json(host: &str, path: &str, body: &Value) -> Result<HttpJsonResponse, String> {
    let url = format!("{}{}", host.trim_end_matches('/'), path);
    match agent()
        .post(&url)
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_json(body.clone())
    {
        Ok(res) => Ok(HttpJsonResponse {
            status: res.status(),
            body: res.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(ureq::Error::Status(status, res)) => Ok(HttpJsonResponse {
            status,
            body: res.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(err) => Err(format!("cloud_unreachable: {err}")),
    }
}

pub fn retire_token(host: &str, token: &str) -> Result<(), String> {
    let response = bearer_request(host, token, None, "POST", "/api/device/retire", None)?;
    if (200..300).contains(&response.status) && response.body["ok"] == true {
        Ok(())
    } else {
        Err(format!("Token retirement was not confirmed (HTTP {}).", response.status))
    }
}

pub fn console_request(
    host: &str,
    session: &str,
    workspace_id: Option<i64>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<HttpJsonResponse, String> {
    let url = format!("{}{}", host.trim_end_matches('/'), path);
    let mut req = match method {
        "POST" => agent().post(&url),
        "PATCH" => agent().request("PATCH", &url),
        "PUT" => agent().put(&url),
        "DELETE" => agent().delete(&url),
        _ => agent().get(&url),
    };
    req = req
        .set("Cookie", &format!("engram_session={session}"))
        .set("X-Engram-Console", "1")
        .set("Accept", "application/json");
    if let Some(ws) = workspace_id {
        req = req.set("X-Engram-Workspace", &ws.to_string());
    }
    let res = if let Some(payload) = body {
        req.set("Content-Type", "application/json")
            .send_json(payload.clone())
    } else {
        req.call()
    };
    match res {
        Ok(ok) => Ok(HttpJsonResponse {
            status: ok.status(),
            body: ok.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(ureq::Error::Status(status, err_res)) => Ok(HttpJsonResponse {
            status,
            body: err_res.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(err) => Err(format!("cloud_unreachable: {err}")),
    }
}

pub fn bearer_request(
    host: &str,
    token: &str,
    workspace_id: Option<i64>,
    method: &str,
    path: &str,
    body: Option<&Value>,
) -> Result<HttpJsonResponse, String> {
    let url = format!("{}{}", host.trim_end_matches('/'), path);
    let mut req = match method {
        "POST" => agent().post(&url),
        "PATCH" => agent().request("PATCH", &url),
        "PUT" => agent().put(&url),
        "DELETE" => agent().delete(&url),
        _ => agent().get(&url),
    };
    req = req
        .set("Authorization", &format!("Bearer {token}"))
        .set("Accept", "application/json");
    if let Some(ws) = workspace_id {
        req = req.set("X-Engram-Workspace", &ws.to_string());
    }
    let res = if let Some(payload) = body {
        req.set("Content-Type", "application/json")
            .send_json(payload.clone())
    } else {
        req.call()
    };
    match res {
        Ok(ok) => Ok(HttpJsonResponse {
            status: ok.status(),
            body: ok.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(ureq::Error::Status(status, err_res)) => Ok(HttpJsonResponse {
            status,
            body: err_res.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(err) => Err(format!("cloud_unreachable: {err}")),
    }
}

pub fn runtime_request(
    host: &str,
    secret: &str,
    method: &str,
    path: &str,
    body: Option<&Value>,
    timeout_ms: u64,
) -> Result<HttpJsonResponse, String> {
    let url = format!("{}{}", host.trim_end_matches('/'), path);
    let rt_agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_millis(timeout_ms))
        .redirects(0)
        .build();
    let mut req = match method {
        "POST" => rt_agent.post(&url),
        _ => rt_agent.get(&url),
    };
    req = req
        .set("Authorization", &format!("Bearer {secret}"))
        .set("Accept", "application/json");
    let res = if let Some(payload) = body {
        req.set("Content-Type", "application/json")
            .send_json(payload.clone())
    } else {
        req.call()
    };
    match res {
        Ok(ok) => Ok(HttpJsonResponse {
            status: ok.status(),
            body: ok.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(ureq::Error::Status(status, err_res)) => Ok(HttpJsonResponse {
            status,
            body: err_res.into_json::<Value>().unwrap_or_else(|_| json!({})),
        }),
        Err(err) => Err(format!("cloud_unreachable: {err}")),
    }
}

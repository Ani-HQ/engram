use crate::keychain::RootCredential;
use serde_json::{json, Value};
use std::time::Duration;

const CLOUD_TIMEOUT_SECS: u64 = 10;

pub fn forward_mcp_jsonrpc(cred: &RootCredential, body: &Value) -> Result<Value, String> {
    let endpoint = format!("{}/mcp", cred.host.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(CLOUD_TIMEOUT_SECS))
        .redirects(0)
        .build();
    let res = agent
        .post(&endpoint)
        .set("Authorization", &format!("Bearer {}", cred.token))
        .set("Content-Type", "application/json")
        .set("Accept", "application/json")
        .send_json(body.clone())
        .map_err(|e| format!("cloud_unreachable: {e}"))?;
    res.into_json::<Value>()
        .map_err(|e| format!("cloud_invalid_json: {e}"))
}

pub fn call_cloud_tool(cred: &RootCredential, tool_name: &str, arguments: Value) -> Result<Value, String> {
    let req = json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {
            "name": tool_name,
            "arguments": arguments,
        }
    });
    forward_mcp_jsonrpc(cred, &req)
}

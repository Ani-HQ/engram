use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use toml_edit::{DocumentMut, Item, Table};

use crate::keychain::write_private_bytes;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PatchPlan {
    pub harness: String,
    pub path: String,
    pub format: String,
    pub changed: bool,
    pub applied: bool,
    pub preview: String,
}

pub fn supported_harnesses() -> &'static [&'static str] {
    &["claude-code", "claude-desktop", "codex", "cursor", "vscode", "windsurf"]
}

pub fn harness_config_path(home: &Path, harness: &str) -> Option<(PathBuf, &'static str)> {
    match harness {
        "claude-code" => Some((home.join(".claude.json"), "json")),
        "claude-desktop" => {
            #[cfg(target_os = "macos")]
            {
                Some((
                    home.join("Library/Application Support/Claude/claude_desktop_config.json"),
                    "json",
                ))
            }
            #[cfg(not(target_os = "macos"))]
            {
                Some((home.join(".config/Claude/claude_desktop_config.json"), "json"))
            }
        }
        "codex" => Some((home.join(".codex/config.toml"), "toml")),
        "cursor" => Some((home.join(".cursor/mcp.json"), "json")),
        "vscode" => {
            #[cfg(target_os = "macos")]
            {
                Some((
                    home.join("Library/Application Support/Code/User/mcp.json"),
                    "json",
                ))
            }
            #[cfg(not(target_os = "macos"))]
            {
                Some((home.join(".config/Code/User/mcp.json"), "json"))
            }
        }
        "windsurf" => Some((home.join(".codeium/windsurf/mcp_config.json"), "json")),
        _ => None,
    }
}

/// AST-safe config patcher (ADR D9):
/// - Uses `toml_edit` for Codex `config.toml` so user comments, whitespace, and unrelated sections stay untouched.
/// - Uses atomic temp-file + `0600` rename for JSON configs, pointing local MCP clients at the local `engramd`
///   hub (`http://127.0.0.1:<port>/mcp` or `engramd stdio`) without ever writing plaintext `eng_*` keys into configs.
pub fn patch_harness(
    home: &Path,
    harness: &str,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
    apply: bool,
) -> Result<PatchPlan, String> {
    let (path, format) = harness_config_path(home, harness)
        .ok_or_else(|| format!("Unsupported harness '{harness}'. Supported: {}", supported_harnesses().join(", ")))?;

    let existing = if path.exists() {
        fs::read_to_string(&path).map_err(|e| format!("Could not read {}: {e}", path.display()))?
    } else {
        String::new()
    };

    let updated = match format {
        "toml" => patch_codex_toml(&existing, hub_mcp_url)?,
        "json" => patch_mcp_json(&existing, harness, hub_mcp_url, hook_bin)?,
        _ => return Err("Unsupported config format".into()),
    };

    let changed = updated != existing;
    if apply && changed {
        write_private_bytes(&path, updated.as_bytes())?;
    }

    Ok(PatchPlan {
        harness: harness.to_string(),
        path: path.to_string_lossy().to_string(),
        format: format.to_string(),
        changed,
        applied: apply && changed,
        preview: updated,
    })
}

/// AST-safe TOML patching for Codex (`~/.codex/config.toml`) preserving all comments and user formatting.
pub fn patch_codex_toml(existing: &str, hub_mcp_url: &str) -> Result<String, String> {
    let mut doc = if existing.trim().is_empty() {
        DocumentMut::new()
    } else {
        existing
            .parse::<DocumentMut>()
            .map_err(|e| format!("Invalid existing TOML: {e}"))?
    };

    if !doc.contains_key("mcp_servers") {
        let mut servers = Table::new();
        servers.set_implicit(true);
        doc["mcp_servers"] = Item::Table(servers);
    }
    let servers = doc["mcp_servers"]
        .as_table_mut()
        .ok_or_else(|| "Existing mcp_servers entry in config.toml is not a table.".to_string())?;

    let mut engram = Table::new();
    engram["url"] = toml_edit::value(hub_mcp_url);
    servers["engram"] = Item::Table(engram);

    let mut out = doc.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

pub fn patch_mcp_json(
    existing: &str,
    harness: &str,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
) -> Result<String, String> {
    let mut root: Value = if existing.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(existing).map_err(|e| format!("Existing JSON config is invalid: {e}"))?
    };
    let obj = root
        .as_object_mut()
        .ok_or_else(|| "Existing config root must be a JSON object.".to_string())?;

    let servers_key = if harness == "vscode" { "servers" } else { "mcpServers" };
    if !obj.contains_key(servers_key) {
        obj.insert(servers_key.to_string(), json!({}));
    }
    let servers = obj
        .get_mut(servers_key)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("Existing '{servers_key}' must be a JSON object."))?;

    if harness == "claude-desktop" {
        servers.insert(
            "engram".to_string(),
            json!({
                "command": hook_bin.unwrap_or("engramd"),
                "args": ["stdio"],
            }),
        );
    } else {
        servers.insert(
            "engram".to_string(),
            json!({
                "type": "http",
                "url": hub_mcp_url,
            }),
        );
    }

    let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    rendered.push('\n');
    Ok(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toml_patch_preserves_comments_and_unrelated_settings() {
        let original = concat!(
            "# Personal Codex configuration\n",
            "model = \"gpt-5.4\"\n\n",
            "[mcp_servers.github]\n",
            "# Keep this comment intact\n",
            "url = \"https://api.githubcopilot.com/mcp/\"\n"
        );
        let patched = patch_codex_toml(original, "http://127.0.0.1:41937/mcp").unwrap();
        assert!(patched.contains("# Personal Codex configuration"));
        assert!(patched.contains("# Keep this comment intact"));
        assert!(patched.contains("model = \"gpt-5.4\""));
        assert!(patched.contains("[mcp_servers.engram]"));
        assert!(patched.contains("http://127.0.0.1:41937/mcp"));
        // Never writes plaintext API keys into config.toml
        assert!(!patched.contains("eng_"));
        assert!(!patched.contains("Authorization"));
    }

    #[test]
    fn json_patch_preserves_existing_servers_and_supports_dry_run() {
        let dir = std::env::temp_dir().join(format!("engramd-patch-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".cursor")).unwrap();
        let cfg = dir.join(".cursor/mcp.json");
        fs::write(&cfg, r#"{"mcpServers":{"other":{"url":"https://other.example/mcp"}}}"#).unwrap();

        let dry = patch_harness(&dir, "cursor", "http://127.0.0.1:41937/mcp", None, false).unwrap();
        assert!(dry.changed && !dry.applied);
        assert!(dry.preview.contains("other.example"));
        assert!(dry.preview.contains("127.0.0.1:41937/mcp"));

        let applied = patch_harness(&dir, "cursor", "http://127.0.0.1:41937/mcp", None, true).unwrap();
        assert!(applied.changed && applied.applied);
        let disk = fs::read_to_string(&cfg).unwrap();
        assert!(disk.contains("127.0.0.1:41937/mcp"));
        let _ = fs::remove_dir_all(&dir);
    }
}

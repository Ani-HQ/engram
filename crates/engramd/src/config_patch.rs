use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use toml_edit::{DocumentMut, Item, Table};

use crate::catalog::{default_catalog, resolve_home_rel_path, AgentCatalogEntry};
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

pub fn supported_harnesses() -> Vec<String> {
    default_catalog()
        .harnesses
        .into_iter()
        .map(|h| h.harness)
        .collect()
}

pub fn find_catalog_entry<'a>(catalog: &'a [AgentCatalogEntry], harness: &str) -> Option<&'a AgentCatalogEntry> {
    let normalized = harness.trim().to_ascii_lowercase();
    catalog.iter().find(|entry| {
        entry.harness == normalized
            || (normalized == "claude" && entry.harness == "claude-code")
            || (matches!(normalized.as_str(), "t3" | "t3code") && entry.harness == "t3-code")
    })
}

#[allow(dead_code)]
pub fn harness_config_path(home: &Path, harness: &str) -> Option<(PathBuf, &'static str)> {
    let catalog = default_catalog();
    let entry = find_catalog_entry(&catalog.harnesses, harness)?;
    let path = resolve_home_rel_path(home, &entry.patch.config_rel_path).ok()?;
    let fmt = canonical_format_label(entry.patch.format.as_str());
    Some((path, fmt))
}

const MANAGED_SKILL_TEMPLATE: &str = include_str!("../../../shim/skills/engram-portable/SKILL.md");
const MANAGED_SKILL_MARKER: &str = "<!-- Engram managed portable workflow -->";

fn shell_quote_hook_path(input: &str) -> String {
    let cleaned = input.replace('\0', "");
    let escaped = cleaned.replace('\'', "'\\''");
    format!("'{escaped}'")
}

fn companion_bin_candidates(
    home: &Path,
    bin_hint: Option<&str>,
    name: &str,
) -> impl Iterator<Item = PathBuf> {
    // Prefer the installed app even when the running daemon is an older CLI copy.
    let dist = home.join(".local/share/engram/dist");
    let hint_dir = bin_hint
        .map(str::trim)
        .filter(|hint| !hint.is_empty())
        .and_then(|hint| Path::new(hint).parent())
        .map(Path::to_path_buf);
    let dirs = [
        PathBuf::from("/Applications/Edith.app/Contents/MacOS"),
        PathBuf::from("/Applications/Engram.app/Contents/MacOS"),
        dist.join("Edith.app/Contents/MacOS"),
        dist.join("Engram.app/Contents/MacOS"),
        dist,
    ];
    dirs.into_iter()
        .chain(hint_dir)
        .chain([home.join(".local/bin")])
        .map(move |dir| dir.join(name))
}

fn resolve_companion_bin(home: &Path, bin_hint: Option<&str>, name: &str) -> String {
    companion_bin_candidates(home, bin_hint, name)
        .find(|path| path.is_file())
        .map(|path| path.to_string_lossy().into_owned())
        .unwrap_or_else(|| name.to_string())
}

pub fn resolve_engram_hook_bin(home: &Path, bin_hint: Option<&str>) -> String {
    resolve_companion_bin(home, bin_hint, "engram-hook")
}

pub fn resolve_engramd_bin(home: &Path, bin_hint: Option<&str>) -> String {
    resolve_companion_bin(home, bin_hint, "engramd")
}

fn command_mentions_marker(cmd: &str, marker: &str) -> bool {
    cmd.contains(marker)
}

fn entry_mentions_marker(entry: &Value, marker: &str) -> bool {
    if let Some(c) = entry.get("command").and_then(Value::as_str) {
        if command_mentions_marker(c, marker) {
            return true;
        }
    }
    if let Some(c) = entry.get("bash").and_then(Value::as_str) {
        if command_mentions_marker(c, marker) {
            return true;
        }
    }
    if let Some(arr) = entry.get("hooks").and_then(Value::as_array) {
        for h in arr {
            if let Some(c) = h.get("command").and_then(Value::as_str) {
                if command_mentions_marker(c, marker) {
                    return true;
                }
            }
        }
    }
    false
}

fn entry_is_engram_hook_managed(entry: &Value) -> bool {
    entry_mentions_marker(entry, "engram-hook' ")
        || entry_mentions_marker(entry, "engram-hook ")
        || entry_mentions_marker(entry, "/engram-hook\"")
        || entry_mentions_marker(entry, "/engram-mcp/runtimes/")
}

fn entry_is_shim_hook_managed(entry: &Value) -> bool {
    !entry_mentions_marker(entry, "/engram-mcp/runtimes/")
        && entry_mentions_marker(entry, " memory hook ")
}

fn is_permission_gate_event(event: &str) -> bool {
    matches!(
        event,
        "PermissionRequest" | "beforeShellExecution" | "BeforeTool" | "PreToolUse"
    )
}

fn hook_status_label(event: &str) -> &'static str {
    match event {
        "SessionStart" | "sessionStart" => "Engram: loading project context",
        "UserPromptSubmit" | "BeforeAgent" | "PreInvocation" | "beforeSubmitPrompt" => {
            "Engram: checking shared memory"
        }
        "PermissionRequest" | "beforeShellExecution" | "BeforeTool" | "PreToolUse" => {
            "Engram: waiting for remote approval"
        }
        "PostToolUse" | "PostToolUseFailure" | "postToolUse" | "AfterTool" => {
            "Engram: syncing task activity"
        }
        "Notification" => "Engram: syncing agent alert",
        "Stop" | "AfterAgent" | "stop" => "Engram: checking handoffs & commits",
        "SessionEnd" | "sessionEnd" => "Engram: closing session record",
        _ => "Engram",
    }
}

pub fn sync_harness_hooks(
    home: &Path,
    harness: &str,
    bin_hint: Option<&str>,
) -> Result<bool, String> {
    let norm = harness.trim().to_ascii_lowercase();
    let hook_exe = resolve_engram_hook_bin(home, bin_hint);
    let quoted_exe = shell_quote_hook_path(&hook_exe);

    if norm == "antigravity" {
        let file = home.join(".gemini/config/hooks.json");
        let existing_raw = if file.exists() {
            fs::read_to_string(&file).unwrap_or_default()
        } else {
            String::new()
        };
        let mut root: Value = if existing_raw.trim().is_empty() {
            json!({})
        } else {
            match serde_json::from_str(&existing_raw) {
                Ok(v) => v,
                Err(_) => return Ok(false),
            }
        };
        let Some(root_obj) = root.as_object_mut() else {
            return Ok(false);
        };
        if let Some(prior) = root_obj.get("engram-memory") {
            if prior.get("enabled") == Some(&Value::Bool(false)) {
                return Ok(false);
            }
            let raw_prior = prior.to_string();
            if raw_prior.contains(" memory hook antigravity") {
                return Ok(false);
            }
            if !raw_prior.contains("engram-hook") {
                return Ok(false);
            }
        }
        let mut def = serde_json::Map::new();
        for event in ["SessionStart", "PreInvocation", "PreToolUse", "PostToolUse", "Stop"] {
            let handler = json!({
                "type": "command",
                "command": format!("{quoted_exe} antigravity {event}"),
                "timeout": 6,
            });
            let val = if event == "PostToolUse" {
                json!([{ "matcher": "*", "hooks": [handler] }])
            } else if event == "PreToolUse" {
                json!([{ "matcher": "ask_question", "hooks": [handler] }])
            } else {
                json!([handler])
            };
            def.insert(event.to_string(), val);
        }
        root_obj.insert("engram-memory".to_string(), Value::Object(def));
        let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        rendered.push('\n');
        if rendered == existing_raw {
            return Ok(false);
        }
        write_private_bytes(&file, rendered.as_bytes())?;
        return Ok(true);
    }

    let (file, runtime_arg, style, events, ensure_version): (
        PathBuf,
        &str,
        &str,
        &[&str],
        Option<i64>,
    ) = match norm.as_str() {
        "claude-code" | "claude" => (
            home.join(".claude/settings.json"),
            "claude-code",
            "claude",
            &[
                "SessionStart",
                "UserPromptSubmit",
                "PreToolUse",
                "PermissionRequest",
                "Notification",
                "PostToolUse",
                "PostToolUseFailure",
                "Stop",
                "SessionEnd",
            ],
            None,
        ),
        "codex" => (
            home.join(".codex/hooks.json"),
            "codex",
            "codex",
            &[
                "SessionStart",
                "UserPromptSubmit",
                "PermissionRequest",
                "PostToolUse",
                "Stop",
                "SessionEnd",
            ],
            None,
        ),
        "gemini-cli" | "gemini" => (
            home.join(".gemini/settings.json"),
            "gemini-cli",
            "gemini",
            &[
                "SessionStart",
                "BeforeAgent",
                "BeforeTool",
                "AfterTool",
                "AfterAgent",
                "SessionEnd",
            ],
            None,
        ),
        "cursor" => (
            home.join(".cursor/hooks.json"),
            "cursor",
            "cursor-flat",
            &[
                "sessionStart",
                "beforeSubmitPrompt",
                "beforeShellExecution",
                "postToolUse",
                "stop",
                "sessionEnd",
            ],
            Some(1),
        ),
        "windsurf" => (
            home.join(".codeium/windsurf/hooks.json"),
            "windsurf",
            "flat",
            &["pre_user_prompt", "post_cascade_response"],
            None,
        ),
        "devin" => (
            home.join(".config/devin/config.json"),
            "devin",
            "nested",
            &[
                "SessionStart",
                "UserPromptSubmit",
                "PreToolUse",
                "PostToolUse",
                "Stop",
                "SessionEnd",
            ],
            None,
        ),
        _ => return Ok(false),
    };

    let existing_raw = if file.exists() {
        fs::read_to_string(&file).unwrap_or_default()
    } else {
        String::new()
    };
    let mut root: Value = if existing_raw.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(&existing_raw) {
            Ok(v) => v,
            Err(_) => return Ok(false),
        }
    };
    let Some(root_obj) = root.as_object_mut() else {
        return Ok(false);
    };
    if root_obj.get("disableAllHooks") == Some(&Value::Bool(true)) {
        return Ok(false);
    }
    if let Some(ver) = ensure_version {
        if let Some(existing_ver) = root_obj.get("version").and_then(Value::as_i64) {
            if existing_ver != ver {
                return Ok(false);
            }
        } else {
            root_obj.insert("version".to_string(), json!(ver));
        }
    }
    if !root_obj.contains_key("hooks") {
        root_obj.insert("hooks".to_string(), json!({}));
    }
    let Some(hooks_obj) = root_obj.get_mut("hooks").and_then(Value::as_object_mut) else {
        return Ok(false);
    };

    for &event in events {
        let existing_arr = match hooks_obj.get(event) {
            Some(Value::Array(arr)) => arr.clone(),
            Some(_) => continue,
            None => Vec::new(),
        };
        if existing_arr.iter().any(entry_is_shim_hook_managed) {
            continue;
        }
        let mut retained: Vec<Value> = existing_arr
            .into_iter()
            .filter(|e| !entry_is_engram_hook_managed(e))
            .collect();

        let cmd = format!("{quoted_exe} {runtime_arg} {event}");
        let is_perm = is_permission_gate_event(event);
        let claude_fast_question_pretool = style == "claude" && event == "PreToolUse";
        let timeout_secs = if is_perm && !claude_fast_question_pretool { 95 } else { 6 };
        let timeout_ms = if is_perm && !claude_fast_question_pretool { 95_000 } else { 6_000 };
        let new_entry = match style {
            "claude" => {
                let handler = json!({
                    "type": "command",
                    "command": cmd,
                    "timeout": timeout_secs,
                    "statusMessage": if claude_fast_question_pretool {
                        "Engram: syncing agent question"
                    } else {
                        hook_status_label(event)
                    },
                });
                if event == "SessionStart" {
                    json!({ "matcher": "startup|resume|compact|clear", "hooks": [handler] })
                } else if event == "PreToolUse" {
                    json!({ "matcher": "AskUserQuestion|ExitPlanMode", "hooks": [handler] })
                } else if event == "Notification" {
                    json!({ "matcher": "*", "hooks": [handler] })
                } else if matches!(
                    event,
                    "PostToolUse" | "PostToolUseFailure" | "PermissionRequest"
                ) {
                    json!({ "matcher": "*", "hooks": [handler] })
                } else {
                    json!({ "hooks": [handler] })
                }
            }
            "codex" => {
                if is_perm {
                    json!({
                        "matcher": "*",
                        "hooks": [{
                            "type": "command",
                            "command": cmd,
                            "timeout": timeout_secs,
                            "statusMessage": hook_status_label(event),
                        }]
                    })
                } else if event == "PostToolUse" {
                    json!({
                        "matcher": "*",
                        "hooks": [{
                            "type": "command",
                            "command": cmd,
                            "timeout": timeout_secs,
                            "additionalContextLimit": 1400,
                            "statusMessage": hook_status_label(event),
                        }]
                    })
                } else {
                    json!({
                        "hooks": [{
                            "type": "command",
                            "command": cmd,
                            "timeout": timeout_secs,
                            "additionalContextLimit": 1400,
                            "statusMessage": hook_status_label(event),
                        }]
                    })
                }
            }
            "gemini" => json!({
                "hooks": [{
                    "type": "command",
                    "command": cmd,
                    "timeout": timeout_ms,
                }]
            }),
            "nested" => json!({
                "hooks": [{
                    "type": "command",
                    "command": cmd,
                    "timeout": timeout_secs,
                }]
            }),
            "cursor-flat" => json!({
                "command": cmd,
                "timeout": timeout_secs,
            }),
            _ => json!({
                "command": cmd,
            }),
        };
        retained.push(new_entry);
        hooks_obj.insert(event.to_string(), Value::Array(retained));
    }

    if style == "claude" {
        let engramd_exe = resolve_engramd_bin(home, bin_hint);
        let quoted_engramd = shell_quote_hook_path(&engramd_exe);
        let status_cmd = format!("{quoted_engramd} claude-statusline");
        let can_set_statusline = match root_obj.get("statusLine") {
            None => true,
            Some(existing) => existing
                .get("command")
                .and_then(Value::as_str)
                .map(|c| c.contains("claude-statusline"))
                .unwrap_or(false),
        };
        if can_set_statusline {
            root_obj.insert(
                "statusLine".to_string(),
                json!({ "type": "command", "command": status_cmd }),
            );
        }
    }

    let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    rendered.push('\n');
    if rendered == existing_raw {
        return Ok(false);
    }
    write_private_bytes(&file, rendered.as_bytes())?;
    Ok(true)
}

pub fn remove_harness_hooks(home: &Path, harness: &str) -> Result<bool, String> {
    let norm = harness.trim().to_ascii_lowercase();
    if norm == "antigravity" {
        let file = home.join(".gemini/config/hooks.json");
        if !file.exists() {
            return Ok(false);
        }
        let existing_raw = fs::read_to_string(&file).unwrap_or_default();
        let Ok(mut root) = serde_json::from_str::<Value>(&existing_raw) else {
            return Ok(false);
        };
        let Some(root_obj) = root.as_object_mut() else {
            return Ok(false);
        };
        let should_remove = root_obj
            .get("engram-memory")
            .map(|v| v.to_string().contains("engram-hook"))
            .unwrap_or(false);
        if !should_remove {
            return Ok(false);
        }
        root_obj.remove("engram-memory");
        let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
        rendered.push('\n');
        write_private_bytes(&file, rendered.as_bytes())?;
        return Ok(true);
    }

    let file = match norm.as_str() {
        "claude-code" | "claude" => home.join(".claude/settings.json"),
        "codex" => home.join(".codex/hooks.json"),
        "gemini-cli" | "gemini" => home.join(".gemini/settings.json"),
        "cursor" => home.join(".cursor/hooks.json"),
        "windsurf" => home.join(".codeium/windsurf/hooks.json"),
        "devin" => home.join(".config/devin/config.json"),
        _ => return Ok(false),
    };
    if !file.exists() {
        return Ok(false);
    }
    let existing_raw = fs::read_to_string(&file).unwrap_or_default();
    let Ok(mut root) = serde_json::from_str::<Value>(&existing_raw) else {
        return Ok(false);
    };
    let Some(hooks_obj) = root
        .as_object_mut()
        .and_then(|o| o.get_mut("hooks"))
        .and_then(Value::as_object_mut)
    else {
        return Ok(false);
    };

    let mut modified = false;
    let keys: Vec<String> = hooks_obj.keys().cloned().collect();
    for key in keys {
        if let Some(Value::Array(arr)) = hooks_obj.get_mut(&key) {
            let before = arr.len();
            arr.retain(|e| !entry_is_engram_hook_managed(e));
            if arr.len() != before {
                modified = true;
            }
            if arr.is_empty() {
                hooks_obj.remove(&key);
            }
        }
    }
    if !modified {
        return Ok(false);
    }
    if let Some(root_obj) = root.as_object_mut() {
        let managed_sl = root_obj
            .get("statusLine")
            .and_then(|v| v.get("command"))
            .and_then(Value::as_str)
            .map(|c| c.contains("claude-statusline"))
            .unwrap_or(false);
        if managed_sl {
            root_obj.remove("statusLine");
        }
    }
    let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    rendered.push('\n');
    write_private_bytes(&file, rendered.as_bytes())?;
    Ok(true)
}

fn canonical_format_label(raw: &str) -> &'static str {
    match raw {
        "codex-toml" | "toml" => "toml",
        "hermes-yaml" | "yaml" => "yaml",
        _ => "json",
    }
}

pub fn sync_managed_agent_skill(home: &Path) -> Result<bool, String> {
    let rendered = format!(
        "{}\n{MANAGED_SKILL_MARKER}\n",
        MANAGED_SKILL_TEMPLATE
            .replace("{{RUNTIME_LABEL}}", "Local Connected Agent")
            .trim_end()
    );
    let mut updated_any = false;
    let mut targets = vec![home
        .join(".agents")
        .join("skills")
        .join("engram-memory")
        .join("SKILL.md")];
    if home.join(".claude").exists() {
        targets.push(
            home.join(".claude")
                .join("skills")
                .join("engram-memory")
                .join("SKILL.md"),
        );
    }
    for opt_root in [
        home.join(".grok"),
        home.join(".aider-desk"),
        home.join(".config").join("goose"),
    ] {
        if opt_root.exists() {
            targets.push(opt_root.join("skills").join("engram-memory").join("SKILL.md"));
        }
    }
    for dest in targets {
        if dest.exists() {
            let existing = fs::read_to_string(&dest).unwrap_or_default();
            if !existing.contains(MANAGED_SKILL_MARKER) {
                continue;
            }
            if existing == rendered {
                continue;
            }
        }
        write_private_bytes(&dest, rendered.as_bytes())?;
        updated_any = true;
    }
    Ok(updated_any)
}

/// Refreshes hook entries and managed skills ONLY for harnesses on this machine that already
/// have an `engram-hook` installation, ensuring upgrades add new lifecycle hooks without
/// patching any harness the user has not explicitly connected.
pub fn refresh_existing_managed_hooks_and_skills(home: &Path) {
    let candidates = [
        ("claude-code", home.join(".claude/settings.json")),
        ("codex", home.join(".codex/hooks.json")),
        ("gemini-cli", home.join(".gemini/settings.json")),
        ("cursor", home.join(".cursor/hooks.json")),
        ("windsurf", home.join(".codeium/windsurf/hooks.json")),
        ("devin", home.join(".config/devin/config.json")),
        ("antigravity", home.join(".gemini/config/hooks.json")),
    ];
    let mut any_managed = false;
    for (harness, file) in candidates {
        if let Ok(raw) = fs::read_to_string(&file) {
            if raw.contains("engram-hook") {
                any_managed = true;
                let _ = sync_harness_hooks(home, harness, None);
            }
        }
    }
    if any_managed {
        let _ = sync_managed_agent_skill(home);
    }
}

fn patch_hermes_yaml(existing: &str, hub_mcp_url: &str) -> String {
    let mut lines: Vec<String> = existing.lines().map(|l| l.to_string()).collect();
    // Remove any existing `engram:` sub-block inside `mcp_servers:` cleanly.
    let mut out: Vec<String> = Vec::new();
    let mut in_mcp = false;
    let mut skipping_engram = false;
    let mut saw_mcp_servers = false;
    let mut inserted = false;

    for line in lines.drain(..) {
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();
        if !trimmed.is_empty() && !trimmed.starts_with('#') && indent == 0 {
            if in_mcp && !inserted {
                out.push("  engram:".into());
                out.push(format!("    url: \"{hub_mcp_url}\""));
                inserted = true;
            }
            in_mcp = trimmed.starts_with("mcp_servers:");
            if in_mcp {
                saw_mcp_servers = true;
            }
            skipping_engram = false;
        } else if in_mcp && indent <= 2 && !trimmed.is_empty() && !trimmed.starts_with('#') {
            if trimmed.starts_with("engram:") {
                skipping_engram = true;
                continue;
            }
            skipping_engram = false;
        } else if skipping_engram && (indent > 2 || trimmed.is_empty()) {
            continue;
        }
        out.push(line);
    }

    if !inserted {
        if !saw_mcp_servers {
            if !out.is_empty() && !out.last().map(|l| l.is_empty()).unwrap_or(true) {
                out.push(String::new());
            }
            out.push("mcp_servers:".into());
        }
        out.push("  engram:".into());
        out.push(format!("    url: \"{hub_mcp_url}\""));
    }

    let mut rendered = out.join("\n");
    if !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    rendered
}

fn unpatch_hermes_yaml(existing: &str) -> String {
    let mut out: Vec<String> = Vec::new();
    let mut in_mcp = false;
    let mut skipping_engram = false;
    for line in existing.lines() {
        let trimmed = line.trim();
        let indent = line.len() - line.trim_start().len();
        if !trimmed.is_empty() && !trimmed.starts_with('#') && indent == 0 {
            in_mcp = trimmed.starts_with("mcp_servers:");
            skipping_engram = false;
        } else if in_mcp && indent <= 2 && !trimmed.is_empty() && !trimmed.starts_with('#') {
            if trimmed.starts_with("engram:") {
                skipping_engram = true;
                continue;
            }
            skipping_engram = false;
        } else if skipping_engram && (indent > 2 || trimmed.is_empty()) {
            continue;
        }
        out.push(line.to_string());
    }
    let mut rendered = out.join("\n");
    if !rendered.is_empty() && !rendered.ends_with('\n') {
        rendered.push('\n');
    }
    rendered
}

/// AST-safe config patcher (ADR D9):
/// - Uses `toml_edit` for Codex `config.toml` so user comments, whitespace, and unrelated sections stay untouched.
/// - Uses catalog-driven atomic temp-file + `0600` rename for JSON/YAML configs pointing local MCP clients at
///   the local `engramd` hub (`http://127.0.0.1:<port>/mcp/<harness>` or `engramd stdio --harness <harness>`)
///   without ever writing plaintext `eng_*` keys into configs.
pub fn patch_harness(
    home: &Path,
    harness: &str,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
    apply: bool,
) -> Result<PatchPlan, String> {
    let catalog = default_catalog();
    let entry = find_catalog_entry(&catalog.harnesses, harness).ok_or_else(|| {
        format!(
            "Unsupported harness '{harness}'. Supported: {}",
            catalog
                .harnesses
                .iter()
                .map(|h| h.harness.as_str())
                .collect::<Vec<_>>()
                .join(", ")
        )
    })?;
    patch_harness_with_entry(home, entry, hub_mcp_url, hook_bin, apply)
}

pub fn patch_harness_with_entry(
    home: &Path,
    entry: &AgentCatalogEntry,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
    apply: bool,
) -> Result<PatchPlan, String> {
    let primary_path = resolve_home_rel_path(home, &entry.patch.config_rel_path)?;
    let existing = if primary_path.exists() {
        fs::read_to_string(&primary_path)
            .map_err(|e| format!("Could not read {}: {e}", primary_path.display()))?
    } else {
        String::new()
    };

    let updated = render_patched(entry, &existing, hub_mcp_url, hook_bin)?;
    let mut changed = updated != existing;
    if apply && changed {
        write_private_bytes(&primary_path, updated.as_bytes())?;
    }
    if apply {
        let _ = sync_managed_agent_skill(home);
        if let Ok(true) = sync_harness_hooks(home, &entry.harness, hook_bin) {
            changed = true;
        }
        for extra_rel in &entry.patch.extra_config_rel_paths {
            if let Ok(extra_path) = resolve_home_rel_path(home, extra_rel) {
                if extra_path.exists() {
                    if let Ok(extra_existing) = fs::read_to_string(&extra_path) {
                        if let Ok(extra_updated) = render_patched(entry, &extra_existing, hub_mcp_url, hook_bin) {
                            if extra_updated != extra_existing {
                                let _ = write_private_bytes(&extra_path, extra_updated.as_bytes());
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(PatchPlan {
        harness: entry.harness.clone(),
        path: primary_path.to_string_lossy().to_string(),
        format: canonical_format_label(entry.patch.format.as_str()).to_string(),
        changed,
        applied: apply && changed,
        // T3 stores unrelated account settings in the same file. Only return
        // the MCP entry we control to the admin client.
        preview: if entry.harness == "t3-code" {
            render_patched(entry, "", hub_mcp_url, hook_bin)?
        } else {
            updated
        },
    })
}

pub fn unpatch_harness_with_entry(
    home: &Path,
    entry: &AgentCatalogEntry,
    apply: bool,
) -> Result<PatchPlan, String> {
    let mut paths = vec![resolve_home_rel_path(home, &entry.patch.config_rel_path)?];
    for extra in &entry.patch.extra_config_rel_paths {
        if let Ok(p) = resolve_home_rel_path(home, extra) {
            paths.push(p);
        }
    }
    let primary_path = paths[0].clone();
    let mut primary_preview = String::new();
    let mut any_changed = false;

    for (idx, path) in paths.iter().enumerate() {
        if !path.exists() {
            continue;
        }
        let existing = fs::read_to_string(path)
            .map_err(|e| format!("Could not read {}: {e}", path.display()))?;
        let updated = match entry.patch.format.as_str() {
            "codex-toml" => unpatch_codex_toml(&existing)?,
            "hermes-yaml" => unpatch_hermes_yaml(&existing),
            _ => unpatch_mcp_json(&existing, entry)?,
        };
        let changed = updated != existing;
        if idx == 0 && entry.harness != "t3-code" {
            primary_preview = updated.clone();
        }
        if changed {
            any_changed = true;
            if apply {
                write_private_bytes(path, updated.as_bytes())?;
            }
        }
    }
    if apply {
        if let Ok(true) = remove_harness_hooks(home, &entry.harness) {
            any_changed = true;
        }
    }

    Ok(PatchPlan {
        harness: entry.harness.clone(),
        path: primary_path.to_string_lossy().to_string(),
        format: canonical_format_label(entry.patch.format.as_str()).to_string(),
        changed: any_changed,
        applied: apply && any_changed,
        preview: primary_preview,
    })
}

fn render_patched(
    entry: &AgentCatalogEntry,
    existing: &str,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
) -> Result<String, String> {
    match entry.patch.format.as_str() {
        "codex-toml" => patch_codex_toml(existing, hub_mcp_url),
        "hermes-yaml" => Ok(patch_hermes_yaml(existing, hub_mcp_url)),
        _ => patch_mcp_json_entry(existing, entry, hub_mcp_url, hook_bin),
    }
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

    let existing_tools = servers
        .get("engram")
        .and_then(|item| item.as_table())
        .and_then(|tbl| tbl.get("tools"))
        .cloned();

    let mut engram = Table::new();
    engram["url"] = toml_edit::value(hub_mcp_url);
    if let Some(tools) = existing_tools {
        engram.insert("tools", tools);
    }
    servers["engram"] = Item::Table(engram);

    // Prune any orphaned `[mcp_servers.engram-local]` stub (e.g. leftover `[mcp_servers.engram-local.tools.*]`
    // with no `url` or `command`), which otherwise causes Codex to fail startup with `Error: invalid transport`.
    let orphan_local = servers
        .get("engram-local")
        .and_then(|item| item.as_table())
        .map(|tbl| !tbl.contains_key("url") && !tbl.contains_key("command"))
        .unwrap_or(false);
    if orphan_local {
        servers.remove("engram-local");
    }

    let mut out = doc.to_string();
    if !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

fn unpatch_codex_toml(existing: &str) -> Result<String, String> {
    if existing.trim().is_empty() {
        return Ok(String::new());
    }
    let mut doc = existing
        .parse::<DocumentMut>()
        .map_err(|e| format!("Invalid existing TOML: {e}"))?;
    if let Some(servers) = doc.get_mut("mcp_servers").and_then(|s| s.as_table_mut()) {
        servers.remove("engram");
    }
    let mut out = doc.to_string();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    Ok(out)
}

pub fn patch_mcp_json_entry(
    existing: &str,
    entry: &AgentCatalogEntry,
    hub_mcp_url: &str,
    hook_bin: Option<&str>,
) -> Result<String, String> {
    let mut root: Value = if existing.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(existing).map_err(|e| format!("Existing JSON config is invalid: {e}"))?
    };

    let servers_key = entry.patch.servers_key.as_deref().unwrap_or("mcpServers");
    let container = match entry.patch.root_object_key.as_deref() {
        Some(rk) => {
            let root_obj = root
                .as_object_mut()
                .ok_or_else(|| "Existing config root must be a JSON object.".to_string())?;
            if !root_obj.contains_key(rk) {
                root_obj.insert(rk.to_string(), json!({}));
            }
            root_obj
                .get_mut(rk)
                .and_then(Value::as_object_mut)
                .ok_or_else(|| format!("Existing '{rk}' must be a JSON object."))?
        }
        None => root
            .as_object_mut()
            .ok_or_else(|| "Existing config root must be a JSON object.".to_string())?,
    };

    if !container.contains_key(servers_key) {
        container.insert(servers_key.to_string(), json!({}));
    }
    let servers = container
        .get_mut(servers_key)
        .and_then(Value::as_object_mut)
        .ok_or_else(|| format!("Existing '{servers_key}' must be a JSON object."))?;

    let server_val = if entry.patch.transport == "stdio" {
        json!({
            "command": hook_bin.unwrap_or("engramd"),
            "args": ["stdio", "--harness", entry.harness],
        })
    } else {
        let mut server = serde_json::Map::new();
        let url_field = entry.patch.url_field.as_deref().unwrap_or("url");
        server.insert(url_field.to_string(), Value::String(hub_mcp_url.to_string()));
        if let Some(ref tv) = entry.patch.type_value {
            server.insert("type".to_string(), Value::String(tv.clone()));
        } else if entry.patch.transport == "streamable-http" {
            server.insert("transport".to_string(), Value::String("streamable-http".to_string()));
        } else if entry.harness == "devin" {
            server.insert("transport".to_string(), Value::String("http".to_string()));
        }
        Value::Object(server)
    };
    servers.insert("engram".to_string(), server_val);

    let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    rendered.push('\n');
    Ok(rendered)
}

fn unpatch_mcp_json(existing: &str, entry: &AgentCatalogEntry) -> Result<String, String> {
    if existing.trim().is_empty() {
        return Ok(String::new());
    }
    let mut root: Value =
        serde_json::from_str(existing).map_err(|e| format!("Existing JSON config is invalid: {e}"))?;
    let servers_key = entry.patch.servers_key.as_deref().unwrap_or("mcpServers");
    let container = match entry.patch.root_object_key.as_deref() {
        Some(rk) => root.get_mut(rk).and_then(Value::as_object_mut),
        None => root.as_object_mut(),
    };
    if let Some(servers) = container
        .and_then(|obj| obj.get_mut(servers_key))
        .and_then(Value::as_object_mut)
    {
        servers.remove("engram");
    }
    let mut rendered = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    rendered.push('\n');
    Ok(rendered)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::catalog::discover_local_agents;

    #[test]
    fn companion_binaries_prefer_edith_then_engram_then_local_installs() {
        let home = Path::new("/Users/test");
        for name in ["engramd", "engram-hook"] {
            let candidates = companion_bin_candidates(home, Some("/opt/tools/engramd"), name);
            let expected = [
                "/Applications/Edith.app/Contents/MacOS",
                "/Applications/Engram.app/Contents/MacOS",
                "/Users/test/.local/share/engram/dist/Edith.app/Contents/MacOS",
                "/Users/test/.local/share/engram/dist/Engram.app/Contents/MacOS",
                "/Users/test/.local/share/engram/dist",
                "/opt/tools",
                "/Users/test/.local/bin",
            ];
            assert!(candidates.eq(expected.map(|dir| Path::new(dir).join(name))));
        }
    }

    #[test]
    fn toml_patch_preserves_comments_and_unrelated_settings() {
        let original = concat!(
            "# Personal Codex configuration\n",
            "model = \"gpt-5.4\"\n\n",
            "[mcp_servers.github]\n",
            "# Keep this comment intact\n",
            "url = \"https://api.githubcopilot.com/mcp/\"\n"
        );
        let patched = patch_codex_toml(original, "http://127.0.0.1:41937/mcp/codex").unwrap();
        assert!(patched.contains("# Personal Codex configuration"));
        assert!(patched.contains("# Keep this comment intact"));
        assert!(patched.contains("model = \"gpt-5.4\""));
        assert!(patched.contains("[mcp_servers.engram]"));
        assert!(patched.contains("http://127.0.0.1:41937/mcp/codex"));
        // Never writes plaintext API keys into config.toml
        assert!(!patched.contains("eng_"));
        assert!(!patched.contains("Authorization"));
    }

    #[test]
    fn toml_patch_preserves_tool_approvals_prunes_orphan_engram_local_and_unpatches_cleanly() {
        let original = concat!(
            "[mcp_servers.engram]\n",
            "url = \"http://127.0.0.1:8787/mcp\"\n\n",
            "[mcp_servers.engram.tools.recall]\n",
            "approval_mode = \"approve\"\n\n",
            "[mcp_servers.engram-local.tools.recall]\n",
            "approval_mode = \"approve\"\n"
        );
        let patched = patch_codex_toml(original, "http://127.0.0.1:41937/mcp/codex").unwrap();
        assert!(patched.contains("http://127.0.0.1:41937/mcp/codex"));
        assert!(patched.contains("[mcp_servers.engram.tools.recall]"));
        assert!(patched.contains("approval_mode = \"approve\""));
        assert!(!patched.contains("engram-local"));

        // Unpatching must remove both `[mcp_servers.engram]` and child `[mcp_servers.engram.tools.*]`
        // so Codex never sees a transport-less `[mcp_servers.engram]` table.
        let unpatched = unpatch_codex_toml(&patched).unwrap();
        assert!(!unpatched.contains("engram"));
    }

    #[test]
    fn json_patch_preserves_existing_servers_and_supports_dry_run_and_unpatch() {
        let dir = std::env::temp_dir().join(format!("engramd-patch-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".cursor")).unwrap();
        let cfg = dir.join(".cursor/mcp.json");
        fs::write(&cfg, r#"{"mcpServers":{"other":{"url":"https://other.example/mcp"}}}"#).unwrap();

        let dry = patch_harness(&dir, "cursor", "http://127.0.0.1:41937/mcp/cursor", None, false).unwrap();
        assert!(dry.changed && !dry.applied);
        assert!(dry.preview.contains("other.example"));
        assert!(dry.preview.contains("127.0.0.1:41937/mcp/cursor"));

        let applied = patch_harness(&dir, "cursor", "http://127.0.0.1:41937/mcp/cursor", None, true).unwrap();
        assert!(applied.changed && applied.applied);
        let disk = fs::read_to_string(&cfg).unwrap();
        assert!(disk.contains("127.0.0.1:41937/mcp/cursor"));

        let catalog = default_catalog();
        let entry = find_catalog_entry(&catalog.harnesses, "cursor").unwrap();
        let removed = unpatch_harness_with_entry(&dir, entry, true).unwrap();
        assert!(removed.applied);
        let after = fs::read_to_string(&cfg).unwrap();
        assert!(after.contains("other.example"));
        assert!(!after.contains("engram"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn t3_code_patches_only_the_engram_mcp_entry() {
        let home = std::env::temp_dir().join(format!("engram-t3-patch-{}", rand::random::<u64>()));
        fs::create_dir_all(home.join(".t3/userdata")).unwrap();
        let cfg = home.join(".t3/userdata/settings.json");
        let original = json!({
            "theme": "dark",
            "mcpServers": { "other": { "command": "private-command" } }
        });
        fs::write(&cfg, serde_json::to_vec(&original).unwrap()).unwrap();
        let url = "http://127.0.0.1:41937/mcp/t3-code";
        let applied = patch_harness(&home, "t3", url, None, true).unwrap();
        assert!(applied.applied);
        assert_eq!(applied.harness, "t3-code");
        assert!(applied.preview.contains(url));
        assert!(!applied.preview.contains("private-command"));
        let disk: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
        assert_eq!(disk["mcpServers"]["engram"], json!({ "url": url }));
        assert!(
            !patch_harness(&home, "t3code", url, None, true)
                .unwrap()
                .changed
        );

        let catalog = default_catalog();
        let entry = find_catalog_entry(&catalog.harnesses, "t3-code").unwrap();
        let agents = discover_local_agents(&home, std::slice::from_ref(entry));
        assert!(agents[0].installed && agents[0].connected);
        assert_eq!(agents[0].connection_mode, "hub");
        let removed = unpatch_harness_with_entry(&home, entry, true).unwrap();
        assert!(removed.applied && removed.preview.is_empty());
        let after: Value = serde_json::from_slice(&fs::read(&cfg).unwrap()).unwrap();
        assert_eq!(after, original);
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn antigravity_openclaw_hermes_patch_and_discover_properly() {
        let dir = std::env::temp_dir().join(format!("engramd-catalog-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".gemini/antigravity")).unwrap();
        fs::create_dir_all(dir.join(".hermes")).unwrap();
        fs::write(dir.join(".hermes/config.yaml"), "model: claude\n").unwrap();

        let ag = patch_harness(&dir, "antigravity", "http://127.0.0.1:41937/mcp/antigravity", None, true).unwrap();
        assert!(ag.applied && ag.preview.contains("serverUrl"));

        let hm = patch_harness(&dir, "hermes", "http://127.0.0.1:41937/mcp/hermes", None, true).unwrap();
        assert!(hm.applied && hm.preview.contains("http://127.0.0.1:41937/mcp/hermes"));
        assert!(hm.preview.contains("model: claude"));

        let oc = patch_harness(&dir, "openclaw", "http://127.0.0.1:41937/mcp/openclaw", None, true).unwrap();
        assert!(oc.applied && oc.preview.contains("streamable-http"));

        let catalog = default_catalog();
        let discovered = discover_local_agents(&dir, &catalog.harnesses);
        assert!(discovered.iter().find(|a| a.harness == "antigravity").unwrap().connected);
        assert!(discovered.iter().find(|a| a.harness == "hermes").unwrap().connected);
        assert!(discovered.iter().find(|a| a.harness == "openclaw").unwrap().connected);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_managed_agent_skill_installs_and_preserves_custom_files() {
        let dir = std::env::temp_dir().join(format!("engramd-skill-sync-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        assert!(sync_managed_agent_skill(&dir).unwrap());
        let skill_path = dir.join(".agents/skills/engram-memory/SKILL.md");
        let installed = fs::read_to_string(&skill_path).unwrap();
        assert!(installed.contains(MANAGED_SKILL_MARKER));
        assert!(installed.contains("Compartments & client isolation"));
        // Idempotent second call
        assert!(!sync_managed_agent_skill(&dir).unwrap());

        // Custom unmanaged SKILL.md is never overwritten
        let custom = "---\nname: engram-memory\n---\nUser custom rules\n";
        fs::write(&skill_path, custom).unwrap();
        assert!(!sync_managed_agent_skill(&dir).unwrap());
        assert_eq!(fs::read_to_string(&skill_path).unwrap(), custom);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_and_remove_harness_hooks_preserve_user_and_shim_entries() {
        let dir = std::env::temp_dir().join(format!("engramd-hooks-sync-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".claude")).unwrap();
        fs::create_dir_all(dir.join(".cursor")).unwrap();

        // Pre-populate Claude settings with a user hook and a shim-managed SessionStart hook.
        fs::write(
            dir.join(".claude/settings.json"),
            r#"{
  "theme": "dark",
  "hooks": {
    "SessionStart": [
      { "hooks": [{ "type": "command", "command": "'node' '/path/shim' memory hook claude" }] }
    ],
    "PreToolUse": [
      { "matcher": "Bash|PowerShell", "hooks": [{ "type": "command", "command": "/tmp/custom-guard", "timeout": 10 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "echo custom-stop" }] }
    ]
  }
}"#,
        )
        .unwrap();

        let changed = sync_harness_hooks(&dir, "claude-code", None).unwrap();
        assert!(changed);
        // Idempotent second call
        assert!(!sync_harness_hooks(&dir, "claude-code", None).unwrap());

        let claude_cfg: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".claude/settings.json")).unwrap())
                .unwrap();
        assert_eq!(claude_cfg["theme"].as_str(), Some("dark"));
        // SessionStart already had shim hook -> not duplicated!
        assert_eq!(claude_cfg["hooks"]["SessionStart"].as_array().unwrap().len(), 1);
        // PreToolUse kept user's guard AND added AskUserQuestion|ExitPlanMode with timeout=6!
        let pre_arr = claude_cfg["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre_arr.len(), 2);
        assert_eq!(pre_arr[0]["matcher"].as_str(), Some("Bash|PowerShell"));
        assert_eq!(pre_arr[1]["matcher"].as_str(), Some("AskUserQuestion|ExitPlanMode"));
        assert_eq!(pre_arr[1]["hooks"][0]["timeout"].as_i64(), Some(6));
        // Notification uses "*" matcher
        assert_eq!(
            claude_cfg["hooks"]["Notification"][0]["matcher"].as_str(),
            Some("*")
        );
        // Stop kept user's custom-stop AND appended engram-hook!
        let stop_arr = claude_cfg["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop_arr.len(), 2);
        assert!(stop_arr[0].to_string().contains("custom-stop"));
        assert!(stop_arr[1].to_string().contains("engram-hook"));

        // Cursor hooks auto-wired with version: 1 and camelCase events
        assert!(sync_harness_hooks(&dir, "cursor", None).unwrap());
        let cursor_cfg: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".cursor/hooks.json")).unwrap())
                .unwrap();
        assert_eq!(cursor_cfg["version"].as_i64(), Some(1));
        assert!(cursor_cfg["hooks"]["postToolUse"].is_array());
        assert!(cursor_cfg["hooks"]["beforeShellExecution"].is_array());
        assert!(claude_cfg["hooks"]["PermissionRequest"].is_array());

        // Removing Claude hooks deletes only engram-hook entries and keeps user & shim hooks
        assert!(remove_harness_hooks(&dir, "claude-code").unwrap());
        let claude_after: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".claude/settings.json")).unwrap())
                .unwrap();
        assert_eq!(claude_after["hooks"]["SessionStart"].as_array().unwrap().len(), 1);
        let pre_after = claude_after["hooks"]["PreToolUse"].as_array().unwrap();
        assert_eq!(pre_after.len(), 1);
        assert!(pre_after[0].to_string().contains("custom-guard"));
        let stop_after = claude_after["hooks"]["Stop"].as_array().unwrap();
        assert_eq!(stop_after.len(), 1);
        assert!(stop_after[0].to_string().contains("custom-stop"));
        assert!(!claude_after.to_string().contains("engram-hook"));
        assert!(claude_after.get("statusLine").is_none());

        // Custom user statusLine is strictly preserved
        fs::write(
            dir.join(".claude/settings.json"),
            r#"{"statusLine":{"type":"command","command":"~/bin/my-statusline"}}"#,
        )
        .unwrap();
        assert!(sync_harness_hooks(&dir, "claude-code", None).unwrap());
        let claude_custom: Value =
            serde_json::from_str(&fs::read_to_string(dir.join(".claude/settings.json")).unwrap())
                .unwrap();
        assert_eq!(
            claude_custom["statusLine"]["command"].as_str(),
            Some("~/bin/my-statusline")
        );

        // disableAllHooks: true is strictly respected
        fs::write(
            dir.join(".codex_disabled_test"),
            "",
        )
        .unwrap();
        fs::create_dir_all(dir.join(".codex")).unwrap();
        fs::write(dir.join(".codex/hooks.json"), r#"{"disableAllHooks":true}"#).unwrap();
        assert!(!sync_harness_hooks(&dir, "codex", None).unwrap());

        let _ = fs::remove_dir_all(&dir);
    }
}

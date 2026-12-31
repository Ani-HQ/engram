use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;
use toml_edit::DocumentMut;

use crate::keychain::write_private_bytes;

const T3_APPS: [&str; 2] = [
    "/Applications/T3 Code.app",
    "/Applications/T3 Code (Beta).app",
];
const T3_SETTINGS: &str = ".t3/userdata/settings.json";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentDetectSpec {
    #[serde(default)]
    pub apps: Vec<String>,
    #[serde(default)]
    pub binaries: Vec<String>,
    #[serde(default)]
    pub home_paths: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentPatchSpec {
    pub config_rel_path: String,
    #[serde(default)]
    pub extra_config_rel_paths: Vec<String>,
    pub format: String,
    pub transport: String,
    #[serde(default)]
    pub root_object_key: Option<String>,
    #[serde(default)]
    pub servers_key: Option<String>,
    #[serde(default)]
    pub url_field: Option<String>,
    #[serde(default)]
    pub type_value: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct AgentLaunchSpec {
    #[serde(default)]
    pub mode: String,
    #[serde(default)]
    pub binary: Option<String>,
    #[serde(default)]
    pub prompt_delivery: Option<String>,
    #[serde(default)]
    pub prompt_flag: Option<String>,
    #[serde(default)]
    pub apps: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogEntry {
    pub harness: String,
    pub label: String,
    pub category: String,
    pub icon_symbol: String,
    pub detect: AgentDetectSpec,
    pub patch: AgentPatchSpec,
    #[serde(default)]
    pub launch: Option<AgentLaunchSpec>,
}

impl AgentCatalogEntry {
    pub fn effective_launch(&self) -> AgentLaunchSpec {
        if let Some(ref l) = self.launch {
            if !l.mode.trim().is_empty() {
                return l.clone();
            }
        }
        default_launch_for_harness(&self.harness)
    }
}

pub fn default_launch_for_harness(harness: &str) -> AgentLaunchSpec {
    match harness {
        "antigravity" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("agy".into()),
            prompt_delivery: Some("flag".into()),
            prompt_flag: Some("-i".into()),
            apps: vec![
                "/Applications/Antigravity.app".into(),
                "/Applications/Antigravity IDE.app".into(),
            ],
        },
        "claude-code" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("claude".into()),
            prompt_delivery: Some("positional".into()),
            prompt_flag: None,
            apps: vec![],
        },
        "claude-desktop" => AgentLaunchSpec {
            mode: "desktop_app".into(),
            binary: None,
            prompt_delivery: None,
            prompt_flag: None,
            apps: vec!["/Applications/Claude.app".into()],
        },
        "codex" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("codex".into()),
            prompt_delivery: Some("positional".into()),
            prompt_flag: None,
            apps: vec!["/Applications/Codex.app".into()],
        },
        "cursor" => AgentLaunchSpec {
            mode: "ide_workspace".into(),
            binary: Some("cursor".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec!["/Applications/Cursor.app".into()],
        },
        "t3-code" => AgentLaunchSpec {
            mode: "ide_workspace".into(),
            binary: Some("t3".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: T3_APPS.into_iter().map(String::from).collect(),
        },
        "vscode" => AgentLaunchSpec {
            mode: "ide_workspace".into(),
            binary: Some("code".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec!["/Applications/Visual Studio Code.app".into()],
        },
        "windsurf" => AgentLaunchSpec {
            mode: "ide_workspace".into(),
            binary: Some("windsurf".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec!["/Applications/Windsurf.app".into()],
        },
        "gemini-cli" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("gemini".into()),
            prompt_delivery: Some("flag".into()),
            prompt_flag: Some("-i".into()),
            apps: vec![],
        },
        "copilot" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("github-copilot-cli".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec![],
        },
        "grok-bot" => AgentLaunchSpec {
            mode: "desktop_app".into(),
            binary: None,
            prompt_delivery: None,
            prompt_flag: None,
            apps: vec!["/Applications/Grok Bot.app".into()],
        },
        "chatgpt" => AgentLaunchSpec {
            mode: "desktop_app".into(),
            binary: None,
            prompt_delivery: None,
            prompt_flag: None,
            apps: vec!["/Applications/ChatGPT.app".into()],
        },
        "capy" => AgentLaunchSpec {
            mode: "desktop_app".into(),
            binary: None,
            prompt_delivery: None,
            prompt_flag: None,
            apps: vec!["/Applications/Capy.app".into()],
        },
        "zed" => AgentLaunchSpec {
            mode: "ide_workspace".into(),
            binary: Some("zed".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec![
                "/Applications/Zed.app".into(),
                "/Applications/Zed Preview.app".into(),
            ],
        },
        "muse-code" => AgentLaunchSpec {
            mode: "terminal_cli".into(),
            binary: Some("muse".into()),
            prompt_delivery: Some("clipboard".into()),
            prompt_flag: None,
            apps: vec![],
        },
        "opencode" | "openclaw" | "hermes" | "amp" | "devin" | "goose" | "aider" | "cagent" => {
            AgentLaunchSpec {
                mode: "terminal_cli".into(),
                binary: Some(harness.to_string()),
                prompt_delivery: Some("clipboard".into()),
                prompt_flag: None,
                apps: vec![],
            }
        }
        _ => AgentLaunchSpec {
            mode: "clipboard_only".into(),
            ..Default::default()
        },
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentCatalogPayload {
    pub version: u32,
    pub harnesses: Vec<AgentCatalogEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredLocalAgent {
    pub harness: String,
    pub label: String,
    pub category: String,
    pub icon_symbol: String,
    pub installed: bool,
    pub connected: bool,
    pub connection_mode: String,
    pub config_path: String,
    pub detected_via: Option<String>,
}

/// Group by purpose before considering the launch category. Use the catalog
/// harness directly because runtime normalization treats "claude" as Claude Code.
pub(crate) fn agent_group(harness: &str, category: &str) -> &'static str {
    match harness.strip_prefix("mcp-").unwrap_or(harness) {
        "claude-desktop" | "claude" | "chatgpt" | "grok-bot" | "openclaw" | "hermes"
        | "perplexity" | "pi" | "muse" => "personal",
        "claude-code" | "codex" | "antigravity" | "cursor" | "t3-code" | "t3" | "t3code"
        | "windsurf" | "vscode" | "zed" | "gemini-cli" | "opencode" | "devin" | "amp"
        | "copilot" | "github-copilot" | "muse-code" | "goose" | "cline" | "roo-code"
        | "continue" | "aider" | "cagent" | "capy" => "coding",
        _ if matches!(category, "coding" | "ide" | "cli" | "terminal") => "coding",
        _ => "personal",
    }
}

pub fn default_catalog() -> AgentCatalogPayload {
    let raw = serde_json::json!({
        "version": 3,
        "harnesses": [
            {
                "harness": "antigravity",
                "label": "Antigravity",
                "category": "coding",
                "iconSymbol": "sparkles",
                "detect": {
                    "apps": ["/Applications/Antigravity.app", "/Applications/Antigravity IDE.app"],
                    "binaries": ["agy", "antigravity"],
                    "homePaths": [".gemini/antigravity", ".gemini/antigravity/mcp_config.json", ".gemini/config/mcp_config.json"]
                },
                "patch": {
                    "configRelPath": ".gemini/antigravity/mcp_config.json",
                    "extraConfigRelPaths": [".gemini/config/mcp_config.json"],
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "serverUrl"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "agy",
                    "promptDelivery": "flag",
                    "promptFlag": "-i",
                    "apps": ["/Applications/Antigravity.app", "/Applications/Antigravity IDE.app"]
                }
            },
            {
                "harness": "claude-code",
                "label": "Claude Code",
                "category": "cli",
                "iconSymbol": "terminal",
                "detect": {
                    "apps": [],
                    "binaries": ["claude"],
                    "homePaths": [".claude.json", ".claude"]
                },
                "patch": {
                    "configRelPath": ".claude.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "claude",
                    "promptDelivery": "positional"
                }
            },
            {
                "harness": "claude-desktop",
                "label": "Claude Desktop",
                "category": "desktop",
                "iconSymbol": "bubble.left.and.bubble.right",
                "detect": {
                    "apps": ["/Applications/Claude.app"],
                    "binaries": [],
                    "homePaths": ["Library/Application Support/Claude/claude_desktop_config.json"]
                },
                "patch": {
                    "configRelPath": "Library/Application Support/Claude/claude_desktop_config.json",
                    "format": "mcp-json",
                    "transport": "stdio",
                    "serversKey": "mcpServers"
                },
                "launch": {
                    "mode": "desktop_app",
                    "apps": ["/Applications/Claude.app"]
                }
            },
            {
                "harness": "codex",
                "label": "Codex",
                "category": "coding",
                "iconSymbol": "chevron.left.forwardslash.chevron.right",
                "detect": {
                    "apps": ["/Applications/Codex.app"],
                    "binaries": ["codex"],
                    "homePaths": [".codex/config.toml", ".codex"]
                },
                "patch": {
                    "configRelPath": ".codex/config.toml",
                    "format": "codex-toml",
                    "transport": "http"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "codex",
                    "promptDelivery": "positional",
                    "apps": ["/Applications/Codex.app"]
                }
            },
            {
                "harness": "cursor",
                "label": "Cursor",
                "category": "coding",
                "iconSymbol": "cursorarrow.rays",
                "detect": {
                    "apps": ["/Applications/Cursor.app"],
                    "binaries": ["cursor", "cursor-agent"],
                    "homePaths": [".cursor/mcp.json", ".cursor"]
                },
                "patch": {
                    "configRelPath": ".cursor/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "ide_workspace",
                    "binary": "cursor",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/Cursor.app"]
                }
            },
            {
                "harness": "t3-code",
                "label": "T3 Code",
                "category": "ide",
                "iconSymbol": "rectangle.split.2x1",
                "detect": {
                    "apps": T3_APPS,
                    "binaries": ["t3"],
                    "homePaths": [".t3"]
                },
                "patch": {
                    "configRelPath": T3_SETTINGS,
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": default_launch_for_harness("t3-code")
            },
            {
                "harness": "vscode",
                "label": "VS Code",
                "category": "coding",
                "iconSymbol": "chevron.left.forwardslash.chevron.right",
                "detect": {
                    "apps": ["/Applications/Visual Studio Code.app"],
                    "binaries": ["code"],
                    "homePaths": ["Library/Application Support/Code/User/mcp.json"]
                },
                "patch": {
                    "configRelPath": "Library/Application Support/Code/User/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "servers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "ide_workspace",
                    "binary": "code",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/Visual Studio Code.app"]
                }
            },
            {
                "harness": "windsurf",
                "label": "Windsurf",
                "category": "coding",
                "iconSymbol": "wind",
                "detect": {
                    "apps": ["/Applications/Windsurf.app"],
                    "binaries": ["windsurf"],
                    "homePaths": [".codeium/windsurf/mcp_config.json"]
                },
                "patch": {
                    "configRelPath": ".codeium/windsurf/mcp_config.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "ide_workspace",
                    "binary": "windsurf",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/Windsurf.app"]
                }
            },
            {
                "harness": "gemini-cli",
                "label": "Gemini CLI",
                "category": "cli",
                "iconSymbol": "sparkles",
                "detect": {
                    "apps": [],
                    "binaries": ["gemini"],
                    "homePaths": [".gemini/settings.json"]
                },
                "patch": {
                    "configRelPath": ".gemini/settings.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "httpUrl"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "gemini",
                    "promptDelivery": "flag",
                    "promptFlag": "-i"
                }
            },
            {
                "harness": "copilot",
                "label": "GitHub Copilot",
                "category": "cli",
                "iconSymbol": "airplane",
                "detect": {
                    "apps": [],
                    "binaries": ["github-copilot-cli"],
                    "homePaths": [".copilot/mcp-config.json", ".copilot"]
                },
                "patch": {
                    "configRelPath": ".copilot/mcp-config.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "github-copilot-cli",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "opencode",
                "label": "OpenCode",
                "category": "cli",
                "iconSymbol": "terminal",
                "detect": {
                    "apps": [],
                    "binaries": ["opencode"],
                    "homePaths": [".config/opencode/opencode.json", ".config/opencode"]
                },
                "patch": {
                    "configRelPath": ".config/opencode/opencode.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcp",
                    "urlField": "url",
                    "typeValue": "remote"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "opencode",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "muse-code",
                "label": "Muse Code",
                "category": "cli",
                "iconSymbol": "terminal",
                "detect": {
                    "apps": [],
                    "binaries": ["muse"],
                    "homePaths": [".muse"]
                },
                "patch": {
                    "configRelPath": ".muse/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "muse",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "openclaw",
                "label": "OpenClaw",
                "category": "cli",
                "iconSymbol": "cpu",
                "detect": {
                    "apps": [],
                    "binaries": ["openclaw"],
                    "homePaths": [".openclaw/openclaw.json", ".openclaw"]
                },
                "patch": {
                    "configRelPath": ".openclaw/openclaw.json",
                    "format": "mcp-json",
                    "transport": "streamable-http",
                    "rootObjectKey": "mcp",
                    "serversKey": "servers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "openclaw",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "hermes",
                "label": "Hermes Agent",
                "category": "cli",
                "iconSymbol": "bolt",
                "detect": {
                    "apps": [],
                    "binaries": [],
                    "homePaths": [".hermes/config.yaml", ".hermes"]
                },
                "patch": {
                    "configRelPath": ".hermes/config.yaml",
                    "format": "hermes-yaml",
                    "transport": "http"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "hermes",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "amp",
                "label": "Amp",
                "category": "cli",
                "iconSymbol": "waveform",
                "detect": {
                    "apps": [],
                    "binaries": [],
                    "homePaths": [".config/amp/settings.json", ".config/amp"]
                },
                "patch": {
                    "configRelPath": ".config/amp/settings.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "amp.mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "amp",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "devin",
                "label": "Devin CLI",
                "category": "cli",
                "iconSymbol": "hammer",
                "detect": {
                    "apps": [],
                    "binaries": ["devin"],
                    "homePaths": [".config/devin/mcp_config.json", ".config/devin"]
                },
                "patch": {
                    "configRelPath": ".config/devin/mcp_config.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "devin",
                    "promptDelivery": "clipboard"
                }
            },
            {
                "harness": "grok-bot",
                "label": "Grok Bot",
                "category": "desktop",
                "iconSymbol": "bolt.horizontal.circle",
                "detect": {
                    "apps": ["/Applications/Grok Bot.app"],
                    "binaries": ["grok-agents", "grokbot"],
                    "homePaths": [".grokbot", ".grok", "Library/Application Support/Grok Bot"]
                },
                "patch": {
                    "configRelPath": ".grok/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url",
                    "typeValue": "http"
                },
                "launch": {
                    "mode": "desktop_app",
                    "apps": ["/Applications/Grok Bot.app"]
                }
            },
            {
                "harness": "chatgpt",
                "label": "ChatGPT",
                "category": "desktop",
                "iconSymbol": "bubble.left",
                "detect": {
                    "apps": ["/Applications/ChatGPT.app"],
                    "binaries": [],
                    "homePaths": ["Library/Application Support/com.openai.chat"]
                },
                "patch": {
                    "configRelPath": ".chatgpt/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "desktop_app",
                    "apps": ["/Applications/ChatGPT.app"]
                }
            },
            {
                "harness": "zed",
                "label": "Zed",
                "category": "coding",
                "iconSymbol": "bolt.fill",
                "detect": {
                    "apps": ["/Applications/Zed.app", "/Applications/Zed Preview.app"],
                    "binaries": ["zed"],
                    "homePaths": [".config/zed/settings.json", ".config/zed"]
                },
                "patch": {
                    "configRelPath": ".config/zed/settings.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "context_servers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "ide_workspace",
                    "binary": "zed",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/Zed.app", "/Applications/Zed Preview.app"]
                }
            },
            {
                "harness": "goose",
                "label": "Goose",
                "category": "cli",
                "iconSymbol": "bird",
                "detect": {
                    "apps": ["/Applications/Goose.app"],
                    "binaries": ["goose"],
                    "homePaths": [".config/goose/config.yaml", ".config/goose"]
                },
                "patch": {
                    "configRelPath": ".config/goose/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "goose",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/Goose.app"]
                }
            },
            {
                "harness": "cline",
                "label": "Cline",
                "category": "coding",
                "iconSymbol": "terminal.fill",
                "detect": {
                    "apps": [],
                    "binaries": ["cline"],
                    "homePaths": [
                        "Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
                        "Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json"
                    ]
                },
                "patch": {
                    "configRelPath": "Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json",
                    "extraConfigRelPaths": [
                        "Library/Application Support/Cursor/User/globalStorage/saoudrizwan.claude-dev/settings/cline_mcp_settings.json"
                    ],
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "clipboard_only"
                }
            },
            {
                "harness": "roo-code",
                "label": "Roo Code",
                "category": "coding",
                "iconSymbol": "sparkles.rectangle.stack",
                "detect": {
                    "apps": [],
                    "binaries": [],
                    "homePaths": [
                        "Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
                        "Library/Application Support/Cursor/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json"
                    ]
                },
                "patch": {
                    "configRelPath": "Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json",
                    "extraConfigRelPaths": [
                        "Library/Application Support/Cursor/User/globalStorage/rooveterinaryinc.roo-cline/settings/mcp_settings.json"
                    ],
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "clipboard_only"
                }
            },
            {
                "harness": "continue",
                "label": "Continue",
                "category": "coding",
                "iconSymbol": "arrow.right.circle",
                "detect": {
                    "apps": [],
                    "binaries": ["cn"],
                    "homePaths": [".continue/config.json", ".continue"]
                },
                "patch": {
                    "configRelPath": ".continue/config.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "clipboard_only"
                }
            },
            {
                "harness": "aider",
                "label": "Aider",
                "category": "cli",
                "iconSymbol": "wrench.and.screwdriver",
                "detect": {
                    "apps": ["/Applications/AiderDesk.app", "/Applications/Aider Desk.app"],
                    "binaries": ["aider"],
                    "homePaths": [".aider-desk", ".aider.conf.yml"]
                },
                "patch": {
                    "configRelPath": ".aider-desk/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "aider",
                    "promptDelivery": "clipboard",
                    "apps": ["/Applications/AiderDesk.app", "/Applications/Aider Desk.app"]
                }
            },
            {
                "harness": "capy",
                "label": "Capy",
                "category": "desktop",
                "iconSymbol": "pawprint",
                "detect": {
                    "apps": ["/Applications/Capy.app"],
                    "binaries": ["capy"],
                    "homePaths": [".capy", "Library/Application Support/Capy"]
                },
                "patch": {
                    "configRelPath": ".capy/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "desktop_app",
                    "apps": ["/Applications/Capy.app"]
                }
            },
            {
                "harness": "cagent",
                "label": "cagent",
                "category": "cli",
                "iconSymbol": "shippingbox",
                "detect": {
                    "apps": [],
                    "binaries": ["cagent"],
                    "homePaths": [".cagent", ".config/cagent"]
                },
                "patch": {
                    "configRelPath": ".config/cagent/mcp.json",
                    "format": "mcp-json",
                    "transport": "http",
                    "serversKey": "mcpServers",
                    "urlField": "url"
                },
                "launch": {
                    "mode": "terminal_cli",
                    "binary": "cagent",
                    "promptDelivery": "clipboard"
                }
            }
        ]
    });
    serde_json::from_value(raw).expect("valid compiled agent catalog")
}

pub fn resolve_home_rel_path(home: &Path, rel: &str) -> Result<PathBuf, String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err("Empty relative config path.".into());
    }
    let rel_path = Path::new(trimmed);
    if rel_path.is_absolute() {
        return Err(format!("Config path '{rel}' must be relative to HOME."));
    }
    for comp in rel_path.components() {
        match comp {
            Component::Normal(_) => {}
            _ => return Err(format!("Unsafe path component in '{rel}'.")),
        }
    }
    let candidate = home.join(rel_path);
    if rel_path.starts_with(".t3") {
        // T3 reads this directory when invoked by the daemon. Check each
        // existing component even if settings.json has not been created yet.
        let mut path = home.to_path_buf();
        for component in rel_path {
            path.push(component);
            match path.symlink_metadata() {
                Ok(meta)
                    if (meta.is_dir() || (path == candidate && meta.is_file()))
                        && meta.uid() == edith_pty::current_euid()
                        && meta.mode() & 0o022 == 0 => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                _ => return Err(format!("Unsafe T3 Code path: '{rel}'.")),
            }
        }
    }
    if let Ok(home_canon) = fs::canonicalize(home) {
        if let Ok(cand_canon) = fs::canonicalize(&candidate) {
            if !cand_canon.starts_with(&home_canon) {
                return Err(format!("Symlink escapes HOME: '{rel}'."));
            }
        }
    }
    Ok(candidate)
}

fn valid_launch_binary(bin: &str) -> bool {
    !bin.is_empty()
        && bin.len() <= 32
        && !bin.contains("..")
        && bin
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

fn valid_prompt_flag(flag: &str) -> bool {
    let bytes = flag.as_bytes();
    if bytes.len() == 2 && bytes[0] == b'-' && bytes[1].is_ascii_alphabetic() {
        return true;
    }
    if let Some(rest) = flag.strip_prefix("--") {
        return !rest.is_empty()
            && rest.len() <= 32
            && rest
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-');
    }
    false
}

fn valid_launch_app(app: &str) -> bool {
    !app.is_empty()
        && app.len() <= 240
        && app.ends_with(".app")
        && !app.contains("..")
        && app.chars().all(|c| !c.is_control())
}

fn validate_launch_spec(launch: &AgentLaunchSpec) -> bool {
    if !matches!(
        launch.mode.as_str(),
        "terminal_cli" | "ide_workspace" | "desktop_app" | "clipboard_only"
    ) {
        return false;
    }
    if let Some(ref bin) = launch.binary {
        if !valid_launch_binary(bin) {
            return false;
        }
    }
    if let Some(ref delivery) = launch.prompt_delivery {
        if !matches!(delivery.as_str(), "positional" | "flag" | "clipboard") {
            return false;
        }
    }
    if let Some(ref flag) = launch.prompt_flag {
        if !valid_prompt_flag(flag) {
            return false;
        }
    }
    launch.apps.iter().all(|a| valid_launch_app(a))
}

pub fn validate_catalog(payload: &AgentCatalogPayload) -> bool {
    if payload.harnesses.is_empty() {
        return false;
    }
    payload.harnesses.iter().all(|entry| {
        !entry.harness.is_empty()
            && entry
                .harness
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'_')
            && !entry.label.trim().is_empty()
            && resolve_home_rel_path(Path::new("/tmp"), &entry.patch.config_rel_path).is_ok()
            && entry
                .patch
                .extra_config_rel_paths
                .iter()
                .all(|p| resolve_home_rel_path(Path::new("/tmp"), p).is_ok())
            && entry.launch.as_ref().map_or(true, validate_launch_spec)
    })
}

pub fn load_catalog(data_dir: &Path) -> AgentCatalogPayload {
    let builtin = default_catalog();
    let cache_path = data_dir.join("agent-catalog.json");
    if let Ok(raw) = fs::read_to_string(&cache_path) {
        if let Ok(mut parsed) = serde_json::from_str::<AgentCatalogPayload>(&raw) {
            if validate_catalog(&parsed) {
                if parsed.version < builtin.version {
                    parsed.version = builtin.version;
                }
                for b in builtin.harnesses {
                    if !parsed.harnesses.iter().any(|h| h.harness == b.harness) {
                        parsed.harnesses.push(b);
                    }
                }
                return parsed;
            }
        }
    }
    builtin
}

pub fn refresh_catalog_from_host(data_dir: &Path, host: &str) -> Result<AgentCatalogPayload, String> {
    let url = format!("{}/api/agent-catalog", host.trim_end_matches('/'));
    let agent = ureq::AgentBuilder::new()
        .timeout(Duration::from_secs(4))
        .redirects(0)
        .build();
    let res = agent.get(&url).call().map_err(|e| format!("catalog_fetch: {e}"))?;
    let parsed: AgentCatalogPayload = res
        .into_json()
        .map_err(|e| format!("catalog_json: {e}"))?;
    if !validate_catalog(&parsed) {
        return Err("catalog_invalid".into());
    }
    let encoded = serde_json::to_vec_pretty(&parsed).map_err(|e| e.to_string())?;
    write_private_bytes(&data_dir.join("agent-catalog.json"), &encoded)?;
    Ok(parsed)
}

fn push_versioned_bins(dirs: &mut Vec<PathBuf>, root: PathBuf, suffix: &[&str]) {
    let Ok(entries) = fs::read_dir(&root) else {
        return;
    };
    let mut subdirs: Vec<PathBuf> = entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    subdirs.sort();
    subdirs.reverse();
    for mut p in subdirs {
        for seg in suffix {
            p = p.join(seg);
        }
        dirs.push(p);
    }
}

/// Only poll or steer an existing, locally owned T3 environment. The desktop
/// app installs a command under ~/.t3/bin and may link to it from ~/.local/bin.
pub(crate) fn t3_binary(home: &Path) -> Option<PathBuf> {
    if !home.is_absolute() || !home.join(".t3").symlink_metadata().ok()?.is_dir() {
        return None;
    }
    find_binary("t3", home)
}

pub fn find_binary(name: &str, home: &Path) -> Option<PathBuf> {
    if !valid_launch_binary(name) {
        return None;
    }
    if name == "t3" {
        resolve_home_rel_path(home, T3_SETTINGS).ok()?;
        let mut dirs = binary_search_dirs(home);
        dirs.push(home.join(".t3/bin"));
        dirs.retain(|dir| dir.join("t3").is_file());
        return crate::host_catalog::find_trusted_agent_binary_in(name, home, &dirs);
    }
    let edith_bin = home.join(".edith/bin");
    let edith_bin_canon = fs::canonicalize(&edith_bin).ok();
    for dir in binary_search_dirs(home) {
        if dir == edith_bin {
            continue;
        }
        if let Some(ref canon_skip) = edith_bin_canon
            && fs::canonicalize(&dir).ok().as_ref() == Some(canon_skip)
        {
            continue;
        }
        let candidate = dir.join(name);
        if candidate.is_file() {
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = fs::metadata(&candidate) {
                    if meta.permissions().mode() & 0o111 != 0 {
                        return Some(candidate);
                    }
                }
            }
            #[cfg(not(unix))]
            return Some(candidate);
        }
    }
    None
}

/// Ordered directories `find_binary` searches: `$PATH`, then common install
/// locations under Homebrew and the user's home.
pub fn binary_search_dirs(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = Vec::new();
    if let Some(path_var) = std::env::var_os("PATH") {
        dirs.extend(std::env::split_paths(&path_var));
    }
    dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".bun/bin"),
        home.join(".cargo/bin"),
        home.join(".local/share/fnm/aliases/default/bin"),
        home.join("Library/Application Support/fnm/aliases/default/bin"),
        home.join(".volta/bin"),
        home.join(".local/share/pnpm"),
        home.join("Library/pnpm"),
    ]);
    push_versioned_bins(
        &mut dirs,
        home.join(".local/share/fnm/node-versions"),
        &["installation", "bin"],
    );
    push_versioned_bins(
        &mut dirs,
        home.join("Library/Application Support/fnm/node-versions"),
        &["installation", "bin"],
    );
    push_versioned_bins(&mut dirs, home.join(".nvm/versions/node"), &["bin"]);
    dirs
}

pub fn resolve_installed_app(app: &str, home: &Path) -> Option<PathBuf> {
    let candidate = Path::new(app);
    if candidate.exists() {
        return Some(candidate.to_path_buf());
    }
    if let Some(name) = candidate.file_name() {
        let user_app = home.join("Applications").join(name);
        if user_app.exists() {
            return Some(user_app);
        }
    }
    None
}

fn app_exists(app: &str, home: &Path) -> bool {
    resolve_installed_app(app, home).is_some()
}

fn inspect_config_connection(path: &Path, patch: &AgentPatchSpec) -> (bool, &'static str) {
    let Ok(raw) = fs::read_to_string(path) else {
        return (false, "none");
    };
    if raw.trim().is_empty() {
        return (false, "none");
    }
    match patch.format.as_str() {
        "codex-toml" => {
            let Ok(doc) = raw.parse::<DocumentMut>() else {
                return (false, "none");
            };
            let Some(engram) = doc
                .get("mcp_servers")
                .and_then(|s| s.as_table_like())
                .and_then(|t| t.get("engram"))
            else {
                return (false, "none");
            };
            let rendered = engram.to_string();
            let mode = if rendered.contains("127.0.0.1") || rendered.contains("engramd") {
                "hub"
            } else {
                "direct"
            };
            (true, mode)
        }
        "hermes-yaml" => {
            let mut in_mcp = false;
            let mut found = false;
            let mut url_line = String::new();
            for line in raw.lines() {
                let trimmed = line.trim();
                if trimmed.is_empty() || trimmed.starts_with('#') {
                    continue;
                }
                let indent = line.len() - line.trim_start().len();
                if indent == 0 {
                    if found {
                        break;
                    }
                    in_mcp = trimmed.starts_with("mcp_servers:");
                    continue;
                }
                if in_mcp && trimmed.starts_with("engram:") {
                    found = true;
                    continue;
                }
                if found && indent > 2 && trimmed.contains("url:") {
                    url_line = trimmed.to_string();
                } else if found && indent <= 2 {
                    break;
                }
            }
            if !found {
                return (false, "none");
            }
            let mode = if url_line.contains("127.0.0.1") || url_line.contains("engramd") {
                "hub"
            } else {
                "direct"
            };
            (true, mode)
        }
        _ => {
            let Ok(root) = serde_json::from_str::<Value>(&raw) else {
                return (false, "none");
            };
            let container = match patch.root_object_key.as_deref() {
                Some(rk) => root.get(rk),
                None => Some(&root),
            };
            let key = patch.servers_key.as_deref().unwrap_or("mcpServers");
            let Some(entry) = container.and_then(|v| v.get(key)).and_then(|s| s.get("engram")) else {
                return (false, "none");
            };
            if entry.get("disabled").and_then(Value::as_bool) == Some(true)
                || entry.get("enabled").and_then(Value::as_bool) == Some(false)
            {
                return (false, "none");
            }
            let serialized = json!(entry).to_string();
            let mode = if serialized.contains("127.0.0.1") || serialized.contains("engramd") {
                "hub"
            } else {
                "direct"
            };
            (true, mode)
        }
    }
}

fn title_from_slug(raw: &str) -> String {
    let trimmed = raw.trim().trim_start_matches('.');
    trimmed
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|s| !s.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) => first.to_ascii_uppercase().to_string() + chars.as_str(),
                None => String::new(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

fn sanitize_dynamic_slug(raw: &str) -> String {
    let mut slug = String::new();
    for ch in raw.trim().trim_start_matches('.').chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
        } else if !slug.ends_with('-') {
            slug.push('-');
        }
        if slug.len() >= 28 {
            break;
        }
    }
    slug.trim_matches('-').to_string()
}

/// Extends the declarative catalog with any uncatalogued third-party MCP JSON config files
/// discovered under `~/.config/<app>/`, `~/Library/Application Support/<App>/`, or `~/.<app>/`
/// so newly installed MCP-capable agents appear automatically in `ON THIS MAC`.
pub fn catalog_with_dynamic_agents(
    home: &Path,
    base: &[AgentCatalogEntry],
) -> Vec<AgentCatalogEntry> {
    let mut out = base.to_vec();
    let mut claimed_rels: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut claimed_harnesses: std::collections::HashSet<String> =
        out.iter().map(|e| e.harness.clone()).collect();
    for entry in base {
        claimed_rels.insert(entry.patch.config_rel_path.clone());
        for extra in &entry.patch.extra_config_rel_paths {
            claimed_rels.insert(extra.clone());
        }
        for hp in &entry.detect.home_paths {
            claimed_rels.insert(hp.clone());
        }
    }

    let mcp_filenames = [
        "mcp.json",
        "mcp_config.json",
        "mcp-config.json",
        "mcp_settings.json",
    ];
    let roots = [
        (".config", "cli"),
        ("Library/Application Support", "desktop"),
        ("", "cli"),
    ];
    let skip_dirs = [
        ".git",
        ".ssh",
        ".gnupg",
        ".aws",
        ".npm",
        ".bun",
        ".cargo",
        ".rustup",
        ".cache",
        ".Trash",
        ".local",
        ".agents",
        ".claude",
        ".codex",
        ".cursor",
        ".gemini",
        ".grok",
        ".grokbot",
        ".codeium",
        "Engram",
        "engram",
    ];

    let mut dynamic_added = 0usize;
    for (prefix, default_cat) in roots {
        if dynamic_added >= 12 {
            break;
        }
        let scan_root = if prefix.is_empty() {
            home.to_path_buf()
        } else {
            home.join(prefix)
        };
        let Ok(entries) = fs::read_dir(&scan_root) else {
            continue;
        };
        for item in entries.flatten() {
            if dynamic_added >= 12 {
                break;
            }
            let dir_name = item.file_name().to_string_lossy().to_string();
            if prefix.is_empty() && !dir_name.starts_with('.') {
                continue;
            }
            if skip_dirs.iter().any(|s| s.eq_ignore_ascii_case(&dir_name)) {
                continue;
            }
            let sub_path = item.path();
            if !sub_path.is_dir() {
                continue;
            }
            for fname in mcp_filenames {
                let cand = sub_path.join(fname);
                if !cand.is_file() {
                    continue;
                }
                let rel = if prefix.is_empty() {
                    format!("{dir_name}/{fname}")
                } else {
                    format!("{prefix}/{dir_name}/{fname}")
                };
                if claimed_rels.contains(&rel) || claimed_rels.contains(&dir_name) {
                    continue;
                }
                let Ok(meta) = fs::metadata(&cand) else {
                    continue;
                };
                if meta.len() > 256 * 1024 {
                    continue;
                }
                let Ok(raw) = fs::read_to_string(&cand) else {
                    continue;
                };
                let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
                    continue;
                };
                let Some(obj) = parsed.as_object() else {
                    continue;
                };
                let servers_key = if obj.get("mcpServers").map(Value::is_object).unwrap_or(false) {
                    "mcpServers"
                } else if obj.get("servers").map(Value::is_object).unwrap_or(false) {
                    "servers"
                } else if obj.get("context_servers").map(Value::is_object).unwrap_or(false) {
                    "context_servers"
                } else {
                    continue;
                };
                let slug = sanitize_dynamic_slug(&dir_name);
                if slug.is_empty() {
                    continue;
                }
                let harness = if claimed_harnesses.contains(&slug) {
                    format!("mcp-{slug}")
                } else {
                    slug
                };
                if !claimed_harnesses.insert(harness.clone()) {
                    continue;
                }
                claimed_rels.insert(rel.clone());
                let label = title_from_slug(&dir_name);
                out.push(AgentCatalogEntry {
                    harness,
                    label: if label.is_empty() {
                        dir_name.clone()
                    } else {
                        label
                    },
                    category: default_cat.into(),
                    icon_symbol: "puzzlepiece.extension".into(),
                    detect: AgentDetectSpec {
                        apps: vec![],
                        binaries: vec![],
                        home_paths: vec![rel.clone()],
                    },
                    patch: AgentPatchSpec {
                        config_rel_path: rel,
                        extra_config_rel_paths: vec![],
                        format: "mcp-json".into(),
                        transport: "http".into(),
                        root_object_key: None,
                        servers_key: Some(servers_key.into()),
                        url_field: Some("url".into()),
                        type_value: None,
                    },
                    launch: Some(AgentLaunchSpec {
                        mode: "clipboard_only".into(),
                        ..Default::default()
                    }),
                });
                dynamic_added += 1;
                break;
            }
        }
    }
    out
}

pub fn discover_local_agents(home: &Path, catalog: &[AgentCatalogEntry]) -> Vec<DiscoveredLocalAgent> {
    let effective = catalog_with_dynamic_agents(home, catalog);
    effective
        .iter()
        .map(|entry| {
            let mut installed = false;
            let mut detected_via: Option<String> = None;

            for app in &entry.detect.apps {
                if app_exists(app, home) {
                    installed = true;
                    detected_via = Some(app.clone());
                    break;
                }
            }
            if !installed {
                for bin in &entry.detect.binaries {
                    if let Some(found) = find_binary(bin, home) {
                        installed = true;
                        detected_via = Some(found.to_string_lossy().to_string());
                        break;
                    }
                }
            }
            if !installed {
                for rel in &entry.detect.home_paths {
                    if let Ok(path) = resolve_home_rel_path(home, rel) {
                        if path.exists() {
                            installed = true;
                            detected_via = Some(path.to_string_lossy().to_string());
                            break;
                        }
                    }
                }
            }

            let primary_path = home.join(entry.patch.config_rel_path.trim());
            let mut candidate_paths = Vec::new();
            if let Ok(path) = resolve_home_rel_path(home, &entry.patch.config_rel_path) {
                candidate_paths.push(path);
            }
            for extra in &entry.patch.extra_config_rel_paths {
                if let Ok(p) = resolve_home_rel_path(home, extra) {
                    candidate_paths.push(p);
                }
            }

            let mut connected = false;
            let mut mode = "none";
            for p in &candidate_paths {
                let (c, m) = inspect_config_connection(p, &entry.patch);
                if c {
                    connected = true;
                    mode = m;
                    if !installed {
                        installed = true;
                        detected_via = Some(p.to_string_lossy().to_string());
                    }
                    break;
                }
            }
            if !connected && entry.harness == "grok-bot" {
                let grok_approvals = home.join(".grok/agent-host-daemon/mcp/mcp-approvals.json");
                if let Ok(raw) = fs::read_to_string(&grok_approvals) {
                    if raw.contains("user-engram-local-") {
                        connected = true;
                        mode = "hub";
                    } else if raw.contains("user-engram-") {
                        connected = true;
                        mode = "direct";
                    }
                }
            }

            DiscoveredLocalAgent {
                harness: entry.harness.clone(),
                label: entry.label.clone(),
                category: entry.category.clone(),
                icon_symbol: entry.icon_symbol.clone(),
                installed,
                connected,
                connection_mode: mode.to_string(),
                config_path: primary_path.to_string_lossy().to_string(),
                detected_via,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn t3_code_is_discovered_even_with_an_older_host_catalog() {
        let home =
            std::env::temp_dir().join(format!("engram-catalog-t3-{}", rand::random::<u64>()));
        fs::create_dir_all(home.join(".t3")).unwrap();
        let mut cached = default_catalog();
        cached.harnesses.retain(|h| h.harness != "t3-code");
        fs::write(
            home.join("agent-catalog.json"),
            serde_json::to_vec(&cached).unwrap(),
        )
        .unwrap();

        let catalog = load_catalog(&home);
        assert!(validate_catalog(&catalog));
        let mut entry = catalog
            .harnesses
            .into_iter()
            .find(|e| e.harness == "t3-code")
            .unwrap();
        assert_eq!(entry.label, "T3 Code");
        assert_eq!(entry.category, "ide");
        assert_eq!(entry.icon_symbol, "rectangle.split.2x1");
        assert_eq!(entry.detect.apps, T3_APPS);
        assert_eq!(entry.detect.binaries, ["t3"]);
        assert_eq!(entry.detect.home_paths, [".t3"]);
        let launch = entry.effective_launch();
        assert_eq!(launch.mode, "ide_workspace");
        assert_eq!(launch.binary.as_deref(), Some("t3"));
        assert_eq!(launch.apps, T3_APPS);

        // Exercise the home-only path even on Macs with T3 Code installed.
        entry.detect.apps.clear();
        entry.detect.binaries.clear();
        let agents = discover_local_agents(&home, &[entry]);
        assert_eq!(agents.len(), 1);
        assert!(agents[0].installed && !agents[0].connected);
        assert_eq!(
            agents[0].detected_via.as_deref().map(Path::new),
            Some(home.join(".t3").as_path())
        );
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn t3_rejects_symlinked_home_and_config_ancestors() {
        use std::os::unix::fs::symlink;
        let home = std::env::temp_dir().join(format!("engram-t3-path-{}", rand::random::<u64>()));
        let data = home.join("other");
        fs::create_dir_all(&data).unwrap();
        symlink(&data, home.join(".t3")).unwrap();
        assert!(t3_binary(&home).is_none());
        fs::remove_file(home.join(".t3")).unwrap();
        fs::create_dir(home.join(".t3")).unwrap();
        symlink(&data, home.join(".t3/userdata")).unwrap();
        assert!(resolve_home_rel_path(&home, ".t3/userdata/settings.json").is_err());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn agent_groups_follow_purpose_before_launch_category() {
        for harness in [
            "claude-desktop",
            "chatgpt",
            "grok-bot",
            "openclaw",
            "hermes",
            "claude",
            "perplexity",
            "pi",
        ] {
            assert_eq!(agent_group(harness, "cli"), "personal", "{harness}");
        }
        for harness in [
            "claude-code",
            "codex",
            "antigravity",
            "cursor",
            "t3-code",
            "windsurf",
            "vscode",
            "zed",
            "gemini-cli",
            "opencode",
            "devin",
            "amp",
            "copilot",
            "github-copilot",
            "capy",
        ] {
            assert_eq!(agent_group(harness, "app"), "coding", "{harness}");
        }
        assert_eq!(agent_group("new-chat", "desktop"), "personal");
        assert_eq!(agent_group("new-editor", "ide"), "coding");
    }

    #[test]
    fn find_binary_skips_edith_wrapper_shim_dir() {
        let tmp = std::env::temp_dir().join(format!("engram-catalog-bin-{}", std::process::id()));
        let home = tmp.join("home");
        let shim_dir = home.join(".edith/bin");
        let real_dir = home.join(".local/bin");
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&shim_dir).unwrap();
        fs::create_dir_all(&real_dir).unwrap();

        let bin_name = "engram-test-claude-bin";
        let shim = shim_dir.join(bin_name);
        let real = real_dir.join(bin_name);
        fs::write(&shim, "#!/bin/sh\necho shim\n").unwrap();
        fs::write(&real, "#!/bin/sh\necho real\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&shim, fs::Permissions::from_mode(0o755)).unwrap();
            fs::set_permissions(&real, fs::Permissions::from_mode(0o755)).unwrap();
        }

        // Put shim dir ahead of real dir on PATH; find_binary must skip it.
        let orig_path = std::env::var_os("PATH");
        let combined = std::env::join_paths([&shim_dir, &real_dir]).unwrap();
        // SAFETY: isolated test binary name and restored immediately after lookup.
        unsafe { std::env::set_var("PATH", combined) };
        let found = find_binary(bin_name, &home);
        match orig_path {
            Some(p) => unsafe { std::env::set_var("PATH", p) },
            None => unsafe { std::env::remove_var("PATH") },
        }
        let _ = fs::remove_dir_all(&tmp);
        assert_eq!(found, Some(real));
    }
}

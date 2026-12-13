export interface AgentCatalogDetect {
  apps: string[];
  binaries: string[];
  homePaths: string[];
}

export interface AgentCatalogPatch {
  configRelPath: string;
  extraConfigRelPaths?: string[];
  format: "mcp-json" | "codex-toml" | "hermes-yaml";
  transport: "http" | "stdio" | "streamable-http";
  rootObjectKey?: string;
  serversKey?: string;
  urlField?: string;
  typeValue?: string;
}

export interface AgentCatalogLaunch {
  mode: "terminal_cli" | "ide_workspace" | "desktop_app" | "clipboard_only";
  binary?: string;
  promptDelivery?: "positional" | "flag" | "clipboard";
  promptFlag?: string;
  apps?: string[];
}

export interface AgentCatalogEntry {
  harness: string;
  label: string;
  category: "coding" | "desktop" | "cli";
  iconSymbol: string;
  detect: AgentCatalogDetect;
  patch: AgentCatalogPatch;
  launch: AgentCatalogLaunch;
}

export const AGENT_CATALOG_VERSION = 2;

/**
 * Canonical declarative catalog of supported local agent runtimes, their safe
 * detection hints (apps, binaries, home-relative config files), and AST patch
 * shapes. Served via GET /api/agent-catalog so companion apps stay current
 * without hardcoding supported agents in client code.
 */
export const AGENT_CATALOG: readonly AgentCatalogEntry[] = Object.freeze([
  {
    harness: "antigravity",
    label: "Antigravity",
    category: "coding",
    iconSymbol: "sparkles",
    detect: {
      apps: ["/Applications/Antigravity.app", "/Applications/Antigravity IDE.app"],
      binaries: ["agy", "antigravity"],
      homePaths: [
        ".gemini/antigravity",
        ".gemini/antigravity/mcp_config.json",
        ".gemini/config/mcp_config.json",
      ],
    },
    patch: {
      configRelPath: ".gemini/antigravity/mcp_config.json",
      extraConfigRelPaths: [".gemini/config/mcp_config.json"],
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "serverUrl",
    },
    launch: {
      mode: "terminal_cli",
      binary: "agy",
      promptDelivery: "flag",
      promptFlag: "-i",
      apps: ["/Applications/Antigravity.app", "/Applications/Antigravity IDE.app"],
    },
  },
  {
    harness: "claude-code",
    label: "Claude Code",
    category: "cli",
    iconSymbol: "terminal",
    detect: {
      apps: [],
      binaries: ["claude"],
      homePaths: [".claude.json", ".claude"],
    },
    patch: {
      configRelPath: ".claude.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "url",
      typeValue: "http",
    },
    launch: {
      mode: "terminal_cli",
      binary: "claude",
      promptDelivery: "positional",
    },
  },
  {
    harness: "claude-desktop",
    label: "Claude Desktop",
    category: "desktop",
    iconSymbol: "bubble.left.and.bubble.right",
    detect: {
      apps: ["/Applications/Claude.app"],
      binaries: [],
      homePaths: ["Library/Application Support/Claude/claude_desktop_config.json"],
    },
    patch: {
      configRelPath: "Library/Application Support/Claude/claude_desktop_config.json",
      format: "mcp-json",
      transport: "stdio",
      serversKey: "mcpServers",
    },
    launch: {
      mode: "desktop_app",
      apps: ["/Applications/Claude.app"],
    },
  },
  {
    harness: "codex",
    label: "Codex",
    category: "coding",
    iconSymbol: "chevron.left.forwardslash.chevron.right",
    detect: {
      apps: ["/Applications/Codex.app"],
      binaries: ["codex"],
      homePaths: [".codex/config.toml", ".codex"],
    },
    patch: {
      configRelPath: ".codex/config.toml",
      format: "codex-toml",
      transport: "http",
    },
    launch: {
      mode: "terminal_cli",
      binary: "codex",
      promptDelivery: "positional",
      apps: ["/Applications/Codex.app"],
    },
  },
  {
    harness: "cursor",
    label: "Cursor",
    category: "coding",
    iconSymbol: "cursorarrow.rays",
    detect: {
      apps: ["/Applications/Cursor.app"],
      binaries: ["cursor", "cursor-agent"],
      homePaths: [".cursor/mcp.json", ".cursor"],
    },
    patch: {
      configRelPath: ".cursor/mcp.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "url",
      typeValue: "http",
    },
    launch: {
      mode: "ide_workspace",
      binary: "cursor",
      promptDelivery: "clipboard",
      apps: ["/Applications/Cursor.app"],
    },
  },
  {
    harness: "vscode",
    label: "VS Code",
    category: "coding",
    iconSymbol: "chevron.left.forwardslash.chevron.right",
    detect: {
      apps: ["/Applications/Visual Studio Code.app"],
      binaries: ["code"],
      homePaths: ["Library/Application Support/Code/User/mcp.json"],
    },
    patch: {
      configRelPath: "Library/Application Support/Code/User/mcp.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "servers",
      urlField: "url",
      typeValue: "http",
    },
    launch: {
      mode: "ide_workspace",
      binary: "code",
      promptDelivery: "clipboard",
      apps: ["/Applications/Visual Studio Code.app"],
    },
  },
  {
    harness: "windsurf",
    label: "Windsurf",
    category: "coding",
    iconSymbol: "wind",
    detect: {
      apps: ["/Applications/Windsurf.app"],
      binaries: ["windsurf"],
      homePaths: [".codeium/windsurf/mcp_config.json"],
    },
    patch: {
      configRelPath: ".codeium/windsurf/mcp_config.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "url",
      typeValue: "http",
    },
    launch: {
      mode: "ide_workspace",
      binary: "windsurf",
      promptDelivery: "clipboard",
      apps: ["/Applications/Windsurf.app"],
    },
  },
  {
    harness: "gemini-cli",
    label: "Gemini CLI",
    category: "cli",
    iconSymbol: "sparkles",
    detect: {
      apps: [],
      binaries: ["gemini"],
      homePaths: [".gemini/settings.json"],
    },
    patch: {
      configRelPath: ".gemini/settings.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "httpUrl",
    },
    launch: {
      mode: "terminal_cli",
      binary: "gemini",
      promptDelivery: "flag",
      promptFlag: "-i",
    },
  },
  {
    harness: "copilot",
    label: "GitHub Copilot",
    category: "cli",
    iconSymbol: "airplane",
    detect: {
      apps: [],
      binaries: ["github-copilot-cli"],
      homePaths: [".copilot/mcp-config.json", ".copilot"],
    },
    patch: {
      configRelPath: ".copilot/mcp-config.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "url",
      typeValue: "http",
    },
    launch: {
      mode: "terminal_cli",
      binary: "github-copilot-cli",
      promptDelivery: "clipboard",
    },
  },
  {
    harness: "opencode",
    label: "OpenCode",
    category: "cli",
    iconSymbol: "terminal",
    detect: {
      apps: [],
      binaries: ["opencode"],
      homePaths: [".config/opencode/opencode.json", ".config/opencode"],
    },
    patch: {
      configRelPath: ".config/opencode/opencode.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcp",
      urlField: "url",
      typeValue: "remote",
    },
    launch: {
      mode: "terminal_cli",
      binary: "opencode",
      promptDelivery: "clipboard",
    },
  },
  {
    harness: "openclaw",
    label: "OpenClaw",
    category: "cli",
    iconSymbol: "cpu",
    detect: {
      apps: [],
      binaries: ["openclaw"],
      homePaths: [".openclaw/openclaw.json", ".openclaw"],
    },
    patch: {
      configRelPath: ".openclaw/openclaw.json",
      format: "mcp-json",
      transport: "streamable-http",
      rootObjectKey: "mcp",
      serversKey: "servers",
      urlField: "url",
    },
    launch: {
      mode: "terminal_cli",
      binary: "openclaw",
      promptDelivery: "clipboard",
    },
  },
  {
    harness: "hermes",
    label: "Hermes Agent",
    category: "cli",
    iconSymbol: "bolt",
    detect: {
      apps: [],
      binaries: [],
      homePaths: [".hermes/config.yaml", ".hermes"],
    },
    patch: {
      configRelPath: ".hermes/config.yaml",
      format: "hermes-yaml",
      transport: "http",
    },
    launch: {
      mode: "terminal_cli",
      binary: "hermes",
      promptDelivery: "clipboard",
    },
  },
  {
    harness: "amp",
    label: "Amp",
    category: "cli",
    iconSymbol: "waveform",
    detect: {
      apps: [],
      binaries: [],
      homePaths: [".config/amp/settings.json", ".config/amp"],
    },
    patch: {
      configRelPath: ".config/amp/settings.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "amp.mcpServers",
      urlField: "url",
    },
    launch: {
      mode: "terminal_cli",
      binary: "amp",
      promptDelivery: "clipboard",
    },
  },
  {
    harness: "devin",
    label: "Devin CLI",
    category: "cli",
    iconSymbol: "hammer",
    detect: {
      apps: [],
      binaries: ["devin"],
      homePaths: [".config/devin/mcp_config.json", ".config/devin"],
    },
    patch: {
      configRelPath: ".config/devin/mcp_config.json",
      format: "mcp-json",
      transport: "http",
      serversKey: "mcpServers",
      urlField: "url",
    },
    launch: {
      mode: "terminal_cli",
      binary: "devin",
      promptDelivery: "clipboard",
    },
  },
]);

export function publicAgentCatalog() {
  return {
    version: AGENT_CATALOG_VERSION,
    harnesses: AGENT_CATALOG,
  };
}

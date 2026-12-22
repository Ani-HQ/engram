import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

interface PluginSpec {
  name: string;
  displayName: string;
  version: string;
  description: string;
  homepage: string;
  repository: string;
  license: string;
  author: { name: string; url: string };
  mcp: {
    serverKey: string;
    transport: string;
    endpoint: string;
    oauthSupported: boolean;
    localCommand: string;
    localArgs: string[];
  };
  tools: string[];
  hooks: {
    command: string;
    events: string[];
  };
  skill: {
    id: string;
    title: string;
    summary: string;
    instructions: string[];
  };
  keywords: string[];
}

const ROOT = resolve(import.meta.dir, '..');
const SPEC_PATH = join(ROOT, 'packaging/plugins/edith-plugin-spec.json');
const DIST_ROOT = join(ROOT, 'packaging/plugins/dist');

function json(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function buildSkillMarkdown(spec: PluginSpec): string {
  const bullets = spec.skill.instructions.map(line => `- ${line}`).join('\n');
  const toolList = spec.tools.map(t => `\`${t}\``).join(', ');
  return [
    '---',
    `name: ${spec.skill.id}`,
    `description: ${spec.skill.summary}`,
    '---',
    '',
    `# ${spec.skill.title}`,
    '',
    spec.description,
    '',
    '## Core workflow',
    bullets,
    '',
    `Available MCP tools: ${toolList}.`,
    '',
  ].join('\n');
}

function buildCursorRule(spec: PluginSpec): string {
  const bullets = spec.skill.instructions.map(line => `- ${line}`).join('\n');
  return [
    '---',
    `description: ${spec.skill.summary}`,
    'alwaysApply: false',
    '---',
    '',
    `# ${spec.displayName} Shared Memory`,
    '',
    bullets,
    '',
  ].join('\n');
}

function buildGeminiGuide(spec: PluginSpec): string {
  const bullets = spec.skill.instructions.map(line => `- ${line}`).join('\n');
  return [
    `# ${spec.displayName} MCP Extension`,
    '',
    spec.description,
    '',
    '## Usage guidelines',
    bullets,
    '',
  ].join('\n');
}

function buildCodexToml(spec: PluginSpec): string {
  return [
    `# Add to ~/.codex/config.toml (set Authorization header via secure storage or OAuth)`,
    `[mcp_servers.${spec.mcp.serverKey}]`,
    `url = ${JSON.stringify(spec.mcp.endpoint)}`,
    '',
  ].join('\n');
}

export function generatePluginFiles(spec: PluginSpec): Map<string, string> {
  const files = new Map<string, string>();
  const skillMd = buildSkillMarkdown(spec);

  const claudeHooks = Object.fromEntries(
    spec.hooks.events.map(event => [
      event,
      [
        {
          hooks: [
            {
              type: 'command',
              command: `${spec.hooks.command} --runtime claude-code --event ${event}`,
            },
          ],
        },
      ],
    ]),
  );

  // 1. Claude Code
  files.set(
    'claude-code/.claude-plugin/plugin.json',
    json({
      name: spec.name,
      version: spec.version,
      description: spec.description,
      author: spec.author,
      homepage: spec.homepage,
      repository: spec.repository,
      license: spec.license,
      keywords: spec.keywords,
    }),
  );
  files.set(
    'claude-code/.mcp.json',
    json({
      mcpServers: {
        [spec.mcp.serverKey]: {
          type: 'http',
          url: spec.mcp.endpoint,
        },
      },
    }),
  );
  files.set('claude-code/hooks/hooks.json', json({ hooks: claudeHooks }));
  files.set(`claude-code/skills/${spec.skill.id}/SKILL.md`, skillMd);

  // 2. Antigravity
  files.set(
    'antigravity/plugin.json',
    json({
      name: spec.name,
      displayName: spec.displayName,
      version: spec.version,
      description: spec.description,
      homepage: spec.homepage,
      repository: spec.repository,
      license: spec.license,
      skills: [`skills/${spec.skill.id}`],
      mcp: 'mcp.json',
      hooks: 'hooks.json',
      keywords: spec.keywords,
    }),
  );
  files.set(
    'antigravity/mcp.json',
    json({
      mcpServers: {
        [spec.mcp.serverKey]: {
          transport: spec.mcp.transport,
          url: spec.mcp.endpoint,
        },
      },
    }),
  );
  files.set(
    'antigravity/hooks.json',
    json({
      hooks: {
        PreInvocation: `${spec.hooks.command} --runtime antigravity --event PreInvocation`,
        Stop: `${spec.hooks.command} --runtime antigravity --event Stop`,
        SessionStart: `${spec.hooks.command} --runtime antigravity --event SessionStart`,
      },
    }),
  );
  files.set(`antigravity/skills/${spec.skill.id}/SKILL.md`, skillMd);

  // 3. Cursor
  files.set(
    'cursor/.cursor-plugin/plugin.json',
    json({
      name: spec.name,
      displayName: spec.displayName,
      version: spec.version,
      description: spec.description,
      author: spec.author,
      homepage: spec.homepage,
      repository: spec.repository,
      license: spec.license,
      keywords: spec.keywords,
    }),
  );
  files.set(
    'cursor/mcp.json',
    json({
      mcpServers: {
        [spec.mcp.serverKey]: {
          url: spec.mcp.endpoint,
        },
      },
    }),
  );
  files.set(
    'cursor/hooks.json',
    json({
      version: 1,
      hooks: {
        sessionStart: [{ command: `${spec.hooks.command} --runtime cursor --event sessionStart` }],
        beforeShellExecution: [{ command: `${spec.hooks.command} --runtime cursor --event beforeShellExecution` }],
        postToolUse: [{ command: `${spec.hooks.command} --runtime cursor --event postToolUse` }],
        stop: [{ command: `${spec.hooks.command} --runtime cursor --event Stop` }],
      },
    }),
  );
  files.set(`cursor/rules/${spec.name}.mdc`, buildCursorRule(spec));

  // 4. Codex
  files.set(`codex/skills/${spec.skill.id}/SKILL.md`, skillMd);
  files.set('codex/config.snippet.toml', buildCodexToml(spec));

  // 5. Gemini CLI
  files.set(
    'gemini-cli/gemini-extension.json',
    json({
      name: spec.name,
      version: spec.version,
      description: spec.description,
      contextFileName: 'GEMINI.md',
      mcpServers: {
        [spec.mcp.serverKey]: {
          httpUrl: spec.mcp.endpoint,
        },
      },
    }),
  );
  files.set('gemini-cli/GEMINI.md', buildGeminiGuide(spec));

  // 6. OpenCode
  files.set(
    'opencode/opencode.json',
    json({
      $schema: 'https://opencode.ai/config.json',
      mcp: {
        [spec.mcp.serverKey]: {
          type: 'remote',
          url: spec.mcp.endpoint,
          enabled: true,
        },
      },
    }),
  );

  // 7. Muse Code
  files.set(
    'muse-code/muse-plugin.json',
    json({
      name: spec.name,
      displayName: spec.displayName,
      version: spec.version,
      description: spec.description,
      homepage: spec.homepage,
      repository: spec.repository,
      license: spec.license,
      mcpServers: {
        [spec.mcp.serverKey]: {
          type: 'http',
          url: spec.mcp.endpoint,
        },
      },
      skills: [`skills/${spec.skill.id}`],
    }),
  );
  files.set(`muse-code/skills/${spec.skill.id}/SKILL.md`, skillMd);

  // 8. Meta Muse Connector Platform
  files.set(
    'meta-muse/connector.json',
    json({
      id: spec.name,
      name: spec.displayName,
      version: spec.version,
      description: spec.description,
      category: 'productivity',
      transport: spec.mcp.transport,
      endpoint: spec.mcp.endpoint,
      auth: {
        type: 'oauth2',
        supported: spec.mcp.oauthSupported,
        notes: 'Uses standard OAuth 2.0 account linking and workspace-scoped MCP access.',
      },
      defaultSphereRecommendation: 'personal',
      homepage: spec.homepage,
      documentation: `${spec.repository}/blob/main/docs/WIRING.md`,
      tools: spec.tools,
    }),
  );

  // 9. Official MCP Registry
  files.set(
    'mcp-registry/server.json',
    json({
      $schema: 'https://static.modelcontextprotocol.io/schemas/2025-10-17/server.schema.json',
      name: `computer.ani/${spec.name}`,
      title: spec.displayName,
      description: spec.description,
      version: spec.version,
      repository: {
        url: spec.repository,
        source: 'github',
      },
      websiteUrl: spec.homepage,
      remotes: [
        {
          type: spec.mcp.transport,
          url: spec.mcp.endpoint,
        },
      ],
    }),
  );

  return files;
}

if (import.meta.main) {
  const checkOnly = process.argv.includes('--check');
  const spec = JSON.parse(readFileSync(SPEC_PATH, 'utf8')) as PluginSpec;
  const files = generatePluginFiles(spec);
  const drifts: string[] = [];

  for (const [relPath, content] of files) {
    const absPath = join(DIST_ROOT, relPath);
    if (checkOnly) {
      if (!existsSync(absPath) || readFileSync(absPath, 'utf8') !== content) {
        drifts.push(relPath);
      }
      continue;
    }
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, content, 'utf8');
  }

  if (checkOnly) {
    if (drifts.length > 0) {
      console.error(`Plugin manifests out of date (${drifts.length}):\n- ${drifts.join('\n- ')}`);
      process.exit(1);
    }
    console.log(`All ${files.size} generated plugin files match ${SPEC_PATH}.`);
  } else {
    console.log(`Generated ${files.size} plugin files under ${DIST_ROOT}.`);
  }
}

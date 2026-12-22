import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dir, '..');
const DIST = join(ROOT, 'packaging/plugins/dist');

const EXPECTED_JSON_FILES = [
  'claude-code/.claude-plugin/plugin.json',
  'claude-code/.mcp.json',
  'claude-code/hooks/hooks.json',
  'antigravity/plugin.json',
  'antigravity/mcp.json',
  'antigravity/hooks.json',
  'cursor/.cursor-plugin/plugin.json',
  'cursor/mcp.json',
  'cursor/hooks.json',
  'gemini-cli/gemini-extension.json',
  'opencode/opencode.json',
  'muse-code/muse-plugin.json',
  'meta-muse/connector.json',
  'mcp-registry/server.json',
];

const EXPECTED_TEXT_FILES = [
  'claude-code/skills/edith-memory/SKILL.md',
  'antigravity/skills/edith-memory/SKILL.md',
  'cursor/rules/edith.mdc',
  'codex/skills/edith-memory/SKILL.md',
  'codex/config.snippet.toml',
  'gemini-cli/GEMINI.md',
  'muse-code/skills/edith-memory/SKILL.md',
];

const FORBIDDEN_TERMS = ['iron man', 'tony stark', 'marvel', 'jarvis', 'friday'];

describe('multi-agent plugin pack generator', () => {
  test('generates all 9 target packs deterministically with valid JSON and zero forbidden terms', () => {
    execFileSync('bun', ['scripts/build-agent-plugins.ts', '--check'], { cwd: ROOT, stdio: 'pipe' });

    for (const rel of EXPECTED_JSON_FILES) {
      const full = join(DIST, rel);
      expect(existsSync(full)).toBe(true);
      const raw = readFileSync(full, 'utf8');
      const parsed = JSON.parse(raw);
      expect(parsed && typeof parsed === 'object').toBe(true);
      const lower = raw.toLowerCase();
      for (const term of FORBIDDEN_TERMS) expect(lower).not.toContain(term);
    }

    for (const rel of EXPECTED_TEXT_FILES) {
      const full = join(DIST, rel);
      expect(existsSync(full)).toBe(true);
      const raw = readFileSync(full, 'utf8');
      expect(raw.trim().length).toBeGreaterThan(20);
      const lower = raw.toLowerCase();
      for (const term of FORBIDDEN_TERMS) expect(lower).not.toContain(term);
    }

    const museConnector = JSON.parse(readFileSync(join(DIST, 'meta-muse/connector.json'), 'utf8'));
    expect(museConnector.transport).toBe('streamable-http');
    expect(museConnector.auth.type).toBe('oauth2');
    expect(museConnector.defaultSphereRecommendation).toBe('personal');

    const registry = JSON.parse(readFileSync(join(DIST, 'mcp-registry/server.json'), 'utf8'));
    expect(registry.name).toBe('computer.ani/edith');
    expect(registry.remotes[0].type).toBe('streamable-http');

    const mcpb = JSON.parse(readFileSync(join(ROOT, 'packaging/mcpb/manifest.json'), 'utf8'));
    expect(mcpb.name).toBe('edith');
    expect(mcpb.display_name).toBe('Edith');
    expect(mcpb.server.entry_point).toBe('bin/engramd');
  });
});

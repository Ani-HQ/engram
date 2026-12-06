import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

const memory = require('../shim/memory.js');
const registry = require('../shim/runtime-contracts.js');
const adapters = require('../shim/runtime-adapters.js');
const hooks = require('../shim/token-history-cursor-hook.js');
const installer = require('../shim/runtime-install.js');
const NOW = Date.parse('2026-12-06T12:00:00Z');
let home: string, project: string, previous: Record<string, string | undefined>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-cursor-usage-hook-'))); project = path.join(home, 'project'); mkdirSync(project);
  previous = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = path.join(home, 'config'); process.env.XDG_STATE_HOME = path.join(home, 'state');
});
afterEach(() => {
  for (const [key, value] of Object.entries(previous)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(home, { recursive: true, force: true });
});
const native = (extra: any = {}) => ({ conversation_id: 'native-session', generation_id: 'native-turn', workspace_roots: [project],
  text: 'PRIVATE_FINAL_TEXT_DO_NOT_KEEP', prompt: 'PRIVATE_PROMPT_DO_NOT_KEEP', transcript_path: '/DO_NOT_OPEN_ANY_TRANSCRIPT',
  input_tokens: 30, output_tokens: 7, cache_read_tokens: 100, cache_write_tokens: 3, ...extra });
function connection(runtime = 'cursor') {
  memory.internals.writePrivate(memory.configFile(), { version: 1, bindings: [{ runtime, project: '*', host: 'https://receiver.example', token: 'fixture-cursor-key', topic: 'General', budget: 4096 }] });
}

describe('Cursor usage hook lifecycle isolation', () => {
  test('afterAgentResponse installs as a noninjecting usage event and preserves unrelated hooks', () => {
    const contract = registry.runtimeCapabilities('cursor');
    expect(contract.events).toContain('afterAgentResponse');
    expect(registry.normalizeRuntimeEvent('cursor', native(), 'afterAgentResponse')).toMatchObject({ runtime: 'cursor', event: 'usage', canInject: false, outputShape: 'none' });
    const file = path.join(home, '.cursor/hooks.json'); mkdirSync(path.dirname(file), { recursive: true });
    const unrelated = { command: 'existing-notifier', timeout: 4 };
    writeFileSync(file, JSON.stringify({ version: 1, customSetting: true, hooks: { afterAgentResponse: [unrelated], stop: [unrelated] } }));
    const plan = installer.planInstall('cursor', { home, project, entrypoint: '/trusted/engram/index.js' }, memory.internals);
    const config = plan.writes.find((write: any) => write.file === file).value;
    expect(config.customSetting).toBe(true);
    expect(config.hooks.afterAgentResponse).toHaveLength(2); expect(config.hooks.afterAgentResponse[0]).toEqual(unrelated);
    expect(config.hooks.afterAgentResponse[1].command).toContain('memory hook cursor afterAgentResponse');
    expect(config.hooks.stop[0]).toEqual(unrelated);
    expect(config.hooks.stop[1].command).toContain('memory hook cursor stop');
    expect(config.hooks.afterAgentResponse[1].timeout).toBe(6);
  });

  test('captures exact-bound turns with no named task, no lifecycle reports, no network and no transcript reads', async () => {
    connection();
    const originalFetch = globalThis.fetch; let calls = 0;
    globalThis.fetch = async () => { calls++; throw Error('No network permitted'); };
    try {
      expect(await adapters.nativeHook('cursor', native(), 'afterAgentResponse', { now: () => NOW })).toEqual({});
      expect(await adapters.nativeHook('cursor', native(), 'stop', { now: () => NOW })).toEqual({});
    } finally { globalThis.fetch = originalFetch; }
    expect(calls).toBe(0);
    const files = hooks.discover().files; expect(files).toHaveLength(1);
    const ledger = readFileSync(files[0], 'utf8');
    expect(Object.keys(JSON.parse(ledger).turns)).toHaveLength(1);
    for (const secret of ['PRIVATE_', 'DO_NOT_OPEN', project, 'native-session', 'native-turn']) expect(ledger).not.toContain(secret);
    expect(existsSync(path.join(memory.stateRoot(), memory.bindingFor(project, 'cursor').scope))).toBe(false);
  });

  test('generic, missing and other-runtime bindings never collect Cursor usage', async () => {
    for (const runtime of ['generic', 'codex']) {
      connection(runtime);
      expect(await adapters.nativeHook('cursor', native(), 'afterAgentResponse', { now: () => NOW })).toEqual({});
      expect(await adapters.nativeHook('cursor', native(), 'stop', { now: () => NOW })).toEqual({});
      expect(hooks.discover().files).toEqual([]);
    }
    connection();
    expect(await adapters.nativeHook('cursor', native({ is_background_agent: true }), 'afterAgentResponse')).toEqual({});
    expect(hooks.discover().files).toEqual([]);
  });

  test('malformed usage and unavailable queue state fail open without changing native stop output', async () => {
    connection();
    expect(await adapters.nativeHook('cursor', native({ output_tokens: undefined }), 'afterAgentResponse')).toEqual({});
    expect(hooks.discover().files).toEqual([]);
    await adapters.nativeHook('cursor', native(), 'stop', { now: () => NOW });
    const file = hooks.discover().files[0]; writeFileSync(file, 'invalid private queue');
    expect(await adapters.nativeHook('cursor', native(), 'afterAgentResponse', { now: () => NOW })).toEqual({});
    expect(await adapters.nativeHook('cursor', native(), 'stop', { now: () => NOW })).toEqual({});
    expect(readFileSync(file, 'utf8')).toBe('invalid private queue');
  });

  test('the real CLI captures stop counters and emits only the native empty response', () => {
    connection();
    const child = spawnSync('node', [path.resolve(import.meta.dir, '../shim/index.js'), 'memory', 'hook', 'cursor', 'stop'], {
      input: JSON.stringify(native()), encoding: 'utf8', timeout: 5000, env: { ...process.env },
    });
    expect(child.status).toBe(0); expect(child.stderr).toBe(''); expect(child.stdout).toBe('{}\n');
    const files = hooks.discover().files; expect(files).toHaveLength(1);
    expect(Object.keys(JSON.parse(readFileSync(files[0], 'utf8')).turns)).toHaveLength(1);
  });
});

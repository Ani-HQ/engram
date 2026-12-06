import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const history = require('../shim/token-history.js');
const memory = require('../shim/memory.js');
const PRIVATE = 'PRIVATE_ACCOUNT_EMAIL_UNKNOWN_CSV_COLUMN';
const NOW = Date.parse('2026-12-06T12:00:00Z');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
let home: string, project: string, state: string, external: string[], prior: Record<string, string | undefined>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-cursor-import-'))); project = path.join(home, 'project'); mkdirSync(project); external = [];
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = path.join(home, 'config'); process.env.XDG_STATE_HOME = path.join(home, 'state');
  state = path.join(memory.stateRoot(), 'token-history-v1');
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(home, { recursive: true, force: true }); for (const folder of external) rmSync(folder, { recursive: true, force: true }); });
function data(input = 10, date = '2026-11-25T08:35:38Z') {
  return 'Date,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output,Total Tokens,Account\r\n' + [date, 3, input, 100, 7, input + 110, PRIVATE].join(',') + '\r\n';
}
function csv(name = 'usage.csv', input = 10, folder = home) { const file = path.join(folder, name); writeFileSync(file, data(input)); return file; }
function options(extra: any = {}) { return { home, stateRoot: state, cwd: project, ...extra }; }
function network(extra: any = {}) {
  const requests: any[] = [], resolutions: any[] = [];
  const binding = { runtime: 'cursor', endpoint: 'https://receiver.example/mcp', token: 'private-cursor-bearer-fixture', reportAvailable: true };
  return { requests, resolutions, binding, now: () => NOW,
    resolveBinding: (cwd: string, harness: string) => { resolutions.push({ cwd, harness }); return binding; },
    fetchImpl: async (url: URL, init: any = {}) => { requests.push({ url: String(url), ...init }); return init.method === 'POST' ? Response.json({ ok: true }) : Response.json({ source: 'local-session-logs', workspaceId: 7 }); }, ...extra };
}
const posts = (deps: any) => deps.requests.filter((request: any) => request.method === 'POST');
const index = () => JSON.parse(readFileSync(path.join(state, 'index.json'), 'utf8'));
function files(folder = state): string[] { return existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(path.join(folder, item.name)) : [path.join(folder, item.name)]) : []; }
const cursor = (file: string) => path.join(state, 'files', sha(`cursor\n${file}`) + '.json');

describe('registered Cursor personal usage exports', () => {
  test('verifies the exact existing Cursor receiver before persisting a stable account source and counts-only upload', async () => {
    const file = csv(), deps = network(); const result = await history.importCursor(file, options(), deps);
    expect(result).toMatchObject({ status: 'completed', sessions: 1, tokens: 120, counts: { input: 10, output: 7, cacheRead: 100, cacheWrite: 3 } });
    expect(deps.requests).toHaveLength(2); expect(deps.requests[0].method).toBeUndefined(); expect(posts(deps)).toHaveLength(1);
    expect(deps.resolutions.every((r: any) => r.harness === 'cursor' && r.cwd === project)).toBe(true);
    const saved = index().imports.cursor;
    expect(saved).toMatchObject({ workspaceId: 7, bindingCwd: project, destination: sha('https://receiver.example\n' + deps.binding.token) });
    expect(saved.accountScope).toMatch(/^[a-f0-9-]{36}$/);
    expect(saved.accountScope).not.toBe(sha(deps.binding.token));
    expect(saved.files[sha(file)]).toEqual({ file, readerHome: home });
    const body = JSON.parse(posts(deps)[0].body);
    expect(body).toEqual({ harness: 'cursor', session: sha('cursor:personal-usage-csv:' + saved.accountScope), totals: result.counts, days: [{ date: '2026-11-25', ...result.counts }] });
    for (const value of [PRIVATE, file, saved.accountScope, deps.binding.token]) expect(posts(deps)[0].body).not.toContain(value);
    const stored = files().map(file => readFileSync(file, 'utf8')).join('\n');
    expect(stored).not.toContain(PRIVATE); expect(stored).not.toContain(deps.binding.token); expect(stored).not.toContain('Total Tokens');
  });

  test('copied/overlapping exports reuse the account stream and its daily maxima, then registered files alone can refresh it', async () => {
    const original = csv(), first = network(); await history.importCursor(original, options(), first);
    const scope = index().imports.cursor.accountScope;
    const copy = csv('copy.csv'), duplicate = network();
    expect((await history.importCursor(copy, options(), duplicate)).tokens).toBe(120); expect(posts(duplicate)).toHaveLength(0);
    expect(index().imports.cursor.accountScope).toBe(scope); expect(Object.keys(index().imports.cursor.files)).toHaveLength(2);
    writeFileSync(copy, data(20)); const update = network();
    const result = await history.backfill(options({ runtime: 'cursor' }), update);
    expect(result.tokens).toBe(130); expect(result.sessions).toBe(1); expect(posts(update)).toHaveLength(1);
    expect(JSON.parse(posts(update)[0].body).totals.input).toBe(20);
    const replay = network(); expect((await history.backfill(options({ runtime: 'all' }), replay)).tokens).toBe(130); expect(posts(replay)).toHaveLength(0);
  });

  test('an explicit account scope cannot be reassigned and receiver or workspace changes freeze new exports', async () => {
    const first = csv(); await history.importCursor(first, options({ accountScope: 'opaque-personal-account-source' }), network());
    const before = readFileSync(path.join(state, 'index.json'), 'utf8'), second = csv('second.csv', 20);
    const reassigned = network(); expect((await history.importCursor(second, options({ accountScope: 'a-different-account-source' }), reassigned)).skippedRouteChanged).toBe(1);
    expect(reassigned.requests).toHaveLength(0); expect(readFileSync(path.join(state, 'index.json'), 'utf8')).toBe(before);
    const changed = network({ resolveBinding: () => ({ runtime: 'cursor', endpoint: 'https://another.example/mcp', token: 'other-token' }) });
    expect((await history.importCursor(second, options(), changed)).skippedRouteChanged).toBe(1); expect(changed.requests).toHaveLength(0);
    const workspace = network({ workspaceIdentity: async () => 8 });
    expect((await history.importCursor(second, options(), workspace)).skippedRouteChanged).toBe(1); expect(posts(workspace)).toHaveLength(0);
    expect(existsSync(cursor(second))).toBe(false); expect(readFileSync(path.join(state, 'index.json'), 'utf8')).toBe(before);
  });

  test('rotation freezes delivery without changing the account identity or consuming newly observed CSV rows', async () => {
    const file = csv(); await history.importCursor(file, options(), network());
    const scope = index().imports.cursor.accountScope, before = readFileSync(cursor(file), 'utf8'); writeFileSync(file, data(20));
    const rotated = network({ resolveBinding: () => ({ runtime: 'cursor', endpoint: 'https://receiver.example/mcp', token: 'rotated-token' }) });
    const pending = await history.backfill(options({ runtime: 'cursor' }), rotated);
    expect(pending.status).toBe('pending'); expect(pending.skippedRouteChanged).toBeGreaterThan(0); expect(posts(rotated)).toHaveLength(0);
    expect(readFileSync(cursor(file), 'utf8')).toBe(before); expect(index().imports.cursor.accountScope).toBe(scope);
    const restored = network(); expect((await history.backfill(options({ runtime: 'cursor' }), restored)).tokens).toBe(130);
    expect(JSON.parse(posts(restored)[0].body).session).toBe(sha('cursor:personal-usage-csv:' + scope));
  });

  test('dry-run writes nothing and unbound/unauthorized receivers cannot register a source pointer or account identity', async () => {
    const file = csv(), dry = network();
    expect((await history.importCursor(file, options({ dryRun: true }), dry)).status).toBe('dry-run'); expect(dry.requests).toHaveLength(0); expect(existsSync(state)).toBe(false);
    const unbound = network({ resolveBinding: () => null }); expect((await history.importCursor(file, options(), unbound)).skippedUnbound).toBe(1); expect(files()).toHaveLength(0);
    const failed = network({ fetchImpl: async () => Response.json({}, { status: 401 }) });
    expect((await history.importCursor(file, options(), failed)).skippedIdentityUnavailable).toBe(1); expect(files()).toHaveLength(0);
    const wrong = network({ resolveBinding: () => ({ runtime: 'claude', endpoint: 'https://receiver.example/mcp', token: 'wrong-source' }) });
    expect((await history.importCursor(file, options(), wrong)).skippedUnbound).toBe(1); expect(files()).toHaveLength(0);
  });

  test('owned temporary exports outside home are read in place without copying the raw CSV', async () => {
    const folder = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-cursor-export-'))); external.push(folder);
    const file = csv('export.csv', 10, folder), deps = network();
    expect((await history.importCursor(file, options(), deps)).tokens).toBe(120);
    expect(index().imports.cursor.files[sha(file)]).toEqual({ file, readerHome: folder });
    const stored = files().map(file => readFileSync(file, 'utf8')).join('\n'); expect(stored).not.toContain(PRIVATE); expect(stored).not.toContain('Total Tokens');
    const link = path.join(home, 'link.csv'); symlinkSync(file, link);
    await expect(history.importCursor(link, options(), network())).rejects.toThrow('owned regular absolute CSV');
  });

  test('failed uploads retry the numeric backlog even after the registered export disappears', async () => {
    const file = csv(), failed = network();
    failed.fetchImpl = async (url: URL, init: any = {}) => { failed.requests.push({ url: String(url), ...init }); return init.method === 'POST' ? Response.json({}, { status: 503 }) : Response.json({ source: 'local-session-logs', workspaceId: 7 }); };
    expect((await history.importCursor(file, options(), failed)).status).toBe('pending'); rmSync(file);
    const retry = network(); expect((await history.backfill(options({ runtime: 'cursor' }), retry)).tokens).toBe(120);
    expect(posts(retry)[0].body).toBe(posts(failed)[0].body);
  });

  test('an unsupported replacement CSV remains unavailable while earlier measured counts stay intact', async () => {
    const file = csv(); await history.importCursor(file, options(), network());
    writeFileSync(file, 'Date,Context Tokens Used\n2026-11-25T00:00:00Z,900000\n');
    const deps = network(), result = await history.importCursor(file, options(), deps);
    expect(result.status).toBe('unavailable'); expect(result.tokens).toBe(120); expect(result.partial).toBe(1); expect(posts(deps)).toHaveLength(0);
  });

  test('Cursor native databases are never auto-discovered and Pi cannot enter an upload stream', async () => {
    const folder = path.join(home, '.cursor/chats/fixture'); mkdirSync(folder, { recursive: true }); writeFileSync(path.join(folder, 'store.db'), PRIVATE); writeFileSync(path.join(folder, 'tokens.jsonl'), PRIVATE);
    expect(history.discover('cursor', { home, roots: [home] })).toEqual({ files: [], deferred: false });
    const deps = network(); expect((await history.backfill(options({ runtime: 'cursor' }), deps)).sessions).toBe(0); expect(deps.requests).toHaveLength(0);
    expect(history.SUPPORTED).not.toContain('pi'); expect(history.SUPPORTED).toContain('cursor');
    await expect(history.backfill(options({ runtime: 'pi' }), deps)).rejects.toThrow('Unsupported token history runtime.');
  });

  test('closed import metadata strips unknown fields and rejects corrupt source pins before network access', async () => {
    const file = csv(); await history.importCursor(file, options(), network());
    const saved = index(); saved.imports.secret = PRIVATE; saved.imports.cursor.secret = PRIVATE; saved.imports.cursor.files[sha(file)].secret = PRIVATE;
    memory.internals.writePrivate(path.join(state, 'index.json'), saved);
    await history.backfill(options({ runtime: 'cursor' }), network()); expect(readFileSync(path.join(state, 'index.json'), 'utf8')).not.toContain(PRIVATE);
    const invalid = index(); invalid.imports.cursor.destination = 'not-a-pin'; memory.internals.writePrivate(path.join(state, 'index.json'), invalid);
    const deps = network(); await expect(history.backfill(options({ runtime: 'cursor' }), deps)).rejects.toThrow('Token history state is invalid or unavailable.'); expect(deps.requests).toHaveLength(0);
  });

  test('missing or reassigned account registration cannot manufacture a second stream from existing Cursor counts', async () => {
    const file = csv(); await history.importCursor(file, options(), network());
    const original = index();
    for (const change of [
      (value: any) => { delete value.imports; },
      (value: any) => { value.imports.cursor.accountScope = 'a-new-personal-account-source'; },
      (value: any) => { value.imports.cursor.workspaceId = 8; },
      (value: any) => { value.imports.cursor.bindingCwd = home; },
    ]) {
      const changed = structuredClone(original); change(changed); memory.internals.writePrivate(path.join(state, 'index.json'), changed);
      const deps = network(); await expect(history.importCursor(file, options(), deps)).rejects.toThrow('Token history state is invalid or unavailable.'); expect(deps.requests).toHaveLength(0);
    }
  });

  test('CLI exposes the explicit import command and reports only static-safe numeric results', async () => {
    const file = csv(), output: string[] = [], log = spyOn(console, 'log').mockImplementation(value => output.push(String(value)));
    try {
      expect(await history.runCli(['--help'], network())).toBe(0); expect(output.pop()).toContain('import-cursor <absolute.csv>');
      expect(await history.runCli(['import-cursor', file, '--dry-run', '--account-scope', 'opaque-personal-account-source'], network())).toBe(0);
      expect(JSON.parse(output[0])).toMatchObject({ status: 'dry-run', tokens: 120 }); expect(output[0]).not.toContain(PRIVATE); expect(output[0]).not.toContain(file);
      await expect(history.runCli(['import-cursor', 'relative.csv'], network())).rejects.toThrow('absolute CSV path');
      await expect(history.runCli(['import-cursor', file, '--secret', PRIVATE], network())).rejects.toThrow('Invalid Cursor import option.');
    } finally { log.mockRestore(); }
  });
});

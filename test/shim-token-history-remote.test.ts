import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
const { discoverSources, readSource } = require('../shim/token-history-remote.js');
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const now = Date.parse('2026-12-06T12:00:00Z');
const SECRET = 'PRIVATE_PROMPT_TOOL_OUTPUT_AND_PROVIDER_SECRET';
let home: string;
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-remote-history-'))); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });
const zeros = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const counts = (input: number, output = 0, cacheRead = 0, cacheWrite = 0) => ({ input, output, cacheRead, cacheWrite });
function source(harness: string, profile = '') {
  const file = path.join(home, harness === 'hermes' ? '.hermes' : '.openclaw', profile, harness === 'hermes' ? 'state.db' : 'openclaw.json');
  mkdirSync(path.dirname(file), { recursive: true });
  if (harness === 'openclaw') writeFileSync(file, '{}');
  return { harness, file, kind: harness === 'hermes' ? 'hermes-sqlite' : 'openclaw-gateway' };
}
function database(file: string, rows: any[], extra = '') {
  const script = `import sqlite3,json,sys\ndb=sqlite3.connect(sys.argv[1])\ndb.execute('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER,system_prompt TEXT,model_config TEXT)')\nfor r in json.loads(sys.stdin.read()): db.execute('INSERT OR REPLACE INTO sessions VALUES (?,?,?,?,?,?,?)',r)\n${extra}\ndb.commit();db.close()`;
  const result = spawnSync('python3', ['-I', '-c', script, file], { input: JSON.stringify(rows.map(row => [...row, SECRET, SECRET])), encoding: 'utf8' });
  expect(result.status).toBe(0);
}
function hermesRow(session: string, input: number, output = 0, read = 0, write = 0) { return [session, input, output, read, write]; }
// Fixture fields follow OpenClaw's published CostUsageSummary contract:
// https://github.com/openclaw/openclaw/blob/main/src/infra/session-cost-usage.types.ts
// range:'all'/mode:'utc': .../src/gateway/server-methods/usage-date-range.ts
function gateway(daily: any[], total = daily.reduce((v, row) => Object.fromEntries(Object.keys(zeros).map(k => [k, v[k] + row[k]])), { ...zeros }), extra = {}) {
  return { updatedAt: now - 1000, days: 30, daily, totals: total, cacheStatus: { status: 'fresh' }, ...extra };
}
const response = (value: any) => ({ status: 0, stdout: JSON.stringify(value) });

describe('Hermes and OpenClaw automatic numeric usage sources', () => {
  test('discovers default Hermes profiles and explicit state roots without following links', () => {
    const main = source('hermes'); database(main.file, []);
    const profile = source('hermes', 'profiles/coder'); database(profile.file, []);
    const claw = source('openclaw');
    symlinkSync(path.dirname(main.file), path.join(home, '.hermes/profiles/linked'));
    expect(discoverSources('hermes', { home, environment: {} }).sources).toEqual([main, profile]);
    expect(discoverSources('hermes', { home, environment: { HERMES_HOME: path.dirname(profile.file) } }).sources).toEqual([profile]);
    expect(discoverSources('openclaw', { home, environment: {} }).sources).toEqual([claw]);
    expect(discoverSources('hermes', { home, roots: ['/etc'] }).sources).toEqual([]);
    expect(discoverSources('hermes', { home, environment: {}, deadlineAt: 1 }).deferred).toBe(true);
  });

  test('reads real Hermes SQLite metadata only and keeps initial cumulative usage undated', async () => {
    const src = source('hermes'); database(src.file, [hermesRow('session-1', 10, 2, 30, 4), hermesRow('session-2', 5, 1, 7, 2)]);
    const before = readFileSync(src.file);
    const result = await readSource(src, null, { home, now });
    expect(result).toMatchObject({ complete: true, skipped: 0, partial: 0 });
    expect(result.snapshots).toHaveLength(2);
    expect(result.snapshots[0]).toMatchObject({ session: hash('hermes:session-1'), cwd: null, model: null, totals: counts(10, 2, 30, 4), days: [], hasUsage: true });
    expect(result.snapshots[1].totals).toEqual(counts(5, 1, 7, 2));
    expect(readFileSync(src.file)).toEqual(before);
    const serialized = JSON.stringify(result);
    for (const s of [SECRET, 'session-1', 'session-2', src.file, 'system_prompt', 'model_config']) expect(serialized).not.toContain(s);
  });

  test('reconciles actual per-model native counters with session totals instead of adding overlapping tables', async () => {
    const src = source('hermes');
    database(src.file, [hermesRow('shared-session', 100, 10, 30, 4)], `db.execute('CREATE TABLE session_model_usage(session_id TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cache_read_tokens INTEGER, cache_write_tokens INTEGER)')\ndb.execute("INSERT INTO session_model_usage VALUES ('shared-session','private-model-a',70,8,20,1)")\ndb.execute("INSERT INTO session_model_usage VALUES ('shared-session','private-model-b',45,1,9,5)")`);
    const result = await readSource(src, null, { home, now });
    expect(result.complete).toBe(true);
    expect(result.snapshots[0].totals).toEqual(counts(115, 10, 30, 6));
    expect(result.snapshots[0].days).toEqual([]);
    expect(JSON.stringify(result)).not.toContain('private-model');
    expect(JSON.stringify(result)).not.toContain('shared-session');
  });

  test('reads active Hermes WAL snapshots without checkpointing or changing application rows', async () => {
    const src = source('hermes');
    const script = `import sqlite3,sys\ndb=sqlite3.connect(sys.argv[1])\ndb.execute('PRAGMA journal_mode=WAL')\ndb.execute('CREATE TABLE sessions(id TEXT,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_write_tokens INTEGER)')\ndb.execute("INSERT INTO sessions VALUES ('wal-session',9,2,4,1)")\ndb.commit()\nprint('ready',flush=True)\nsys.stdin.read()\ndb.close()`;
    const writer = spawn('python3', ['-I', '-c', script, src.file], { stdio: ['pipe', 'pipe', 'pipe'] });
    try {
      await new Promise<void>((resolve, reject) => { writer.stdout.once('data', () => resolve()); writer.once('error', reject); writer.once('exit', code => { if (code) reject(new Error('WAL fixture exited')); }); });
      const walBefore = readFileSync(src.file + '-wal');
      const mainBefore = readFileSync(src.file);
      const result = await readSource(src, null, { home, now });
      expect(result).toMatchObject({ complete: true, skipped: 0 });
      expect(result.snapshots[0].totals).toEqual(counts(9, 2, 4, 1));
      expect(readFileSync(src.file)).toEqual(mainBefore);
      expect(readFileSync(src.file + '-wal')).toEqual(walBefore);
    } finally { writer.stdin.end(); await new Promise<void>(resolve => writer.once('exit', () => resolve())); }
  });

  test('tracks new Hermes usage automatically without inventing request dates from polling time', async () => {
    const src = source('hermes'); database(src.file, [hermesRow('s1', 100, 10)]);
    let result = await readSource(src, null, { home, now: now - 60000 });
    database(src.file, [hermesRow('s1', 115, 12)]);
    result = await readSource(src, result.state, { home, now });
    expect(result.snapshots[0].totals).toEqual(counts(115, 12));
    expect(result.snapshots[0].days).toEqual([]);
    expect(result.snapshots[0].state.records).toEqual({});
    const repeat = await readSource(src, result.state, { home, now: now + 1000 });
    expect(repeat.snapshots[0].totals).toEqual(result.snapshots[0].totals);
    expect(repeat.snapshots[0].days).toEqual(result.snapshots[0].days);
    database(src.file, [hermesRow('s1', 130, 15)]);
    const crossed = await readSource(src, result.state, { home, now: now + 86400000 });
    expect(crossed.snapshots[0].totals).toEqual(counts(130, 15));
    expect(crossed.snapshots[0].days).toEqual(result.snapshots[0].days);
  });

  test('retains deleted-session floors and refuses to silently count a decrease as new consumption', async () => {
    const src = source('hermes'); database(src.file, [hermesRow('s1', 100, 10)]);
    let result = await readSource(src, null, { home, now });
    database(src.file, [hermesRow('s1', 5, 1)]);
    result = await readSource(src, result.state, { home, now: now + 1000 });
    expect(result).toMatchObject({ complete: true, partial: 1, skipped: 1 });
    expect(result.snapshots[0].totals).toEqual(counts(100, 10));
    const empty = await readSource(src, result.state, { home, now: now + 2000 }, { spawnSync: () => response({ version: 1, rows: [] }) });
    expect(empty.state.sessions[hash('hermes:s1')].totals).toEqual(counts(100, 10));
    expect(empty.snapshots).toEqual([]);
    database(src.file, [hermesRow('s1', 110, 11)]);
    const reappeared = await readSource(src, empty.state, { home, now: now + 86400000 });
    expect(reappeared.snapshots[0].totals).toEqual(counts(110, 11));
    expect(reappeared.snapshots[0].days).toEqual([]);
  });

  test('deduplicates the same Hermes native session across profile copies by cumulative identity', async () => {
    const first = source('hermes'), copy = source('hermes', 'profiles/copied');
    database(first.file, [hermesRow('native-shared-session', 100, 10)]);
    database(copy.file, [hermesRow('native-shared-session', 115, 12)]);
    const a = await readSource(first, null, { home, now });
    const b = await readSource(copy, null, { home, now });
    const { mergeSnapshot } = require('../shim/token-history.js');
    const stream = { floor: { ...zeros }, partial: false, model: null, records: {}, fallbackDays: {} };
    expect(a.snapshots[0].session).toBe(b.snapshots[0].session);
    mergeSnapshot(stream, a.snapshots[0]); mergeSnapshot(stream, b.snapshots[0]);
    expect(stream.totals).toEqual(counts(115, 12));
    expect(stream.days).toEqual([]);
  });

  test('refuses malformed SQLite counters, symlinks, sidecars and non-table schema without running arbitrary SQL', async () => {
    const src = source('hermes'); database(src.file, [hermesRow('s1', -1, 1)]);
    expect(await readSource(src, null, { home, now })).toMatchObject({ complete: false, snapshots: [], skipped: 1 });
    database(src.file, [hermesRow('s1', 1, 1)]);
    const sidecarTarget = path.join(home, 'outside'); writeFileSync(sidecarTarget, 'private'); symlinkSync(sidecarTarget, src.file + '-wal');
    let ran = false;
    expect(await readSource(src, null, { home, now }, { spawnSync: () => { ran = true; return response({ version: 1, rows: [] }); } })).toMatchObject({ complete: false });
    expect(ran).toBe(false);
    rmSync(src.file + '-wal');
    const linked = path.join(path.dirname(src.file), 'linked.db'); symlinkSync(src.file, linked);
    expect(await readSource({ ...src, file: linked }, null, { home, now })).toMatchObject({ complete: false });
    rmSync(src.file);
    const result = spawnSync('python3', ['-I', '-c', "import sqlite3,sys; db=sqlite3.connect(sys.argv[1]); db.execute('CREATE VIEW sessions AS SELECT 1'); db.close()", src.file]); expect(result.status).toBe(0);
    expect(await readSource(src, null, { home, now })).toMatchObject({ complete: false });
  });

  test('uses fixed read-only OpenClaw native RPC and original persisted UTC-day buckets', async () => {
    const src = source('openclaw'); let argv: any, opts: any;
    const value = gateway([{ date: '2026-12-05', ...counts(100, 20, 30, 4) }, { date: '2026-12-06', ...counts(10, 2, 3, 1) }], counts(120, 25, 33, 5), { secret: SECRET });
    const result = await readSource(src, null, { home, now, environment: { PATH: '/bin' } }, { spawnSync: (bin: any, args: any, options: any) => { expect(bin).toBe('openclaw'); argv = args; opts = options; return response(value); } });
    expect(argv).toEqual(['gateway', 'call', 'usage.cost', '--params', '{"range":"all","mode":"utc","agentScope":"all"}', '--json', '--timeout', '5000']);
    expect(opts).toMatchObject({ timeout: 5500, maxBuffer: 8388608, env: { OPENCLAW_STATE_DIR: path.dirname(src.file), OPENCLAW_CONFIG_PATH: src.file, NO_COLOR: '1' } });
    expect(result).toMatchObject({ complete: true, partial: 0 });
    expect(result.snapshots[0].totals).toEqual(counts(120, 25, 33, 5));
    expect(result.snapshots[0].days).toEqual(value.daily);
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(JSON.stringify(result)).not.toContain(src.file);
  });

  test('accepts a summary generated during the native call against the response clock, while fixed future timestamps remain invalid', async () => {
    const src = source('openclaw'); let clock = now;
    const result = await readSource(src, null, { home, now: () => clock }, { spawnSync: () => {
      clock += 2000;
      return response(gateway([{ date: '2026-12-06', ...counts(9, 2) }], undefined, { updatedAt: clock - 1 }));
    } });
    expect(result.complete).toBe(true); expect(result.state.observedAt).toBe(clock);
    expect(result.snapshots[0].totals).toEqual(counts(9, 2));
    const invalid = await readSource(src, null, { home, now }, { spawnSync: () => response(gateway([], zeros, { updatedAt: now + 1 })) });
    expect(invalid.complete).toBe(false);
  });

  test('retains OpenClaw day high-water across repeated, sliding, and partial reports with distinct install identities', async () => {
    const src = source('openclaw');
    const read = (prior: any, value: any) => readSource(src, prior, { home, now }, { spawnSync: () => response(value) });
    const first = await read(null, gateway([{ date: '2026-12-05', ...counts(100) }, { date: '2026-12-06', ...counts(10) }]));
    const repeat = await read(first.state, gateway([{ date: '2026-12-05', ...counts(100) }, { date: '2026-12-06', ...counts(10) }]));
    expect(repeat.snapshots[0].session).toBe(first.snapshots[0].session);
    expect(repeat.snapshots[0].totals).toEqual(counts(110));
    const sliding = await read(repeat.state, gateway([{ date: '2026-12-06', ...counts(15) }], counts(15), { cacheStatus: { status: 'partial' } }));
    expect(sliding.snapshots[0].days).toEqual([{ date: '2026-12-05', ...counts(100) }, { date: '2026-12-06', ...counts(15) }]);
    expect(sliding.snapshots[0].totals).toEqual(counts(115));
    expect(sliding.partial).toBe(1);
    const secondInstall = await read(null, gateway([{ date: '2026-12-06', ...counts(10) }]));
    expect(secondInstall.snapshots[0].session).not.toBe(first.snapshots[0].session);
  });

  test('rejects ambiguous OpenClaw payloads and bounded process failures without advancing source state', async () => {
    const src = source('openclaw');
    for (const value of [gateway([{ date: '2026-02-31', ...counts(10) }]), gateway([{ date: '2027-01-01', ...counts(10) }]), gateway([{ date: '2026-12-06', ...counts(-1) }]), gateway([{ date: '2026-12-06', ...counts(10) }], counts(1)), gateway([], zeros, { updatedAt: now + 1000 }), { totals: { totalTokens: 1234 }, daily: [] }]) {
      const result = await readSource(src, null, { home, now }, { spawnSync: () => response(value) });
      expect(result).toMatchObject({ complete: false, snapshots: [], skipped: 1, partial: 1 });
      expect(result.state.observedAt).toBe(0);
    }
    for (const value of [{ status: 1, stdout: SECRET }, { status: null, error: new Error(SECRET), stdout: '' }, { status: 0, stdout: 'x'.repeat(2048) }]) {
      const result = await readSource(src, null, { home, now, maxBytes: 1024 }, { spawnSync: () => value });
      expect(result.complete).toBe(false); expect(JSON.stringify(result)).not.toContain(SECRET);
    }
  });
});

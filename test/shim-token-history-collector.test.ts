import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, chmodSync, closeSync, existsSync, ftruncateSync, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const history = require('../shim/token-history.js');
const memory = require('../shim/memory.js');
const PRIVATE = 'PRIVATE_PROMPT_RESPONSE_ARGUMENT_never_persist';
const NATIVE = 'original-native-session';
const NOW = Date.parse('2026-12-06T12:00:00Z');
const counts = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 };
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
let home: string, project: string, state: string, prior: Record<string, string | undefined>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-collector-'))); project = path.join(home, 'project'); mkdirSync(project);
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = path.join(home, 'config'); process.env.XDG_STATE_HOME = path.join(home, 'state');
  state = path.join(memory.stateRoot(), 'token-history-v1');
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(home, { recursive: true, force: true }); });
function message(id: string, session = NATIVE, extra: any = {}) {
  return JSON.stringify({ type: 'assistant', sessionId: session, cwd: project, timestamp: '2026-11-03T23:30:00-05:00', message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: PRIVATE }], usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } }, ...extra }) + '\n';
}
function log(name: string, contents: string) { const folder = path.join(home, '.claude/projects/fixture'); mkdirSync(folder, { recursive: true }); const target = path.join(folder, name + '.jsonl'); writeFileSync(target, contents); return target; }
function options(extra: any = {}) { return { home, stateRoot: state, runtime: 'claude', ...extra }; }
function network(extra: any = {}) {
  const requests: any[] = [];
  const binding = { endpoint: 'https://receiver.example/mcp', token: 'private-bearer-fixture', reportAvailable: true };
  return { requests, binding, now: () => NOW, resolveBinding: () => binding,
    fetchImpl: async (url: URL, init: any = {}) => {
      requests.push({ url: String(url), ...init });
      return init.method === 'POST' ? Response.json({ ok: true }) : Response.json({ source: 'local-session-logs', workspaceId: 7 });
    }, ...extra };
}
const posts = (deps: any) => deps.requests.filter((request: any) => request.method === 'POST');
function files(folder = state): string[] { return existsSync(folder) ? readdirSync(folder, { withFileTypes: true }).flatMap(item => item.isDirectory() ? files(path.join(folder, item.name)) : [path.join(folder, item.name)]) : []; }
function stored() { return files().map(file => readFileSync(file, 'utf8')).join('\n'); }
function cursor(file: string) { return path.join(state, 'files', sha(`claude-code\n${file}`) + '.json'); }

describe('standalone token-history collector', () => {
  test('joins copied native messages exactly once and sends only counts, UTC dates and the legacy session hash', async () => {
    log('main', message('message-one') + message('message-two')); log('copy', message('message-one') + message('message-two') + message('message-three'));
    const deps = network(), result = await history.backfill(options(), deps);
    expect(result.status).toBe('completed'); expect(result.tokens).toBe(57); expect(result.sessions).toBe(1); expect(result.counts).toEqual({ input: 30, output: 6, cacheRead: 9, cacheWrite: 12 });
    expect(deps.requests).toHaveLength(2); expect(deps.requests[0].method).toBeUndefined(); expect(deps.requests[0].redirect).toBe('error');
    for (const request of deps.requests) { expect(request.url).toBe('https://receiver.example/api/usage/history'); expect(request.headers.Authorization).toBe('Bearer private-bearer-fixture'); }
    const body = JSON.parse(posts(deps)[0].body);
    expect(body).toEqual({ harness: 'claude-code', session: sha(`claude-code:${NATIVE}`), totals: result.counts, days: [{ date: '2026-11-04', ...result.counts }] });
    for (const text of [PRIVATE, project, NATIVE, 'message-three', 'private-bearer-fixture']) expect(posts(deps)[0].body).not.toContain(text);
    for (const text of [PRIVATE, NATIVE, 'message-three', 'private-bearer-fixture']) expect(stored()).not.toContain(text);
    expect(files().every(file => (statSync(file).mode & 0o777) === 0o600)).toBe(true);
    const retry = network(), replay = await history.backfill(options(), retry);
    expect(replay.counts).toEqual(result.counts); expect(replay.bytes).toBe(0); expect(posts(retry)).toEqual([]);
  });

  test('dry-run reads native usage without writes, identity lookups or uploads', async () => {
    log('main', message('one')); const deps = network({ workspaceIdentity: async () => { throw Error('must not verify'); } });
    const result = await history.backfill(options({ dryRun: true }), deps);
    expect(result.status).toBe('dry-run'); expect(result.tokens).toBe(19); expect(result.batchesSent).toBe(0); expect(deps.requests).toEqual([]); expect(existsSync(state)).toBe(false);
  });

  test('main and child transcripts share the legacy parent identity and union copied provider messages', async () => {
    log('main-parent', message('main-one') + message('copied-message'));
    const folder = path.join(home, '.claude/projects/fixture', NATIVE, 'subagents'); mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'agent-first.jsonl'), message('copied-message', NATIVE, { agentId: 'first' }) + message('child-one', NATIVE, { agentId: 'first' }));
    writeFileSync(path.join(folder, 'agent-second.jsonl'), message('child-one', NATIVE, { agentId: 'second' }) + message('child-two', NATIVE, { agentId: 'second' }));
    const deps = network(), result = await history.backfill(options(), deps);
    expect(result.sessions).toBe(1); expect(result.tokens).toBe(76); expect(result.counts).toEqual({ input: 40, output: 8, cacheRead: 12, cacheWrite: 16 });
    expect(posts(deps)).toHaveLength(1); expect(JSON.parse(posts(deps)[0].body).session).toBe(sha(`claude-code:${NATIVE}`));
    const replay = network(); expect((await history.backfill(options(), replay)).tokens).toBe(76); expect(posts(replay)).toHaveLength(0);
    expect(Object.keys(JSON.parse(readFileSync(path.join(state, 'index.json'), 'utf8')).streams)).toHaveLength(1);
  });

  test('backfill and Cursor import acquire the lock before reading another process\'s durable index', async () => {
    log('lock-race', message('one'));
    const csv = path.join(home, 'usage.csv');
    writeFileSync(csv, 'Date,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output,Total Tokens\n2026-11-04T00:00:00Z,4,10,3,2,19\n');
    for (const action of ['backfill', 'cursor']) {
      rmSync(state, { recursive: true, force: true });
      const normalWrite = require('node:fs').writeFileSync.bind(require('node:fs'));
      let interleaved = false;
      const write = spyOn(require('node:fs'), 'writeFileSync').mockImplementation((target: any, ...args: any[]) => {
        if (String(target) === path.join(state, 'collector.lock') && !interleaved) {
          interleaved = true;
          // Process B commits after A has reached its lock attempt. Reading
          // the aggregate before that attempt let A overwrite B's new index
          // with stale emptiness while B's EOF cursor hid its orphaned counts.
          const script = `const h=require(${JSON.stringify(path.resolve(import.meta.dir, '../shim/token-history.js'))});h.backfill(${JSON.stringify(options())},{workspaceIdentity:async()=>7,resolveBinding:()=>({endpoint:'https://receiver.example/mcp',token:'private-bearer-fixture'}),fetchImpl:async()=>Response.json({ok:true})}).then(r=>{if(r.tokens!==19)process.exit(2);process.exit(0);}).catch(()=>process.exit(1));`;
          const child = spawnSync('node', ['-e', script], { encoding: 'utf8', timeout: 5000 });
          expect(child.status).toBe(0);
        }
        return normalWrite(target, ...args);
      });
      try {
        const deps = network();
        const result = action === 'backfill' ? await history.backfill(options(), deps) : await history.importCursor(csv, options({ accountScope: 'synthetic-cursor-account' }), deps);
        expect(interleaved).toBe(true); expect(result.status).toBe('completed'); expect(result.tokens).toBe(19);
        const saved = JSON.parse(readFileSync(path.join(state, 'index.json'), 'utf8'));
        expect(Object.keys(saved.streams)).toHaveLength(action === 'backfill' ? 1 : 2);
        expect(history.createCollector(options(), deps).snapshot().tokens).toBe(19);
        if (action === 'cursor') expect(posts(deps).every((request: any) => JSON.parse(request.body).harness === 'cursor')).toBe(true);
        expect((await history.backfill(options(), network())).tokens).toBe(19);
      } finally { write.mockRestore(); }
    }
  });

  test('an explicit runtime limits uploads and summaries while retaining another runtime\'s pending backlog', async () => {
    log('pending-claude', message('one'));
    const failed = network({ workspaceIdentity: async () => 7, fetchImpl: async () => Response.json({}, { status: 503 }) });
    expect((await history.backfill(options(), failed)).batchesFailed).toBe(1);
    const folder = path.join(home, '.gemini/tmp/fixture/chats'); mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'session-native.json'), JSON.stringify({ sessionId: 'gemini-session', messages: [{ id: 'gemini-message', type: 'gemini', timestamp: '2026-11-04T00:00:00Z', tokens: { input: 7, output: 1, cached: 0, thoughts: 0, tool: 0, total: 8 } }] }));
    const scoped = network(), result = await history.backfill(options({ runtime: 'gemini' }), scoped);
    expect(posts(scoped).map((request: any) => JSON.parse(request.body).harness)).toEqual(['gemini-cli']);
    expect(result.harnesses).toEqual({ 'gemini-cli': 8 }); expect(result.tokens).toBe(8); expect(result.sessions).toBe(1);
    expect(Object.keys(JSON.parse(readFileSync(path.join(state, 'index.json'), 'utf8')).streams)).toHaveLength(2);
    const dry = network(); expect((await history.backfill(options({ runtime: 'gemini', dryRun: true }), dry)).harnesses).toEqual({ 'gemini-cli': 8 }); expect(dry.requests).toEqual([]);
    const all = network(), combined = await history.backfill(options({ runtime: 'all' }), all);
    expect(posts(all).map((request: any) => JSON.parse(request.body).harness)).toEqual(['claude-code']); expect(combined.tokens).toBe(27);
  });

  test('unbound or failed identity checks do not consume a log cursor', async () => {
    const file = log('unbound', message('one'));
    const unbound = await history.backfill(options(), network({ resolveBinding: () => null }));
    expect(unbound.skippedUnbound).toBe(1); expect(existsSync(cursor(file))).toBe(false);
    const failed = network({ fetchImpl: async () => Response.json({ error: 'unauthorized' }, { status: 401 }) });
    expect((await history.backfill(options(), failed)).skippedIdentityUnavailable).toBe(1); expect(existsSync(cursor(file))).toBe(false);
    const valid = network(); expect((await history.backfill(options(), valid)).tokens).toBe(19); expect(posts(valid)).toHaveLength(1);
  });

  test('an unexpected or oversized identity response cannot authorize an upload or cursor', async () => {
    const file = log('identity', message('one'));
    for (const body of [{ workspaceId: 7, source: 'other' }, { workspaceId: 7, source: 'local-session-logs', secret: PRIVATE }, { workspaceId: '7', source: 'local-session-logs' }, { workspaceId: 7, source: 'local-session-logs', padding: PRIVATE.repeat(200) }]) {
      const deps = network({ fetchImpl: async () => Response.json(body) });
      const result = await history.backfill(options(), deps); expect(result.skippedIdentityUnavailable).toBe(1); expect(existsSync(cursor(file))).toBe(false); expect(result.tokens).toBe(0);
    }
  });

  test('changed receiver or workspace identity freezes the route and leaves new bytes unconsumed', async () => {
    const file = log('route', message('one')); await history.backfill(options(), network());
    const before = readFileSync(cursor(file), 'utf8'); appendFileSync(file, message('two'));
    const changed = network({ resolveBinding: () => ({ endpoint: 'https://another.example/mcp', token: 'other-token' }) });
    expect((await history.backfill(options(), changed)).skippedRouteChanged).toBeGreaterThan(0); expect(posts(changed)).toHaveLength(0); expect(readFileSync(cursor(file), 'utf8')).toBe(before);
    const workspace = network({ workspaceIdentity: async () => 8 });
    expect((await history.backfill(options(), workspace)).skippedRouteChanged).toBeGreaterThan(0); expect(posts(workspace)).toHaveLength(0); expect(readFileSync(cursor(file), 'utf8')).toBe(before);
    const restored = network(); expect((await history.backfill(options(), restored)).tokens).toBe(38); expect(JSON.parse(posts(restored)[0].body).totals.input).toBe(20);
  });

  test('failed POSTs retain a durable numeric backlog and retry once after the source is gone', async () => {
    const file = log('retry', message('one'));
    const failed = network(); failed.fetchImpl = async (url: URL, init: any = {}) => { failed.requests.push({ url: String(url), ...init }); return init.method === 'POST' ? Response.json({}, { status: 503 }) : Response.json({ source: 'local-session-logs', workspaceId: 7 }); };
    const pending = await history.backfill(options(), failed); expect(pending.status).toBe('pending'); expect(pending.batchesFailed).toBe(1); expect(existsSync(cursor(file))).toBe(true);
    rmSync(file); const retry = network(), result = await history.backfill(options(), retry);
    expect(result.status).toBe('completed'); expect(result.tokens).toBe(19); expect(posts(retry)[0].body).toBe(posts(failed)[0].body);
    const done = network(); expect((await history.backfill(options(), done)).batchesSent).toBe(0); expect(posts(done)).toHaveLength(0);
  });

  test('partial records and bounded scans resume without skipping usage or duplicate copied messages', async () => {
    const file = log('partial', message('one') + message('two').slice(0, 80));
    const first = await history.backfill(options(), network()); expect(first.tokens).toBe(19); expect(first.status).toBe('pending');
    appendFileSync(file, message('two').slice(80));
    expect((await history.backfill(options(), network())).tokens).toBe(38);
    const many = log('bounded', Array.from({ length: 8 }, (_, i) => message(`bounded-${i}`, 'bounded-session')).join(''));
    let last: any;
    for (let run = 0; run < 12; run++) { last = await history.backfill(options({ maxBytes: Buffer.byteLength(message('bounded-0', 'bounded-session')) + 16 }), network()); if (last.status === 'completed') break; }
    expect(last.status).toBe('completed'); expect(last.counts.input).toBe(100); expect(JSON.parse(readFileSync(cursor(many), 'utf8')).state.complete).toBe(true);
  });

  test('bounded passes rotate scan and flush work so an early slow stream cannot starve later sessions', async () => {
    for (const letter of ['a', 'b', 'c']) log(letter, message(`message-${letter}`, `session-${letter}`));
    let clock = NOW; const time = spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      for (let run = 0; run < 3; run++) {
        clock = NOW; const deps = network({ deadlineAt: NOW + 1000, scanDeadlineAt: NOW + 1, onProgress: (value: any) => { if (value.phase === 'scan') clock = NOW + 2; } });
        await history.backfill(options(), deps);
      }
      expect(history.createCollector(options(), network()).snapshot().sessions).toBe(3);
      for (const file of files(path.join(state, 'streams'))) { const value = JSON.parse(readFileSync(file, 'utf8')); value.sent = {}; memory.internals.writePrivate(file, value); }
      const attempted: string[] = [];
      for (let run = 0; run < 3; run++) {
        clock = NOW; const deps = network({ workspaceIdentity: async () => 7, fetchImpl: async (_url: URL, init: any) => { attempted.push(JSON.parse(init.body).session); clock = NOW + 20; return Response.json({}, { status: 503 }); } });
        await history.createCollector(options(), deps).flush(NOW + 10);
      }
      expect(new Set(attempted).size).toBe(3);
    } finally { time.mockRestore(); }
  });

  test('status reads do not mutate the number of partial sessions', async () => {
    log('partial', 'not-json\n' + message('one')); await history.backfill(options(), network());
    const collector = history.createCollector(options(), network());
    expect(collector.snapshot().partial).toBe(1); expect(collector.snapshot().partial).toBe(1); expect(collector.summary.partial).toBe(0);
  });

  test('restored stream and index state project closed numeric metadata before any network or write', async () => {
    const file = log('private-state', message('one')); await history.backfill(options(), network());
    const streamFile = files(path.join(state, 'streams'))[0], stream = JSON.parse(readFileSync(streamFile, 'utf8'));
    stream.secret = PRIVATE; stream.totals.secret = PRIVATE; stream.floor.secret = PRIVATE; stream.days[0].secret = PRIVATE; stream.model = PRIVATE;
    for (const item of Object.values(stream.records) as any[]) { item.secret = PRIVATE; item.counts.secret = PRIVATE; }
    stream.sent = {}; memory.internals.writePrivate(streamFile, stream);
    const indexFile = path.join(state, 'index.json'), index = JSON.parse(readFileSync(indexFile, 'utf8')); index.secret = PRIVATE; index.resume.secret = PRIVATE;
    for (const value of Object.values(index.streams) as any[]) value.secret = PRIVATE;
    memory.internals.writePrivate(indexFile, index);
    const deps = network(), collector = history.createCollector(options(), deps); await collector.flush(Date.now() + 1000); collector.saveIndex();
    expect(posts(deps)).toHaveLength(1); expect(posts(deps)[0].body).not.toContain(PRIVATE); expect(stored()).not.toContain(PRIVATE);
    const projected = JSON.parse(readFileSync(streamFile, 'utf8')); expect(Object.keys(projected).sort()).toEqual(['version','harness','session','model','floor','records','fallbackDays','totals','days','partial','sent','destination','workspaceId','ackTotals'].sort());
    expect(Object.keys(projected.days[0]).sort()).toEqual(['date','input','output','cacheRead','cacheWrite'].sort());
    appendFileSync(file, message('two')); expect((await history.backfill(options(), network())).tokens).toBe(38);
  });

  test('oversized, linked, nonprivate or inconsistent state fails closed without rescan/upload', async () => {
    log('guarded', message('one')); await history.backfill(options(), network());
    const streamFile = files(path.join(state, 'streams'))[0], original = readFileSync(streamFile);
    const check = async () => { const deps = network(); await expect(history.backfill(options(), deps)).rejects.toThrow('Token history state is invalid or unavailable.'); expect(posts(deps)).toHaveLength(0); };
    const descriptor = openSync(streamFile, 'w'); ftruncateSync(descriptor, 64 * 1024 * 1024 + 1); closeSync(descriptor); await check();
    writeFileSync(streamFile, original); chmodSync(streamFile, 0o644); await check(); chmodSync(streamFile, 0o600);
    const duplicate = streamFile + '.link'; linkSync(streamFile, duplicate); await check(); rmSync(duplicate);
    const value = JSON.parse(original.toString()); value.records['raw-native-id'] = { counts, day: '2026-11-04' }; memory.internals.writePrivate(streamFile, value); await check();
    writeFileSync(streamFile, original); const renamed = streamFile + '.original'; writeFileSync(renamed, original, { mode: 0o600 }); rmSync(streamFile); symlinkSync(renamed, streamFile); await check();
  });

  test('large exact ledgers survive the bridge old two-MiB limit while record and byte bounds stay explicit', async () => {
    log('large', Array.from({ length: 11000 }, (_, index) => message(`message-${index}`)).join(''));
    const first = await history.backfill(options(), network()); expect(first.tokens).toBe(209000);
    expect(files(path.join(state, 'streams')).some(file => statSync(file).size > 2 * 1024 * 1024)).toBe(true);
    const retry = network(); expect((await history.backfill(options(), retry)).tokens).toBe(first.tokens); expect(posts(retry)).toHaveLength(0);
    const stream = JSON.parse(readFileSync(files(path.join(state, 'streams'))[0], 'utf8'));
    const records = Object.fromEntries(Array.from({ length: 100001 }, (_, index) => [index.toString(16).padStart(64, '0'), { counts, day: '2026-11-04' }]));
    expect(() => history.mergeSnapshot(stream, { totals: counts, state: { records } })).toThrow('Token history state is invalid or unavailable.');
  });

  test('a missing durable stream or inconsistent workspace pin is never treated as a fresh zero', async () => {
    log('identity-state', message('one')); await history.backfill(options(), network());
    const streamFile = files(path.join(state, 'streams'))[0], original = readFileSync(streamFile);
    rmSync(streamFile); const missing = network(); await expect(history.backfill(options(), missing)).rejects.toThrow('Token history state is invalid or unavailable.'); expect(posts(missing)).toHaveLength(0);
    writeFileSync(streamFile, original, { mode: 0o600 });
    const stream = JSON.parse(original.toString()); stream.workspaceId = 8; memory.internals.writePrivate(streamFile, stream);
    const mismatch = network(); await expect(history.backfill(options(), mismatch)).rejects.toThrow('Token history state is invalid or unavailable.'); expect(posts(mismatch)).toHaveLength(0);
  });

  test('an active or foreign lock never uploads and is never removed by a contending collector', async () => {
    log('locked', message('one')); memory.internals.privateDirectory(state);
    const lock = path.join(state, 'collector.lock'), text = JSON.stringify({ pid: process.pid }); writeFileSync(lock, text, { mode: 0o600 });
    const deps = network(); expect((await history.backfill(options(), deps)).status).toBe('busy'); expect(deps.requests).toHaveLength(0); expect(readFileSync(lock, 'utf8')).toBe(text);
    rmSync(lock); const target = path.join(home, 'foreign-lock'); writeFileSync(target, text); symlinkSync(target, lock);
    expect((await history.backfill(options(), deps)).status).toBe('busy'); expect(readFileSync(target, 'utf8')).toBe(text);
  });

  test('explicit bindings require one exact runtime and the nearest project, without an other-agent fallback', () => {
    const binding = (runtime: string, project: string, token = 'token') => ({ runtime, project, token, host: 'https://receiver.example' });
    const exact = { config: { version: 1, bindings: [binding('codex', '*'), binding('claude', '*'), binding('claude', project, 'nearest')] } };
    expect(history.explicitBinding(project, 'claude-code', exact)?.token).toBe('nearest');
    expect(history.explicitBinding(project, 'antigravity', exact)).toBeNull();
    expect(history.explicitBinding(project, 'claude-code', { config: { bindings: [binding('claude', '*'), binding('claude-code', '*')] } })).toBeNull();
    expect(history.explicitBinding(null, 'codex', exact)?.token).toBe('token');
  });
});

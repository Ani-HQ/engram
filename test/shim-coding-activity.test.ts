import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const coding = require('../shim/coding-activity.js');
const memory = require('../shim/memory.js');
const fs = require('node:fs');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const SECRET = 'PRIVATE_TRANSCRIPT_CONTENT_never_report';
let root: string, projectA: string, projectB: string, prior: Record<string, string | undefined>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-coding-test-')));
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = root; process.env.XDG_CONFIG_HOME = path.join(root, 'config'); process.env.XDG_STATE_HOME = path.join(root, 'state');
  projectA = path.join(root, 'repo-a'); projectB = path.join(root, 'repo-b'); mkdirSync(projectA); mkdirSync(projectB);
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); });

const json = (value: any) => JSON.stringify(value) + '\n';
const claude = (id: string, name = 'Bash', extra: any = {}) => json({ type: 'assistant', sessionId: 'original-session', cwd: projectA, timestamp: '2026-11-03T23:30:00-05:00', message: { content: [{ type: 'tool_use', id, name, input: { command: SECRET, file_path: SECRET } }, { type: 'text', text: SECRET }], ...extra.message }, ...extra });
const meta = (id = 'codex-origin', cwd = projectA) => json({ type: 'session_meta', payload: { id, cwd, base_instructions: SECRET } });
const direct = (id: string, name: string, day = '2026-11-04') => json({ type: 'response_item', timestamp: `${day}T12:00:00Z`, payload: { type: 'function_call', call_id: id, name, arguments: SECRET } });
const native = (id: string, type = 'CommandExecution', types = ['unknown'], day = '2026-11-04', status = 'completed') => json({ type: 'event_msg', timestamp: `${day}T12:00:00Z`, payload: { type: 'item_completed', item: { id, type, status, command: SECRET, cwd: SECRET, aggregated_output: SECRET, changes: [{ path: SECRET }], parsed_cmd: types.map(type => ({ type, cmd: SECRET, path: SECRET })) } } });
function log(harness: string, name: string, contents: string) { const dir = path.join(root, harness === 'codex' ? '.codex/sessions' : '.claude/projects', 'fixture'); mkdirSync(dir, { recursive: true }); const file = path.join(dir, name + '.jsonl'); writeFileSync(file, contents); return file; }
function binding(cwd: string) { return { scope: sha(cwd), endpoint: cwd === projectA ? 'https://a.example/mcp' : 'https://b.example/mcp', token: cwd === projectA ? 'token-a' : 'token-b', reportAvailable: true }; }
function deps(status = 200) { const calls: any[] = []; return { calls, resolveBinding: (cwd: string) => { if (![projectA, projectB].includes(cwd)) throw new Error('unbound'); return binding(cwd); }, workspaceIdentity: async (value: any) => value.endpoint === 'https://a.example/mcp' ? 1 : 2, fetchImpl: async (url: string, init: any) => { calls.push({ url, body: JSON.parse(init.body) }); return Response.json({ ok: status === 200 }, { status }); } }; }
function stateText(folder = path.join(root, 'state')): string { if (!existsSync(folder)) return ''; return readdirSync(folder, { withFileTypes: true }).map(item => item.isDirectory() ? stateText(path.join(folder, item.name)) : readFileSync(path.join(folder, item.name), 'utf8')).join('\n'); }

describe('local coding-operation metadata', () => {
  test('counts exact Claude tool IDs once across repeated blocks, copies, and subagents', async () => {
    const calls = Array.from({ length: 80 }, (_, index) => claude(`call-${index}`)).join('');
    log('claude', 'root', calls + claude('call-0') + claude('child-call', 'Edit', { agentId: 'child-1' }));
    log('claude', 'copy', calls + claude('child-call', 'Edit', { agentId: 'child-1' }) + claude('child-call-2', 'Read', { agentId: 'child-2' }));
    const request = deps(); const result = await coding.backfill({}, request);
    expect(result.counts).toEqual({ edits: 1, commands: 80, reads: 1, searches: 0 });
    expect(result.streams).toBe(3); expect(result.duplicateCalls).toBe(82);
    expect(request.calls.map(call => call.body.days[0].date)).toEqual(['2026-11-04', '2026-11-04', '2026-11-04']);
    const second = deps(); const replay = await coding.backfill({}, second);
    expect(replay.counts).toEqual(result.counts); expect(replay.newCalls).toBe(0); expect(second.calls).toEqual([]);
    const stored = stateText(); expect(stored).not.toContain(SECRET); expect(stored).not.toContain('original-session'); expect(stored).not.toContain('child-1'); expect(stored).not.toContain('call-79');
    const sent = JSON.stringify(request.calls); for (const privateText of [SECRET, projectA, 'Bash', 'Edit', 'child-1', 'original-session']) expect(sent).not.toContain(privateText);
    for (const call of request.calls) { expect(Object.keys(call.body).sort()).toEqual(['days', 'format', 'harness', 'session']); expect(call.body.session).toMatch(/^[a-f0-9]{64}$/); }
  });

  test('uses original Codex session metadata across fork history and routes each original cwd', async () => {
    const history = meta() + direct('old', 'exec_command');
    log('codex', 'original', history);
    log('codex', 'fork', history + meta('codex-child', projectB) + native('child-native', 'FileChange'));
    const request = deps(); const result = await coding.backfill({}, request);
    expect(result.counts).toEqual({ edits: 1, commands: 1, reads: 0, searches: 0 }); expect(result.duplicateCalls).toBe(1);
    expect(new Set(request.calls.map(call => call.url))).toEqual(new Set(['https://a.example/api/coding-activity', 'https://b.example/api/coding-activity']));
    expect(new Set(request.calls.map(call => call.body.session)).size).toBe(2);
  });

  test('prefers native records per UTC day without deleting legacy-only earlier history', async () => {
    log('codex', 'mixed', meta() + direct('legacy-yesterday', 'exec_command', '2026-11-03') + direct('same-day', 'exec_command') + native('actual-command') + native('actual-command') + native('edit', 'FileChange') + direct('orchestrator', 'exec') + direct('poll', 'write_stdin') + direct('js', 'js'));
    const result = await coding.backfill({ dryRun: true }, deps());
    expect(result.counts).toEqual({ edits: 1, commands: 2, reads: 0, searches: 0 }); expect(result.duplicateCalls).toBe(1);
  });

  test('classifies a native command once from safe parsed-command type enums', async () => {
    log('codex', 'native', meta() + native('r', 'CommandExecution', ['read', 'list_files']) + native('s', 'CommandExecution', ['search']) + native('mixed', 'CommandExecution', ['read', 'search']) + native('failed', 'CommandExecution', ['unknown'], '2026-11-04', 'failed') + native('pending', 'CommandExecution', ['unknown'], '2026-11-04', 'in_progress'));
    const result = await coding.backfill({ dryRun: true }, deps());
    expect(result.counts).toEqual({ edits: 0, commands: 2, reads: 1, searches: 1 });
    expect(coding.toolCategory('exec')).toBeNull(); expect(coding.toolCategory('mcp__private__Write')).toBeNull();
  });

  test('dry-run discovers history but creates no state or request', async () => {
    log('claude', 'root', claude('one', 'Write'));
    const request = deps(); const result = await coding.backfill({ dryRun: true }, request);
    expect(result.status).toBe('dry-run'); expect(result.calls).toBe(1); expect(result.batchesSent).toBe(0); expect(request.calls).toEqual([]); expect(existsSync(path.join(root, 'state'))).toBe(false);
  });

  test('a project-filtered scan does not consume history for other projects', async () => {
    log('codex', 'fork', meta() + native('a') + meta('other', projectB) + native('b', 'FileChange'));
    const first = deps(); const onlyA = await coding.backfill({ project: projectA }, first);
    expect(onlyA.calls).toBe(1); expect(onlyA.skippedOutsideProject).toBe(1); expect(first.calls).toHaveLength(1);
    const next = deps(); const all = await coding.backfill({}, next);
    expect(all.calls).toBe(2); expect(next.calls).toHaveLength(1); expect(next.calls[0].url).toBe('https://b.example/api/coding-activity');
  });

  test('unbound history stays available and changed bindings do not reroute a pinned stream', async () => {
    log('claude', 'root', claude('one'));
    const unbound = await coding.backfill({}, { resolveBinding: () => { throw new Error('missing'); } });
    expect(unbound.calls).toBe(0); expect(unbound.skippedUnbound).toBe(1);
    const request = deps(); expect((await coding.backfill({}, request)).calls).toBe(1); expect(request.calls).toHaveLength(1);
    const changed = deps(); changed.resolveBinding = () => binding(projectB);
    const result = await coding.backfill({}, changed); expect(result.skippedRouteChanged).toBe(0); expect(changed.calls).toEqual([]);
    const file = path.join(root, '.claude/projects/fixture/root.jsonl'); appendFileSync(file, claude('two'));
    const later = await coding.backfill({}, changed); expect(later.skippedRouteChanged).toBeGreaterThan(0); expect(changed.calls).toEqual([]);
  });

  test('failed uploads retain cumulative backlog and retry without rereading or double counting', async () => {
    log('claude', 'root', claude('one', 'Edit'));
    const failed = deps(503); const result = await coding.backfill({}, failed); expect(result.status).toBe('pending'); expect(result.calls).toBe(1);
    const request = deps(); const retried = await coding.backfill({}, request); expect(retried.newCalls).toBe(0); expect(retried.calls).toBe(1); expect(request.calls[0].body).toEqual(failed.calls[0].body);
    expect((await coding.backfill({}, request)).batchesSent).toBe(0);
  });

  test('partial records wait, and replacement/truncation replays use exact-ID dedupe', async () => {
    const file = log('claude', 'root', claude('one'));
    const collector = coding.createCollector({}, deps()); await collector.scan(file, 'claude-code');
    const next = claude('two', 'Read'); appendFileSync(file, next.slice(0, 50));
    await collector.scan(file, 'claude-code'); expect(collector.snapshot().calls).toBe(1);
    appendFileSync(file, next.slice(50)); await collector.scan(file, 'claude-code'); expect(collector.snapshot().calls).toBe(2);
    writeFileSync(file, claude('one') + claude('replacement', 'Edit')); await collector.scan(file, 'claude-code');
    expect(collector.snapshot().counts).toEqual({ edits: 1, commands: 1, reads: 1, searches: 0 });
  });

  test('malformed records and unsafe logs never produce invented operations', async () => {
    const file = log('claude', 'root', 'not json\n' + claude('one') + claude('', 'Edit') + claude('bad-date', 'Write', { timestamp: 'invalid' }));
    const linked = path.join(path.dirname(file), 'linked.jsonl'); symlinkSync(file, linked);
    const result = await coding.backfill({ dryRun: true }, deps()); expect(result.calls).toBe(1); expect(result.skippedRecords).toBe(1); expect(result.files).toBe(1);
    const outside = path.join(tmpdir(), 'engram-outside.jsonl'); expect(coding.readLogChunk('claude-code', outside, null, () => { throw new Error('read'); }, { home: root }).skipped).toBe(1);
  });

  test('batches historical daily counters within the request budget', async () => {
    const start = Date.UTC(2025, 0, 1);
    log('codex', 'long', meta() + Array.from({ length: 130 }, (_, index) => native(`event-${index}`, 'CommandExecution', ['unknown'], new Date(start + index * 86400000).toISOString().slice(0, 10))).join(''));
    const request = deps(); const result = await coding.backfill({}, request); expect(result.calls).toBe(130); expect(request.calls.map(call => call.body.days.length)).toEqual([128, 2]);
    expect(request.calls.every(call => Buffer.byteLength(JSON.stringify(call.body)) < 32768)).toBe(true);
  });

  test('live hooks share backfill state, throttle, and retain deadline-deferred uploads', async () => {
    const file = log('claude', 'root', claude('one'));
    const request = deps(); await coding.backfill({}, request); request.calls.length = 0;
    appendFileSync(file, claude('two', 'Edit'));
    const now = Date.now(); expect((await coding.reportActivity({ harness: 'claude-code', transcriptPath: file, trigger: 'tool' }, { ...request, now: () => now })).status).toBe('checked');
    expect(request.calls).toHaveLength(1); expect(request.calls[0].body.days[0]).toMatchObject({ commands: 1, edits: 1 });
    expect((await coding.reportActivity({ harness: 'claude-code', transcriptPath: file, trigger: 'tool' }, { ...request, now: () => now + 100 })).status).toBe('throttled');
    expect((await coding.backfill({}, request)).newCalls).toBe(0); expect(request.calls).toHaveLength(1);
    expect((await coding.reportActivity({ harness: 'claude-code', transcriptPath: file, trigger: 'tool' }, { ...request, deadlineAt: Date.now() - 1 })).status).toBe('deferred');
  });

  test('unchanged backfills preserve cursor files while appended activity advances counts and cursors', async () => {
    const file = log('claude', 'unchanged-cursor', claude('one'));
    const request = deps(503);
    const first = await coding.backfill({ runtime: 'claude' }, request);
    expect(first.calls).toBe(1); expect(first.status).toBe('pending');
    const cursorFile = path.join(memory.stateRoot(), 'coding-activity-v1', 'files', sha(file) + '.json');
    const before = statSync(cursorFile, { bigint: true });
    const previousBytes = readFileSync(cursorFile, 'utf8');
    const previousCursor = JSON.parse(previousBytes);
    const retry = deps();
    const unchanged = await coding.backfill({ runtime: 'claude' }, retry);
    const after = statSync(cursorFile, { bigint: true });
    expect(unchanged.newCalls).toBe(0); expect(unchanged.batchesSent).toBe(1);
    expect(after.ino).toBe(before.ino); expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(readFileSync(cursorFile, 'utf8')).toBe(previousBytes);
    const again = await coding.backfill({ runtime: 'claude' }, retry);
    expect(again.batchesSent).toBe(0); expect(statSync(cursorFile, { bigint: true }).ino).toBe(before.ino);
    appendFileSync(file, claude('two', 'Edit'));
    const appended = await coding.backfill({ runtime: 'claude' }, retry);
    const advanced = JSON.parse(readFileSync(cursorFile, 'utf8'));
    expect(appended.newCalls).toBe(1); expect(appended.counts).toEqual({ edits: 1, commands: 1, reads: 0, searches: 0 });
    expect(advanced.offset).toBeGreaterThan(previousCursor.offset);
    expect(statSync(cursorFile, { bigint: true }).ino).not.toBe(before.ino);
    expect(retry.calls.at(-1).body.days[0]).toMatchObject({ edits: 1, commands: 1 });
  });

  test('publishes one hash-only EOF index after durable cursors and skips their reads on replay', async () => {
    const files = [log('claude', 'a', claude('one')), log('claude', 'b', claude('two', 'Edit'))];
    const folder = path.join(memory.stateRoot(), 'coding-activity-v1'), indexFile = path.join(folder, 'scan-index.json');
    const originalWrite = memory.internals.writePrivate, originalRead = memory.internals.readPrivate;
    const writes: string[] = [], cursorReads: string[] = [];
    const write = spyOn(memory.internals, 'writePrivate').mockImplementation((file: string, value: any) => { writes.push(file); return originalWrite(file, value); });
    const read = spyOn(memory.internals, 'readPrivate').mockImplementation((file: string, fallback: any) => { if (file.startsWith(path.join(folder, 'files') + path.sep)) cursorReads.push(file); return originalRead(file, fallback); });
    try {
      const request = deps(), collector = coding.createCollector({}, request);
      for (const file of files) await collector.scan(file, 'claude-code');
      expect(existsSync(indexFile)).toBe(false);
      expect(files.every(file => existsSync(path.join(folder, 'files', sha(file) + '.json')))).toBe(true);
      // A crash after cursor durability but before index publication simply
      // takes the guarded reader again, then exact IDs retain the same counts.
      cursorReads.length = 0;
      const retry = coding.createCollector({}, request); await retry.scan(files[0], 'claude-code');
      expect(cursorReads).toHaveLength(1); expect(retry.summary.newCalls).toBe(0);
      await collector.flush();
      expect(writes.filter(file => file === indexFile)).toHaveLength(1);
      expect(writes.indexOf(indexFile)).toBeGreaterThan(writes.findIndex(file => file.includes('/files/')));
      const encoded = readFileSync(indexFile, 'utf8'), index = JSON.parse(encoded);
      expect(Object.keys(index.files).sort()).toEqual(files.map(sha).sort());
      for (const file of files) {
        const stat = statSync(file, { bigint: true });
        expect(index.files[sha(file)]).toEqual({ harness: 'claude-code', ...Object.fromEntries(['size', 'ino', 'dev', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].map(key => [key, String((stat as any)[key])])) });
        expect(encoded).not.toContain(file);
      }
      expect(encoded).not.toContain(SECRET); expect(encoded).not.toContain(projectA);
      await coding.backfill({ summaryOnly: true }, request);
      cursorReads.length = 0; writes.length = 0;
      const result = await coding.backfill({ summaryOnly: true }, request);
      expect(result.status).toBe('completed'); expect(result.files).toBe(2); expect(result.bytes).toBe(0);
      expect(cursorReads).toEqual([]); expect(writes).toEqual([]);
    } finally { write.mockRestore(); read.mockRestore(); }
  });

  test('changed, replaced and corrupt index entries return through guarded reads', async () => {
    const file = log('claude', 'indexed', claude('one'));
    const request = deps(); await coding.backfill({}, request);
    const folder = path.join(memory.stateRoot(), 'coding-activity-v1'), indexFile = path.join(folder, 'scan-index.json');
    appendFileSync(file, claude('two', 'Edit'));
    expect((await coding.backfill({}, request)).newCalls).toBe(1);
    // Preserve the first and last 128 bytes while replacing an operation in
    // the middle of the same inode with another equal-size operation ID.
    const contents = claude('one') + claude('mid', 'Read') + claude('end');
    writeFileSync(file, contents); await coding.backfill({}, request);
    const changed = contents.replace('"id":"mid"', '"id":"new"');
    expect(changed.length).toBe(contents.length); expect(changed.slice(0, 128)).toBe(contents.slice(0, 128)); expect(changed.slice(-128)).toBe(contents.slice(-128));
    writeFileSync(file, changed);
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(file, bumped, bumped);
    const rewritten = await coding.backfill({}, request);
    expect(rewritten.newCalls).toBe(1); expect(rewritten.duplicateCalls).toBe(2);
    const replacement = file + '.replacement'; writeFileSync(replacement, claude('rep', 'Write')); fs.renameSync(replacement, file);
    expect((await coding.backfill({}, request)).newCalls).toBe(1);
    const originalRead = memory.internals.readPrivate;
    let cursorReads = 0;
    const read = spyOn(memory.internals, 'readPrivate').mockImplementation((target: string, fallback: any) => { if (target.includes('/files/')) cursorReads++; return originalRead(target, fallback); });
    try {
      writeFileSync(indexFile, '{broken');
      expect((await coding.backfill({ summaryOnly: true }, request)).status).toBe('completed'); expect(cursorReads).toBe(1);
      const wrongHarness = JSON.parse(readFileSync(indexFile, 'utf8')); wrongHarness.files[sha(file)].harness = 'codex'; memory.internals.writePrivate(indexFile, wrongHarness);
      expect((await coding.backfill({ summaryOnly: true }, request)).duplicateCalls).toBe(1); expect(cursorReads).toBe(2);
    } finally { read.mockRestore(); }
  });

  test('partial, unbound and linked logs never gain the EOF shortcut', async () => {
    const file = log('claude', 'partial', claude('one'));
    const request = deps(); await coding.backfill({}, request);
    const indexFile = path.join(memory.stateRoot(), 'coding-activity-v1', 'scan-index.json');
    const next = claude('two', 'Read'); appendFileSync(file, next.slice(0, 50));
    expect((await coding.backfill({}, request)).deferred).toBe(true);
    expect(JSON.parse(readFileSync(indexFile, 'utf8')).files[sha(file)]).toBeUndefined();
    appendFileSync(file, next.slice(50)); expect((await coding.backfill({}, request)).newCalls).toBe(1);
    const unbound = log('claude', 'unbound-index', claude('unknown', 'Edit', { cwd: path.join(root, 'missing') }));
    await coding.backfill({}, request);
    expect(JSON.parse(readFileSync(indexFile, 'utf8')).files[sha(unbound)]).toBeUndefined();
    const target = file + '.original'; fs.renameSync(file, target); symlinkSync(target, file);
    const collector = coding.createCollector({}, request);
    expect((await collector.scan(file, 'claude-code')).skipped).toBe(1); await collector.flush();
    expect(JSON.parse(readFileSync(indexFile, 'utf8')).files[sha(file)]).toBeUndefined();
  });

  test('an append during reading cannot index metadata beyond the consumed offset', async () => {
    const file = log('claude', 'growing', claude('one'));
    const originalRead = fs.readSync.bind(fs); let appended = false;
    const read = spyOn(fs, 'readSync').mockImplementation(((...args: any[]) => {
      if (!appended) { appended = true; appendFileSync(file, claude('two', 'Edit')); }
      return originalRead(...args);
    }) as any);
    const request = deps();
    try { expect((await coding.backfill({}, request)).calls).toBe(1); }
    finally { read.mockRestore(); }
    expect((await coding.backfill({}, request)).newCalls).toBe(1);
    expect(coding.createCollector({}, request).snapshot().counts).toEqual({ edits: 1, commands: 1, reads: 0, searches: 0 });
  });

  test('uses real binding precedence instead of the caller project for historical routing', async () => {
    memory.internals.writePrivate(memory.configFile(), { version: 1, bindings: [{ project: '*', runtime: 'claude-code', host: 'https://all.example', token: 'global-token' }, { project: projectA, runtime: 'claude-code', host: 'https://override.example', token: 'override-token' }] });
    log('claude', 'a', claude('a'));
    log('claude', 'b', claude('b', 'Edit', { cwd: projectB, sessionId: 'other-session' }));
    const calls: string[] = [];
    const result = await coding.backfill({}, { workspaceIdentity: async (value: any) => value.endpoint.includes('override') ? 1 : 2, fetchImpl: async (url: string) => { calls.push(url); return Response.json({ ok: true }); } });
    expect(result.calls).toBe(2); expect(new Set(calls)).toEqual(new Set(['https://override.example/api/coding-activity', 'https://all.example/api/coding-activity']));
  });

  test('merges a stream across repo-scoped lifecycle bindings with the same actual destination', async () => {
    log('codex', 'cross-repo', meta() + native('a') + json({ type: 'turn_context', payload: { cwd: projectB } }) + native('b'));
    const request = deps(); request.resolveBinding = (cwd: string) => ({ ...binding(projectA), scope: sha(cwd) });
    const result = await coding.backfill({}, request);
    expect(result.calls).toBe(2); expect(result.streams).toBe(1); expect(request.calls).toHaveLength(1); expect(request.calls[0].body.days[0].commands).toBe(2);
  });

  test('runtime-filtered backfills cannot upload or summarize another harness backlog', async () => {
    log('claude', 'claude', claude('one'));
    await coding.backfill({ runtime: 'claude' }, deps(503));
    log('codex', 'codex', meta() + native('codex'));
    const request = deps(); const result = await coding.backfill({ runtime: 'codex' }, request);
    expect(result.calls).toBe(1); expect(result.harnesses).toEqual({ codex: { edits: 0, commands: 1, reads: 0, searches: 0 } });
    expect(request.calls).toHaveLength(1); expect(request.calls[0].body.harness).toBe('codex');
  });

  test('future UTC days cannot poison a valid historical upload', async () => {
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    log('codex', 'dates', meta() + native('valid') + native('future', 'CommandExecution', ['unknown'], tomorrow));
    const request = deps(); const result = await coding.backfill({}, request);
    expect(result.calls).toBe(1); expect(request.calls[0].body.days).toHaveLength(1); expect(coding.dayOf(`${tomorrow}T00:00:00Z`)).toBeNull();
  });

  test('oversized live records allow later calls through and a full backfill repairs their gap', async () => {
    const large = json({ type: 'assistant', sessionId: 'original-session', cwd: projectA, timestamp: '2026-11-04T00:00:00Z', message: { content: [{ type: 'tool_use', id: 'large-edit', name: 'Edit', input: { text: 'x'.repeat(9 * 1024 * 1024) } }] } });
    const file = log('claude', 'large', claude('before') + large + claude('after', 'Read'));
    const request = deps(); const statuses = [];
    for (let i = 0; i < 5; i++) statuses.push((await coding.reportActivity({ harness: 'claude-code', transcriptPath: file, trigger: 'stop' }, request)).status);
    expect(statuses).toContain('deferred');
    const before = coding.createCollector({}, request).snapshot(); expect(before.counts).toEqual({ edits: 0, commands: 1, reads: 1, searches: 0 });
    const repaired = await coding.backfill({}, request); expect(repaired.counts).toEqual({ edits: 1, commands: 1, reads: 1, searches: 0 });
    expect(repaired.deferred).toBe(false); expect(repaired.duplicateCalls).toBeGreaterThan(0);
  });

  test('deleted historical cwds honor computer-wide and nearer explicit saved bindings', async () => {
    const deleted = path.join(projectA, 'removed-worktree');
    memory.internals.writePrivate(memory.configFile(), { version: 1, bindings: [{ project: '*', runtime: 'claude-code', host: 'https://all.example', token: 'global-token' }, { project: projectA, runtime: 'claude-code', host: 'https://override.example', token: 'override-token' }] });
    expect(coding.historicalBinding(deleted, 'claude-code').endpoint).toBe('https://override.example/mcp');
    expect(coding.historicalBinding(path.join(projectB, 'removed'), 'claude-code').endpoint).toBe('https://all.example/mcp');
    log('claude', 'deleted', claude('old', 'Edit', { cwd: deleted }));
    const request = { workspaceIdentity: async () => 1, fetchImpl: async () => Response.json({ ok: true }) };
    expect((await coding.backfill({ dryRun: true }, request)).calls).toBe(1);
    const linked = path.join(root, 'linked-project'); symlinkSync(projectA, linked);
    expect(() => coding.historicalBinding(path.join(linked, 'removed'), 'claude-code')).toThrow();
  });

  test('verified workspace identity permits credential rotation and merges eligible credentials', async () => {
    const file = log('codex', 'rotate', meta() + native('one'));
    const request = deps(); await coding.backfill({}, request); request.calls.length = 0;
    appendFileSync(file, native('two'));
    request.resolveBinding = () => ({ ...binding(projectA), token: 'rotated-token', scope: sha('new-lifecycle-scope') });
    const rotated = await coding.backfill({}, request); expect(rotated.calls).toBe(2); expect(rotated.skippedRouteChanged).toBe(0); expect(request.calls[0].body.days[0].commands).toBe(2);
    appendFileSync(file, json({ type: 'turn_context', payload: { cwd: projectB } }) + native('three'));
    request.resolveBinding = (cwd: string) => ({ ...binding(projectA), token: cwd === projectA ? 'rotated-token' : 'second-credential', scope: sha(cwd) });
    const merged = await coding.backfill({}, request); expect(merged.calls).toBe(3); expect(merged.streams).toBe(1); expect(request.calls.at(-1).body.days[0].commands).toBe(3);
  });

  test('identity GET is bearer-only and unavailable identity leaves history available for retry', async () => {
    log('claude', 'identity', claude('one'));
    const calls: any[] = []; let ready = false;
    const request = { resolveBinding: () => binding(projectA), fetchImpl: async (url: string, init: any) => {
      calls.push({ url, init });
      if (init.method === 'GET') return ready ? Response.json({ workspaceId: 7, source: 'local-session-logs' }) : Response.json({ error: 'unavailable' }, { status: 503 });
      return Response.json({ ok: true });
    } };
    const unavailable = await coding.backfill({}, request); expect(unavailable.status).toBe('pending'); expect(unavailable.calls).toBe(0); expect(unavailable.skippedIdentityUnavailable).toBeGreaterThan(0); expect(calls.every(value => value.init.method === 'GET')).toBe(true);
    ready = true; const recovered = await coding.backfill({}, request); expect(recovered.calls).toBe(1); expect(recovered.batchesSent).toBe(1);
    const identity = calls.find(value => value.init.method === 'GET'); expect(identity.init.headers.Authorization).toBe('Bearer token-a'); expect(identity.init.body).toBeUndefined();
  });

  test('a scheduled no-growth pass skips acknowledged shards and full totals', async () => {
    log('claude', 'acknowledged', claude('one', 'Edit'));
    const request = deps(); await coding.backfill({}, request); request.calls.length = 0;
    const streams = path.join(memory.stateRoot(), 'coding-activity-v1', 'streams');
    const key = readdirSync(streams)[0], manifest = path.join(streams, key, 'manifest.json');
    expect(JSON.parse(readFileSync(manifest, 'utf8')).pending).toBe(false);
    const actualReadDir = fs.readdirSync.bind(fs);
    const enumerate = spyOn(fs, 'readdirSync').mockImplementation((folder: any, options: any) => {
      if (String(folder) === path.join(streams, key)) throw new Error('Acknowledged history should not need shard enumeration.');
      return actualReadDir(folder, options);
    });
    try {
      const result = await coding.backfill({ summaryOnly: true }, request);
      expect(result.status).toBe('completed'); expect(result.newCalls).toBe(0); expect(result.batchesSent).toBe(0);
      expect(result.counts).toBeUndefined(); expect(result.calls).toBeUndefined(); expect(request.calls).toEqual([]);
    } finally { enumerate.mockRestore(); }
  });

  test('duplicate replay repairs an unsent marker after counts outlive a cursor', async () => {
    const file = log('claude', 'repair', claude('one'));
    const request = deps(); await coding.backfill({}, request); request.calls.length = 0;
    appendFileSync(file, claude('two', 'Edit'));
    const collector = coding.createCollector({}, request); await collector.scan(file, 'claude-code');
    const folder = path.join(memory.stateRoot(), 'coding-activity-v1');
    const key = readdirSync(path.join(folder, 'streams'))[0];
    const manifestFile = path.join(folder, 'streams', key, 'manifest.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    // Model durable count shards with the earlier marker and earlier cursor:
    // replay must dirty the marker even though both exact IDs already exist.
    manifest.pending = false; memory.internals.writePrivate(manifestFile, manifest);
    fs.unlinkSync(path.join(folder, 'files', sha(file) + '.json'));
    const result = await coding.backfill({}, request);
    expect(result.newCalls).toBe(0); expect(result.duplicateCalls).toBe(2); expect(result.calls).toBe(2);
    expect(request.calls).toHaveLength(1); expect(request.calls[0].body.days[0]).toEqual({ date: '2026-11-04', edits: 1, commands: 1, reads: 0, searches: 0 });
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).pending).toBe(false);
  });

  test('legacy markers compute backlog and failed or deferred batches stay pending', async () => {
    log('claude', 'pending', claude('one'));
    const failed = deps(503); await coding.backfill({}, failed);
    const folder = path.join(memory.stateRoot(), 'coding-activity-v1', 'streams');
    const manifestFile = path.join(folder, readdirSync(folder)[0], 'manifest.json');
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).pending).toBe(true);
    const collector = coding.createCollector({}, deps()); await collector.flush(Date.now() - 1);
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).pending).toBe(true);
    const legacy = JSON.parse(readFileSync(manifestFile, 'utf8')); delete legacy.pending; memory.internals.writePrivate(manifestFile, legacy);
    const request = deps(); expect((await coding.backfill({ summaryOnly: true }, request)).batchesSent).toBe(1); expect(request.calls).toHaveLength(1);
    const sent = JSON.parse(readFileSync(manifestFile, 'utf8')); expect(sent.pending).toBe(false);
    delete sent.pending; memory.internals.writePrivate(manifestFile, sent); request.calls.length = 0;
    expect((await coding.backfill({ summaryOnly: true }, request)).batchesSent).toBe(0);
    expect(JSON.parse(readFileSync(manifestFile, 'utf8')).pending).toBe(false); expect(request.calls).toEqual([]);
  });

  test('optional progress is closed metadata and EOF files yield to a scheduled watchdog', async () => {
    log('claude', 'a', claude('one')); log('claude', 'b', claude('two'));
    const progress: any[] = []; let yielded = false, sawYield = false;
    const request = deps(); await coding.backfill({}, request);
    setImmediate(() => { yielded = true; });
    const result = await coding.backfill({ summaryOnly: true }, { ...request, onProgress: (value: any) => { progress.push(value); if (value.phase === 'scan' && value.files === 2) sawYield = yielded; } });
    expect(result.status).toBe('completed'); expect(sawYield).toBe(true);
    expect(progress.some(value => value.phase === 'discover')).toBe(true); expect(progress.some(value => value.phase === 'flush')).toBe(true);
    const encoded = JSON.stringify(progress); expect(encoded).not.toContain(SECRET); expect(encoded).not.toContain(projectA); expect(encoded).not.toContain('original-session'); expect(encoded).not.toContain('call-');
    expect(progress.every(value => Object.entries(value).every(([name, item]) => name === 'phase' ? ['discover', 'scan', 'flush', 'snapshot'].includes(String(item)) : typeof item === 'number' || typeof item === 'boolean'))).toBe(true);
  });

  test('cooperative deadlines leave durable counts and unsent history resumable', async () => {
    log('claude', 'a', claude('one')); log('claude', 'b', claude('two', 'Edit'));
    let now = 1000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const request = deps();
    try {
      const result = await coding.backfill({ summaryOnly: true }, { ...request, deadlineAt: 1050, onProgress: (value: any) => { if (value.phase === 'scan' && value.newCalls === 1) now = 1100; } });
      expect(result.status).toBe('pending'); expect(result.deferred).toBe(true); expect(result.files).toBe(1); expect(result.newCalls).toBe(1); expect(request.calls).toEqual([]);
    } finally { clock.mockRestore(); }
    const replay = await coding.backfill({}, request);
    expect(replay.status).toBe('completed'); expect(replay.newCalls).toBe(1); expect(replay.calls).toBe(2); expect(replay.batchesSent).toBe(1);
  });

  test('a scan deadline reserves the remaining overall budget to deliver durable counts', async () => {
    log('claude', 'a', claude('one')); log('claude', 'b', claude('two', 'Edit'));
    let now = 1000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const request = deps();
    try {
      const result = await coding.backfill({ summaryOnly: true }, { ...request, scanDeadlineAt: 1050, deadlineAt: 1400, onProgress: (value: any) => { if (value.phase === 'scan' && value.newCalls === 1) now = 1100; } });
      expect(result.status).toBe('pending'); expect(result.deferred).toBe(true); expect(result.files).toBe(1); expect(result.newCalls).toBe(1);
      expect(result.batchesSent).toBe(1); expect(request.calls).toHaveLength(1); expect(request.calls[0].body.days[0].commands).toBe(1);
    } finally { clock.mockRestore(); }
    const resumed = await coding.backfill({}, request);
    expect(resumed.calls).toBe(2); expect(resumed.newCalls).toBe(1); expect(resumed.status).toBe('completed');
  });

  test('bounded scan passes rotate past the prefix and reach the other harness', async () => {
    log('claude', 'a', claude('one')); log('claude', 'b', claude('two', 'Edit')); log('codex', 'z', meta() + native('three'));
    let now = 1000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const request = deps();
    try {
      for (let pass = 0; pass < 3; pass++) {
        now = 1000;
        const result = await coding.backfill({ summaryOnly: true }, { ...request, scanDeadlineAt: 1050, deadlineAt: 1400, onProgress: (value: any) => { if (value.phase === 'scan' && value.newCalls === 1) now = 1100; } });
        expect(result.files).toBe(1); expect(result.newCalls).toBe(1); expect(result.batchesSent).toBe(1);
      }
    } finally { clock.mockRestore(); }
    const total = coding.createCollector({}, request).snapshot();
    expect(total.calls).toBe(3); expect(total.harnesses.codex.commands).toBe(1);
    const index = JSON.parse(readFileSync(path.join(memory.stateRoot(), 'coding-activity-v1', 'scan-index.json'), 'utf8'));
    expect(index.resume.scan).toMatch(/^[a-f0-9]{64}$/); expect(index.resume.flush).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(index)).not.toContain(projectA);
  });

  test('bounded delivery passes rotate across every pending stream', async () => {
    for (let number = 0; number < 3; number++) log('claude', String(number), claude('one', 'Edit', { sessionId: 'session-' + number }));
    await coding.backfill({}, deps(503));
    let now = 1000;
    const clock = spyOn(Date, 'now').mockImplementation(() => now);
    const request = deps();
    try {
      for (let pass = 0; pass < 3; pass++) {
        now = 1000;
        const result = await coding.backfill({ summaryOnly: true }, { ...request, deadlineAt: 1050, onProgress: (value: any) => { if (value.phase === 'flush' && value.batchesSent === 1) now = 1100; } });
        expect(result.batchesSent).toBe(1);
      }
    } finally { clock.mockRestore(); }
    expect(new Set(request.calls.map(call => call.body.session)).size).toBe(3);
    expect((await coding.backfill({ summaryOnly: true }, request)).batchesSent).toBe(0);
  });

  test('simultaneous stale-lock reclaimers cannot both enter the collector', () => {
    const folder = path.join(root, 'locks'); mkdirSync(folder, { mode: 0o700 });
    const primary = path.join(folder, 'collector.lock');
    const expiredPid = 2147483647;
    writeFileSync(primary, JSON.stringify({ pid: expiredPid }), { mode: 0o600 });
    const originalKill = process.kill.bind(process);
    const originalUnlink = fs.unlinkSync.bind(fs);
    let secondRelease: (() => void) | null = null;
    let interleaved = false;
    const kill = spyOn(process, 'kill').mockImplementation(((pid: number, signal: any) => {
      if (pid === expiredPid) throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' });
      return originalKill(pid, signal);
    }) as any);
    const unlink = spyOn(fs, 'unlinkSync').mockImplementation((file: any) => {
      if (String(file) === primary && !interleaved) {
        interleaved = true;
        // Deterministically start contender B after A inspected the dead
        // holder but before A unlinks it. The former implementation let B
        // acquire, then A removed B's live lock and acquired a second time.
        secondRelease = coding.internals.lockDirectory(folder);
      }
      return originalUnlink(file);
    });
    let firstRelease: (() => void) | null = null;
    try {
      firstRelease = coding.internals.lockDirectory(folder);
      expect(interleaved).toBe(true); expect(typeof firstRelease).toBe('function'); expect(secondRelease).toBeNull();
      expect(JSON.parse(readFileSync(primary, 'utf8')).pid).toBe(process.pid);
      expect(existsSync(primary + '.recovery')).toBe(false);
      expect(coding.internals.lockDirectory(folder)).toBeNull();
    } finally { unlink.mockRestore(); kill.mockRestore(); firstRelease?.(); secondRelease?.(); }
    expect(existsSync(primary)).toBe(false);
  });

  test('recovery rechecks a holder that changed before the exclusive gate was acquired', () => {
    const folder = path.join(root, 'locks'); mkdirSync(folder, { mode: 0o700 });
    const primary = path.join(folder, 'collector.lock'), recovery = primary + '.recovery';
    const expiredPid = 2147483647;
    writeFileSync(primary, JSON.stringify({ pid: expiredPid }), { mode: 0o600 });
    const originalWrite = fs.writeFileSync.bind(fs), originalKill = process.kill.bind(process);
    const kill = spyOn(process, 'kill').mockImplementation(((pid: number, signal: any) => {
      if (pid === expiredPid) throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' });
      return originalKill(pid, signal);
    }) as any);
    const write = spyOn(fs, 'writeFileSync').mockImplementation((file: any, contents: any, options: any) => {
      if (String(file) === recovery) originalWrite(primary, JSON.stringify({ pid: process.pid }));
      return originalWrite(file, contents, options);
    });
    try {
      expect(coding.internals.lockDirectory(folder)).toBeNull();
      expect(JSON.parse(readFileSync(primary, 'utf8')).pid).toBe(process.pid);
      expect(existsSync(recovery)).toBe(false);
    } finally { write.mockRestore(); kill.mockRestore(); }
  });

  test('an existing recovery gate fails closed instead of recursively reclaiming it', () => {
    const folder = path.join(root, 'locks'); mkdirSync(folder, { mode: 0o700 });
    const primary = path.join(folder, 'collector.lock'), recovery = primary + '.recovery';
    const expiredPid = 2147483647;
    const stopped = JSON.stringify({ pid: expiredPid });
    writeFileSync(primary, stopped, { mode: 0o600 }); writeFileSync(recovery, stopped, { mode: 0o600 });
    const originalKill = process.kill.bind(process);
    const kill = spyOn(process, 'kill').mockImplementation(((pid: number, signal: any) => {
      if (pid === expiredPid) throw Object.assign(new Error('fixture process exited'), { code: 'ESRCH' });
      return originalKill(pid, signal);
    }) as any);
    try {
      expect(coding.internals.lockDirectory(folder)).toBeNull();
      expect(readFileSync(primary, 'utf8')).toBe(stopped); expect(readFileSync(recovery, 'utf8')).toBe(stopped);
    } finally { kill.mockRestore(); }
  });
});

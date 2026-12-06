import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';

const hooks = require('../shim/token-history-cursor-hook.js');
const csvReader = require('../shim/token-history-cursor.js');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const NOW = Date.parse('2026-12-06T23:59:59.000Z');
const PRIVATE = 'PRIVATE_PROMPT_RESPONSE_MODEL_ID_EMAIL_PATH';
const COUNTS = { input: 30, output: 7, cacheRead: 100, cacheWrite: 3 };
const accountScope = 'opaque-cursor-personal-source';
let home: string, root: string;
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-cursor-hooks-'))); root = path.join(home, 'queue'); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const binding = (extra: any = {}) => ({ runtime: 'cursor', endpoint: 'https://receiver.example/mcp', token: 'private-cursor-key', project: '*', ...extra });
const event = (extra: any = {}) => ({ conversation_id: 'native-conversation', generation_id: 'native-generation',
  input_tokens: COUNTS.input, output_tokens: COUNTS.output, cache_read_tokens: COUNTS.cacheRead, cache_write_tokens: COUNTS.cacheWrite,
  text: PRIVATE, model: PRIVATE, cwd: PRIVATE, reasoning_tokens: 1000, estimated_cost: { charged_cents: 1000 }, ...extra });
const queue = (input = event(), eventName = 'stop', extra: any = {}) => hooks.queueUsage(binding(), input, eventName, { root, now: NOW, ...extra });
const source = () => hooks.discover({ root }).files[0];
const snapshot = (prior: any = null, extra: any = {}) => hooks.readSnapshot('cursor', source(), prior, { root, now: NOW, accountScope, ...extra });

describe('Cursor native measured turn usage', () => {
  test('captures only four measured counters and opaque route/turn hashes without network or transcript access', async () => {
    expect(await queue()).toEqual({ status: 'queued' });
    const file = source(), stored = readFileSync(file, 'utf8'), value = JSON.parse(stored);
    expect(Object.keys(value).sort()).toEqual(['binding', 'destination', 'route', 'turns', 'version']);
    const route = hooks.routeOf(binding());
    expect(value).toMatchObject({ version: 1, ...route });
    expect(value.destination).toBe(sha('https://receiver.example\nprivate-cursor-key'));
    expect(value.binding).toBe(sha('*'));
    expect(hooks.inspectSource(file, { root, now: NOW })).toEqual(route);
    const result = snapshot();
    expect(result).toMatchObject({ session: sha(`cursor:personal-usage-csv:${accountScope}`), cwd: null, model: null,
      hasUsage: true, complete: true, partial: 0, skipped: 0, totals: COUNTS,
      days: [{ date: '2026-12-06', ...COUNTS }] });
    for (const secret of [PRIVATE, 'private-cursor-key', 'native-conversation', 'native-generation', accountScope, home, 'receiver.example', 'reasoning_tokens', 'estimated_cost']) {
      expect(stored).not.toContain(secret); expect(JSON.stringify(result.state)).not.toContain(secret);
    }
    expect((statSync(file).mode & 0o777)).toBe(0o600);
    expect(snapshot(result.state).bytes).toBe(0);
  });

  test('deduplicates response and stop, retains higher counters, and keeps first observed UTC day across a duplicate after midnight', async () => {
    await queue(event(), 'afterAgentResponse');
    expect(await queue()).toEqual({ status: 'unchanged' });
    expect(await queue(event({ input_tokens: 20 }), 'stop')).toEqual({ status: 'unchanged' });
    expect(await queue(event({ output_tokens: 9 }), 'stop', { now: NOW + 2000 })).toEqual({ status: 'queued' });
    const result = snapshot(null, { now: NOW + 2000 });
    expect(result.totals).toEqual({ ...COUNTS, output: 9 });
    expect(result.days).toEqual([{ date: '2026-12-06', ...COUNTS, output: 9 }]);
    expect(Object.keys(JSON.parse(readFileSync(source(), 'utf8')).turns)).toHaveLength(1);
  });

  test('uses conversation and generation together and sums independent turns once per UTC day', async () => {
    await Promise.all([
      queue(event()), queue(event({ generation_id: 'second-generation' })), queue(event({ conversation_id: 'second-conversation' })), queue(event(), 'afterAgentResponse'),
    ]);
    await queue(event({ generation_id: 'next-day' }), 'stop', { now: NOW + 2000 });
    const result = snapshot(null, { now: NOW + 2000 });
    expect(result.totals).toEqual({ input: 120, output: 28, cacheRead: 400, cacheWrite: 12 });
    expect(result.days).toEqual([{ date: '2026-12-06', input: 90, output: 21, cacheRead: 300, cacheWrite: 9 }, { date: '2026-12-07', ...COUNTS }]);
    expect(Object.keys(JSON.parse(readFileSync(source(), 'utf8')).turns)).toHaveLength(4);
  });

  test('produces the exact CSV account/day IDs so overlapping CSV and live hook days reconcile by maximum', async () => {
    await queue();
    const csv = path.join(home, 'usage.csv');
    writeFileSync(csv, 'Date,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output,Total Tokens\n2026-12-06T12:00:00Z,3,30,100,7,140\n');
    const native = snapshot(), exported = csvReader.readSnapshot('cursor', csv, null, { home, now: NOW, accountScope });
    expect(native.session).toBe(exported.session);
    expect(native.state.records).toEqual(exported.state.records);
    await queue(event({ generation_id: 'tomorrow' }), 'stop', { now: NOW + 2000 });
    const next = snapshot(null, { now: NOW + 2000 });
    expect(Object.keys(next.state.records)).toHaveLength(2);
    expect(next.state.records[Object.keys(exported.state.records)[0]]).toEqual(Object.values(exported.state.records)[0]);
  });

  test('groups same-destination project routes before day aggregation and deduplicates a native turn copied between routes', async () => {
    const secondBinding = binding({ project: path.join(home, 'project') });
    await queue();
    await hooks.queueUsage(secondBinding, event({ output_tokens: 9 }), 'stop', { root, now: NOW + 2000 });
    await hooks.queueUsage(secondBinding, event({ generation_id: 'independent-project-turn' }), 'stop', { root, now: NOW + 2000 });
    const sources = hooks.discover({ root }).files.map((file: string) => ({ file, expectedRoute: hooks.inspectSource(file, { root, now: NOW + 2000 }) }));
    const combined = hooks.readGroupSnapshot(sources, null, { root, now: NOW + 2000, accountScope });
    expect(combined.days).toEqual([{ date: '2026-12-06', ...COUNTS, output: 9 }, { date: '2026-12-07', ...COUNTS }]);
    expect(combined.totals).toEqual({ input: 60, output: 16, cacheRead: 200, cacheWrite: 6 });
    expect(hooks.readGroupSnapshot([...sources, sources[0]], combined.state, { root, now: NOW + 2000, accountScope }).bytes).toBe(0);
    expect(hooks.readGroupSnapshot([...sources].reverse(), combined.state, { root, now: NOW + 2000, accountScope }).totals).toEqual(combined.totals);
    await hooks.queueUsage(binding({ token: 'other-organization-key' }), event({ generation_id: 'foreign' }), 'stop', { root, now: NOW });
    const mixed = hooks.discover({ root }).files.map((file: string) => ({ file, expectedRoute: hooks.inspectSource(file, { root, now: NOW + 2000 }) }));
    expect(() => hooks.readGroupSnapshot(mixed, null, { root, now: NOW + 2000, accountScope })).toThrow('Cursor numeric usage queue is invalid or unavailable.');
  });

  test('keeps exact runtime/project receiver identities separate and cannot read a different expected route', async () => {
    const general = hooks.routeOf(binding()), everywhere = hooks.routeOf(binding({ everywhere: true, project: '' }));
    expect(everywhere).toEqual(general);
    const project = hooks.routeOf(binding({ project: path.join(home, 'project') }));
    const otherReceiver = hooks.routeOf(binding({ endpoint: 'https://elsewhere.example/mcp' }));
    const otherKey = hooks.routeOf(binding({ token: 'second-cursor-key' }));
    expect(project.route).not.toBe(general.route); expect(project.destination).toBe(general.destination);
    expect(otherReceiver.destination).not.toBe(general.destination); expect(otherKey.destination).not.toBe(general.destination);
    await queue();
    expect(() => snapshot(null, { expectedRoute: otherReceiver })).toThrow('Cursor numeric usage queue is invalid or unavailable.');
    expect(snapshot(null, { expectedRoute: general }).totals).toEqual(COUNTS);
    for (const extra of [{ runtime: 'codex' }, { runtime: undefined }, { reportAvailable: false }, { project: '../relative' }, { token: 'bad\nkey' }, { endpoint: 'https://user:secret@example.com/mcp' }]) {
      expect(hooks.routeOf(binding(extra))).toBeNull();
    }
  });

  test('never turns absent, malformed, estimated, child-agent or background data into consumed usage', async () => {
    const invalid = [
      { input_tokens: undefined }, { output_tokens: -1 }, { cache_read_tokens: 0.5 }, { cache_write_tokens: 1e12 + 1 }, { input_tokens: '30' },
      { generation_id: '' }, { conversation_id: '' }, { generation_id: 'same\nnew' }, { generation_id: 'x'.repeat(201) },
      { is_background_agent: true }, { subagent_id: 'child' }, { parent_conversation_id: 'parent' },
      { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
    ];
    for (const input of invalid) expect(await queue(event(input))).toEqual({ status: 'unavailable' });
    expect(await queue(event(), 'beforeSubmitPrompt')).toEqual({ status: 'unavailable' });
    expect(existsSync(root)).toBe(false);
  });

  test('does not overwrite corrupt, overexposed, hardlinked or symlinked usage state', async () => {
    await queue(); const file = source(), original = readFileSync(file, 'utf8');
    const altered = JSON.parse(original); altered.turns[Object.keys(altered.turns)[0]].private = PRIVATE;
    writeFileSync(file, JSON.stringify(altered), { mode: 0o600 });
    await expect(queue()).rejects.toThrow('Cursor numeric usage queue is invalid or unavailable.');
    expect(readFileSync(file, 'utf8')).toContain(PRIVATE);
    writeFileSync(file, original); chmodSync(file, 0o644);
    await expect(queue()).rejects.toThrow('Cursor numeric usage queue is invalid or unavailable.');
    chmodSync(file, 0o600);
    const copied = path.join(home, 'other.json'); linkSync(file, copied);
    await expect(queue()).rejects.toThrow('Cursor numeric usage queue is invalid or unavailable.');
    rmSync(copied); rmSync(file); writeFileSync(copied, original, { mode: 0o600 }); symlinkSync(copied, file);
    await expect(queue()).rejects.toThrow('Cursor numeric usage queue is invalid or unavailable.');
    expect(hooks.discover({ root }).files).toEqual([]);
  });

  test('rejects corrupted dates, unrelated files, path escapes, bad account scopes and numeric overflow', async () => {
    await queue(); const file = source(), original = readFileSync(file, 'utf8'), value = JSON.parse(original);
    const id = Object.keys(value.turns)[0];
    for (const day of ['2026-02-30', '2026-12-07', '1999-12-01', PRIVATE]) {
      value.turns[id].day = day; writeFileSync(file, JSON.stringify(value));
      expect(() => snapshot()).toThrow('Cursor numeric usage queue is invalid or unavailable.');
    }
    writeFileSync(file, original);
    expect(() => snapshot(null, { accountScope: PRIVATE + '/bad' })).toThrow();
    expect(() => hooks.readSnapshot('codex', file, null, { root, now: NOW, accountScope })).toThrow();
    expect(() => hooks.inspectSource(file, { root: home, now: NOW })).toThrow();
    const overflow = JSON.parse(original); overflow.turns[id].counts.input = 1e12;
    overflow.turns[sha('second-turn')] = { day: '2026-12-06', counts: COUNTS };
    writeFileSync(file, JSON.stringify(overflow));
    expect(() => snapshot()).toThrow('Cursor numeric usage queue is invalid or unavailable.');
  });
});

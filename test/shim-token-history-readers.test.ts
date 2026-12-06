import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

const readers = require('../shim/token-history-readers.js');
const legacy = require('../shim/token-usage.js');
const fs = require('node:fs');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const PRIVATE = 'PRIVATE_PROMPT_RESPONSE_TOOL_ARGUMENT_never_persist';
const NOW = Date.parse('2026-12-06T12:00:00Z');
const A = '2026-11-03T22:00:00Z', B = '2026-11-04T02:00:00Z';
const SID = '11111111-1111-4111-8111-111111111111';
const CHILD = '22222222-2222-4222-8222-222222222222';
let home: string, cwd: string;
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-readers-'))); cwd = path.join(home, 'project'); mkdirSync(cwd); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const json = (value: any) => JSON.stringify(value) + '\n';
function file(name: string, contents: string) { const target = path.join(home, name); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, contents); return target; }
function read(harness: string, target: string, prior: any = null, extra: any = {}) { return readers.readSnapshot(harness, target, prior, { home, now: NOW, ...extra }); }
function claude(id: string, counts = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 }, extra: any = {}) {
  return json({ type: 'assistant', sessionId: SID, cwd, timestamp: A, message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text: PRIVATE }], usage: { input_tokens: counts.input, output_tokens: counts.output, cache_read_input_tokens: counts.cacheRead, cache_creation_input_tokens: counts.cacheWrite } }, ...extra });
}
const meta = (id = SID) => json({ type: 'session_meta', timestamp: A, payload: { id, cwd, base_instructions: PRIVATE } });
function cumulative(input: number, output: number, cacheRead = 0, cacheWrite = 0, timestamp = A, last?: any) {
  return json({ type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: cacheRead, cache_write_input_tokens: cacheWrite, reasoning_output_tokens: 999 }, ...(last ? { last_token_usage: last } : {}) } } });
}
const piHeader = (extra: any = {}) => json({ type: 'session', version: 3, id: SID, cwd, timestamp: A, ...extra });
const piMessage = (id: string, usage: any = { input: 10, output: 2, cacheRead: 30, cacheWrite: 4, totalTokens: 46 }, extra: any = {}) => json({ type: 'message', id, parentId: null, timestamp: A, message: { role: 'assistant', model: 'claude-sonnet-4-5', timestamp: Date.parse(A), usage, content: [{ type: 'text', text: PRIVATE }] }, ...extra });
const geminiMessage = (id = SID, extra: any = {}) => ({ id, type: 'gemini', timestamp: A, model: 'gemini-2.5-pro', content: PRIVATE, tokens: { input: 100, output: 20, cached: 40, thoughts: 5, tool: 10, total: 135 }, ...extra });

describe('native token history snapshots', () => {
  test('Claude message maxima retain the original UTC day and legacy main-session identity', () => {
    const target = file('main.jsonl', claude('message-one') + claude('message-one', { input: 8, output: 9, cacheRead: 1, cacheWrite: 4 }, { timestamp: B }) + claude('message-two'));
    const result = read('claude-code', target);
    expect(result.totals).toEqual({ input: 20, output: 11, cacheRead: 6, cacheWrite: 8 });
    expect(result.days).toEqual([{ date: '2026-11-03', ...result.totals }]);
    expect(result.session).toBe(legacy.usageBody('claude-code', SID, result.totals, NOW).session);
    expect(result.cwd).toBe(cwd); expect(result.model).toBe('claude-opus-5-5'); expect(result.complete).toBe(true);
    expect(JSON.stringify(result.state)).not.toContain(PRIVATE); expect(JSON.stringify(result.state)).not.toContain('message-one'); expect(JSON.stringify(result.state)).not.toContain(SID);
    expect(Object.keys(result.state.records).every(key => /^[a-f0-9]{64}$/.test(key))).toBe(true);
  });

  test('Claude dedupe remains exact beyond the old recent-message window and across truncation', () => {
    const history = Array.from({ length: 180 }, (_, index) => claude(`msg-${index}`)).join('');
    const target = file('large.jsonl', history);
    const first = read('claude-code', target);
    writeFileSync(target, history + claude('msg-0') + claude('new'));
    const replay = read('claude-code', target, JSON.parse(JSON.stringify(first.state)));
    expect(replay.totals.input).toBe(1810); expect(Object.keys(replay.state.records)).toHaveLength(181);
    writeFileSync(target, claude('new') + claude('later'));
    expect(read('claude-code', target, replay.state).totals.input).toBe(1820);
  });

  test('Claude children share the legacy parent identity while per-file agent validation stays strict', () => {
    const parent = read('claude-code', file('parent.jsonl', claude('parent') + claude('child', undefined, { agentId: 'abc123' })));
    expect(parent.totals.input).toBe(10); expect(parent.partial).toBe(1);
    const child = read('claude-code', file('subagents/agent-abc123.jsonl', claude('child', undefined, { agentId: 'abc123' })));
    const metadataOnly = read('claude-code', file('child.jsonl', claude('child', undefined, { agentId: 'abc123' })));
    expect(child.session).toBe(sha(`claude-code:${SID}`)); expect(metadataOnly.session).toBe(child.session); expect(child.session).toBe(parent.session);
    const wrongAgent = read('claude-code', file('subagents/agent-abc123-wrong.jsonl', claude('child', undefined, { agentId: 'different-agent' })));
    expect(wrongAgent.hasUsage).toBe(false); expect(wrongAgent.partial).toBe(1);
    const missingIdentity = read('claude-code', file('ambiguous-child.jsonl', json({ type: 'user', sessionId: SID, cwd }) + claude('bad', undefined, { sessionId: undefined, agentId: 'abc123' })));
    expect(missingIdentity.hasUsage).toBe(false); expect(missingIdentity.partial).toBe(1);
  });

  test('JSONL waits for partial records and unchanged complete snapshots read no content', () => {
    const target = file('partial.jsonl', claude('one'));
    const first = read('claude-code', target), next = claude('two');
    const reading = spyOn(fs, 'readSync');
    try { const unchanged = read('claude-code', target, first.state); expect(unchanged.bytes).toBe(0); expect(reading).not.toHaveBeenCalled(); } finally { reading.mockRestore(); }
    appendFileSync(target, next.slice(0, 60));
    const partial = read('claude-code', target, first.state);
    expect(partial.complete).toBe(false); expect(partial.totals.input).toBe(10); expect(partial.state.offset).toBe(first.state.offset);
    appendFileSync(target, next.slice(60));
    const complete = read('claude-code', target, partial.state);
    expect(complete.complete).toBe(true); expect(complete.totals.input).toBe(20);
  });

  test('oversized records make bounded progress and a larger budget repairs their missing usage', () => {
    const huge = JSON.parse(claude('large')); huge.message.content[0].text = PRIVATE.repeat(150);
    const target = file('oversized.jsonl', json(huge) + claude('later'));
    let snapshot: any = null;
    for (let attempt = 0; attempt < 30; attempt++) { snapshot = read('claude-code', target, snapshot?.state, { maxBytes: 1024 }); expect(snapshot.bytes).toBeLessThanOrEqual(1024); if (snapshot.complete) break; }
    expect(snapshot.complete).toBe(true); expect(snapshot.totals.input).toBe(10); expect(snapshot.partial).toBe(1);
    const repaired = read('claude-code', target, snapshot.state, { maxBytes: 16384 });
    expect(repaired.totals.input).toBe(20); expect(repaired.complete).toBe(true); expect(JSON.stringify(repaired.state)).not.toContain(PRIVATE);
  });

  test('safe opening rejects links, nonregular files, wrong extensions and paths outside home', () => {
    const target = file('safe.jsonl', claude('one')); const link = path.join(home, 'linked.jsonl'); symlinkSync(target, link);
    symlinkSync(path.dirname(target), path.join(home, 'directory-link'));
    mkdirSync(path.join(home, 'directory.jsonl'));
    const outside = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-outside-')));
    try {
      const outsideFile = path.join(outside, 'external.jsonl'); writeFileSync(outsideFile, claude('one'));
      for (const candidate of [link, path.join(home, 'directory-link', 'safe.jsonl'), path.join(home, 'directory.jsonl'), outsideFile, 'relative.jsonl', file('wrong.txt', claude('one'))]) {
        const value = read('claude-code', candidate); expect(value.hasUsage).toBe(false); expect(value.bytes).toBe(0); expect(value.partial).toBe(1);
      }
    } finally { rmSync(outside, { recursive: true, force: true }); }
  });

  test('Codex keeps uncertain initial totals undated and dates only known first-call usage', () => {
    const last = { input_tokens: 40, output_tokens: 5, cached_input_tokens: 10, cache_write_input_tokens: 2, reasoning_output_tokens: 4 };
    const target = file('codex.jsonl', meta() + json({ type: 'turn_context', payload: { model: 'gpt-6.1-sol' } }) + cumulative(1000, 100, 300, 200, A, last) + cumulative(1200, 120, 350, 200, B, { input_tokens: 200, output_tokens: 20, cached_input_tokens: 50 }));
    const value = read('codex', target);
    expect(value.session).toBe(legacy.usageBody('codex', SID, value.totals, NOW).session);
    expect(value.totals).toEqual({ input: 650, output: 120, cacheRead: 350, cacheWrite: 200 });
    expect(value.days).toEqual([{ date: '2026-11-03', input: 28, output: 5, cacheRead: 10, cacheWrite: 2 }, { date: '2026-11-04', input: 150, output: 20, cacheRead: 50, cacheWrite: 0 }]);
    const unknown = read('codex', file('unknown.jsonl', meta() + cumulative(1000, 100, 300, 200)));
    expect(unknown.days).toEqual([]); expect(unknown.hasUsage).toBe(true);
  });

  test('canonical Codex forks exclude copied parent usage and inherited cumulative totals', () => {
    const target = file(`rollout-2026-11-03T00-00-00-${CHILD}.jsonl`, meta() + cumulative(1000, 100, 300, 100) + meta(CHILD) + cumulative(1200, 120, 350, 100, B, { input_tokens: 100, output_tokens: 10, cached_input_tokens: 30 }));
    const value = read('codex', target);
    expect(value.session).toBe(sha(`codex:${CHILD}`)); expect(value.totals).toEqual({ input: 150, output: 20, cacheRead: 50, cacheWrite: 0 });
    expect(value.days).toEqual([{ date: '2026-11-04', input: 70, output: 10, cacheRead: 30, cacheWrite: 0 }]);
    const prefix = read('codex', file(`rollout-2026-11-03T00-00-00-${CHILD}.prefix.jsonl`, meta() + cumulative(1000, 100, 300, 100) + meta(CHILD) + cumulative(1200, 120, 350, 100)));
    expect(prefix.partial).toBe(1); expect(prefix.totals).toEqual({ input: 600, output: 100, cacheRead: 300, cacheWrite: 100 });
  });

  test('Codex cumulative replay or a counter decrease cannot add usage twice', () => {
    const target = file('replay.jsonl', meta() + cumulative(100, 10, 30, 0, A, { input_tokens: 100, output_tokens: 10, cached_input_tokens: 30 }) + cumulative(100, 10, 30, 0, B) + cumulative(50, 5, 10));
    const value = read('codex', target);
    expect(value.totals).toEqual({ input: 70, output: 10, cacheRead: 30, cacheWrite: 0 }); expect(value.days).toEqual([{ date: '2026-11-03', ...value.totals }]);
    writeFileSync(target, readFileSync(target, 'utf8') + cumulative(150, 15, 50, 0, B));
    const later = read('codex', target, value.state); expect(later.totals).toEqual({ input: 100, output: 15, cacheRead: 50, cacheWrite: 0 });
  });

  test('an ambiguous Codex fork reset claims only a known last call and later observed growth', () => {
    const target = file(`rollout-2026-11-03T00-00-00-${CHILD}.jsonl`, meta() + cumulative(1000, 100, 300) + meta(CHILD) + cumulative(100, 10, 30, 0, A, { input_tokens: 40, output_tokens: 4, cached_input_tokens: 10 }) + cumulative(150, 15, 50, 0, B, { input_tokens: 50, output_tokens: 5, cached_input_tokens: 20 }));
    const value = read('codex', target);
    expect(value.partial).toBe(1); expect(value.totals).toEqual({ input: 60, output: 9, cacheRead: 30, cacheWrite: 0 });
    expect(value.days).toEqual([{ date: '2026-11-03', input: 30, output: 4, cacheRead: 10, cacheWrite: 0 }, { date: '2026-11-04', input: 30, output: 5, cacheRead: 20, cacheWrite: 0 }]);
  });

  test('overlapping Codex copies with different checkpoints cannot date more than their shared lifetime', () => {
    const event = (day: string, input: number) => cumulative(input, 0, 0, 0, `${day}T12:00:00Z`, { input_tokens: 100, output_tokens: 0 });
    const sparse = read('codex', file(`rollout-sparse-${SID}.jsonl`, meta() + event('2026-11-01', 100) + event('2026-11-03', 300)));
    const complete = read('codex', file(`rollout-complete-${SID}.jsonl`, meta() + event('2026-11-01', 100) + event('2026-11-02', 200) + event('2026-11-03', 300)));
    expect(sparse.totals.input).toBe(300); expect(sparse.days.map((day: any) => day.input)).toEqual([100, 100]);
    const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const stream = { floor: { ...zero }, records: {}, fallbackDays: {}, totals: { ...zero }, days: [], partial: false };
    const history = require('../shim/token-history.js'); history.mergeSnapshot(stream, sparse); history.mergeSnapshot(stream, complete);
    expect(stream.totals.input).toBe(300); expect(stream.days.map((day: any) => day.input)).toEqual([100, 100, 100]);
    expect(stream.days.reduce((sum: number, day: any) => sum + day.input, 0)).toBe(300);
    const sameDay = read('codex', file('same-day.jsonl', meta() + event('2026-11-01', 100) + event('2026-11-01', 300)));
    expect(sameDay.days).toEqual([{ date: '2026-11-01', input: 300, output: 0, cacheRead: 0, cacheWrite: 0 }]);
  });

  test('an explicit small read budget is never exceeded', () => {
    const target = file('tiny-budget.jsonl', claude('one'));
    const value = read('claude-code', target, null, { maxBytes: 64 });
    expect(value.bytes).toBe(64); expect(value.complete).toBe(false); expect(value.partial).toBe(1); expect(value.hasUsage).toBe(false);
  });

  test('Gemini JSON rewrites dedupe UUIDs and split cached input, thoughts and tool prompts', () => {
    const conversation = { sessionId: SID, projectHash: 'a'.repeat(64), startTime: A, lastUpdated: B, messages: [geminiMessage()] };
    const target = file('gemini.json', JSON.stringify(conversation));
    const first = read('gemini', target);
    expect(first.totals).toEqual({ input: 70, output: 25, cacheRead: 40, cacheWrite: 0 }); expect(first.days).toEqual([{ date: '2026-11-03', ...first.totals }]); expect(first.cwd).toBeNull();
    conversation.messages.push(geminiMessage(CHILD)); writeFileSync(target, JSON.stringify(conversation));
    const second = read('gemini', target, first.state); expect(second.totals).toEqual({ input: 140, output: 50, cacheRead: 80, cacheWrite: 0 });
    expect(read('gemini', target, second.state).bytes).toBe(0); expect(JSON.stringify(second.state)).not.toContain(PRIVATE); expect(JSON.stringify(second.state)).not.toContain(SID);
    const bad = read('gemini', file('bad-gemini.json', JSON.stringify({ ...conversation, messages: [geminiMessage(SID, { tokens: { input: 100, output: 20, cached: 40, thoughts: 5, tool: 10, total: 999 } })] })));
    expect(bad.hasUsage).toBe(false); expect(bad.partial).toBe(1);
  });

  test('bounded Gemini snapshots wait safely for oversized or partially rewritten JSON', () => {
    const conversation = { sessionId: SID, messages: [geminiMessage(SID, { content: PRIVATE.repeat(100) })] };
    const target = file('gemini-large.json', JSON.stringify(conversation));
    const bounded = read('gemini', target, null, { maxBytes: 1024 }); expect(bounded.bytes).toBe(0); expect(bounded.complete).toBe(false); expect(bounded.hasUsage).toBe(false);
    const first = read('gemini', target, bounded.state); expect(first.hasUsage).toBe(true);
    writeFileSync(target, '{"sessionId":');
    const partial = read('gemini', target, first.state); expect(partial.complete).toBe(false); expect(partial.totals).toEqual(first.totals);
    writeFileSync(target, JSON.stringify(conversation)); expect(read('gemini', target, partial.state).totals).toEqual(first.totals);
  });

  test('Pi uses disjoint per-message buckets and refuses copied fork prefixes', () => {
    const target = file('pi.jsonl', piHeader() + piMessage('a1b2c3d4') + piMessage('a1b2c3d4') + piMessage('b1b2c3d4'));
    const value = read('pi', target); expect(value.totals).toEqual({ input: 20, output: 4, cacheRead: 60, cacheWrite: 8 }); expect(value.days).toEqual([{ date: '2026-11-03', ...value.totals }]); expect(value.session).toBe(sha(`pi:${SID}`));
    const fork = read('pi', file('pi-fork.jsonl', piHeader({ id: CHILD, parentSession: path.join(home, PRIVATE) }) + piMessage('a1b2c3d4')));
    expect(fork.hasUsage).toBe(false); expect(fork.totals).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }); expect(fork.partial).toBe(1); expect(fork.skipped).toBeGreaterThan(0); expect(JSON.stringify(fork.state)).not.toContain(PRIVATE);
  });

  test('unknown dates stay undated and invalid usage is never converted into measured zero', () => {
    const target = file('dates.jsonl', claude('missing-date', undefined, { timestamp: undefined }) + claude('future', undefined, { timestamp: '2099-01-01T00:00:00Z' }) + claude('invalid', undefined, { message: { id: 'invalid', usage: { input_tokens: '10', output_tokens: 1 } } }) + 'not json\n');
    const value = read('claude-code', target); expect(value.totals.input).toBe(20); expect(value.days).toEqual([]); expect(value.partial).toBe(1);
    const pi = read('pi', file('pi-invalid.jsonl', piHeader() + piMessage('a1b2c3d4', { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 999 })));
    expect(pi.hasUsage).toBe(false); expect(pi.partial).toBe(1);
  });

  test('restored state projects only the reader schema and hashed identifiers', () => {
    const target = file('state.jsonl', claude('one'));
    const prior = read('claude-code', target).state;
    prior.secret = PRIVATE; prior.context.secret = PRIVATE; prior.totals.secret = PRIVATE;
    const record: any = Object.values(prior.records)[0]; record.secret = PRIVATE; record.counts.secret = PRIVATE;
    prior.days['2026-11-03'].secret = PRIVATE;
    const restored = read('claude-code', target, prior);
    expect(restored.totals).toEqual({ input: 10, output: 2, cacheRead: 3, cacheWrite: 4 });
    expect(JSON.stringify(restored.state)).not.toContain(PRIVATE); expect(restored.bytes).toBe(0);
  });

  test('impossible calendars, ambiguous local timestamps and invalid clock boundaries remain undated', () => {
    const invalid = ['2026-02-30T00:00:00Z', '2023-02-29T00:00:00Z', '2026-04-31T00:00:00Z', '2026-00-10T00:00:00Z',
      '2026-11-03T24:00:00Z', '2026-11-03T23:60:00Z', '2026-11-03T23:59:60Z', '2026-11-03T22:00:00', '2026-11-03',
      '2026-11-03T22:00:00+24:00', '2026-11-03T22:00:00+05:60', '2026-11-03T22:00:00.1234567890Z'];
    const target = file('invalid-calendars.jsonl', invalid.map((timestamp, index) => claude(`invalid-time-${index}`, undefined, { timestamp })).join(''));
    const value = read('claude-code', target);
    expect(value.hasUsage).toBe(true); expect(value.totals.input).toBe(invalid.length * 10); expect(value.days).toEqual([]);
    expect(Object.values(value.state.records).every((record: any) => record.day === null)).toBe(true);
    const gemini = read('gemini', file('gemini-invalid-date.json', JSON.stringify({ sessionId: SID, messages: [geminiMessage(SID, { timestamp: invalid[0] })] })));
    expect(gemini.hasUsage).toBe(true); expect(gemini.totals.output).toBe(25); expect(gemini.days).toEqual([]);
    const codex = read('codex', file('codex-invalid-date.jsonl', meta() + cumulative(40, 5, 10, 0, invalid[7], { input_tokens: 40, output_tokens: 5, cached_input_tokens: 10 })));
    expect(codex.hasUsage).toBe(true); expect(codex.totals).toEqual({ input: 30, output: 5, cacheRead: 10, cacheWrite: 0 }); expect(codex.days).toEqual([]);
  });

  test('valid leap days and explicit offsets produce the original UTC day', () => {
    const timestamps = ['2024-02-29T23:59:59.123456789Z', '2026-11-03T00:15:00+02:00', '2026-11-03T23:30:00-05:00'];
    const value = read('claude-code', file('valid-calendars.jsonl', timestamps.map((timestamp, index) => claude(`valid-time-${index}`, undefined, { timestamp })).join('')));
    expect(value.days).toEqual(['2024-02-29', '2026-11-02', '2026-11-04'].map(date => ({ date, input: 10, output: 2, cacheRead: 3, cacheWrite: 4 })));
  });

  test('Pi epoch milliseconds stay supported while nonfinite, old or future values stay undated', () => {
    const valid = read('pi', file('pi-epoch.jsonl', piHeader() + piMessage('epoch-valid', undefined, { timestamp: undefined })));
    expect(valid.days).toEqual([{ date: '2026-11-03', input: 10, output: 2, cacheRead: 30, cacheWrite: 4 }]);
    const invalid = [Infinity, -Infinity, NaN, Date.UTC(1999, 11, 31), NOW + 1];
    const content = invalid.map((timestamp, index) => {
      const message = JSON.parse(piMessage(`epoch-invalid-${index}`, undefined, { timestamp: undefined })); message.message.timestamp = timestamp; return json(message);
    }).join('');
    const value = read('pi', file('pi-invalid-epochs.jsonl', piHeader() + content));
    expect(value.hasUsage).toBe(true); expect(value.totals.input).toBe(invalid.length * 10); expect(value.days).toEqual([]);
  });
});

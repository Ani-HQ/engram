import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const history = require('../shim/token-history.js');
const memory = require('../shim/memory.js');
const NOW = Date.parse('2026-12-06T12:00:00Z');
const BOUND = 50_000_000_000;
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
let home: string, project: string, state: string, prior: Record<string, string | undefined>;
beforeEach(() => {
  home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-history-upload-'))); project = path.join(home, 'project'); mkdirSync(project);
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = home; process.env.XDG_CONFIG_HOME = path.join(home, 'config'); process.env.XDG_STATE_HOME = path.join(home, 'state');
  state = path.join(memory.stateRoot(), 'token-history-v1');
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(home, { recursive: true, force: true }); });
const options = (extra: any = {}) => ({ home, stateRoot: state, cwd: project, ...extra });
function csv(counts: any) {
  const file = path.join(home, 'usage.csv'), total = COUNTERS.reduce((sum, key) => sum + counts[key], 0);
  writeFileSync(file, 'Date,Input (w/ Cache Write),Input (w/o Cache Write),Cache Read,Output,Total Tokens\n' +
    ['2026-11-25T08:35:38Z', counts.cacheWrite, counts.input, counts.cacheRead, counts.output, total].join(',') + '\n');
  return file;
}
function storedStream() {
  const file = path.join(state, 'streams', readdirSync(path.join(state, 'streams'))[0]);
  return { file, value: JSON.parse(readFileSync(file, 'utf8')) };
}
// An in-memory receiver enforces the same positive-growth and day-envelope
// boundaries as the gateway. It deliberately retains committed state when a
// simulated response is lost, so retry behavior must be cumulative/idempotent.
function receiver(afterAccept?: (request: any, index: number) => void) {
  const lifetime: any = zero(), days: Record<string, any> = {}, requests: any[] = [], growth: number[] = [];
  const binding = { runtime: 'cursor', endpoint: 'https://receiver.example/mcp', token: 'fixture-cursor-key' };
  const dependencies = { now: () => NOW, resolveBinding: () => binding, workspaceIdentity: async () => 7,
    fetchImpl: async (_url: URL, init: any = {}) => {
      if (init.method !== 'POST') throw Error('Unexpected request');
      const request = JSON.parse(init.body), delta = COUNTERS.reduce((sum, key) => sum + Math.max(0, request.totals[key] - lifetime[key]), 0);
      requests.push(request); growth.push(delta);
      if (delta > BOUND) return Response.json({ error: 'invalid_usage_history' }, { status: 400 });
      for (const key of COUNTERS) lifetime[key] = Math.max(lifetime[key], request.totals[key]);
      for (const day of request.days) {
        days[day.date] ||= zero();
        for (const key of COUNTERS) days[day.date][key] = Math.max(days[day.date][key], day[key]);
      }
      for (const key of COUNTERS) if (Object.values(days).reduce((sum: number, day: any) => sum + day[key], 0) > lifetime[key]) throw Error('Daily envelope exceeded');
      afterAccept?.(request, requests.length);
      return Response.json({ ok: true });
    } };
  return { dependencies, lifetime, days, requests, growth };
}

describe('bounded acknowledged token-history uploads', () => {
  test('a fresh Cursor account above 50B reaches its full total and original dates in bounded acknowledged steps', async () => {
    const counts = { input: 70_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, remote = receiver();
    const result = await history.importCursor(csv(counts), options(), remote.dependencies);
    expect(result.status).toBe('completed'); expect(result.counts).toEqual(counts); expect(result.batchesSent).toBe(2);
    expect(remote.requests.map(request => request.totals.input)).toEqual([50_000_000_000, 70_000_000_000]);
    expect(remote.requests[0].days).toEqual([]); expect(remote.requests[1].days).toEqual([{ date: '2026-11-25', ...counts }]);
    expect(remote.growth).toEqual([50_000_000_000, 20_000_000_000]); expect(remote.lifetime).toEqual(counts);
    expect(storedStream().value.ackTotals).toEqual(counts);
    const calls = remote.requests.length; expect((await history.backfill(options({ runtime: 'cursor' }), remote.dependencies)).status).toBe('completed');
    expect(remote.requests).toHaveLength(calls);
  });

  test('the aggregate growth bound applies across all four counters, not separately to each bucket', async () => {
    const counts = { input: 40_000_000_000, output: 40_000_000_000, cacheRead: 40_000_000_000, cacheWrite: 7 }, remote = receiver();
    const result = await history.importCursor(csv(counts), options(), remote.dependencies);
    expect(result.status).toBe('completed'); expect(remote.requests).toHaveLength(3);
    expect(remote.growth).toEqual([BOUND, BOUND, 20_000_000_007]);
    expect(remote.requests.slice(0, 2).every(request => request.days.length === 0)).toBe(true);
    expect(remote.lifetime).toEqual(counts); expect(remote.days['2026-11-25']).toEqual(counts);
  });

  test('an interrupted pass persists acknowledged highwater and cannot mark unfinished dates complete', async () => {
    let clock = NOW;
    const time = spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const counts = { input: 70_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
      const remote = receiver((_request, index) => { if (index === 1) clock = NOW + 1001; });
      const first = await history.importCursor(csv(counts), options(), { ...remote.dependencies, deadlineAt: NOW + 1000 });
      expect(first.status).toBe('pending'); expect(remote.requests).toHaveLength(1); expect(remote.days).toEqual({});
      const saved = storedStream().value;
      expect(saved.ackTotals.input).toBe(BOUND); expect(saved.sent).toEqual({});
      clock = NOW;
      const resumed = await history.backfill(options({ runtime: 'cursor' }), { ...remote.dependencies, deadlineAt: NOW + 1000 });
      expect(resumed.status).toBe('completed'); expect(remote.requests.map(request => request.totals.input)).toEqual([BOUND, counts.input]);
      expect(remote.days['2026-11-25']).toEqual(counts);
    } finally { time.mockRestore(); }
  });

  test('a committed stage with a lost response safely replays its lower floor, including legacy state with no ack field', async () => {
    const counts = { input: 70_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    const remote = receiver((_request, index) => { if (index === 1) throw Error('Simulated lost response'); });
    const first = await history.importCursor(csv(counts), options(), remote.dependencies);
    expect(first.status).toBe('pending'); expect(first.batchesFailed).toBe(1); expect(remote.lifetime.input).toBe(BOUND);
    const saved = storedStream(); expect(saved.value.ackTotals).toEqual(zero());
    delete saved.value.ackTotals; memory.internals.writePrivate(saved.file, saved.value);
    const retried = await history.backfill(options({ runtime: 'cursor' }), remote.dependencies);
    expect(retried.status).toBe('completed');
    expect(remote.requests.map(request => request.totals.input)).toEqual([BOUND, BOUND, counts.input]);
    expect(remote.requests[0]).toEqual(remote.requests[1]); expect(remote.growth).toEqual([BOUND, 0, 20_000_000_000]);
    expect(remote.days['2026-11-25']).toEqual(counts); expect(storedStream().value.ackTotals).toEqual(counts);
  });

  test('legacy accepted full-payload digests retain their acknowledgement without resending a large import', async () => {
    const counts = { input: 70_000_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }, remote = receiver(), file = csv(counts);
    await history.importCursor(file, options(), remote.dependencies);
    const saved = storedStream(); delete saved.value.ackTotals; memory.internals.writePrivate(saved.file, saved.value);
    const before = remote.requests.length;
    expect((await history.backfill(options({ runtime: 'cursor' }), remote.dependencies)).status).toBe('completed');
    expect(remote.requests).toHaveLength(before); expect(storedStream().value.ackTotals).toEqual(counts);
    csv({ ...counts, input: 80_000_000_000 });
    await history.backfill(options({ runtime: 'cursor' }), remote.dependencies);
    expect(remote.requests).toHaveLength(before + 1); expect(remote.growth.at(-1)).toBe(10_000_000_000);
  });

  test('invalid or ahead-of-source acknowledgement metadata fails closed before delivery', async () => {
    const counts = { input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }, remote = receiver();
    await history.importCursor(csv(counts), options(), remote.dependencies);
    const saved = storedStream(), before = remote.requests.length;
    for (const ackTotals of [{ ...zero(), input: 101 }, { ...zero(), output: -1 }, { ...zero(), input: '100' }, { input: 100 }]) {
      memory.internals.writePrivate(saved.file, { ...saved.value, ackTotals });
      await expect(history.backfill(options({ runtime: 'cursor' }), remote.dependencies)).rejects.toThrow('Token history state is invalid or unavailable.');
      expect(remote.requests).toHaveLength(before);
    }
  });
});

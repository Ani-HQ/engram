import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const worker = require('../shim/coding-activity-worker.js');
const PRIVATE = 'PRIVATE_TRANSCRIPT_OR_TOKEN_never_copy';
const pause = () => new Promise(resolve => setImmediate(resolve));

function fixture(overrides: any = {}) {
  let tick = 0;
  const writes: any[] = [], exits: number[] = [], timers: any[] = [], events: string[] = [];
  const dependencies: any = {
    now: () => 100000 + tick,
    monotonic: () => tick,
    setTimeout: (callback: () => void, duration: number) => { const timer = { callback, duration, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer: any) => { timer.cleared = true; },
    exit: (code: number) => { events.push('exit'); exits.push(code); },
    writeReceipt: (value: any) => { events.push('receipt'); writes.push(structuredClone(value)); },
    stdout: { write: (value: string, callback: () => void) => { events.push('stdout'); expect(value).not.toContain(PRIVATE); setImmediate(() => { events.push('drain'); callback(); }); return true; } },
    ...overrides,
  };
  return { dependencies, writes, exits, timers, events, advance: (value: number) => { tick += value; } };
}

describe('bounded scheduled coding worker', () => {
  test('awaits backfill and output drain then explicitly exits successfully', async () => {
    const f = fixture({ backfill: async (options: any) => { expect(options.summaryOnly).toBe(true); return { status: 'completed', files: 1, newCalls: 2, calls: 999, counts: { edits: 1, commands: 1 }, privateData: PRIVATE }; } });
    const pending = worker.runWorker({}, f.dependencies);
    await pause(); expect(f.exits).toEqual([]);
    const result = await pending;
    expect(result.code).toBe(0); expect(f.exits).toEqual([0]);
    expect(f.events.indexOf('drain')).toBeLessThan(f.events.indexOf('exit'));
    expect(f.timers[0].duration).toBe(45000); expect(f.timers[0].cleared).toBe(true);
    expect(result.receipt.result).toBe(worker.RESULT.completed); expect(result.receipt.newCalls).toBe(2);
    for (const unknown of ['streams', 'calls', 'edits', 'commands', 'reads', 'searches']) expect(Object.hasOwn(result.receipt, unknown)).toBe(false);
    expect(Object.values(result.receipt).every(value => Number.isSafeInteger(value) && Number(value) >= 0)).toBe(true);
    expect(JSON.stringify(f.writes)).not.toContain(PRIVATE);
  });

  test('throttles repeated scan writes while recording phase changes immediately', async () => {
    const f = fixture();
    f.dependencies.backfill = async (_: any, deps: any) => {
      expect(deps.deadlineAt).toBe(140000);
      expect(deps.scanDeadlineAt).toBe(125000);
      deps.onProgress({ phase: 'scan', files: 1, bytes: 20, raw: PRIVATE });
      f.advance(1000); deps.onProgress({ phase: 'scan', files: 2, bytes: 30 });
      f.advance(1999); deps.onProgress({ phase: 'scan', files: 3, bytes: 40 });
      expect(f.writes).toHaveLength(2);
      f.advance(1); deps.onProgress({ phase: 'scan', files: 4, bytes: 50 });
      deps.onProgress({ phase: 'flush', files: 4, bytes: 50 });
      deps.onProgress({ phase: PRIVATE, files: 10 });
      return { status: 'pending', files: 4, bytes: 50, calls: 2, batchesFailed: 1 };
    };
    const result = await worker.runWorker({}, f.dependencies);
    expect(f.writes.map(value => value.phase)).toEqual([worker.PHASE.start, worker.PHASE.scan, worker.PHASE.scan, worker.PHASE.flush, worker.PHASE.done]);
    expect(f.writes[2].files).toBe(4); expect(result.code).toBe(75); expect(result.receipt.result).toBe(worker.RESULT.pending);
    expect(JSON.stringify(f.writes)).not.toContain(PRIVATE);
  });

  test('an unresolved backfill exits at the watchdog and ignores late callbacks', async () => {
    let progress: any;
    const f = fixture({ backfill: (_: any, deps: any) => { progress = deps.onProgress; deps.onProgress({ phase: 'flush', files: 2, bytes: 99, newCalls: 1 }); return new Promise(() => {}); } });
    const pending = worker.runWorker({}, f.dependencies);
    await pause(); f.advance(45000); f.timers[0].callback();
    const result = await pending;
    expect(result.code).toBe(75); expect(result.receipt.phase).toBe(worker.PHASE.budget); expect(result.receipt.result).toBe(worker.RESULT.budget);
    expect(result.receipt.newCalls).toBe(1); expect(result.receipt.durationMs).toBe(45000);
    const count = f.writes.length; progress({ phase: 'scan', files: 99 }); expect(f.writes).toHaveLength(count); expect(f.exits).toEqual([75]);
  });

  test('a stalled stdout cannot hold a completed worker beyond its budget', async () => {
    const f = fixture({ backfill: async () => ({ status: 'completed', calls: 1 }), stdout: { write: () => true } });
    const pending = worker.runWorker({}, f.dependencies);
    await pause(); expect(f.exits).toEqual([]);
    f.advance(45000); f.timers[0].callback();
    expect((await pending).code).toBe(75); expect(f.exits).toEqual([75]);
  });

  test('failure metadata excludes raw errors and unavailable receipts prevent scanning', async () => {
    const failed = fixture({ backfill: async () => { throw new Error(PRIVATE); } });
    const result = await worker.runWorker({}, failed.dependencies);
    expect(result.code).toBe(1); expect(result.receipt.phase).toBe(worker.PHASE.failed); expect(result.receipt.result).toBe(worker.RESULT.failed);
    expect(JSON.stringify(failed.writes)).not.toContain(PRIVATE);
    let called = false;
    const noReceipt = fixture({ backfill: async () => { called = true; return { status: 'completed' }; }, writeReceipt: () => { throw new Error(PRIVATE); } });
    expect((await worker.runWorker({}, noReceipt.dependencies)).code).toBe(1); expect(called).toBe(false);
  });

  test('busy returns a deferred exit and unknown results cannot claim success', async () => {
    const busy = fixture({ backfill: async () => ({ status: 'busy' }) });
    expect((await worker.runWorker({}, busy.dependencies)).code).toBe(75);
    const unknown = fixture({ backfill: async () => ({ status: PRIVATE, raw: PRIVATE }) });
    expect((await worker.runWorker({}, unknown.dependencies)).code).toBe(1);
    expect(JSON.stringify(unknown.writes)).not.toContain(PRIVATE);
  });

  test('writes one bounded private numeric receipt and strictly reads it without repair', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-worker-test-')));
    const f = fixture({ backfill: async () => ({ status: 'completed', files: 3, newCalls: 4, arbitrary: PRIVATE }) });
    delete f.dependencies.writeReceipt;
    try {
      await worker.runWorker({ receiptRoot: root }, f.dependencies);
      const file = path.join(root, 'coding-activity-worker-last-run.json');
      const contents = readFileSync(file, 'utf8'); const data = JSON.parse(contents);
      expect(statSync(file).mode & 0o777).toBe(0o600); expect(contents.length).toBeLessThan(2048);
      expect(Object.values(data).every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)).toBe(true);
      expect(data.newCalls).toBe(4); expect(Object.keys(data)).toHaveLength(19); expect(contents).not.toContain(PRIVATE); expect(readdirSync(root)).toEqual(['coding-activity-worker-last-run.json']);
      expect(worker.readRunReceipt({ receiptRoot: root })).toEqual(data);
      for (const invalid of [{ ...data, arbitrary: PRIVATE }, { ...data, phase: 99 }, { ...data, newCalls: PRIVATE }, { ...data, deferred: 2 }, { ...data, startedAtMs: data.updatedAtMs + 1 }]) {
        writeFileSync(file, JSON.stringify(invalid)); expect(worker.readRunReceipt({ receiptRoot: root })).toBeNull();
      }
      writeFileSync(file, contents); chmodSync(file, 0o644); expect(worker.readRunReceipt({ receiptRoot: root })).toBeNull();
      chmodSync(file, 0o600); unlinkSync(file); const target = path.join(root, 'other.json'); writeFileSync(target, contents, { mode: 0o600 }); symlinkSync(target, file);
      expect(worker.readRunReceipt({ receiptRoot: root })).toBeNull(); expect(readFileSync(target, 'utf8')).toBe(contents);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

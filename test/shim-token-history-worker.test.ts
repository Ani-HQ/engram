import { describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const worker = require('../shim/token-history-worker.js');
const PRIVATE = 'PRIVATE_PROMPT_PATH_TOKEN_ERROR';
const pause = () => new Promise(resolve => setImmediate(resolve));
function fixture(extra: any = {}) {
  let elapsed = 0;
  const writes: any[] = [], exits: number[] = [], timers: any[] = [], events: string[] = [];
  const deps: any = { now: () => 100000 + elapsed, monotonic: () => elapsed,
    setTimeout: (callback: any, duration: number) => { const timer = { callback, duration, cleared: false }; timers.push(timer); return timer; },
    clearTimeout: (timer: any) => { timer.cleared = true; }, exit: (code: number) => { events.push('exit'); exits.push(code); },
    writeReceipt: (value: any) => { events.push('receipt'); writes.push(structuredClone(value)); },
    stdout: { write: (value: string, callback: any) => { expect(value).not.toContain(PRIVATE); events.push('stdout'); setImmediate(() => { events.push('drain'); callback(); }); return true; } }, ...extra };
  return { deps, writes, exits, timers, events, advance: (ms: number) => { elapsed += ms; } };
}
describe('bounded token usage worker', () => {
  test('separates scan/delivery/watchdog budgets and drains numeric output before explicit completion', async () => {
    const f = fixture({ backfill: async (options: any, deps: any) => {
      expect(f.writes[0].phase).toBe(worker.PHASE.start); expect(options.summaryOnly).toBe(true);
      expect(deps.scanDeadlineAt).toBe(125000); expect(deps.deadlineAt).toBe(140000);
      return { status: 'completed', files: 2, bytes: 128, partial: 1, batchesSent: 1, sessions: 999, tokens: 999, counts: { input: 999 }, prompt: PRIVATE };
    } });
    const pending = worker.runWorker({}, f.deps); await pause(); expect(f.exits).toEqual([]);
    const result = await pending;
    expect(result.code).toBe(0); expect(f.exits).toEqual([0]); expect(f.timers[0].duration).toBe(45000); expect(f.timers[0].cleared).toBe(true);
    expect(f.events.indexOf('drain')).toBeLessThan(f.events.indexOf('exit'));
    expect(result.receipt.files).toBe(2); expect(result.receipt.partial).toBe(1); expect(Object.keys(result.receipt)).toHaveLength(17);
    for (const unknown of ['sessions', 'tokens', 'counts', 'input', 'output', 'newCalls', 'prompt']) expect(result.receipt).not.toHaveProperty(unknown);
    expect(Object.values(result.receipt).every(value => Number.isSafeInteger(value) && Number(value) >= 0)).toBe(true);
  });

  test('throttles same-phase receipts and immediately persists a changed phase', async () => {
    const f = fixture(); f.deps.backfill = async (_: any, deps: any) => {
      deps.onProgress({ phase: 'scan', files: 1 }); f.advance(2999); deps.onProgress({ phase: 'scan', files: 2 }); expect(f.writes).toHaveLength(2);
      f.advance(1); deps.onProgress({ phase: 'scan', files: 3 }); deps.onProgress({ phase: 'flush', files: 3 });
      deps.onProgress({ phase: PRIVATE, files: 99 }); return { status: 'pending', files: 3, batchesFailed: 1 };
    };
    const result = await worker.runWorker({}, f.deps);
    expect(f.writes.map(value => value.phase)).toEqual([1, 3, 3, 4, 6]); expect(result.code).toBe(75); expect(result.receipt.result).toBe(worker.RESULT.pending);
    expect(JSON.stringify(f.writes)).not.toContain(PRIVATE);
  });

  test('a never-settling backfill or stdout still exits at45 seconds without waiting for ambient handles', async () => {
    for (const blocked of ['backfill', 'stdout']) {
      let progress: any;
      const f = fixture({ backfill: (_: any, deps: any) => { progress = deps.onProgress; deps.onProgress({ phase: 'flush', files: 4 }); return blocked === 'backfill' ? new Promise(() => {}) : Promise.resolve({ status: 'completed', files: 4 }); }, ...(blocked === 'stdout' ? { stdout: { write: () => true } } : {}) });
      const pending = worker.runWorker({}, f.deps); await pause(); f.advance(45000); f.timers[0].callback();
      const result = await pending; expect(result.code).toBe(75); expect(result.receipt.phase).toBe(worker.PHASE.budget); expect(result.receipt.deferred).toBe(1); expect(f.exits).toEqual([75]);
      const count = f.writes.length; progress({ phase: 'scan', files: 999 }); expect(f.writes).toHaveLength(count);
    }
  });

  test('busy, unknown and throwing backfills cannot claim successful delivery or expose errors', async () => {
    for (const [status, code] of [['busy', 75], [PRIVATE, 1]]) {
      const f = fixture({ backfill: async () => ({ status, error: PRIVATE }) }); expect((await worker.runWorker({}, f.deps)).code).toBe(code); expect(JSON.stringify(f.writes)).not.toContain(PRIVATE);
    }
    const f = fixture({ backfill: async () => { throw new Error(PRIVATE); } });
    expect((await worker.runWorker({}, f.deps)).receipt.result).toBe(worker.RESULT.failed); expect(f.exits).toEqual([1]); expect(JSON.stringify(f.writes)).not.toContain(PRIVATE);
  });

  test('first private receipt precedes backfill and is separate from the coding worker receipt', async () => {
    const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-worker-'))), data = path.join(home, 'data');
    const options = { home, environment: { HOME: home, XDG_DATA_HOME: data } };
    const receiptFile = path.join(data, 'engram-mcp', 'token-history-worker-last-run.json');
    const f = fixture({ backfill: async () => { expect(JSON.parse(readFileSync(receiptFile, 'utf8')).phase).toBe(worker.PHASE.start); return { status: 'completed', files: 2, bytes: 50 }; } });
    delete f.deps.writeReceipt;
    try {
      await worker.runWorker(options, f.deps); const value = worker.readRunReceipt(options);
      expect(value.files).toBe(2); expect(value.bytes).toBe(50); expect(statSync(receiptFile).mode & 0o777).toBe(0o600); expect(statSync(receiptFile).size).toBeLessThan(2048);
      const coding = require('../shim/coding-activity-worker.js'); expect(coding.readRunReceipt(options)).toBeNull();
      for (const bad of [{ ...value, token: PRIVATE }, { ...value, sessions: 0 }, { ...value, deferred: true }, { ...value, phase: 99 }]) { writeFileSync(receiptFile, JSON.stringify(bad)); expect(worker.readRunReceipt(options)).toBeNull(); }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test('unavailable receipt storage prevents unobservable scheduled work', async () => {
    let called = false;
    const f = fixture({ writeReceipt: () => { throw new Error(PRIVATE); }, backfill: async () => { called = true; return { status: 'completed' }; } });
    expect((await worker.runWorker({}, f.deps)).code).toBe(1); expect(called).toBe(false);
  });
});

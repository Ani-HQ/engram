'use strict';

// Bounded scheduled local-count worker; installed in an immutable runtime.
// Scheduled counts never create agent lifecycle/working/completed reports.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const WATCHDOG_MS = 45000;
const BACKFILL_BUDGET_MS = 40000;
const SCAN_BUDGET_MS = 25000;
const PROGRESS_INTERVAL_MS = 3000;
const PHASE = Object.freeze({ start: 1, discover: 2, scan: 3, flush: 4, snapshot: 5, done: 6, budget: 7, failed: 8 });
const RESULT = Object.freeze({ running: 0, completed: 1, pending: 2, busy: 3, budget: 4, failed: 5 });
const COUNTERS = ['files', 'bytes', 'newCalls', 'duplicateCalls', 'skippedRecords', 'skippedUnbound', 'skippedOutsideProject', 'skippedRouteChanged', 'skippedIdentityUnavailable', 'batchesSent', 'batchesFailed'];
const MAX_NUMBER = Number.MAX_SAFE_INTEGER;
const number = value => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, MAX_NUMBER) : 0;

// A closed numeric-only object; never serialize a caller's result or error.
function metadata(source = {}) {
  const result = {};
  for (const key of COUNTERS) result[key] = number(source[key]);
  result.deferred = source.deferred === true ? 1 : 0;
  return result;
}
function receiptFile(options = {}) {
  if (options.receiptRoot) {
    if (!path.isAbsolute(options.receiptRoot)) throw new Error('Invalid worker receipt root.');
    return path.join(options.receiptRoot, 'coding-activity-worker-last-run.json');
  }
  const environment = options.environment || process.env;
  const home = options.home || environment.HOME || os.homedir();
  const data = environment.XDG_DATA_HOME || path.join(home, '.local', 'share');
  if (!path.isAbsolute(home) || !path.isAbsolute(data)) throw new Error('Invalid worker receipt root.');
  // Keep observability beside the immutable runtime. A slow count-cache
  // filesystem must not prevent the initial phase receipt from being written.
  return path.join(data, 'engram-mcp', 'coding-activity-worker-last-run.json');
}

/** Closed, bounded metadata only; status reads never create or repair files. */
function readRunReceipt(options = {}) {
  let descriptor;
  try {
    const file = receiptFile(options);
    require('./memory').internals.noLinks(file);
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2048 || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) return null;
    const value = JSON.parse(fs.readFileSync(descriptor, 'utf8'));
    const names = ['version', 'phase', 'result', 'startedAtMs', 'updatedAtMs', 'finishedAtMs', 'durationMs', ...Object.keys(metadata())];
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== names.length || names.some(name => !Object.hasOwn(value, name) || !Number.isSafeInteger(value[name]) || value[name] < 0)) return null;
    if (value.version !== 1 || !Object.values(PHASE).includes(value.phase) || !Object.values(RESULT).includes(value.result) || value.deferred > 1 || value.updatedAtMs < value.startedAtMs || (value.finishedAtMs && value.finishedAtMs < value.startedAtMs)) return null;
    return value;
  } catch { return null; }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

function defaultWriter(options, dependencies) {
  const memory = dependencies.memory || require('./memory');
  const receipt = receiptFile(options);
  // Existing writer refuses symlink paths, owns its private directory, and
  // replaces a 0600 temporary file atomically. No transcript data is accepted.
  return value => memory.internals.writePrivate(receipt, value);
}

function runWorker(options = {}, dependencies = {}) {
  const now = dependencies.now || Date.now;
  const monotonic = dependencies.monotonic || (() => performance.now());
  const schedule = dependencies.setTimeout || setTimeout;
  const cancel = dependencies.clearTimeout || clearTimeout;
  const exit = dependencies.exit || (code => process.exit(code));
  const stdout = dependencies.stdout || process.stdout;
  let writer;
  const startedAtMs = number(now());
  const startedMono = monotonic();
  let state = { version: 1, phase: PHASE.start, result: RESULT.running, startedAtMs, updatedAtMs: startedAtMs, finishedAtMs: 0, durationMs: 0, ...metadata() };
  let lastWriteMono = -Infinity, lastWritePhase = 0, active = true, exited = false, timer;

  function persist(phase, result, values, terminal = false, force = false) {
    const elapsed = Math.max(0, Math.floor(monotonic() - startedMono));
    const wall = Math.max(startedAtMs, number(now()));
    state = { ...state, ...(values ? metadata(values) : {}), phase, result, updatedAtMs: wall, durationMs: number(elapsed), finishedAtMs: terminal ? wall : 0 };
    if (result === RESULT.budget) state.deferred = 1;
    const tick = monotonic();
    if (!force && phase === lastWritePhase && tick - lastWriteMono < PROGRESS_INTERVAL_MS) return;
    writer(state);
    lastWriteMono = tick; lastWritePhase = phase;
  }

  return new Promise(resolve => {
    function exitNow(code) {
      if (exited) return;
      exited = true; active = false; cancel(timer);
      try { exit(code); } finally { resolve({ code, receipt: state }); }
    }

    // Keep this timer referenced: a never-settled promise by itself does not
    // keep Node alive. Atomic collector writes precede every durable cursor;
    // forced exit leaves unsent batches for an exact cumulative retry.
    timer = schedule(() => {
      if (exited) return;
      active = false;
      try { persist(PHASE.budget, RESULT.budget, null, true, true); } catch {}
      // Do not wait on stdout/network/resolver cleanup beyond this watchdog.
      exitNow(75);
    }, WATCHDOG_MS);

    function drain() {
      return new Promise(resolveDrain => {
        try { stdout.write(`${JSON.stringify(state)}\n`, () => resolveDrain()); }
        catch { resolveDrain(); }
      });
    }

    function progress(value) {
      if (!active || !value || !Object.hasOwn(PHASE, value.phase) || !['discover', 'scan', 'flush', 'snapshot'].includes(value.phase)) return;
      persist(PHASE[value.phase], RESULT.running, value);
    }

    Promise.resolve().then(async () => {
      // A failed receipt path prevents unobservable scheduled work. Error
      // messages, stack traces, source paths and the raw summary stay local
      // in memory and are never printed or copied into the receipt.
      writer = dependencies.writeReceipt || defaultWriter(options, dependencies);
      persist(PHASE.start, RESULT.running, null, false, true);
      const backfill = dependencies.backfill || require('./coding-activity').backfill;
      const result = await backfill({ ...options, summaryOnly: true }, {
        ...dependencies.backfillDependencies,
        deadlineAt: startedAtMs + BACKFILL_BUDGET_MS,
        scanDeadlineAt: startedAtMs + SCAN_BUDGET_MS,
        onProgress: progress,
      });
      if (exited) return;
      active = false;
      const status = result?.status;
      const code = status === 'completed' ? 0 : ['pending', 'busy'].includes(status) ? 75 : 1;
      const terminal = status === 'completed' ? RESULT.completed : status === 'pending' ? RESULT.pending : status === 'busy' ? RESULT.busy : RESULT.failed;
      persist(PHASE.done, terminal, result, true, true);
      await drain();
      exitNow(code);
    }).catch(async () => {
      if (exited) return;
      active = false;
      try { persist(PHASE.failed, RESULT.failed, null, true, true); } catch {}
      await drain();
      exitNow(1);
    });
  });
}

if (require.main === module) {
  // The launchd job passes exactly node + this immutable worker path; no
  // credential, command, arbitrary script or transcript path in argv.
  if (process.argv.length !== 2) process.exit(64);
  void runWorker();
}

module.exports = { runWorker, readRunReceipt, metadata, WATCHDOG_MS, BACKFILL_BUDGET_MS, SCAN_BUDGET_MS, PROGRESS_INTERVAL_MS, PHASE, RESULT };

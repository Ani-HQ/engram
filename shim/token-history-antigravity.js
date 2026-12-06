'use strict';

// The native compact transcript publishes per-generation ModelUsageStats on
// planner responses and compaction checkpoints. Both have distinct native
// model_api_content_id values. Input excludes cache reads; output already
// includes thinking. Never read the full transcript or segment copies.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { openOwned } = require('./token-history-readers');

const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const LIMIT = 1e12;
const MAX_RECORDS = 50000;
const HASH = /^[a-f0-9]{64}$/;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const NATIVE_PATH = new RegExp(`^\\.gemini/(antigravity|antigravity-cli)/brain/(${UUID})/\\.system_generated/logs/transcript\\.jsonl$`, 'i');
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMIT;
const knownCounts = value => value && COUNTERS.every(key => validCount(value[key]));
const modelOf = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._/-]{0,79}$/.test(value) ? value : null;

function nowOf(value) {
  const input = typeof value === 'function' ? value() : value;
  const now = input instanceof Date ? input.getTime() : typeof input === 'number' ? input : Date.now();
  return Number.isFinite(now) ? now : Date.now();
}
function dayOf(value, now) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
  if (year < 2000 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
  const zone = match[7];
  if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at >= Date.UTC(2000, 0, 1) && at <= now ? new Date(at).toISOString().slice(0, 10) : null;
}
function fresh(file, session) {
  return { version: 1, harness: 'antigravity', file: sha(file), session, offset: 0, skip: false, head: null, tail: null,
    signature: null, complete: false, records: {}, recordCount: 0, totals: zero(), days: {}, hasUsage: false, cwd: null, model: null, skipped: 0, partial: 0 };
}
function reject(state) { state.skipped++; state.partial = 1; }
function addRecord(state, id, counts, day) {
  const previous = state.records[id];
  if (!previous && state.recordCount >= MAX_RECORDS) { reject(state); return; }
  const after = Object.fromEntries(COUNTERS.map(key => [key, Math.max(previous?.counts[key] || 0, counts[key])]));
  const growth = Object.fromEntries(COUNTERS.map(key => [key, after[key] - (previous?.counts[key] || 0)]));
  if (COUNTERS.some(key => state.totals[key] + growth[key] > LIMIT)) { reject(state); return; }
  const originalDay = previous ? previous.day : day;
  state.records[id] = { counts: after, day: originalDay };
  if (!previous) state.recordCount++;
  for (const key of COUNTERS) state.totals[key] += growth[key];
  if (originalDay) {
    state.days[originalDay] ||= zero();
    for (const key of COUNTERS) state.days[originalDay][key] += growth[key];
  }
  state.hasUsage = true;
}
function stateOf(file, session, prior, now) {
  const state = fresh(file, session);
  if (!prior || prior.version !== 1 || prior.harness !== 'antigravity' || prior.file !== state.file || prior.session !== session) return state;
  for (const key of ['head', 'tail']) if (typeof prior[key] === 'string' && HASH.test(prior[key])) state[key] = prior[key];
  for (const key of ['ino', 'dev']) if (typeof prior[key] === 'string' && /^\d{1,40}$/.test(prior[key])) state[key] = prior[key];
  if (Number.isSafeInteger(prior.offset) && prior.offset >= 0) state.offset = prior.offset;
  if (typeof prior.signature === 'string' && /^[0-9:]{1,300}$/.test(prior.signature)) state.signature = prior.signature;
  state.skip = prior.skip === true; state.complete = prior.complete === true; state.model = modelOf(prior.model);
  if (Number.isSafeInteger(prior.skipped) && prior.skipped >= 0) state.skipped = prior.skipped;
  state.partial = prior.partial === 1 ? 1 : 0;
  if (Number.isSafeInteger(prior.gapBudget) && prior.gapBudget > 0) state.gapBudget = prior.gapBudget;
  if (prior.records && typeof prior.records === 'object' && !Array.isArray(prior.records)) {
    for (const [id, record] of Object.entries(prior.records).slice(0, MAX_RECORDS)) {
      if (!HASH.test(id) || !knownCounts(record?.counts)) continue;
      const day = typeof record.day === 'string' && dayOf(`${record.day}T00:00:00Z`, now) === record.day ? record.day : null;
      addRecord(state, id, record.counts, day);
    }
  }
  return state;
}
function result(state, bytes = 0) {
  return { state, session: state.session, cwd: null, model: state.model, totals: { ...state.totals },
    days: Object.entries(state.days).sort(([a], [b]) => a.localeCompare(b)).map(([date, counts]) => ({ date, ...counts })),
    hasUsage: state.hasUsage, complete: state.complete, bytes, skipped: state.skipped, partial: state.partial };
}
function fingerprint(descriptor, end) {
  const length = Math.min(128, end), buffer = Buffer.alloc(length);
  return length && fs.readSync(descriptor, buffer, 0, length, end - length) === length ? sha(buffer) : null;
}
function readLine(state, line, now) {
  let entry;
  try { entry = JSON.parse(line); } catch { reject(state); return; }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { reject(state); return; }
  if (!['PLANNER_RESPONSE', 'CHECKPOINT'].includes(entry.type)) return;
  if (entry.source !== (entry.type === 'PLANNER_RESPONSE' ? 'MODEL' : 'SYSTEM')) { reject(state); return; }
  // A model response may still be running. Only its emitted numeric usage is
  // evidence; missing counts remain unavailable, never estimated from content.
  if (!Object.hasOwn(entry, 'input_tokens') && !Object.hasOwn(entry, 'output_tokens') && !Object.hasOwn(entry, 'cache_read_tokens')) return;
  const counts = { input: entry.input_tokens, output: entry.output_tokens, cacheRead: entry.cache_read_tokens, cacheWrite: entry.cache_write_tokens ?? 0 };
  if (!Number.isSafeInteger(entry.step_index) || entry.step_index < 0 || !knownCounts(counts)) { reject(state); return; }
  const day = dayOf(entry.created_at, now);
  if (!day) reject(state); // Trustworthy numeric usage can remain undated.
  state.model = modelOf(entry.model) || state.model;
  addRecord(state, sha(`${state.session}:step:${entry.step_index}`), counts, day);
}

/** Read one bounded portion of a canonical native compact transcript. */
function readSnapshot(harness, file, prior, options = {}) {
  if (harness !== 'antigravity') throw new Error('Unsupported token history format.');
  const home = options.home || fs.realpathSync(process.env.HOME || os.homedir());
  const relative = typeof file === 'string' ? path.relative(home, file).split(path.sep).join('/') : '';
  const native = NATIVE_PATH.exec(relative);
  const session = native ? sha(`antigravity:${native[2].toLowerCase()}`) : null;
  const now = nowOf(options.now), state = stateOf(typeof file === 'string' ? file : '', session, prior, now);
  if (!native) { reject(state); return result(state); }
  const budget = Math.max(1, Math.min(32 * 1024 * 1024, Number.isSafeInteger(options.maxBytes) ? options.maxBytes : 8 * 1024 * 1024));
  const opened = openOwned(file, { home, extensions: ['.jsonl'] });
  if (!opened) { reject(state); state.complete = false; return result(state); }
  const { descriptor, stat, signature } = opened;
  try {
    if (state.signature === signature && state.complete && !(state.gapBudget && budget > state.gapBudget)) return result(state);
    const size = Number(stat.size), head = fingerprint(descriptor, Math.min(128, size));
    if (size < state.offset || state.ino !== String(stat.ino) || state.dev !== String(stat.dev) ||
        (state.head && state.head !== head) || (state.tail && state.tail !== fingerprint(descriptor, state.offset)) ||
        (state.complete && state.signature !== signature && size === state.offset) || (state.gapBudget && budget > state.gapBudget)) {
      state.offset = 0; state.skip = false; state.head = null; state.tail = null; delete state.gapBudget;
    }
    state.ino = String(stat.ino); state.dev = String(stat.dev); if (size >= 128) state.head = head;
    const length = Math.min(budget, Math.max(0, size - state.offset));
    if (!length) { state.complete = !state.skip; state.signature = signature; return result(state); }
    const buffer = Buffer.alloc(length), bytes = fs.readSync(descriptor, buffer, 0, length, state.offset), chunk = buffer.subarray(0, bytes);
    let start = 0;
    if (state.skip) {
      const newline = chunk.indexOf(10);
      if (newline < 0) { state.offset += bytes; state.tail = fingerprint(descriptor, state.offset); state.complete = false; return result(state, bytes); }
      start = newline + 1; state.skip = false;
    }
    const last = chunk.lastIndexOf(10);
    if (last >= start) {
      for (const line of chunk.subarray(start, last + 1).toString('utf8').split('\n')) if (line) readLine(state, line, now);
      state.offset += last + 1;
    } else if (start) state.offset += start;
    else if (bytes === budget) { state.offset += bytes; state.skip = true; state.gapBudget = budget; reject(state); }
    state.tail = fingerprint(descriptor, state.offset); state.complete = state.offset >= size && !state.skip; state.signature = signature;
    return result(state, bytes);
  } finally { fs.closeSync(descriptor); }
}

module.exports = { readSnapshot };

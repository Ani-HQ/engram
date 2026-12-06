'use strict';

// Metadata-only readers. Native IDs are hashed before entering persisted state;
// prompts, responses, arguments and tool results are never retained or returned.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');

const HARNESSES = new Set(['claude-code', 'codex', 'gemini', 'pi']);
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const DEFAULT_BYTES = 8 * 1024 * 1024;
const MAX_BYTES = 32 * 1024 * 1024;
const LIMIT = 1e12;
const HASH = /^[a-f0-9]{64}$/;
const UUID = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMIT;
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(value);
const validCwd = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !value.includes('\0') ? path.resolve(value) : null;
const validModel = value => typeof value === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(value) ? value : null;
const plus = (a, b) => { for (const key of COUNTERS) a[key] += b[key]; return a; };
const max = (a, b) => Object.fromEntries(COUNTERS.map(key => [key, Math.max(a[key], b[key])]));
const delta = (a, b) => Object.fromEntries(COUNTERS.map(key => [key, Math.max(0, a[key] - b[key])]));
const knownCounts = value => value && COUNTERS.every(key => validCount(value[key]));
const copyCounts = value => Object.fromEntries(COUNTERS.map(key => [key, value[key]]));

/** An owned regular file under home, never through a symbolic-link segment. */
function openOwned(file, options = {}) {
  let descriptor;
  try {
    const home = options.home || fs.realpathSync(process.env.HOME || os.homedir());
    if (typeof file !== 'string' || file.length > 4096 || !path.isAbsolute(file) || path.resolve(file) !== file || !file.startsWith(`${home}${path.sep}`) || file.includes('\0')) return null;
    if (options.extensions && !options.extensions.some(extension => file.endsWith(extension))) return null;
    let current = path.parse(file).root;
    for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part);
      if (fs.lstatSync(current).isSymbolicLink()) return null;
    }
    // Reject devices/FIFOs before opening; nonblocking also closes the race
    // where a regular file is replaced by a FIFO between lstat and open.
    if (!fs.lstatSync(file).isFile()) return null;
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER) || (process.getuid && stat.uid !== BigInt(process.getuid()))) { fs.closeSync(descriptor); return null; }
    const signature = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].map(key => String(stat[key])).join(':');
    return { descriptor, stat, signature };
  } catch { if (descriptor !== undefined) fs.closeSync(descriptor); return null; }
}

function nowOf(value) {
  const input = typeof value === 'function' ? value() : value;
  const at = input instanceof Date ? input.getTime() : typeof input === 'number' ? input : Date.now();
  return Number.isFinite(at) ? at : Date.now();
}
function dayOf(value, now) {
  let at;
  if (typeof value === 'number') at = value;
  else {
    if (typeof value !== 'string' || value.length > 40) return null;
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.exec(value);
    if (!match) return null;
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number);
    if (year < 2000 || month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || hour > 23 || minute > 59 || second > 59) return null;
    const zone = match[7];
    if (zone !== 'Z' && (Number(zone.slice(1, 3)) > 23 || Number(zone.slice(4, 6)) > 59)) return null;
    at = Date.parse(value);
  }
  if (!Number.isFinite(at) || at < Date.UTC(2000, 0, 1) || at > now) return null;
  return new Date(at).toISOString().slice(0, 10);
}
function fingerprint(descriptor, position) {
  const length = Math.min(128, position), buffer = Buffer.alloc(length);
  return length && fs.readSync(descriptor, buffer, 0, length, position - length) === length ? sha(buffer) : null;
}
function fresh(harness, file) {
  return { version: 1, harness, file: sha(file), offset: 0, skip: false, head: null, tail: null, signature: null, complete: false,
    session: null, cwd: null, model: null, records: {}, totals: zero(), days: {}, hasUsage: false, skipped: 0, partial: 0, context: {} };
}
function stateOf(harness, file, prior) {
  if (!prior || prior.version !== 1 || prior.harness !== harness || prior.file !== sha(file) || !knownCounts(prior.totals) || !prior.records || !prior.days || !prior.context) return fresh(harness, file);
  if (prior.hasUsage && !HASH.test(prior.session)) return fresh(harness, file);
  if (Object.entries(prior.records).some(([key, item]) => !HASH.test(key) || !item || !knownCounts(item.counts) || (item.day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(item.day))) || Object.entries(prior.days).some(([day, counts]) => !/^\d{4}-\d{2}-\d{2}$/.test(day) || !knownCounts(counts))) return fresh(harness, file);
  const state = fresh(harness, file);
  for (const key of ['offset', 'skipped']) if (Number.isSafeInteger(prior[key]) && prior[key] >= 0) state[key] = prior[key];
  for (const key of ['head', 'tail', 'session']) if (HASH.test(prior[key])) state[key] = prior[key];
  for (const key of ['ino', 'dev']) if (typeof prior[key] === 'string' && /^\d{1,30}$/.test(prior[key])) state[key] = prior[key];
  if (typeof prior.signature === 'string' && /^\d{1,30}(?::\d{1,30}){5}$/.test(prior.signature)) state.signature = prior.signature;
  if (Number.isSafeInteger(prior.gapBudget) && prior.gapBudget >= 1 && prior.gapBudget <= MAX_BYTES) state.gapBudget = prior.gapBudget;
  for (const key of ['skip', 'complete', 'hasUsage']) state[key] = prior[key] === true;
  state.partial = prior.partial === 1 ? 1 : 0;
  state.cwd = validCwd(prior.cwd); state.model = validModel(prior.model);
  state.records = Object.fromEntries(Object.entries(prior.records).map(([key, item]) => [key, { counts: copyCounts(item.counts), day: item.day }]));
  state.days = Object.fromEntries(Object.entries(prior.days).map(([day, counts]) => [day, copyCounts(counts)]));
  state.totals = copyCounts(prior.totals);
  for (const key of ['current', 'agent']) if (HASH.test(prior.context[key]) || (key === 'agent' && prior.context[key] === 'main')) state.context[key] = prior.context[key];
  for (const key of ['ownSeen', 'ambiguous', 'fork']) if (prior.context[key] === true) state.context[key] = true;
  if (typeof prior.context.lastDay === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(prior.context.lastDay)) state.context.lastDay = prior.context.lastDay;
  if (knownCounts(prior.context.inherited)) state.context.inherited = copyCounts(prior.context.inherited);
  return state;
}
function reject(state) { state.skipped++; state.partial = 1; }
function identify(state, session) {
  if (state.session && state.session !== session) {
    state.records = {}; state.totals = zero(); state.days = {}; state.hasUsage = false;
  }
  state.session = session;
}
function addDay(state, day, counts) {
  if (!day || !COUNTERS.some(key => counts[key] > 0)) return;
  if (!state.days[day]) state.days[day] = zero();
  plus(state.days[day], counts);
}
function record(state, id, counts, day) {
  const key = sha(id), previous = state.records[key];
  const before = previous ? previous.counts : zero(), after = max(before, counts), growth = delta(after, before);
  const originalDay = previous ? previous.day : day;
  state.records[key] = { counts: after, day: originalDay };
  plus(state.totals, growth); addDay(state, originalDay, growth); state.hasUsage = true;
}
function result(state, bytes = 0) {
  return { state, session: state.session, cwd: state.cwd, model: state.model, totals: { ...state.totals },
    days: Object.entries(state.days).sort(([a], [b]) => a.localeCompare(b)).map(([date, counts]) => ({ date, ...counts })),
    hasUsage: state.hasUsage, complete: state.complete, bytes, skipped: state.skipped, partial: state.partial };
}
function claude(state, entry, agent, now) {
  if (validCwd(entry.cwd) && !state.cwd) state.cwd = validCwd(entry.cwd);
  const native = validId(entry.sessionId) ? entry.sessionId : null;
  const itemAgent = validId(entry.agentId) ? entry.agentId : null;
  // Legacy hooks can carry subagent transcript counts under the native parent
  // session. Keep that same lifetime identity and let the collector union the
  // provider message-ID records across parent/child files exactly once.
  if (native && !state.session) identify(state, sha(`claude-code:${native}`));
  if (entry.type !== 'assistant' || !entry.message?.usage) return;
  const message = entry.message;
  if (!state.context.agent && itemAgent && !agent && !native) { reject(state); return; }
  if (!state.context.agent) state.context.agent = agent ? sha(agent) : itemAgent ? sha(itemAgent) : 'main';
  if ((agent && itemAgent && agent !== itemAgent) || (itemAgent ? sha(itemAgent) : agent ? sha(agent) : 'main') !== state.context.agent) { reject(state); return; }
  if (native) identify(state, sha(`claude-code:${native}`));
  if (!state.session || !validId(message.id)) { reject(state); return; }
  const usage = message.usage;
  const counts = { input: usage.input_tokens, output: usage.output_tokens, cacheRead: usage.cache_read_input_tokens ?? 0, cacheWrite: usage.cache_creation_input_tokens ?? 0 };
  if (!knownCounts(counts)) { reject(state); return; }
  state.model = validModel(message.model) || state.model;
  record(state, message.id, counts, dayOf(entry.timestamp, now));
}
function codexCounts(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_tokens, output = usage.output_tokens, read = usage.cached_input_tokens ?? 0, write = usage.cache_write_input_tokens ?? 0;
  if (![input, output, read, write].every(validCount) || input < read + write) return null;
  return { input: input - read - write, output, cacheRead: read, cacheWrite: write };
}
function codex(state, entry, target, now) {
  const payload = entry.payload;
  if (entry.type === 'session_meta' && payload && validId(payload.id)) {
    const session = sha(`codex:${payload.id}`);
    state.context.current = session;
    if (!state.session) identify(state, target || session);
    if (session === state.session) {
      if (validCwd(payload.cwd) && !state.cwd) state.cwd = validCwd(payload.cwd);
      state.context.ownSeen = true;
    } else if (!target) { state.context.ambiguous = true; reject(state); }
    return;
  }
  if (entry.type === 'turn_context' && state.context.current === state.session) {
    state.model = validModel(payload?.model) || state.model;
    if (!state.cwd && validCwd(payload?.cwd)) state.cwd = validCwd(payload.cwd);
  }
  if (entry.type !== 'event_msg' || payload?.type !== 'token_count' || !payload.info) return;
  const counts = codexCounts(payload.info.total_token_usage);
  if (!counts) { reject(state); return; }
  if (state.context.current !== state.session) {
    if (target && !state.context.ownSeen) state.context.inherited = counts;
    return;
  }
  if (!state.session || state.context.ambiguous) { reject(state); return; }
  let baseline = state.context.inherited || zero();
  if (!state.hasUsage && COUNTERS.some(key => counts[key] < baseline[key])) {
    // A child may reset its counter, or a provider may rewrite its buckets.
    // Neither proves that the whole first vector belongs to the child. Keep
    // only its known last call and subsequent observed cumulative growth.
    const last = codexCounts(payload.info.last_token_usage);
    const known = last ? Object.fromEntries(COUNTERS.map(key => [key, Math.min(counts[key], last[key])])) : zero();
    baseline = delta(counts, known); state.context.inherited = baseline; reject(state);
  }
  const owned = delta(counts, baseline), before = state.totals, after = max(before, owned), growth = delta(after, before);
  const day = dayOf(entry.timestamp, now);
  if (!state.hasUsage || state.context.lastDay !== day) {
    // The first retained cumulative report may include calls absent from this
    // log. Across a UTC-day boundary, intervening growth may span both days.
    // Date only the known final call in either case; leave the rest undated.
    const last = codexCounts(payload.info.last_token_usage);
    if (last) addDay(state, day, Object.fromEntries(COUNTERS.map(key => [key, Math.min(growth[key], last[key])])));
  } else addDay(state, day, growth);
  state.context.lastDay = day;
  state.totals = after; state.hasUsage = true;
}
function pi(state, entry, now) {
  if (entry.type === 'session') {
    if (!validId(entry.id) || ![2, 3].includes(entry.version)) { reject(state); return; }
    identify(state, sha(`pi:${entry.id}`));
    if (validCwd(entry.cwd)) state.cwd = validCwd(entry.cwd);
    if (typeof entry.parentSession === 'string' && entry.parentSession) { state.context.fork = true; reject(state); }
    return;
  }
  if (entry.type !== 'message' || entry.message?.role !== 'assistant' || !entry.message.usage) return;
  if (state.context.fork || !state.session || !validId(entry.id)) { reject(state); return; }
  const message = entry.message, usage = message.usage;
  const counts = Object.fromEntries(COUNTERS.map(key => [key, usage[key]]));
  if (!knownCounts(counts) || (usage.totalTokens !== undefined && (!validCount(usage.totalTokens) || usage.totalTokens !== COUNTERS.reduce((sum, key) => sum + counts[key], 0)))) { reject(state); return; }
  state.model = validModel(message.model) || state.model;
  record(state, entry.id, counts, dayOf(entry.timestamp, now) || dayOf(message.timestamp, now));
}
function gemini(state, conversation, now) {
  if (!conversation || !validId(conversation.sessionId) || !Array.isArray(conversation.messages)) { reject(state); return false; }
  identify(state, sha(`gemini:${conversation.sessionId}`));
  for (const message of conversation.messages) {
    if (!message || message.type !== 'gemini' || !message.tokens) continue;
    const usage = message.tokens;
    const values = ['input', 'output', 'cached', 'thoughts', 'tool', 'total'].map(key => usage[key]);
    const [input, output, cached, thoughts, tool, total] = values;
    if (!validId(message.id) || !values.every(validCount) || cached > input || total !== input + output + thoughts + tool) { reject(state); continue; }
    const counts = { input: input - cached + tool, output: output + thoughts, cacheRead: cached, cacheWrite: 0 };
    state.model = validModel(message.model) || state.model;
    record(state, message.id, counts, dayOf(message.timestamp, now));
  }
  return true;
}

function readSnapshot(harness, file, prior, options = {}) {
  if (!HARNESSES.has(harness)) throw new Error('Unsupported token history format.');
  const state = stateOf(harness, file, prior), now = nowOf(options.now);
  const budget = Math.max(1, Math.min(MAX_BYTES, Number.isSafeInteger(options.maxBytes) ? options.maxBytes : DEFAULT_BYTES));
  const opened = openOwned(file, { home: options.home, extensions: harness === 'gemini' ? ['.json'] : ['.jsonl'] });
  if (!opened) { reject(state); state.complete = false; return result(state); }
  const { descriptor, stat, signature } = opened;
  try {
    if (state.signature === signature && state.complete && !(state.gapBudget && budget > state.gapBudget)) return result(state);
    const size = Number(stat.size);
    if (harness === 'gemini') {
      if (size > budget) { reject(state); state.complete = false; return result(state); }
      const buffer = Buffer.alloc(size), bytes = fs.readSync(descriptor, buffer, 0, size, 0);
      let conversation;
      try { conversation = JSON.parse(buffer.subarray(0, bytes).toString('utf8')); }
      catch { state.complete = false; return result(state, bytes); }
      state.complete = gemini(state, conversation, now);
      if (state.complete) state.signature = signature;
      return result(state, bytes);
    }
    const head = fingerprint(descriptor, Math.min(128, size));
    if (!Number.isSafeInteger(state.offset) || state.offset < 0 || size < state.offset || state.ino !== String(stat.ino) || state.dev !== String(stat.dev) || (state.head && state.head !== head) || (state.tail && state.tail !== fingerprint(descriptor, state.offset)) || (state.gapBudget && budget > state.gapBudget)) {
      state.offset = 0; state.skip = false; state.head = null; state.tail = null; state.context = {}; delete state.gapBudget;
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
    const target = harness === 'codex' ? new RegExp(`^rollout-.+-(${UUID})\\.jsonl$`, 'i').exec(path.basename(file))?.[1] : null;
    const targetHash = target ? sha(`codex:${target}`) : null;
    const agent = harness === 'claude-code' && path.basename(path.dirname(file)) === 'subagents' ? /^agent-([a-zA-Z0-9_-]{1,128})\.jsonl$/.exec(path.basename(file))?.[1] : null;
    if (last >= start) {
      for (const line of chunk.subarray(start, last + 1).toString('utf8').split('\n')) {
        if (!line) continue;
        let entry; try { entry = JSON.parse(line); } catch { reject(state); continue; }
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { reject(state); continue; }
        if (harness === 'claude-code') claude(state, entry, agent, now);
        else if (harness === 'codex') codex(state, entry, targetHash, now);
        else pi(state, entry, now);
      }
      state.offset += last + 1;
    } else if (start) state.offset += start;
    else if (bytes === budget) { state.offset += bytes; state.skip = true; state.gapBudget = budget; reject(state); }
    state.tail = fingerprint(descriptor, state.offset);
    state.complete = state.offset >= size && !state.skip;
    state.signature = signature;
    return result(state, bytes);
  } finally { fs.closeSync(descriptor); }
}

module.exports = { readSnapshot, openOwned, COUNTERS, DEFAULT_BYTES, MAX_BYTES };

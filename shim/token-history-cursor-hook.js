'use strict';

// Cursor desktop reports measured parent-agent turn usage at turn end. This
// queue is deliberately separate from lifecycle/memory state: no prompt,
// response, model, native ID, path, account name or credential is retained.
// stop and afterAgentResponse carry the same turn; they are never additive.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const NATIVE = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'];
const HASH = /^[a-f0-9]{64}$/;
const ACCOUNT_SCOPE = /^[A-Za-z0-9_-]{16,200}$/;
const MAX_BYTES = 32 * 1024 * 1024;
const MAX_TURNS = 100000;
const MAX_ROUTES = 1000;
const LIMIT = 1e12;
const sha = value => createHash('sha256').update(value).digest('hex');
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMIT;
const countsOf = value => object(value) && Object.keys(value).length === 4 && COUNTERS.every(key => validCount(value[key]));
const max = (a, b) => Object.fromEntries(COUNTERS.map(key => [key, Math.max(a[key], b[key])]));
const nowOf = value => {
  const input = typeof value === 'function' ? value() : value;
  const at = input instanceof Date ? input.getTime() : input === undefined ? Date.now() : input;
  if (typeof at !== 'number' || !Number.isFinite(at) || at < Date.UTC(2000, 0, 1) || at > 8640000000000000) throw invalid();
  return at;
};
const invalid = () => new Error('Cursor numeric usage queue is invalid or unavailable.');
const memory = () => require('./memory');
const rootOf = () => path.join(memory().stateRoot(), 'cursor-token-hooks-v1');
function validDay(day, now) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = Date.parse(`${day}T00:00:00.000Z`);
  return Number.isFinite(at) && at >= Date.UTC(2000, 0, 1) && at <= now && new Date(at).toISOString().slice(0, 10) === day;
}

/** Matches token-history's destination hash; project identity remains local. */
function routeOf(binding) {
  if (!object(binding) || binding.runtime !== 'cursor' || binding.reportAvailable === false ||
      typeof binding.token !== 'string' || !binding.token || binding.token.length > 4096 || /[^\x21-\x7e]/.test(binding.token)) return null;
  let origin;
  try { const url = new URL(binding.endpoint); if (url.username || url.password || !['https:', 'http:'].includes(url.protocol)) return null; origin = url.origin; } catch { return null; }
  const project = binding.everywhere === true ? '*' : binding.project;
  if (project !== '*' && (typeof project !== 'string' || project.length > 4096 || !path.isAbsolute(project) || path.resolve(project) !== project || project.includes('\0'))) return null;
  const destination = sha(`${origin}\n${binding.token}`), bindingId = sha(project);
  return { destination, binding: bindingId, route: sha(`cursor-native-hook-v1\n${destination}\n${bindingId}`) };
}

function eventOf(input, eventName, now) {
  if (!object(input) || !['afterAgentResponse', 'stop'].includes(eventName) ||
      input.is_background_agent === true || input.subagent_id !== undefined || input.parent_conversation_id !== undefined) return null;
  const conversation = input.conversation_id, generation = input.generation_id;
  const id = value => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\x00-\x20\x7f]/.test(value);
  if (!id(conversation) || !id(generation) || NATIVE.some(key => !validCount(input[key]))) return null;
  const counts = Object.fromEntries(COUNTERS.map((key, index) => [key, input[NATIVE[index]]]));
  if (COUNTERS.every(key => counts[key] === 0)) return null;
  return { id: sha(`cursor-native-turn-v1\n${conversation}\n${generation}`), day: new Date(now).toISOString().slice(0, 10), counts };
}
function fileOf(root, route) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || path.resolve(root) !== root || root.includes('\0') || !HASH.test(route)) throw invalid();
  return path.join(root, `${route}.json`);
}
function validate(value, route, now) {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'binding,destination,route,turns,version' || value.version !== 1 ||
      value.route !== route || !HASH.test(value.binding) || !HASH.test(value.destination) ||
      route !== sha(`cursor-native-hook-v1\n${value.destination}\n${value.binding}`) || !object(value.turns) || Object.keys(value.turns).length > MAX_TURNS) throw invalid();
  for (const [id, turn] of Object.entries(value.turns)) {
    if (!HASH.test(id) || !object(turn) || Object.keys(turn).sort().join(',') !== 'counts,day' || !validDay(turn.day, now) || !countsOf(turn.counts)) throw invalid();
  }
  return value;
}
function readLedger(file, root, now) {
  const name = path.basename(file), route = name.slice(0, -5);
  if (file !== fileOf(root, route)) throw invalid();
  let descriptor;
  try {
    memory().internals.noLinks(file);
    const before = fs.lstatSync(file);
    if (!before.isFile()) throw invalid();
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES) || (stat.mode & 0o7777n) !== 0o600n ||
        (process.getuid && stat.uid !== BigInt(process.getuid()))) throw invalid();
    const buffer = Buffer.alloc(Number(stat.size)); let bytes = 0;
    while (bytes < buffer.length) { const got = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes); if (!got) throw invalid(); bytes += got; }
    const after = fs.fstatSync(descriptor, { bigint: true });
    if (stat.size !== after.size || stat.mtimeNs !== after.mtimeNs || stat.ctimeNs !== after.ctimeNs || after.nlink !== 1n) throw invalid();
    const value = validate(JSON.parse(buffer.toString('utf8')), route, now);
    return { value, bytes, signature: ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'birthtimeNs'].map(key => String(stat[key])).join(':') };
  } catch (error) { if (error.code === 'ENOENT') return null; throw invalid(); }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}

/** Fast local capture only. The existing standalone collector owns all I/O to Engram. */
async function queueUsage(binding, input, eventName, options = {}) {
  const now = nowOf(options.now), route = routeOf(binding), event = eventOf(input, eventName, now);
  if (!route || !event) return { status: 'unavailable' };
  const root = options.root || rootOf(), file = fileOf(root, route.route);
  const stopAt = Math.min(Number.isFinite(options.deadlineAt) ? options.deadlineAt : Infinity, Date.now() + 1000);
  const lockRoot = path.join(root, 'locks', route.route);
  let release;
  do {
    release = require('./coding-activity').internals.lockDirectory(lockRoot);
    if (release) break;
    if (Date.now() >= stopAt) return { status: 'busy' };
    await new Promise(resolve => setTimeout(resolve, 25));
  } while (Date.now() < stopAt);
  if (!release) return { status: 'busy' };
  try {
    const value = readLedger(file, root, now)?.value || { version: 1, ...route, turns: {} };
    const previous = value.turns[event.id];
    const turn = { day: previous?.day || event.day, counts: previous ? max(previous.counts, event.counts) : event.counts };
    if (previous && COUNTERS.every(key => previous.counts[key] === turn.counts[key])) return { status: 'unchanged' };
    if (!previous && Object.keys(value.turns).length >= MAX_TURNS) return { status: 'capacity' };
    value.turns[event.id] = turn;
    if (Buffer.byteLength(JSON.stringify(value, null, 2) + '\n') > MAX_BYTES) return { status: 'capacity' };
    memory().internals.writePrivate(file, value);
    return { status: 'queued' };
  } finally { release(); }
}

function discover(options = {}) {
  const root = options.root || rootOf();
  try {
    memory().internals.noLinks(root);
    if (!fs.lstatSync(root).isDirectory()) return { files: [], deferred: false };
    const files = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isFile() && /^[a-f0-9]{64}\.json$/.test(entry.name)).map(entry => path.join(root, entry.name)).sort();
    return { files: files.slice(0, MAX_ROUTES), deferred: files.length > MAX_ROUTES };
  } catch (error) { if (error.code === 'ENOENT') return { files: [], deferred: false }; throw invalid(); }
}
function inspectSource(file, options = {}) {
  const ledger = readLedger(file, options.root || rootOf(), nowOf(options.now));
  return ledger ? { route: ledger.value.route, destination: ledger.value.destination, binding: ledger.value.binding } : null;
}

/** Same account/day IDs as CSV snapshots: the collector takes maxima, never adds overlapping feeds. */
function readSnapshot(harness, file, prior, options = {}) {
  const expectedRoute = options.expectedRoute || inspectSource(file, options);
  return readGroupSnapshot([{ file, expectedRoute }], prior, { ...options, harness });
}
function readGroupSnapshot(sources, prior, options = {}) {
  const harness = options.harness || 'cursor';
  if (harness !== 'cursor' || !ACCOUNT_SCOPE.test(options.accountScope || '')) throw invalid();
  if (!Array.isArray(sources) || !sources.length || sources.length > MAX_ROUTES) throw invalid();
  const now = nowOf(options.now), root = options.root || rootOf(), turns = {}, signatures = [], files = new Set();
  let destination = null, bytes = 0, turnCount = 0;
  for (const source of sources) {
    if (!object(source) || typeof source.file !== 'string' || !object(source.expectedRoute) ||
        Object.keys(source.expectedRoute).sort().join(',') !== 'binding,destination,route' ||
        Object.values(source.expectedRoute).some(value => typeof value !== 'string' || !HASH.test(value))) throw invalid();
    if (files.has(source.file)) continue;
    files.add(source.file);
    const ledger = readLedger(source.file, root, now);
    if (!ledger || Object.keys(source.expectedRoute).some(key => ledger.value[key] !== source.expectedRoute[key])) throw invalid();
    if (destination !== null && destination !== ledger.value.destination) throw invalid();
    destination = ledger.value.destination;
    signatures.push(`${sha(source.file)}:${ledger.signature}`); bytes += ledger.bytes;
    if (bytes > MAX_BYTES) throw invalid();
    for (const [id, turn] of Object.entries(ledger.value.turns)) {
      const previous = turns[id];
      if (!previous && ++turnCount > MAX_TURNS) throw invalid();
      turns[id] = previous ? { day: previous.day < turn.day ? previous.day : turn.day, counts: max(previous.counts, turn.counts) } : turn;
    }
  }
  const session = sha(`cursor:personal-usage-csv:${options.accountScope}`);
  const state = { version: 1, harness: 'cursor', format: 'native-turn-hooks', file: sha([...files].sort().join('\n')), session,
    offset: 0, signature: null, records: {}, totals: zero(), days: {}, hasUsage: false, skipped: 0, partial: 0, complete: false };
  const days = {};
  for (const turn of Object.values(turns)) {
    days[turn.day] ||= zero();
    for (const key of COUNTERS) { days[turn.day][key] += turn.counts[key]; if (!validCount(days[turn.day][key])) throw invalid(); }
  }
  for (const [day, counts] of Object.entries(days)) {
    state.records[sha(`${session}:csv-day:${day}`)] = { counts, day };
    state.days[day] = counts;
    for (const key of COUNTERS) { state.totals[key] += counts[key]; if (!validCount(state.totals[key])) throw invalid(); }
  }
  state.complete = true; state.hasUsage = Object.keys(days).length > 0;
  state.offset = bytes; state.signature = sha(signatures.sort().join('\n'));
  return { state, session, cwd: null, model: null, totals: state.totals,
    days: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([date, counts]) => ({ date, ...counts })),
    hasUsage: state.hasUsage, complete: true, bytes: prior?.signature === state.signature ? 0 : bytes, skipped: 0, partial: 0 };
}

module.exports = { routeOf, queueUsage, discover, inspectSource, readSnapshot, readGroupSnapshot };

'use strict';

// Local count collection only. No transcript text, native IDs, paths or agent
// aliases enter a request. Existing explicit runtime bindings choose receivers.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const readers = require('./token-history-readers');
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const SUPPORTED = ['claude-code', 'codex', 'antigravity', 'gemini', 'cursor', 'hermes', 'openclaw'];
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const LIMIT = 1e12;
const MAX_FILES = 20000;
const MAX_POST_DAYS = 128;
// Keep each newly acknowledged lifetime step within the gateway's v1/history
// positive-growth bound. Large account exports still use one stable stream.
const MAX_UPLOAD_GROWTH = 50000000000;
const MAX_STATE_BYTES = 64 * 1024 * 1024;
const MAX_STATE_RECORDS = 100000;
const ACCOUNT_SCOPE = /^[a-zA-Z0-9_-]{16,200}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => Object.fromEntries(COUNTERS.map(key => [key, 0]));
const validCounts = value => value && COUNTERS.every(key => Number.isSafeInteger(value[key]) && value[key] >= 0 && value[key] <= LIMIT);
const maxCounts = (a, b) => Object.fromEntries(COUNTERS.map(key => [key, Math.max(a?.[key] || 0, b?.[key] || 0)]));
const total = counts => COUNTERS.reduce((sum, key) => sum + (counts?.[key] || 0), 0);
const canonical = value => ({ claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex', antigravity: 'antigravity', cursor: 'cursor', gemini: 'gemini', 'gemini-cli': 'gemini', pi: 'pi' })[value] || value;
const product = value => value === 'gemini' ? 'gemini-cli' : value;
const destination = binding => sha(`${new URL(binding.endpoint).origin}\n${binding.token}`);
function memory() { return require('./memory'); }
function rootOf() { return path.join(memory().stateRoot(), 'token-history-v1'); }
const stateError = () => new Error('Token history state is invalid or unavailable.');
const recordObject = value => value && typeof value === 'object' && !Array.isArray(value);
const isHash = value => typeof value === 'string' && HASH.test(value);
const copyCounts = value => Object.fromEntries(COUNTERS.map(key => [key, value[key]]));
const freshSummary = () => ({ files: 0, bytes: 0, sessions: 0, partial: 0, skipped: 0, skippedUnbound: 0, skippedRouteChanged: 0, skippedIdentityUnavailable: 0, batchesSent: 0, batchesFailed: 0, deferred: false });
function validDay(value) {
  if (typeof value !== 'string' || !DAY.test(value)) return false;
  const at = Date.parse(value + 'T00:00:00.000Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === value;
}
function entries(value, limit = MAX_STATE_RECORDS) {
  if (!recordObject(value) || Object.keys(value).length > limit) throw stateError();
  return Object.entries(value);
}
function recordsOf(value) {
  return Object.fromEntries(entries(value).map(([id, item]) => {
    if (!isHash(id) || !recordObject(item) || !validCounts(item.counts) || (item.day !== null && !validDay(item.day))) throw stateError();
    return [id, { counts: copyCounts(item.counts), day: item.day }];
  }));
}
function dayMapOf(value) {
  return Object.fromEntries(entries(value).map(([day, counts]) => {
    if (!validDay(day) || !validCounts(counts)) throw stateError();
    return [day, copyCounts(counts)];
  }));
}
function absolutePath(value) { return typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && path.resolve(value) === value && !value.includes('\0'); }
function cursorImportOf(value) {
  if (!recordObject(value) || typeof value.accountScope !== 'string' || !ACCOUNT_SCOPE.test(value.accountScope) || !isHash(value.destination) || !Number.isSafeInteger(value.workspaceId) || value.workspaceId < 1 ||
      (value.bindingCwd !== null && !absolutePath(value.bindingCwd))) throw stateError();
  const files = Object.fromEntries(entries(value.files, MAX_FILES).map(([key, item]) => {
    if (!isHash(key) || !recordObject(item) || !absolutePath(item.file) || !item.file.endsWith('.csv') || key !== sha(item.file) || !absolutePath(item.readerHome) || !item.file.startsWith(item.readerHome + path.sep)) throw stateError();
    return [key, { file: item.file, readerHome: item.readerHome }];
  }));
  return { accountScope: value.accountScope, bindingCwd: value.bindingCwd, destination: value.destination, workspaceId: value.workspaceId, files };
}
function cursorHookRegistrationOf(value) {
  if (!recordObject(value) || !ACCOUNT_SCOPE.test(value.accountScope || '') || !isHash(value.destination) ||
      !Number.isSafeInteger(value.workspaceId) || value.workspaceId < 1 || (value.bindingCwd !== null && !absolutePath(value.bindingCwd))) throw stateError();
  return { accountScope: value.accountScope, destination: value.destination, workspaceId: value.workspaceId, bindingCwd: value.bindingCwd };
}
/** Larger than bridge state, still private/bounded and never repaired by a read. */
function readState(file, fallback) {
  let descriptor;
  try {
    memory().internals.noLinks(file);
    const before = fs.lstatSync(file);
    if (!before.isFile()) throw stateError();
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > MAX_STATE_BYTES || (stat.mode & 0o7777) !== 0o600 ||
        (process.getuid && stat.uid !== process.getuid())) throw stateError();
    const buffer = Buffer.alloc(stat.size); let bytes = 0;
    while (bytes < buffer.length) { const read = fs.readSync(descriptor, buffer, bytes, buffer.length - bytes, bytes); if (!read) throw stateError(); bytes += read; }
    const after = fs.fstatSync(descriptor);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1) throw stateError();
    return JSON.parse(buffer.toString('utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return fallback;
    throw stateError();
  } finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}
function indexOf(value) {
  if (value === null) return { version: 1, streams: {}, imports: {}, resume: { scan: null, flush: null } };
  if (!recordObject(value) || value.version !== 1) throw stateError();
  const streams = Object.fromEntries(entries(value.streams).map(([key, item]) => {
    if (!isHash(key) || !recordObject(item) || !SUPPORTED.includes(item.harness) || !isHash(item.session) || !isHash(item.destination) ||
        !Number.isSafeInteger(item.workspaceId) || item.workspaceId < 1 ||
        (item.cwd !== null && (typeof item.cwd !== 'string' || item.cwd.length > 4096 || !path.isAbsolute(item.cwd) || item.cwd.includes('\0'))) ||
        key !== sha(`${item.destination}\n${item.harness}\n${item.session}`)) throw stateError();
    return [key, { harness: item.harness, session: item.session, cwd: item.cwd, destination: item.destination, workspaceId: item.workspaceId }];
  }));
  const cursor = value => value === null || value === undefined ? null : typeof value === 'string' && HASH.test(value) ? value : (() => { throw stateError(); })();
  const resume = recordObject(value.resume) ? { scan: cursor(value.resume.scan), flush: cursor(value.resume.flush) } : { scan: cursor(value.resume), flush: null };
  const imports = {};
  if (value.imports !== undefined) {
    if (!recordObject(value.imports)) throw stateError();
    if (value.imports.cursor !== undefined) imports.cursor = cursorImportOf(value.imports.cursor);
    if (value.imports.cursorHooks !== undefined) imports.cursorHooks = Object.fromEntries(entries(value.imports.cursorHooks, 1000).map(([key, item]) => {
      const registration = cursorHookRegistrationOf(item);
      if (key !== registration.destination) throw stateError();
      return [key, registration];
    }));
  }
  const cursorStreams = Object.values(streams).filter(stream => stream.harness === 'cursor');
  if (cursorStreams.length) {
    const registered = imports.cursor;
    const registrations = [registered, ...Object.values(imports.cursorHooks || {})].filter(Boolean);
    if (cursorStreams.some(stream => !registrations.some(item => stream.session === sha(`cursor:personal-usage-csv:${item.accountScope}`) &&
        stream.destination === item.destination && stream.workspaceId === item.workspaceId && stream.cwd === item.bindingCwd))) throw stateError();
  }
  return { version: 1, streams, imports, resume };
}

/** Explicit exports may live in home or an owned directory in OS temporary storage. */
function cursorLocation(file, home) {
  if (!absolutePath(file) || !file.endsWith('.csv')) return null;
  const within = root => file.startsWith(root + path.sep);
  let readerHome = within(home) ? home : null;
  if (!readerHome) {
    const temporary = [...new Set([os.tmpdir(), '/tmp'].flatMap(folder => { try { return [fs.realpathSync(folder)]; } catch { return []; } }))];
    if (!temporary.some(within)) return null;
    const parent = path.dirname(file);
    try {
      const stat = fs.lstatSync(parent);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) return null;
    } catch { return null; }
    readerHome = parent;
  }
  const opened = readers.openOwned(file, { home: readerHome, extensions: ['.csv'] });
  if (!opened) return null;
  fs.closeSync(opened.descriptor);
  return { file, readerHome };
}

function rootsFor(harness, home) {
  if (harness === 'claude-code') return [path.join(home, '.claude/projects')];
  if (harness === 'codex') return [path.join(home, '.codex/sessions'), path.join(home, '.codex/archived_sessions')];
  if (harness === 'antigravity') return [path.join(home, '.gemini/antigravity/brain'), path.join(home, '.gemini/antigravity-cli/brain')];
  if (harness === 'gemini') return [path.join(home, '.gemini/tmp')];
  return [];
}
/** Bounded discovery never follows directory symlinks or arbitrary user paths. */
function discover(harness, options = {}) {
  // Cursor is supplied only by explicit registered Usage exports. Its native
  // databases contain context estimates, not a verified consumed-token source.
  if (harness === 'cursor') return { files: [], deferred: false };
  const home = options.home || fs.realpathSync(process.env.HOME || os.homedir());
  const files = []; let directories = 0, deferred = false;
  const accept = file => harness === 'antigravity'
    ? path.basename(file) === 'transcript.jsonl' && path.basename(path.dirname(file)) === 'logs' && path.basename(path.dirname(path.dirname(file))) === '.system_generated'
    : harness === 'gemini' ? path.basename(path.dirname(file)) === 'chats' && /^session-.*\.json$/.test(path.basename(file))
      : file.endsWith('.jsonl');
  const walk = (folder, depth) => {
    if (files.length >= MAX_FILES || directories++ >= MAX_FILES || depth > 12 || (options.deadlineAt && Date.now() >= options.deadlineAt)) { deferred = true; return; }
    let entries; try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file, depth + 1);
      else if (entry.isFile() && accept(file)) files.push(file);
      if (files.length >= MAX_FILES) { deferred = true; break; }
    }
  };
  for (const folder of options.roots || rootsFor(harness, home)) {
    if (!path.isAbsolute(folder) || !folder.startsWith(home + path.sep)) continue;
    try { memory().internals.noLinks(folder); if (fs.lstatSync(folder).isDirectory()) walk(folder, 0); } catch {}
  }
  return { files: [...new Set(files)].sort(), deferred };
}

/** No generic/other-agent fallback: historical reports need an exact runtime. */
function explicitBinding(cwd, harness, options = {}) {
  const config = options.config || memory().internals.readPrivate(memory().configFile(), { version: 1, bindings: [] });
  const candidates = (config.bindings || []).filter(item => canonical(item.runtime) === canonical(harness) && typeof item.project === 'string' &&
    (item.project === '*' || (cwd && path.isAbsolute(item.project) && (cwd === item.project || cwd.startsWith(item.project + path.sep)))));
  const rank = value => value.project === '*' ? -1 : value.project.length;
  candidates.sort((a, b) => rank(b) - rank(a));
  const nearest = candidates.filter(item => rank(item) === rank(candidates[0] || { project: '*' }));
  if (nearest.length !== 1) return null;
  const binding = nearest[0];
  if (!binding.token || typeof binding.token !== 'string' || binding.token.length > 4096 || /[^\x21-\x7e]/.test(binding.token) || binding.reportAvailable === false) return null;
  const target = require('./onboarding').endpointForHost(binding.host);
  return { ...binding, ...target };
}
async function workspace(binding, deadlineAt, dependencies) {
  if (dependencies.workspaceIdentity) return dependencies.workspaceIdentity(binding);
  const remaining = deadlineAt - Date.now(); if (remaining <= 0) throw new Error('Deferred identity.');
  const response = await (dependencies.fetchImpl || fetch)(new URL('/api/usage/history', binding.endpoint), {
    redirect: 'error', signal: AbortSignal.timeout(Math.min(5000, remaining)),
    headers: { Authorization: `Bearer ${binding.token}`, 'User-Agent': 'engram-token-history/1' },
  });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('Identity unavailable.'); }
  const body = response.body?.getReader(); if (!body) throw new Error('Identity unavailable.');
  let bytes = 0; const chunks = [];
  try { while (true) { const part = await body.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 2048) { await body.cancel(); throw new Error('Identity too large.'); } chunks.push(Buffer.from(part.value)); } }
  finally { body.releaseLock(); }
  const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (value.source !== 'local-session-logs' || !Number.isSafeInteger(value.workspaceId) || value.workspaceId < 1 || Object.keys(value).some(key => !['source', 'workspaceId'].includes(key))) throw new Error('Identity invalid.');
  return value.workspaceId;
}

function freshStream(harness, session) { return { version: 1, harness, session, model: null, floor: zero(), records: {}, fallbackDays: {}, totals: zero(), days: [], partial: false, sent: {}, ackTotals: zero(), destination: null, workspaceId: null }; }
function validStream(value, harness, session) {
  if (!recordObject(value) || value.version !== 1 || value.harness !== harness || value.session !== session || !SUPPORTED.includes(harness) || !isHash(session) ||
      !validCounts(value.floor) || !validCounts(value.totals) || typeof value.partial !== 'boolean' || !isHash(value.destination) ||
      !Number.isSafeInteger(value.workspaceId) || value.workspaceId < 1 || !Array.isArray(value.days) || value.days.length > MAX_STATE_RECORDS) throw stateError();
  const seen = new Set();
  const days = value.days.map(day => {
    if (!recordObject(day) || !validDay(day.date) || seen.has(day.date) || !validCounts(day)) throw stateError();
    seen.add(day.date); return { date: day.date, ...copyCounts(day) };
  });
  const sent = Object.fromEntries(entries(value.sent).map(([key, digest]) => {
    if (!isHash(key) || !isHash(digest)) throw stateError();
    return [key, digest];
  }));
  const ackTotals = value.ackTotals === undefined ? zero() : value.ackTotals;
  if (!validCounts(ackTotals) || COUNTERS.some(key => ackTotals[key] > value.totals[key])) throw stateError();
  return { version: 1, harness, session,
    model: typeof value.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(value.model) ? value.model : null,
    floor: copyCounts(value.floor), totals: copyCounts(value.totals), records: recordsOf(value.records), fallbackDays: dayMapOf(value.fallbackDays),
    days, partial: value.partial, sent, ackTotals: copyCounts(ackTotals), destination: value.destination, workspaceId: value.workspaceId };
}
function unacknowledgedGrowth(acknowledged, target) { return COUNTERS.reduce((sum, key) => sum + Math.max(0, target[key] - acknowledged[key]), 0); }
function nextLifetimeStep(acknowledged, target) {
  let remaining = MAX_UPLOAD_GROWTH;
  return Object.fromEntries(COUNTERS.map(key => {
    const growth = Math.min(remaining, Math.max(0, target[key] - acknowledged[key])); remaining -= growth;
    return [key, acknowledged[key] + growth];
  }));
}
/** Exact native message hashes join copied logs; cumulative feeds use maxima. */
function mergeSnapshot(stream, snapshot) {
  stream.floor = maxCounts(stream.floor, snapshot.totals); stream.partial ||= snapshot.partial === 1 || snapshot.partial === true;
  if (typeof snapshot.model === 'string' && /^[a-z0-9][a-z0-9._-]{0,79}$/.test(snapshot.model)) stream.model = snapshot.model;
  const records = recordsOf(snapshot.state?.records || {});
  for (const [id, item] of Object.entries(records)) {
    if (!HASH.test(id) || !validCounts(item?.counts) || (item.day !== null && !DAY.test(item.day))) continue;
    const previous = stream.records[id];
    stream.records[id] = { counts: maxCounts(previous?.counts, item.counts), day: previous?.day || item.day || null };
  }
  if (Object.keys(stream.records).length > MAX_STATE_RECORDS) throw stateError();
  if (!Object.keys(records).length) for (const day of snapshot.days || []) if (DAY.test(day.date) && validCounts(day)) stream.fallbackDays[day.date] = maxCounts(stream.fallbackDays[day.date], day);
  const counts = zero(), days = {};
  for (const item of Object.values(stream.records)) {
    for (const key of COUNTERS) counts[key] += item.counts[key];
    if (item.day) { days[item.day] ||= zero(); for (const key of COUNTERS) days[item.day][key] += item.counts[key]; }
  }
  for (const [day, values] of Object.entries(stream.fallbackDays)) days[day] = maxCounts(days[day], values);
  stream.totals = maxCounts(stream.floor, counts);
  if (!validCounts(stream.totals) || Object.values(days).some(day => !validCounts(day))) throw new Error('Count bound exceeded.');
  stream.days = Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([date, values]) => ({ date, ...values }));
  return stream;
}

function createCollector(options = {}, dependencies = {}) {
  const home = options.home || fs.realpathSync(process.env.HOME || os.homedir()), root = options.stateRoot || rootOf();
  const dryRun = options.dryRun === true, helpers = memory().internals;
  const read = (relative, fallback) => {
    const value = readState(path.join(root, relative), fallback);
    if (value && relative.startsWith('files/')) {
      if (value.version !== 1 || !recordObject(value.state) || value.state.version !== 1 || !validCounts(value.state.totals)) throw stateError();
      recordsOf(value.state.records); dayMapOf(value.state.days);
      return { version: 1, state: value.state };
    }
    if (value && relative.startsWith('routes/')) {
      if (value.version !== 1 || !isHash(value.destination) || !Number.isSafeInteger(value.workspaceId) || value.workspaceId < 1) throw stateError();
      return { version: 1, destination: value.destination, workspaceId: value.workspaceId };
    }
    return value;
  };
  const write = (relative, value) => {
    if (dryRun) return;
    if (Buffer.byteLength(JSON.stringify(value, null, 2) + '\n') > MAX_STATE_BYTES) throw stateError();
    helpers.writePrivate(path.join(root, relative), value);
  };
  const streams = new Map(), routes = new Map(), identities = new Map();
  const summary = freshSummary();
  const index = indexOf(read('index.json', null));
  const eligible = route => !options.runtime || options.runtime === 'all' || canonical(options.runtime) === route.harness;
  const resolve = dependencies.resolveBinding || ((cwd, harness) => explicitBinding(cwd, harness, dependencies));
  function hasRuntimeBinding(harness) {
    // A custom resolver may supply a project binding dynamically. Otherwise
    // do not repeatedly parse logs for a runtime with no configured receiver.
    // Project-only bindings still need discovery to recover each log's cwd.
    if (dependencies.resolveBinding) return true;
    const config = dependencies.config || helpers.readPrivate(memory().configFile(), { version: 1, bindings: [] });
    return Array.isArray(config.bindings) && config.bindings.some(item => {
      if (canonical(item.runtime) !== canonical(harness) || item.reportAvailable === false ||
          typeof item.project !== 'string' || (item.project !== '*' && !absolutePath(item.project)) ||
          typeof item.token !== 'string' || !item.token || item.token.length > 4096 || /[^\x21-\x7e]/.test(item.token)) return false;
      try { require('./onboarding').endpointForHost(item.host); return true; } catch { return false; }
    });
  }
  let cursorRegistration = index.imports.cursor || null;
  async function registerCursor(file, accountScope, deadlineAt) {
    const location = cursorLocation(file, home);
    if (!location) throw new Error('Cursor import requires an owned regular absolute CSV in home or an owned temporary directory.');
    if (accountScope !== undefined && (typeof accountScope !== 'string' || !ACCOUNT_SCOPE.test(accountScope))) throw new Error('Invalid Cursor account scope.');
    if (cursorRegistration && accountScope !== undefined && accountScope !== cursorRegistration.accountScope) { summary.skippedRouteChanged++; return null; }
    let bindingCwd = cursorRegistration?.bindingCwd || options.cwd || process.cwd();
    if (!absolutePath(bindingCwd)) throw new Error('Invalid Cursor binding context.');
    let binding; try { binding = resolve(bindingCwd, 'cursor'); } catch {}
    if (!binding?.token || !binding.endpoint || (binding.runtime && canonical(binding.runtime) !== 'cursor')) { summary.skippedUnbound++; return null; }
    const selected = destination(binding);
    if (cursorRegistration && cursorRegistration.destination !== selected) { summary.skippedRouteChanged++; return null; }
    const automatic = index.imports.cursorHooks?.[selected];
    if (!cursorRegistration && automatic) {
      if (accountScope !== undefined && accountScope !== automatic.accountScope) { summary.skippedRouteChanged++; return null; }
      bindingCwd = automatic.bindingCwd;
    }
    let identity = cursorRegistration?.workspaceId || automatic?.workspaceId || null;
    if (!dryRun) {
      try {
        if (!identities.has(selected)) identities.set(selected, await workspace(binding, deadlineAt, dependencies));
        identity = identities.get(selected);
        if (!Number.isSafeInteger(identity) || identity < 1) throw new Error('Identity invalid.');
      } catch { summary.skippedIdentityUnavailable++; summary.deferred = true; return null; }
      if ((cursorRegistration || automatic) && (cursorRegistration || automatic).workspaceId !== identity) { summary.skippedRouteChanged++; return null; }
    }
    const registration = { accountScope: cursorRegistration?.accountScope || automatic?.accountScope || accountScope || randomUUID(), bindingCwd,
      destination: selected, workspaceId: identity, files: { ...(cursorRegistration?.files || {}), [sha(file)]: location } };
    if (Object.keys(registration.files).length > MAX_FILES) throw stateError();
    cursorRegistration = registration;
    if (!dryRun) { index.imports.cursor = registration; write('index.json', index); }
    return { file, harness: 'cursor' };
  }
  function registeredSources() { return cursorRegistration ? Object.values(cursorRegistration.files).map(source => ({ file: source.file, harness: 'cursor' })) : []; }
  function load(key, harness, session) {
    if (!streams.has(key)) {
      const saved = read(`streams/${key}.json`, null);
      if (!saved && index.streams[key]) throw stateError();
      const stream = saved ? validStream(saved, harness, session) : freshStream(harness, session);
      if (saved && key !== sha(`${stream.destination}\n${harness}\n${session}`)) throw stateError();
      if (saved && index.streams[key] && stream.workspaceId !== index.streams[key].workspaceId) throw stateError();
      streams.set(key, stream);
    }
    return streams.get(key);
  }
  async function scan(source, deadlineAt) {
    if (!SUPPORTED.includes(source.harness)) throw new Error('Unsupported token history runtime.');
    const imported = source.harness === 'cursor' ? cursorRegistration : null;
    const pointer = imported?.files[sha(source.file)];
    if (source.harness === 'cursor' && !pointer) { summary.skippedUnbound++; return { complete: false, bytes: 0, hasUsage: false }; }
    if (pointer) {
      const location = cursorLocation(source.file, home);
      if (!location || location.readerHome !== pointer.readerHome) { summary.skipped++; return { complete: false, bytes: 0, hasUsage: false }; }
    }
    const key = sha(`${source.harness}\n${source.file}`), previous = read(`files/${key}.json`, null);
    const parse = source.harness === 'antigravity' ? require('./token-history-antigravity').readSnapshot : source.harness === 'cursor' ? require('./token-history-cursor').readSnapshot : readers.readSnapshot;
    const snapshot = parse(source.harness, source.file, previous?.state, { home: pointer?.readerHome || home, accountScope: imported?.accountScope,
      maxBytes: options.maxBytes || readers.DEFAULT_BYTES, now: dependencies.now?.() ?? Date.now() });
    summary.files++; summary.bytes += snapshot.bytes || 0; summary.skipped += snapshot.skipped || 0;
    // Pending requests are retained in streams/index independently of file
    // cursors. An unchanged EOF needs neither a new identity call nor writes.
    if (previous?.state?.signature && previous.state.signature === snapshot.state?.signature && snapshot.complete && !snapshot.bytes) return snapshot;
    if (snapshot.partial === 1 || snapshot.partial === true) summary.partial++;
    if (!snapshot.hasUsage || !HASH.test(snapshot.session) || !validCounts(snapshot.totals)) { write(`files/${key}.json`, { version: 1, state: snapshot.state }); return snapshot; }
    if (await captureSnapshot(source.harness, snapshot, imported ? imported.bindingCwd : snapshot.cwd, imported, deadlineAt)) write(`files/${key}.json`, { version: 1, state: snapshot.state });
    return snapshot;
  }
  async function captureSnapshot(harness, snapshot, bindingCwd, imported, deadlineAt) {
    if (!snapshot.hasUsage || !HASH.test(snapshot.session) || !validCounts(snapshot.totals)) return true;
    let binding; try { binding = resolve(bindingCwd, harness); } catch {}
    if (!binding?.token || !binding.endpoint) { summary.skippedUnbound++; return false; }
    const selected = destination(binding); let identity;
    if (imported && selected !== imported.destination) { summary.skippedRouteChanged++; return false; }
    if (dryRun) identity = selected;
    else {
      try {
        if (!identities.has(selected)) identities.set(selected, await workspace(binding, deadlineAt, dependencies));
        identity = identities.get(selected);
        if (!Number.isSafeInteger(identity) || identity < 1) throw new Error('Identity invalid.');
      } catch { summary.skippedIdentityUnavailable++; summary.deferred = true; return false; }
    }
    if (imported && !dryRun && identity !== imported.workspaceId) { summary.skippedRouteChanged++; return false; }
    const routeKey = sha(`${harness}\n${snapshot.session}`), priorRoute = read(`routes/${routeKey}.json`, null);
    if (priorRoute && (priorRoute.destination !== selected || (!dryRun && priorRoute.workspaceId !== identity))) { summary.skippedRouteChanged++; return false; }
    const streamKey = sha(`${selected}\n${harness}\n${snapshot.session}`), stream = load(streamKey, harness, snapshot.session);
    if (stream.destination && stream.destination !== selected) { summary.skippedRouteChanged++; return false; }
    if (!dryRun && stream.workspaceId !== null && stream.workspaceId !== identity) { summary.skippedRouteChanged++; return false; }
    mergeSnapshot(stream, snapshot); stream.destination = selected; stream.workspaceId = identity;
    // Counts and source pin precede the cursor, so interruption cannot lose a
    // numeric backlog. No cursor advances after an unavailable/changed route.
    write(`streams/${streamKey}.json`, stream);
    write(`routes/${routeKey}.json`, { version: 1, destination: selected, workspaceId: identity });
    index.streams[streamKey] = { harness: harness, session: snapshot.session, cwd: bindingCwd, destination: selected, workspaceId: identity };
    routes.set(streamKey, binding);
    write('index.json', index);
    return true;
  }

  async function nativeCursorSources(deadlineAt) {
    const hooks = require('./token-history-cursor-hook');
    const hookRoot = options.cursorHookRoot;
    const found = hooks.discover({ root: hookRoot });
    summary.deferred ||= found.deferred;
    const config = dependencies.config || helpers.readPrivate(memory().configFile(), { version: 1, bindings: [] });
    const bindings = [];
    for (const item of config.bindings || []) {
      if (canonical(item.runtime) !== 'cursor') continue;
      try {
        const binding = { ...item, ...require('./onboarding').endpointForHost(item.host) };
        const route = hooks.routeOf(binding);
        if (route) bindings.push({ binding, route });
      } catch {}
    }
    const groups = new Map();
    for (const file of found.files) {
      if (Date.now() >= deadlineAt) { summary.deferred = true; break; }
      let source;
      try { source = hooks.inspectSource(file, { root: hookRoot, now: dependencies.now?.() ?? Date.now() }); }
      catch { summary.skipped++; continue; }
      const matched = bindings.filter(item => source && item.route.route === source.route && item.route.destination === source.destination && item.route.binding === source.binding);
      if (matched.length !== 1) { summary.skippedUnbound++; continue; }
      const match = matched[0];
      if (!groups.has(source.destination)) groups.set(source.destination, { match, sources: [] });
      groups.get(source.destination).sources.push({ file, expectedRoute: match.route });
    }
    const result = [];
    for (const [selected, group] of groups) {
      const legacy = cursorRegistration?.destination === selected ? cursorRegistration : null;
      const previous = legacy || index.imports.cursorHooks?.[selected];
      const bindingCwd = previous ? previous.bindingCwd : group.match.binding.project === '*' ? null : group.match.binding.project;
      let binding; try { binding = resolve(bindingCwd, 'cursor'); } catch {}
      if (!binding || destination(binding) !== selected) { summary.skippedRouteChanged++; continue; }
      let identity = previous?.workspaceId || 1;
      if (!dryRun) {
        try {
          if (!identities.has(selected)) identities.set(selected, await workspace(binding, deadlineAt, dependencies));
          identity = identities.get(selected);
          if (!Number.isSafeInteger(identity) || identity < 1) throw stateError();
        } catch { summary.skippedIdentityUnavailable++; summary.deferred = true; continue; }
        if (previous && previous.workspaceId !== identity) { summary.skippedRouteChanged++; continue; }
      }
      const registration = { accountScope: previous?.accountScope || randomUUID(), bindingCwd, destination: selected, workspaceId: identity };
      index.imports.cursorHooks ||= {};
      index.imports.cursorHooks[selected] = registration;
      write('index.json', index);
      result.push({ harness: 'cursor', kind: 'cursor-native-hooks', file: path.join(root, `cursor-native-${selected}.json`), sources: group.sources, registration });
    }
    return result;
  }
  async function scanNative(source, deadlineAt) {
    const key = sha(`${source.harness}\n${source.file}`), relative = `native/${key}.json`;
    const previous = read(relative, null);
    if (source.kind === 'cursor-native-hooks') {
      let snapshot;
      try {
        snapshot = require('./token-history-cursor-hook').readGroupSnapshot(source.sources, previous?.state, {
          root: options.cursorHookRoot, now: dependencies.now?.() ?? Date.now(), accountScope: source.registration.accountScope,
        });
      } catch { summary.skipped++; summary.deferred = true; return { complete: false, bytes: 0 }; }
      summary.files += source.sources.length; summary.bytes += snapshot.bytes || 0;
      if (await captureSnapshot('cursor', snapshot, source.registration.bindingCwd, source.registration, deadlineAt)) write(relative, { version: 1, state: snapshot.state });
      return snapshot;
    }
    // A machine-local aggregate has no project identity. It requires an exact
    // computer-wide binding; a project connection is never borrowed for it.
    let binding; try { binding = resolve(null, source.harness); } catch {}
    if (!binding?.token || !binding.endpoint) { summary.skippedUnbound++; return { complete: false, bytes: 0 }; }
    const identityFile = `native-identities/${key}.json`, savedIdentity = read(identityFile, null);
    if (savedIdentity && (!recordObject(savedIdentity) || Object.keys(savedIdentity).sort().join(',') !== 'file,harness,instance,version' ||
        savedIdentity.version !== 1 || savedIdentity.harness !== source.harness || savedIdentity.file !== sha(source.file) || !UUID.test(savedIdentity.instance))) throw stateError();
    let priorState = previous?.state;
    if (savedIdentity && priorState && priorState.instance !== savedIdentity.instance) throw stateError();
    if (savedIdentity && !priorState) priorState = { version: 1, harness: source.harness, file: sha(source.file), instance: savedIdentity.instance,
      signature: null, observedAt: 0, sessions: {}, records: {}, totals: zero(), days: {}, complete: false };
    const result = await require('./token-history-remote').readSource(source, priorState, {
      home, environment: options.environment, now: dependencies.now, maxBytes: options.maxBytes,
      timeoutMs: Math.max(100, Math.min(5000, deadlineAt - Date.now())),
    }, dependencies.remoteReader || {});
    summary.files++; summary.bytes += result.bytes || 0; summary.skipped += result.skipped || 0;
    if (result.partial) summary.partial++;
    if (!result.complete) { summary.deferred = true; return result; }
    if (!UUID.test(result.state.instance) || (savedIdentity && result.state.instance !== savedIdentity.instance)) throw stateError();
    // Identity precedes even the first indexed stream, not just its upload.
    // A crash between a stream write and the source cursor must reuse the
    // same installation instead of manufacturing a second lifetime floor.
    if (!savedIdentity) write(identityFile, { version: 1, harness: source.harness, file: sha(source.file), instance: result.state.instance });
    let captured = true;
    for (const snapshot of result.snapshots) {
      if (!await captureSnapshot(source.harness, snapshot, null, null, deadlineAt)) captured = false;
    }
    // All numeric stream state is durable before flush can send the first
    // request. The independently stored identity survives a failed cursor
    // write. A failed pin leaves
    // the observation cursor untouched for the next complete retry.
    if (captured) write(relative, { version: 1, state: result.state });
    return result;
  }

  async function flush(deadlineAt) {
    const entries = Object.entries(index.streams).filter(([, route]) => eligible(route)), prior = index.resume.flush;
    const offset = prior ? entries.findIndex(([key]) => key === prior) + 1 : 0;
    const ordered = offset > 0 ? [...entries.slice(offset), ...entries.slice(0, offset)] : entries;
    for (const [key, route] of ordered) {
      if (Date.now() >= deadlineAt) { summary.deferred = true; break; }
      index.resume.flush = key;
      const stream = load(key, route.harness, route.session);
      if (!total(stream.totals) && !stream.days.length) continue;
      let binding; try { binding = resolve(route.cwd, route.harness); } catch {}
      if (!binding || destination(binding) !== route.destination) { summary.skippedRouteChanged++; continue; }
      if (dryRun) continue;
      try {
        if (!identities.has(route.destination)) identities.set(route.destination, await workspace(binding, deadlineAt, dependencies));
        if (identities.get(route.destination) !== route.workspaceId) { summary.skippedRouteChanged++; continue; }
      } catch { summary.skippedIdentityUnavailable++; summary.deferred = true; continue; }
      const batches = stream.days.length ? Array.from({ length: Math.ceil(stream.days.length / MAX_POST_DAYS) }, (_, i) => stream.days.slice(i * MAX_POST_DAYS, (i + 1) * MAX_POST_DAYS)) : [[]];
      const prepared = batches.map(days => {
        const body = { harness: product(stream.harness), session: stream.session, totals: stream.totals, days };
        const encoded = JSON.stringify(body);
        return { body, batch: sha(days.map(day => day.date).join('\n') || 'undated'), digest: sha(encoded) };
      });
      // An old sent digest for this exact full payload is also an acknowledged
      // lifetime floor. Legacy state need not replay accepted large imports.
      if (prepared.some(item => stream.sent[item.batch] === item.digest) && unacknowledgedGrowth(stream.ackTotals, stream.totals)) {
        stream.ackTotals = copyCounts(stream.totals); write(`streams/${key}.json`, stream);
      }
      const deliver = async (body, completedBatch) => {
        const encoded = JSON.stringify(body);
        if (Buffer.byteLength(encoded) > 32768) throw new Error('History body exceeded its limit.');
        if (Date.now() >= deadlineAt) { summary.deferred = true; return false; }
        try {
          const response = await (dependencies.fetchImpl || fetch)(new URL('/api/usage/history', binding.endpoint), { method: 'POST', redirect: 'error',
            signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadlineAt - Date.now()))),
            headers: { Authorization: `Bearer ${binding.token}`, 'Content-Type': 'application/json', 'User-Agent': 'engram-token-history/1' }, body: encoded });
          await response.body?.cancel().catch(() => {});
          if (!response.ok) { summary.batchesFailed++; return false; }
          summary.batchesSent++; stream.ackTotals = maxCounts(stream.ackTotals, body.totals);
          if (completedBatch) stream.sent[completedBatch.batch] = completedBatch.digest;
          write(`streams/${key}.json`, stream); return true;
        } catch { summary.batchesFailed++; return false; }
      };
      // Empty-day stages establish only measured lifetime highwater. Original
      // dates follow after the final growth fits the same server guard. Each
      // successful stage is durable before another is sent; lost responses can
      // safely replay a lower cumulative floor without adding it twice.
      let ready = true;
      while (unacknowledgedGrowth(stream.ackTotals, stream.totals) > MAX_UPLOAD_GROWTH) {
        if (!await deliver({ harness: product(stream.harness), session: stream.session, totals: nextLifetimeStep(stream.ackTotals, stream.totals), days: [] }, null)) { ready = false; break; }
      }
      if (!ready) continue;
      for (const item of prepared) {
        if (stream.sent[item.batch] === item.digest) continue;
        if (!await deliver(item.body, item)) break;
      }
    }
    if (prior !== index.resume.flush) write('index.json', index);
  }
  function snapshot() {
    const harnesses = {}, counts = zero(); let datedTokens = 0, firstDay = null, lastDay = null, partial = 0;
    const selected = Object.entries(index.streams).filter(([, route]) => eligible(route));
    for (const [key, route] of selected) {
      const stream = load(key, route.harness, route.session);
      harnesses[product(stream.harness)] = (harnesses[product(stream.harness)] || 0) + total(stream.totals);
      for (const key of COUNTERS) counts[key] += stream.totals[key];
      if (stream.partial) partial++;
      for (const day of stream.days) { datedTokens += total(day); firstDay = !firstDay || day.date < firstDay ? day.date : firstDay; lastDay = !lastDay || day.date > lastDay ? day.date : lastDay; }
    }
    return { ...summary, partial, sessions: selected.length, counts, tokens: total(counts), datedTokens, undatedTokens: Math.max(0, total(counts) - datedTokens), harnesses, firstDay, lastDay };
  }
  return { root, home, summary, index, hasRuntimeBinding, scan, scanNative, nativeCursorSources, flush, snapshot, registerCursor, registeredSources, saveIndex: () => write('index.json', index) };
}

async function backfill(options = {}, dependencies = {}) {
  if (options.runtime && options.runtime !== 'all' && !SUPPORTED.includes(canonical(options.runtime))) throw new Error('Unsupported token history runtime.');
  const root = options.stateRoot || rootOf(), deadlineAt = dependencies.deadlineAt || Date.now() + 40000;
  const scanDeadlineAt = dependencies.scanDeadlineAt || Math.min(deadlineAt, Date.now() + 25000);
  const release = options.dryRun ? () => {} : require('./coding-activity').internals.lockDirectory(root);
  if (!release) return { status: 'busy', ...freshSummary() };
  try {
    // The index is a mutable aggregate. Load it only while holding the same
    // lock that protects cursor/count writes, never from a pre-lock snapshot.
    const collector = createCollector({ ...options, stateRoot: root }, dependencies);
    const sources = [];
    for (const harness of options.runtime && options.runtime !== 'all' ? [canonical(options.runtime)] : SUPPORTED) {
      if (!collector.hasRuntimeBinding(harness)) continue;
      if (harness === 'cursor') { sources.push(...collector.registeredSources(), ...await collector.nativeCursorSources(scanDeadlineAt)); continue; }
      if (['hermes', 'openclaw'].includes(harness)) {
        const remote = require('./token-history-remote');
        const found = remote.discoverSources(harness, { home: collector.home, environment: options.environment, roots: options.roots?.[harness], deadlineAt: scanDeadlineAt });
        const registered = options.roots?.[harness] === undefined ? require('./token-history-sources').readRoots(harness, { home: collector.home, root: options.sourcesRoot }) : [];
        const extra = registered.length ? remote.discoverSources(harness, { home: collector.home, roots: registered, deadlineAt: scanDeadlineAt }) : { sources: [], deferred: false };
        collector.summary.deferred ||= found.deferred || extra.deferred;
        sources.push(...new Map([...found.sources, ...extra.sources].map(source => [source.file, source])).values());
        continue;
      }
      const found = discover(harness, { home: collector.home, roots: options.roots?.[harness], deadlineAt: scanDeadlineAt });
      collector.summary.deferred ||= found.deferred;
      sources.push(...found.files.map(file => ({ file, harness })));
    }
    const offset = collector.index.resume.scan ? sources.findIndex(source => sha(`${source.harness}\n${source.file}`) === collector.index.resume.scan) + 1 : 0;
    const ordered = offset > 0 ? [...sources.slice(offset), ...sources.slice(0, offset)] : sources;
    for (const source of ordered) {
      if (Date.now() >= scanDeadlineAt) { collector.summary.deferred = true; break; }
      const scanned = source.kind ? await collector.scanNative(source, deadlineAt) : await collector.scan(source, deadlineAt);
      collector.index.resume.scan = sha(`${source.harness}\n${source.file}`);
      if (!scanned.complete && scanned.bytes) collector.summary.deferred = true;
      dependencies.onProgress?.({ ...collector.summary, phase: 'scan' });
      await new Promise(resolve => setImmediate(resolve));
    }
    collector.saveIndex();
    dependencies.onProgress?.({ ...collector.summary, phase: 'flush' });
    await collector.flush(deadlineAt);
    const summary = options.summaryOnly ? collector.summary : collector.snapshot();
    return { status: collector.summary.deferred || collector.summary.batchesFailed || collector.summary.skippedIdentityUnavailable || collector.summary.skippedRouteChanged ? 'pending' : options.dryRun ? 'dry-run' : 'completed', ...summary };
  } finally { release(); }
}
async function importCursor(file, options = {}, dependencies = {}) {
  const root = options.stateRoot || rootOf(), deadlineAt = dependencies.deadlineAt || Date.now() + 40000;
  const release = options.dryRun ? () => {} : require('./coding-activity').internals.lockDirectory(root);
  if (!release) return { status: 'busy', ...freshSummary() };
  try {
    const collector = createCollector({ ...options, runtime: 'cursor', stateRoot: root }, dependencies);
    const source = await collector.registerCursor(file, options.accountScope, deadlineAt);
    if (!source) return { status: 'pending', ...collector.snapshot() };
    const scanned = await collector.scan(source, deadlineAt);
    if (!scanned.complete) collector.summary.deferred = true;
    collector.saveIndex(); await collector.flush(deadlineAt);
    const pending = collector.summary.deferred || collector.summary.batchesFailed || collector.summary.skippedIdentityUnavailable || collector.summary.skippedRouteChanged;
    const status = pending ? 'pending' : !scanned.hasUsage || scanned.state?.invalidSchema ? 'unavailable' : options.dryRun ? 'dry-run' : 'completed';
    return { status, ...collector.snapshot() };
  } finally { release(); }
}
async function runCli(args, dependencies = {}) {
  const [action, ...rest] = args;
  if (action === 'collector') return require('./token-history-service').runServiceCli(rest, dependencies);
  if (action === 'source') {
    const [operation, harness, directory, ...flags] = rest;
    if (operation !== 'add' || !['hermes', 'openclaw'].includes(harness) || !absolutePath(directory) ||
        flags.some(flag => flag !== '--dry-run') || flags.length > 1) throw new Error('Use token-usage source add hermes|openclaw <absolute-directory> [--dry-run].');
    const result = require('./token-history-sources').register(harness, directory, { dryRun: flags.includes('--dry-run') });
    console.log(JSON.stringify(result)); return 0;
  }
  if (action === 'status' && !rest.length) { console.log(JSON.stringify({ status: 'local-state', ...createCollector({}, dependencies).snapshot() })); return 0; }
  if (!action || ['help', '--help', '-h'].includes(action)) { console.log('Usage: engram-mcp token-usage backfill [--runtime claude|codex|antigravity|gemini|cursor|hermes|openclaw|all] [--dry-run]\n       engram-mcp token-usage import-cursor <absolute.csv> [--dry-run] [--account-scope <opaque>]\n       engram-mcp token-usage source add hermes|openclaw <absolute-directory> [--dry-run]\n       engram-mcp token-usage status\n       engram-mcp token-usage collector install|status|uninstall\nReads actual numeric usage from supported native logs, Cursor desktop turn hooks, Hermes SQLite totals and OpenClaw Gateway usage. Optional Cursor CSV history remains supported. Existing runtime bindings pin each receiver. Cursor exports use one stable account source and UTC day maxima; complementary partial-day exports remain a lower bound. No usage is estimated.'); return 0; }
  if (action === 'import-cursor') {
    const [file, ...flags] = rest, options = {};
    if (!file || !absolutePath(file)) throw new Error('Cursor import requires an absolute CSV path.');
    for (let i = 0; i < flags.length; i++) {
      if (flags[i] === '--dry-run') options.dryRun = true;
      else if (flags[i] === '--account-scope' && typeof flags[i + 1] === 'string' && ACCOUNT_SCOPE.test(flags[i + 1])) options.accountScope = flags[++i];
      else throw new Error('Invalid Cursor import option.');
    }
    const result = await importCursor(file, options, dependencies); console.log(JSON.stringify(result)); return ['completed', 'dry-run'].includes(result.status) ? 0 : 1;
  }
  if (action !== 'backfill') throw new Error('Unknown token usage command.');
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--runtime' && [...SUPPORTED, 'claude', 'all'].includes(rest[i + 1])) options.runtime = rest[++i];
    else throw new Error('Invalid token usage option.');
  }
  const result = await backfill(options, dependencies); console.log(JSON.stringify(result)); return ['completed', 'dry-run'].includes(result.status) ? 0 : 1;
}
module.exports = { backfill, importCursor, createCollector, discover, explicitBinding, mergeSnapshot, runCli, COUNTERS, SUPPORTED };

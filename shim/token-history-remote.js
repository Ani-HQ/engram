'use strict';

// Metadata-only Hermes SQLite and OpenClaw native-Gateway readers. Never query
// message bodies, model configuration, credentials, cost estimates or quotas.
// Primary contracts (verified 2026-12-06):
// https://hermes-agent.nousresearch.com/docs/developer-guide/session-storage
// https://github.com/NousResearch/hermes-agent/blob/main/agent/usage_pricing.py
// https://docs.openclaw.ai/cli/gateway/query
// https://github.com/openclaw/openclaw/blob/main/src/infra/session-cost-usage.types.ts
// https://github.com/openclaw/openclaw/blob/main/src/gateway/server-methods/usage-date-range.ts
// Both formats publish exclusive four-bucket consumed usage; reasoning/output
// details and totalTokens are not added on top of those provider buckets.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { openOwned } = require('./token-history-readers');
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const LIMIT = 1e12, MAX_ROWS = 20000, MAX_RECORDS = 100000;
const HASH = /^[a-f0-9]{64}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMIT;
const countsOf = value => object(value) && COUNTERS.every(key => validCount(value[key])) ? Object.fromEntries(COUNTERS.map(key => [key, value[key]])) : null;
const max = (a, b) => Object.fromEntries(COUNTERS.map(key => [key, Math.max(a?.[key] || 0, b?.[key] || 0)]));
const add = (a, b) => { for (const key of COUNTERS) a[key] += b[key]; return a; };
const sum = value => COUNTERS.reduce((n, key) => n + value[key], 0);
function dayOf(day, now) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day < '2000-01-01' || day > new Date(now).toISOString().slice(0, 10)) return false;
  const at = Date.parse(day + 'T00:00:00Z');
  return Number.isFinite(at) && new Date(at).toISOString().slice(0, 10) === day;
}
function nowOf(value) { const n = value instanceof Date ? value.getTime() : typeof value === 'function' ? value() : value; return Number.isFinite(n) && n >= Date.UTC(2000, 0, 1) ? n : Date.now(); }
function safeDirectory(folder, home) {
  if (typeof folder !== 'string' || !path.isAbsolute(folder) || path.resolve(folder) !== folder || !folder.startsWith(home + path.sep)) return false;
  try {
    let current = path.parse(folder).root;
    for (const part of folder.slice(current.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, part); const st = fs.lstatSync(current);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    }
    const st = fs.statSync(folder);
    return !process.getuid || st.uid === process.getuid();
  } catch { return false; }
}
function safeFile(file, home) { const opened = openOwned(file, { home }); if (!opened) return false; fs.closeSync(opened.descriptor); return true; }
function discoverSources(harness, options = {}) {
  if (!['hermes', 'openclaw'].includes(harness)) throw new Error('Unsupported remote token source.');
  const home = options.home || fs.realpathSync(process.env.HOME || os.homedir()), env = options.environment || process.env;
  const sources = []; let deferred = false;
  const defaults = harness === 'hermes' ? [env.HERMES_HOME || path.join(home, '.hermes')] : [env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw')];
  const roots = options.roots || defaults;
  const candidates = new Set(roots);
  // Explicit HERMES_HOME selects precisely that profile. Default discovery also
  // includes owned named profiles; it never resolves symlinks or other homes.
  if (harness === 'hermes' && !options.roots && !env.HERMES_HOME) {
    const profiles = path.join(home, '.hermes', 'profiles');
    if (safeDirectory(profiles, home)) {
      const entries = fs.readdirSync(profiles, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      if (entries.length > 128) deferred = true;
      for (const e of entries.slice(0, 128)) if (e.isDirectory() && !e.isSymbolicLink()) candidates.add(path.join(profiles, e.name));
    }
  }
  for (const root of candidates) {
    if (sources.length >= 128 || (options.deadlineAt && Date.now() >= options.deadlineAt)) { deferred = true; break; }
    if (!safeDirectory(root, home)) continue;
    const file = path.join(root, harness === 'hermes' ? 'state.db' : 'openclaw.json');
    if (safeFile(file, home)) sources.push({ harness, file, kind: harness === 'hermes' ? 'hermes-sqlite' : 'openclaw-gateway' });
  }
  return { sources, deferred };
}
function signatureOf(file, home) {
  const values = [];
  for (const suffix of ['', '-wal', '-shm']) {
    const candidate = file + suffix;
    try { fs.lstatSync(candidate); } catch (error) { if (error.code === 'ENOENT' && suffix) { values.push('-'); continue; } throw new Error('Usage store unavailable.'); }
    const opened = openOwned(candidate, { home });
    if (!opened || opened.stat.nlink !== 1n) { if (opened) fs.closeSync(opened.descriptor); throw new Error('Unsafe usage store.'); }
    fs.closeSync(opened.descriptor); values.push(opened.signature);
  }
  return sha(values.join('\n'));
}
// Fixed SQL, read-only URI and query_only prohibit application/schema writes.
// SQLite may maintain WAL/SHM coordination metadata while reading a live WAL;
// those sidecars are ownership/symlink checked before and after acquisition.
const HERMES_SQLITE_READER = String.raw`
import hashlib, json, os, sqlite3, stat, sys, time
from urllib.parse import quote
file, home = sys.argv[1:3]
limit = 20000

def check(p, optional=False):
    try:
        info = os.lstat(p)
    except FileNotFoundError:
        if optional: return
        raise
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid(): raise ValueError()
    cur = os.path.sep
    for part in p.split(os.path.sep)[1:]:
        cur = os.path.join(cur, part)
        if stat.S_ISLNK(os.lstat(cur).st_mode): raise ValueError()
    return (info.st_dev, info.st_ino)
try:
    if os.path.abspath(file) != file or not file.startswith(home + os.path.sep): raise ValueError()
    before = check(file)
    check(file + '-wal', True); check(file + '-shm', True)
    db = sqlite3.connect('file:' + quote(file, safe='/') + '?mode=ro', uri=True, timeout=0.5)
    db.enable_load_extension(False)
    db.execute('PRAGMA query_only=ON')
    db.execute('PRAGMA trusted_schema=OFF')
    deadline = time.monotonic() + 3
    db.set_progress_handler(lambda: int(time.monotonic() > deadline), 1000)
    kind = db.execute("SELECT type FROM sqlite_master WHERE name='sessions'").fetchone()
    if kind != ('table',): raise ValueError()
    columns = {r[1] for r in db.execute('PRAGMA table_info(sessions)')}
    required = {'id','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens'}
    if not required.issubset(columns): raise ValueError()
    db.execute('BEGIN')
    model_totals = {}
    model_kind = db.execute("SELECT type FROM sqlite_master WHERE name='session_model_usage'").fetchone()
    if model_kind is not None:
        if model_kind != ('table',): raise ValueError()
        model_columns = {r[1] for r in db.execute('PRAGMA table_info(session_model_usage)')}
        if not {'session_id','input_tokens','output_tokens','cache_read_tokens','cache_write_tokens'}.issubset(model_columns): raise ValueError()
        for index, row in enumerate(db.execute('SELECT session_id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens FROM session_model_usage ORDER BY session_id LIMIT 100001')):
            if index >= 100000: raise ValueError()
            native, *counts = row
            if not isinstance(native, str) or not 1 <= len(native) <= 200 or any(type(v) is not int or not 0 <= v <= 1000000000000 for v in counts): raise ValueError()
            model_before = model_totals.get(native, [0,0,0,0])
            model_after = [a+b for a,b in zip(model_before, counts)]
            if any(v > 1000000000000 for v in model_after): raise ValueError()
            model_totals[native] = model_after
    rows = []
    for row in db.execute('SELECT id,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens FROM sessions ORDER BY id LIMIT 20001'):
        if len(rows) >= limit: raise ValueError()
        native, *counts = row
        if not isinstance(native, str) or not 1 <= len(native) <= 200 or any(type(v) is not int or not 0 <= v <= 1000000000000 for v in counts): raise ValueError()
        counts = [max(a,b) for a,b in zip(counts, model_totals.get(native, [0,0,0,0]))]
        rows.append({'session': hashlib.sha256(('hermes:' + native).encode()).hexdigest(), 'input':counts[0], 'output':counts[1], 'cacheRead':counts[2], 'cacheWrite':counts[3]})
    db.rollback(); db.close()
    if check(file) != before: raise ValueError()
    check(file + '-wal', True); check(file + '-shm', True)
    print(json.dumps({'version':1, 'rows':rows}, separators=(',',':')))
except Exception:
    sys.exit(1)
`;
function stateOf(source, prior, now) {
  const state = { version: 1, harness: source.harness, file: sha(source.file), instance: randomUUID(), signature: null, observedAt: 0, sessions: {}, records: {}, totals: zero(), days: {}, complete: false };
  if (!prior) return state;
  if (!object(prior) || prior.version !== 1 || prior.harness !== source.harness || prior.file !== state.file || !UUID.test(prior.instance) || !countsOf(prior.totals) || !object(prior.records) || !object(prior.sessions) || Object.keys(prior.records).length > MAX_RECORDS || Object.keys(prior.sessions).length > MAX_ROWS) throw new Error('Invalid remote token state.');
  state.instance = prior.instance; state.totals = countsOf(prior.totals);
  if (HASH.test(prior.signature)) state.signature = prior.signature;
  if (Number.isSafeInteger(prior.observedAt) && prior.observedAt >= 0 && prior.observedAt <= now) state.observedAt = prior.observedAt;
  for (const [id, entry] of Object.entries(prior.sessions)) {
    if (!HASH.test(id) || !countsOf(entry?.totals) || !object(entry.records) || Object.keys(entry.records).length > MAX_RECORDS) throw new Error('Invalid remote token state.');
    if (!Number.isSafeInteger(entry.observedAt) || entry.observedAt < 0 || entry.observedAt > now) throw new Error('Invalid remote token state.');
    state.sessions[id] = { totals: countsOf(entry.totals), observedAt: entry.observedAt, records: {} };
    for (const [key, record] of Object.entries(entry.records)) {
      if (!HASH.test(key) || !countsOf(record?.counts) || (record.day !== null && !dayOf(record.day, now))) throw new Error('Invalid remote token state.');
      state.sessions[id].records[key] = { counts: countsOf(record.counts), day: record.day };
    }
  }
  for (const [key, record] of Object.entries(prior.records)) {
    if (!HASH.test(key) || !countsOf(record?.counts) || (record.day !== null && !dayOf(record.day, now))) throw new Error('Invalid remote token state.');
    state.records[key] = { counts: countsOf(record.counts), day: record.day };
  }
  return state;
}
function snapshot(harness, session, records, floor = zero(), partial = 0) {
  const totals = zero(), days = {};
  for (const record of Object.values(records)) {
    add(totals, record.counts);
    if (record.day) { days[record.day] ||= zero(); add(days[record.day], record.counts); }
  }
  const full = max(totals, floor);
  if (!countsOf(full) || Object.values(days).some(day => !countsOf(day))) throw new Error('Usage count bound exceeded.');
  return { state: { version: 1, harness, records, totals: full, days }, session, cwd: null, model: null, totals: full,
    days: Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([date, counts]) => ({ date, ...counts })), hasUsage: sum(full) > 0, complete: true, bytes: 0, skipped: 0, partial };
}
function failed(state) { return { state, snapshots: [], complete: false, bytes: 0, skipped: 1, partial: 1 }; }
async function readSource(source, prior = null, options = {}, dependencies = {}) {
  if (!object(source) || !['hermes', 'openclaw'].includes(source.harness) || source.kind !== (source.harness === 'hermes' ? 'hermes-sqlite' : 'openclaw-gateway')) throw new Error('Unsupported remote token source.');
  const now = nowOf(options.now), home = options.home || fs.realpathSync(process.env.HOME || os.homedir());
  const state = stateOf(source, prior, now), run = dependencies.spawnSync || spawnSync;
  if (!safeFile(source.file, home) || !safeDirectory(path.dirname(source.file), home)) return failed(state);
  const timeout = Math.max(100, Math.min(10000, options.timeoutMs || 5000));
  const maxBuffer = Math.max(1024, Math.min(16 * 1024 * 1024, options.maxBytes || 8 * 1024 * 1024));
  let response, parsed;
  try {
    if (source.harness === 'hermes') {
      signatureOf(source.file, home);
      response = run('python3', ['-I', '-c', HERMES_SQLITE_READER, source.file, home], { encoding: 'utf8', timeout, maxBuffer, windowsHide: true });
    } else {
      // Native documented read-only RPC uses its existing local configuration
      // and auth; no credential or arbitrary command is accepted in argv.
      response = run('openclaw', ['gateway', 'call', 'usage.cost', '--params', JSON.stringify({ range: 'all', mode: 'utc', agentScope: 'all' }), '--json', '--timeout', String(timeout)], {
        encoding: 'utf8', timeout: timeout + 500, maxBuffer, windowsHide: true,
        env: { ...(options.environment || process.env), OPENCLAW_STATE_DIR: path.dirname(source.file), OPENCLAW_CONFIG_PATH: source.file, NO_COLOR: '1' },
      });
    }
    if (response.error || response.status !== 0 || typeof response.stdout !== 'string' || Buffer.byteLength(response.stdout) > maxBuffer) return failed(state);
    parsed = JSON.parse(response.stdout);
  } catch { return failed(state); }
  // The native Gateway can generate its summary during this call. Compare
  // its timestamp with the response clock, rather than the earlier request
  // clock. Injected fixed test clocks retain their exact validation boundary.
  const responseNow = nowOf(options.now);
  const next = structuredClone(state); let partial = 0;
  if (source.harness === 'hermes') {
    if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.rows) || parsed.rows.length > MAX_ROWS) return failed(state);
    const seen = new Set(), snapshots = [];
    for (const row of parsed.rows) {
      const current = countsOf(row);
      if (!current || !HASH.test(row.session) || seen.has(row.session)) return failed(state);
      seen.add(row.session);
      const previous = state.sessions[row.session], priorTotals = previous?.totals || zero(), after = max(priorTotals, current);
      if (COUNTERS.some(key => current[key] < priorTotals[key])) partial = 1;
      // Session totals lack per-request timestamps. Even same-day polling can
      // observe a restored/imported count, so never date those deltas at receipt
      // time. Canonical native session identity + cumulative floor also dedupes
      // copies without adding per-file baseline partitions a second time.
      next.sessions[row.session] = { totals: after, observedAt: now, records: {} };
      snapshots.push(snapshot('hermes', row.session, {}, after, partial));
    }
    if (Object.keys(next.sessions).length > MAX_ROWS || Object.values(next.sessions).reduce((n, s) => n + Object.keys(s.records).length, 0) > MAX_RECORDS) return failed(state);
    try { next.signature = signatureOf(source.file, home); } catch { return failed(state); }
    next.observedAt = responseNow; next.complete = true;
    return { state: next, snapshots, complete: true, bytes: Buffer.byteLength(response.stdout), skipped: partial, partial };
  }
  if (!object(parsed) || !countsOf(parsed.totals) || !Array.isArray(parsed.daily) || parsed.daily.length > MAX_RECORDS || !Number.isSafeInteger(parsed.updatedAt) || parsed.updatedAt < Date.UTC(2000, 0, 1) || parsed.updatedAt > responseNow ||
      (parsed.cacheStatus && !['fresh', 'partial', 'stale', 'refreshing'].includes(parsed.cacheStatus.status))) return failed(state);
  if (parsed.cacheStatus && parsed.cacheStatus.status !== 'fresh') partial = 1;
  const seen = new Set(); const reportedDaily = zero();
  for (const row of parsed.daily) {
    const current = countsOf(row);
    if (!current || !dayOf(row.date, responseNow) || seen.has(row.date)) return failed(state);
    seen.add(row.date); add(reportedDaily, current);
    const id = sha(`${state.instance}:${row.date}`);
    const previous = state.records[id]?.counts || zero();
    if (COUNTERS.some(key => current[key] < previous[key])) partial = 1;
    next.records[id] = { counts: max(previous, current), day: row.date };
  }
  if (COUNTERS.some(key => reportedDaily[key] > parsed.totals[key])) return failed(state);
  next.totals = max(state.totals, parsed.totals); next.observedAt = responseNow; next.complete = true;
  const report = snapshot('openclaw', sha(`openclaw:usage-cost:${state.instance}`), next.records, next.totals, partial);
  next.days = report.state.days; next.totals = report.totals;
  return { state: next, snapshots: [report], complete: true, bytes: Buffer.byteLength(response.stdout), skipped: partial, partial };
}
module.exports = { discoverSources, readSource, HERMES_SQLITE_READER };

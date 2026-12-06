'use strict';

// Personal Usage CSV exports have no dependable native request/session ID.
// This is one explicitly scoped account stream, with original UTC day maxima.
// Full-day exports and their copies merge without duplication. Complementary
// partial-day exports are a conservative lower bound, never additive guesses.
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { openOwned } = require('./token-history-readers');

const HEADERS = {
  Date: 'date', 'Input (w/ Cache Write)': 'cacheWrite', 'Input (w/o Cache Write)': 'input',
  'Cache Read': 'cacheRead', Output: 'output', 'Total Tokens': 'total', Product: 'product',
};
const REQUIRED = ['date', 'cacheWrite', 'input', 'cacheRead', 'output', 'total'];
const COLUMNS = Object.values(HEADERS);
// The account Usage page can contain several products. Only an explicit
// Cursor label is attributable here; recognized other labels are excluded,
// and unknown/ambiguous labels remain unavailable instead of guessing.
const PRODUCT_LABELS = ['cursor', 'grokbot', 'grok-bot', 'grok bot', 'grok', 'grokapi', 'grok-api', 'grok api'];
const headerPrefix = value => Object.keys(HEADERS).some(header => header === 'Product' ? header.toLowerCase().startsWith(value.toLowerCase()) : header.startsWith(value));
const headerKey = value => typeof value === 'string' && /^product$/i.test(value) ? 'product' : HEADERS[value];
const COUNTERS = ['input', 'output', 'cacheRead', 'cacheWrite'];
const LIMIT = 1e12, MAX_COLUMNS = 256, MAX_ROW_BYTES = 1024 * 1024;
const HASH = /^[a-f0-9]{64}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const validCount = value => Number.isSafeInteger(value) && value >= 0 && value <= LIMIT;
const knownCounts = value => value && COUNTERS.every(key => validCount(value[key]));
const nowOf = value => { const input = typeof value === 'function' ? value() : value; const n = input instanceof Date ? input.getTime() : input; return typeof n === 'number' && Number.isFinite(n) ? n : Date.now(); };
function validDay(day, now) {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return false;
  const at = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(at) && at >= Date.UTC(2000, 0, 1) && at <= now && new Date(at).toISOString().slice(0, 10) === day;
}
function dayOf(value, now) {
  if (typeof value !== 'string' || value.length > 40 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value) || !validDay(value.slice(0, 10), now)) return null;
  if (Number(value.slice(11, 13)) > 23 || Number(value.slice(14, 16)) > 59 || Number(value.slice(17, 19)) > 59) return null;
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= now ? new Date(at).toISOString().slice(0, 10) : null;
}
function scanner() {
  return { header: true, columns: {}, column: 0, field: '', invalidField: false, rowValues: {}, rowInvalid: false,
    inQuotes: false, afterQuote: false, atStart: true, skipLF: false, rowBytes: 0, rowHadData: false, bom: 0 };
}
function fresh(file, session) {
  return { version: 1, harness: 'cursor', format: 'personal-usage-csv', file: sha(file), session, offset: 0, signature: null,
    ino: null, dev: null, head: null, tail: null, complete: false, eofFinalized: false, invalidSchema: false, scanner: scanner(),
    records: {}, scanDays: {}, totals: zero(), days: {}, hasUsage: false, skipped: 0, partial: 0 };
}
function reject(state) { state.skipped++; state.partial = 1; }
function recordMax(state, day, counts) {
  const id = sha(`${state.session}:csv-day:${day}`), before = state.records[id]?.counts || zero();
  const after = Object.fromEntries(COUNTERS.map(key => [key, Math.max(before[key], counts[key])]));
  const growth = Object.fromEntries(COUNTERS.map(key => [key, after[key] - before[key]]));
  if (COUNTERS.some(key => state.totals[key] + growth[key] > LIMIT)) { reject(state); return; }
  state.records[id] = { counts: after, day };
  state.days[day] = { ...after };
  for (const key of COUNTERS) state.totals[key] += growth[key];
  state.hasUsage = true;
}
function fieldKind(s) { return COLUMNS.find(key => s.columns[key] === s.column) || null; }
function restoreScanner(value, now) {
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.column) || value.column < 0 || value.column > MAX_COLUMNS) return null;
  const s = scanner();
  for (const key of ['header', 'invalidField', 'rowInvalid', 'inQuotes', 'afterQuote', 'atStart', 'skipLF', 'rowHadData']) s[key] = value[key] === true;
  s.column = value.column;
  s.rowBytes = Number.isSafeInteger(value.rowBytes) && value.rowBytes >= 0 ? Math.min(value.rowBytes, MAX_ROW_BYTES + 1) : 0;
  s.bom = Number.isInteger(value.bom) && value.bom >= 0 && value.bom <= 3 ? value.bom : 0;
  for (const key of COLUMNS) if (Number.isSafeInteger(value.columns?.[key]) && value.columns[key] >= 0 && value.columns[key] < MAX_COLUMNS) s.columns[key] = value.columns[key];
  if (!s.header && (REQUIRED.some(key => s.columns[key] === undefined) || new Set(Object.values(s.columns)).size !== Object.keys(s.columns).length)) return null;
  const kind = fieldKind(s), field = value.field;
  s.field = typeof field === 'string' && (s.header ? headerPrefix(field) : kind === 'product' ? PRODUCT_LABELS.some(label => label.startsWith(field)) : kind === 'date' ? /^[0-9TZ:.-]{0,40}$/.test(field) : kind && /^\d{0,13}$/.test(field)) ? field : null;
  for (const key of COLUMNS) {
    const v = value.rowValues?.[key];
    if (key === 'product' ? ['cursor', 'excluded'].includes(v) : key === 'date' ? validDay(v, now) : validCount(v)) s.rowValues[key] = v;
  }
  return s;
}
function stateOf(file, session, prior, now) {
  const state = fresh(file, session);
  if (!prior || prior.version !== 1 || prior.harness !== 'cursor' || prior.format !== state.format || prior.file !== state.file || prior.session !== session) return state;
  for (const [id, record] of Object.entries(prior.records || {})) {
    if (HASH.test(id) && validDay(record?.day, now) && id === sha(`${session}:csv-day:${record.day}`) && knownCounts(record.counts)) recordMax(state, record.day, record.counts);
  }
  for (const [day, counts] of Object.entries(prior.scanDays || {})) if (validDay(day, now) && knownCounts(counts)) state.scanDays[day] = { ...counts };
  const restored = restoreScanner(prior.scanner, now);
  if (!restored) return state;
  state.scanner = restored;
  for (const key of ['head', 'tail']) if (typeof prior[key] === 'string' && HASH.test(prior[key])) state[key] = prior[key];
  for (const key of ['ino', 'dev']) if (typeof prior[key] === 'string' && /^\d{1,40}$/.test(prior[key])) state[key] = prior[key];
  if (typeof prior.signature === 'string' && /^\d{1,30}(?::\d{1,30}){5}$/.test(prior.signature)) state.signature = prior.signature;
  if (Number.isSafeInteger(prior.offset) && prior.offset >= 0) state.offset = prior.offset;
  if (Number.isSafeInteger(prior.skipped) && prior.skipped >= 0) state.skipped = prior.skipped;
  state.partial = prior.partial === 1 ? 1 : 0; state.complete = prior.complete === true; state.eofFinalized = prior.eofFinalized === true;
  state.invalidSchema = prior.invalidSchema === true;
  return state;
}
function result(state, bytes = 0) {
  return { state, session: state.session, cwd: null, model: null, totals: { ...state.totals },
    days: Object.entries(state.days).sort(([a], [b]) => a.localeCompare(b)).map(([date, counts]) => ({ date, ...counts })),
    hasUsage: state.hasUsage, complete: state.complete, bytes, skipped: state.skipped, partial: state.partial };
}
function appendCharacter(s, byte) {
  if (s.field === null) return;
  const char = String.fromCharCode(byte), next = s.field + char;
  if (s.header) { s.field = headerPrefix(next) ? next : null; return; }
  const kind = fieldKind(s);
  if (!kind) { s.field = null; return; }
  if (kind === 'product') {
    const label = next.toLowerCase();
    if (!PRODUCT_LABELS.some(value => value.startsWith(label))) { s.invalidField = true; s.field = null; }
    else s.field = label;
    return;
  }
  if (kind === 'date' ? !/^[0-9TZ:.-]{1,40}$/.test(next) : !/^\d{1,13}$/.test(next)) { s.invalidField = true; s.field = null; return; }
  s.field = next;
}
function finishField(s, now) {
  if (s.header) {
    const key = s.field !== null ? headerKey(s.field) : null;
    if (key) { if (s.columns[key] !== undefined) s.rowInvalid = true; else s.columns[key] = s.column; }
  } else {
    const kind = fieldKind(s);
    if (kind) {
      const value = s.invalidField || s.field === null ? null : kind === 'product' ? PRODUCT_LABELS.includes(s.field) ? s.field === 'cursor' ? 'cursor' : 'excluded' : null : kind === 'date' ? dayOf(s.field, now) : /^(0|[1-9]\d*)$/.test(s.field) && validCount(Number(s.field)) ? Number(s.field) : null;
      if (value === null) s.rowInvalid = true; else s.rowValues[kind] = value;
    }
  }
  s.column++; if (s.column >= MAX_COLUMNS) s.rowInvalid = true;
  s.field = ''; s.invalidField = false; s.atStart = true; s.afterQuote = false; s.inQuotes = false;
}
function finishRow(state, now) {
  const s = state.scanner;
  if (!s.rowHadData && s.column === 0) { s.rowBytes = 0; return; }
  finishField(s, now);
  if (s.header) {
    if (s.rowInvalid || REQUIRED.some(key => s.columns[key] === undefined)) { state.invalidSchema = true; reject(state); }
    s.header = false;
  } else if (!state.invalidSchema) {
    const row = s.rowValues;
    if (s.columns.product !== undefined && row.product === 'excluded') state.skipped++;
    else if ((s.columns.product !== undefined && row.product !== 'cursor') || s.rowInvalid || REQUIRED.some(key => !Object.hasOwn(row, key)) || COUNTERS.reduce((sum, key) => sum + row[key], 0) !== row.total) reject(state);
    else {
      const before = state.scanDays[row.date] || zero();
      const after = Object.fromEntries(COUNTERS.map(key => [key, before[key] + row[key]]));
      if (!knownCounts(after)) reject(state);
      else { state.scanDays[row.date] = after; recordMax(state, row.date, after); }
    }
  }
  s.column = 0; s.field = ''; s.invalidField = false; s.rowValues = {}; s.rowInvalid = false;
  s.inQuotes = false; s.afterQuote = false; s.atStart = true; s.rowBytes = 0; s.rowHadData = false;
}
function consume(state, byte, now) {
  const s = state.scanner;
  if (s.bom < 3) {
    if (s.bom === 0 && byte !== 0xef) s.bom = 3;
    else {
      if (byte !== [0xef, 0xbb, 0xbf][s.bom]) s.rowInvalid = true;
      s.bom++; return;
    }
  }
  if (s.skipLF) { s.skipLF = false; if (byte === 10) return; }
  s.rowBytes = Math.min(MAX_ROW_BYTES + 1, s.rowBytes + 1);
  if (s.rowBytes > MAX_ROW_BYTES) s.rowInvalid = true;
  if (s.inQuotes) {
    if (byte === 34) { s.inQuotes = false; s.afterQuote = true; }
    else appendCharacter(s, byte);
    return;
  }
  if (s.afterQuote && byte === 34) { s.afterQuote = false; s.inQuotes = true; appendCharacter(s, byte); return; }
  if (byte === 44) { s.rowHadData = true; finishField(s, now); return; }
  if (byte === 10 || byte === 13) { finishRow(state, now); if (byte === 13) s.skipLF = true; return; }
  s.rowHadData = true;
  if (s.afterQuote) { s.rowInvalid = true; s.afterQuote = false; }
  if (byte === 34) { if (s.atStart) { s.inQuotes = true; s.atStart = false; } else s.rowInvalid = true; return; }
  s.atStart = false; appendCharacter(s, byte);
}
function fingerprint(descriptor, end) {
  const length = Math.min(128, end), buffer = Buffer.alloc(length);
  return length && fs.readSync(descriptor, buffer, 0, length, end - length) === length ? sha(buffer) : null;
}

/** accountScope is an explicit stable account source ID, never a credential hash. */
function readSnapshot(harness, file, prior, options = {}) {
  if (harness !== 'cursor') throw new Error('Unsupported token history format.');
  const account = typeof options.accountScope === 'string' && /^[a-zA-Z0-9_-]{16,200}$/.test(options.accountScope) ? options.accountScope : null;
  const session = account ? sha(`cursor:personal-usage-csv:${account}`) : null, now = nowOf(options.now);
  const state = account ? stateOf(typeof file === 'string' ? file : '', session, prior, now) : fresh(typeof file === 'string' ? file : '', null);
  if (!account) { reject(state); return result(state); }
  const opened = openOwned(file, { home: options.home, extensions: ['.csv'] });
  if (!opened) { reject(state); state.complete = false; return result(state); }
  const { descriptor, stat, signature } = opened;
  const budget = Math.max(1, Math.min(32 * 1024 * 1024, Number.isSafeInteger(options.maxBytes) ? options.maxBytes : 8 * 1024 * 1024));
  try {
    if (state.signature === signature && state.complete) return result(state);
    const size = Number(stat.size), head = fingerprint(descriptor, Math.min(128, size));
    if (size < state.offset || state.ino !== String(stat.ino) || state.dev !== String(stat.dev) ||
        (state.head && state.head !== head) || (state.tail && state.tail !== fingerprint(descriptor, state.offset)) ||
        (state.eofFinalized && state.signature !== signature) || (state.complete && state.signature !== signature && size === state.offset)) {
      state.offset = 0; state.head = null; state.tail = null; state.scanner = scanner(); state.scanDays = {}; state.invalidSchema = false; state.eofFinalized = false;
    }
    state.ino = String(stat.ino); state.dev = String(stat.dev); if (size >= 128) state.head = head;
    const length = Math.min(budget, Math.max(0, size - state.offset)), buffer = Buffer.alloc(length);
    const bytes = length ? fs.readSync(descriptor, buffer, 0, length, state.offset) : 0;
    for (const byte of buffer.subarray(0, bytes)) consume(state, byte, now);
    state.offset += bytes;
    if (state.offset === size && !state.scanner.inQuotes && state.scanner.rowHadData) { finishRow(state, now); state.eofFinalized = true; }
    state.tail = fingerprint(descriptor, state.offset); state.signature = signature;
    state.complete = state.offset === size && !state.scanner.inQuotes && !state.scanner.rowHadData;
    return result(state, bytes);
  } finally { fs.closeSync(descriptor); }
}

module.exports = { readSnapshot };

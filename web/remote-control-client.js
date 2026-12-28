// Remote control client store, WASM codec loader, and non-extractable WebCrypto signing keys.
// Private signing keys are generated with extractable: false and never exported as raw bytes.

export const CONTROL_TIERS = Object.freeze({
  NativeRpc: Object.freeze({
    id: 'NativeRpc',
    label: 'Native RPC',
    shortLabel: 'Native RPC',
    tone: 'accent',
    canPtyWrite: false,
    canSteer: true,
    canDecide: true,
    description: 'Direct structured RPC channel with live streaming, approvals, and steering.',
  }),
  LivePty: Object.freeze({
    id: 'LivePty',
    label: 'Live PTY',
    shortLabel: 'Live PTY',
    tone: 'neutral',
    canPtyWrite: true,
    canSteer: false,
    canDecide: false,
    description: 'Attached to a supervised terminal session with live screen patches and key input.',
  }),
  ObservedHook: Object.freeze({
    id: 'ObservedHook',
    label: 'Observed + Hook',
    shortLabel: 'Observed + Hook',
    tone: 'warning',
    canPtyWrite: false,
    canSteer: false,
    canDecide: false,
    description: 'Read-only observation from provider transcripts. Direct input and approvals are unavailable for this session.',
  }),
});

export const AUTONOMY_LEVELS = Object.freeze(['Manual', 'Guarded', 'Autopilot']);

export const MAX_TRANSCRIPT_ENTRIES = 200;
export const MAX_TRANSCRIPT_BATCH = 32;
export const MAX_TRANSCRIPT_ID_BYTES = 64;
export const MAX_TRANSCRIPT_TITLE_BYTES = 160;
export const MAX_TRANSCRIPT_BODY_BYTES = 8 * 1024;
export const TRANSCRIPT_ROLES = Object.freeze([
  'User',
  'Assistant',
  'ToolUse',
  'ToolResult',
  'Thinking',
  'Diff',
  'System',
]);
const TRANSCRIPT_ROLE_SET = new Set(TRANSCRIPT_ROLES);

export const MAX_SURFACES = 16;
export const MAX_SURFACE_ID_BYTES = 64;
export const MAX_SURFACE_TITLE_BYTES = 160;
export const MAX_SURFACE_SUBTITLE_BYTES = 240;
export const MAX_SURFACE_BLOCKS = 24;
export const MAX_SURFACE_ACTIONS = 6;
export const MAX_SURFACE_ACTION_LABEL_BYTES = 48;
export const MAX_SURFACE_MARKDOWN_BYTES = 2048;
export const MAX_SURFACE_DIFF_BYTES = 4096;
export const MAX_SURFACE_CODE_BYTES = 4096;
export const MAX_SURFACE_METRICS = 6;
export const MAX_SURFACE_KV_ROWS = 12;
export const MAX_SURFACE_CHOICES = 8;
export const MAX_SURFACE_CHECKLIST = 12;
export const MAX_SURFACE_TIMELINE = 12;
export const MAX_SURFACE_SELECTED_IDS = 16;
export const MAX_SURFACE_NOTE_BYTES = 1024;
export const MAX_SURFACE_LABEL_BYTES = 160;
export const MAX_SURFACE_TEXT_BYTES = 512;
export const SURFACE_KINDS = Object.freeze(['Summary', 'DiffReview', 'Decision', 'Progress', 'Comparison', 'Custom']);
export const SURFACE_TONES = Object.freeze(['Neutral', 'Accent', 'Warning', 'Danger', 'Success']);
export const SURFACE_ACTION_STYLES = Object.freeze(['Primary', 'Secondary', 'Destructive']);
export const SURFACE_TIMELINE_STATUSES = Object.freeze(['Pending', 'Active', 'Done', 'Failed']);
const SURFACE_KIND_SET = new Set(SURFACE_KINDS);
const SURFACE_TONE_SET = new Set(SURFACE_TONES);
const SURFACE_ACTION_STYLE_SET = new Set(SURFACE_ACTION_STYLES);
const SURFACE_TIMELINE_STATUS_SET = new Set(SURFACE_TIMELINE_STATUSES);
const MAX_U32 = 0xffff_ffff;
const MAX_I64 = 9223372036854775807n;
const MIN_I64 = -9223372036854775808n;
const UTF8_ENCODER = new TextEncoder();

function parseUnsignedDecimalString(val) {
  if (typeof val === 'bigint') {
    return val >= 0n && val <= MAX_U64 ? val.toString() : null;
  }
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val) || val < 0) return null;
    return BigInt(val).toString();
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= 0n && parsed <= MAX_U64 ? parsed.toString() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function parseSignedDecimalString(val) {
  if (typeof val === 'bigint') {
    return val >= MIN_I64 && val <= MAX_I64 ? val.toString() : null;
  }
  if (typeof val === 'number') {
    if (!Number.isSafeInteger(val)) return null;
    return BigInt(val).toString();
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!/^-?\d+$/.test(trimmed)) return null;
    try {
      const parsed = BigInt(trimmed);
      return parsed >= MIN_I64 && parsed <= MAX_I64 ? parsed.toString() : null;
    } catch {
      return null;
    }
  }
  return null;
}

function hasDisallowedTitleControlChar(text) {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) return true;
  }
  return false;
}

function hasDisallowedMultilineControlChar(text) {
  for (let i = 0; i < text.length; i++) {
    const cp = text.charCodeAt(i);
    if ((cp < 0x20 && cp !== 0x0a && cp !== 0x0d && cp !== 0x09) || (cp >= 0x7f && cp <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function isValidSurfaceId(id) {
  return typeof id === 'string'
    && id.length >= 1
    && id.length <= MAX_SURFACE_ID_BYTES
    && /^[\x21-\x7e]+$/.test(id);
}

function isValidSurfaceSingleLine(value, maxBytes) {
  return typeof value === 'string'
    && UTF8_ENCODER.encode(value).byteLength <= maxBytes
    && !hasDisallowedTitleControlChar(value);
}

function isValidSurfaceMultiLine(value, maxBytes) {
  return typeof value === 'string'
    && UTF8_ENCODER.encode(value).byteLength <= maxBytes
    && !hasDisallowedMultilineControlChar(value);
}

function isU32(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_U32;
}

function normalizeSurfaceBlock(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const keys = Object.keys(raw);
  if (keys.length !== 1) return null;
  const tag = keys[0];
  const payload = raw[tag];
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;

  switch (tag) {
    case 'Markdown':
      if (!isValidSurfaceMultiLine(payload.text, MAX_SURFACE_MARKDOWN_BYTES)) return null;
      return { Markdown: { text: payload.text } };
    case 'Metrics': {
      if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > MAX_SURFACE_METRICS) {
        return null;
      }
      const items = [];
      for (const item of payload.items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        if (!item.label || !isValidSurfaceSingleLine(item.label, MAX_SURFACE_LABEL_BYTES)) return null;
        if (!isValidSurfaceSingleLine(item.value, MAX_SURFACE_LABEL_BYTES)) return null;
        if (!SURFACE_TONE_SET.has(item.tone)) return null;
        items.push({ label: item.label, value: item.value, tone: item.tone });
      }
      return { Metrics: { items } };
    }
    case 'KeyValue': {
      if (!Array.isArray(payload.rows) || payload.rows.length < 1 || payload.rows.length > MAX_SURFACE_KV_ROWS) {
        return null;
      }
      const rows = [];
      for (const row of payload.rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
        if (!row.key || !isValidSurfaceSingleLine(row.key, MAX_SURFACE_LABEL_BYTES)) return null;
        if (!isValidSurfaceSingleLine(row.value, MAX_SURFACE_TEXT_BYTES)) return null;
        rows.push({ key: row.key, value: row.value });
      }
      return { KeyValue: { rows } };
    }
    case 'Diff': {
      if (!payload.path || !isValidSurfaceSingleLine(payload.path, MAX_SURFACE_SUBTITLE_BYTES)) return null;
      if (!isU32(payload.additions) || !isU32(payload.deletions)) return null;
      if (!isValidSurfaceMultiLine(payload.hunk, MAX_SURFACE_DIFF_BYTES)) return null;
      return {
        Diff: {
          path: payload.path,
          additions: payload.additions,
          deletions: payload.deletions,
          hunk: payload.hunk,
        },
      };
    }
    case 'Choices': {
      if (!isValidSurfaceId(payload.group_id)) return null;
      if (!isValidSurfaceSingleLine(payload.prompt, MAX_SURFACE_SUBTITLE_BYTES)) return null;
      if (typeof payload.multi !== 'boolean') return null;
      if (!Array.isArray(payload.options) || payload.options.length < 1 || payload.options.length > MAX_SURFACE_CHOICES) {
        return null;
      }
      const seen = new Set();
      const options = [];
      for (const opt of payload.options) {
        if (!opt || typeof opt !== 'object' || Array.isArray(opt)) return null;
        if (!isValidSurfaceId(opt.id) || seen.has(opt.id)) return null;
        if (!opt.label || !isValidSurfaceSingleLine(opt.label, MAX_SURFACE_LABEL_BYTES)) return null;
        let description = null;
        if (opt.description !== null && opt.description !== undefined) {
          if (!isValidSurfaceSingleLine(opt.description, MAX_SURFACE_SUBTITLE_BYTES)) return null;
          description = opt.description;
        }
        seen.add(opt.id);
        options.push({ id: opt.id, label: opt.label, description });
      }
      return {
        Choices: {
          group_id: payload.group_id,
          prompt: payload.prompt,
          multi: payload.multi,
          options,
        },
      };
    }
    case 'Checklist': {
      if (!isValidSurfaceId(payload.group_id)) return null;
      if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > MAX_SURFACE_CHECKLIST) {
        return null;
      }
      const seen = new Set();
      const items = [];
      for (const item of payload.items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
        if (!isValidSurfaceId(item.id) || seen.has(item.id)) return null;
        if (!item.label || !isValidSurfaceSingleLine(item.label, MAX_SURFACE_SUBTITLE_BYTES)) return null;
        if (typeof item.checked !== 'boolean') return null;
        seen.add(item.id);
        items.push({ id: item.id, label: item.label, checked: item.checked });
      }
      return { Checklist: { group_id: payload.group_id, items } };
    }
    case 'Timeline': {
      if (!Array.isArray(payload.steps) || payload.steps.length < 1 || payload.steps.length > MAX_SURFACE_TIMELINE) {
        return null;
      }
      const steps = [];
      for (const step of payload.steps) {
        if (!step || typeof step !== 'object' || Array.isArray(step)) return null;
        if (!step.label || !isValidSurfaceSingleLine(step.label, MAX_SURFACE_LABEL_BYTES)) return null;
        let detail = null;
        if (step.detail !== null && step.detail !== undefined) {
          if (!isValidSurfaceSingleLine(step.detail, MAX_SURFACE_SUBTITLE_BYTES)) return null;
          detail = step.detail;
        }
        if (!SURFACE_TIMELINE_STATUS_SET.has(step.status)) return null;
        steps.push({ label: step.label, detail, status: step.status });
      }
      return { Timeline: { steps } };
    }
    case 'Code': {
      let language = null;
      if (payload.language !== null && payload.language !== undefined) {
        if (!isValidSurfaceSingleLine(payload.language, 32)) return null;
        language = payload.language;
      }
      if (!isValidSurfaceMultiLine(payload.text, MAX_SURFACE_CODE_BYTES)) return null;
      return { Code: { language, text: payload.text } };
    }
    case 'Notice': {
      if (!SURFACE_TONE_SET.has(payload.tone)) return null;
      if (!payload.text || !isValidSurfaceSingleLine(payload.text, MAX_SURFACE_TEXT_BYTES)) return null;
      return { Notice: { tone: payload.tone, text: payload.text } };
    }
    case 'Progress': {
      if (!payload.label || !isValidSurfaceSingleLine(payload.label, MAX_SURFACE_LABEL_BYTES)) return null;
      if (!isU32(payload.current) || !isU32(payload.total) || payload.total === 0 || payload.current > payload.total) {
        return null;
      }
      return { Progress: { label: payload.label, current: payload.current, total: payload.total } };
    }
    default:
      return null;
  }
}

/** Validates and normalizes a wire `Surface.Update` document. Returns null if malformed. */
export function normalizeSurfaceDoc(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidSurfaceId(raw.surface_id)) return null;
  const rev = parseUnsignedDecimalString(raw.rev);
  if (rev === null) return null;
  if (!raw.title || !isValidSurfaceSingleLine(raw.title, MAX_SURFACE_TITLE_BYTES)) return null;
  let subtitle = null;
  if (raw.subtitle !== null && raw.subtitle !== undefined) {
    if (!isValidSurfaceSingleLine(raw.subtitle, MAX_SURFACE_SUBTITLE_BYTES)) return null;
    subtitle = raw.subtitle;
  }
  if (!SURFACE_KIND_SET.has(raw.kind)) return null;
  if (!Array.isArray(raw.blocks) || raw.blocks.length > MAX_SURFACE_BLOCKS) return null;
  const blocks = [];
  for (const rawBlock of raw.blocks) {
    const block = normalizeSurfaceBlock(rawBlock);
    if (!block) return null;
    blocks.push(block);
  }
  if (!Array.isArray(raw.actions) || raw.actions.length > MAX_SURFACE_ACTIONS) return null;
  const seenActions = new Set();
  const actions = [];
  for (const act of raw.actions) {
    if (!act || typeof act !== 'object' || Array.isArray(act)) return null;
    if (!isValidSurfaceId(act.id) || seenActions.has(act.id)) return null;
    if (!act.label || !isValidSurfaceSingleLine(act.label, MAX_SURFACE_ACTION_LABEL_BYTES)) return null;
    if (!SURFACE_ACTION_STYLE_SET.has(act.style)) return null;
    if (typeof act.requires_confirm !== 'boolean') return null;
    seenActions.add(act.id);
    actions.push({
      id: act.id,
      label: act.label,
      style: act.style,
      requires_confirm: act.requires_confirm,
    });
  }
  const timestampMs = parseSignedDecimalString(raw.timestamp_ms);
  if (timestampMs === null) return null;

  return {
    surface_id: raw.surface_id,
    rev,
    title: raw.title,
    subtitle,
    kind: raw.kind,
    blocks,
    actions,
    timestamp_ms: timestampMs,
    ...(raw.example === true ? { example: true } : {}),
  };
}

/** Validates a wire `Surface.Dismiss` payload. */
export function normalizeSurfaceDismiss(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!isValidSurfaceId(raw.surface_id)) return null;
  return { surface_id: raw.surface_id };
}

/**
 * Merges a validated SurfaceDoc into an existing surface list with strictly
 * monotonic `rev` per `surface_id`, capped at `maxSurfaces` (dropping oldest).
 */
export function mergeSurfaceUpdate(existing, doc, maxSurfaces = MAX_SURFACES) {
  const list = Array.isArray(existing) ? existing : [];
  const safeMax = Math.max(1, Number.isFinite(Number(maxSurfaces)) ? Math.floor(Number(maxSurfaces)) : MAX_SURFACES);
  const idx = list.findIndex(item => item && item.surface_id === doc.surface_id);
  if (idx >= 0) {
    const prevRev = BigInt(parseUnsignedDecimalString(list[idx].rev) || '0');
    const nextRev = BigInt(doc.rev);
    if (nextRev <= prevRev) {
      return { list, applied: false, reason: 'stale_rev' };
    }
    const next = list.slice();
    next[idx] = doc;
    return { list: next, applied: true, reason: 'updated' };
  }
  const appended = [...list, doc];
  const trimmed = appended.length > safeMax ? appended.slice(appended.length - safeMax) : appended;
  return { list: trimmed, applied: true, reason: 'inserted' };
}

export function normalizeTranscriptEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.id !== 'string') return null;
  if (
    raw.id.length < 1
    || raw.id.length > MAX_TRANSCRIPT_ID_BYTES
    || !/^[\x21-\x7e]+$/.test(raw.id)
  ) {
    return null;
  }
  if (typeof raw.role !== 'string' || !TRANSCRIPT_ROLE_SET.has(raw.role)) return null;
  let title = null;
  if (raw.title !== null && raw.title !== undefined) {
    if (typeof raw.title !== 'string') return null;
    if (
      UTF8_ENCODER.encode(raw.title).byteLength > MAX_TRANSCRIPT_TITLE_BYTES
      || hasDisallowedTitleControlChar(raw.title)
    ) {
      return null;
    }
    title = raw.title;
  }
  if (typeof raw.body !== 'string') return null;
  if (UTF8_ENCODER.encode(raw.body).byteLength > MAX_TRANSCRIPT_BODY_BYTES) return null;
  if (typeof raw.is_error !== 'boolean') return null;
  const timestampMs = parseSignedDecimalString(raw.timestamp_ms);
  if (timestampMs === null) return null;

  return {
    id: raw.id,
    role: raw.role,
    title,
    body: raw.body,
    is_error: raw.is_error,
    timestamp_ms: timestampMs,
  };
}

/**
 * Validates and normalizes a wire `Transcript.Batch` payload.
 * Returns null if the batch or any entry is malformed.
 */
export function normalizeTranscriptBatch(rawBatch) {
  if (!rawBatch || typeof rawBatch !== 'object' || Array.isArray(rawBatch)) return null;
  const cursor = parseUnsignedDecimalString(rawBatch.cursor);
  if (cursor === null) return null;
  if (!Array.isArray(rawBatch.entries) || rawBatch.entries.length > MAX_TRANSCRIPT_BATCH) return null;

  const entries = [];
  const seenIds = new Set();
  for (const rawEntry of rawBatch.entries) {
    const entry = normalizeTranscriptEntry(rawEntry);
    if (!entry || seenIds.has(entry.id)) return null;
    seenIds.add(entry.id);
    entries.push(entry);
  }
  return { cursor, entries };
}

const OPERATOR_STEER_PREFIX = '[Operator steering via Engram]: ';
const STEER_DEDUP_WINDOW_MS = 120_000n;

function normalizeSteerBody(text) {
  const s = String(text || '');
  const stripped = s.startsWith(OPERATOR_STEER_PREFIX) ? s.slice(OPERATOR_STEER_PREFIX.length) : s;
  return stripped.trim();
}

/**
 * Merges transcript entries deduplicating by `id`, preserving chronological
 * order (stable by arrival order for equal timestamps), and capping at `maxEntries`
 * by dropping the oldest entries.
 */
export function mergeTranscriptEntries(existing, incoming, maxEntries = MAX_TRANSCRIPT_ENTRIES) {
  const safeMax = Math.max(1, Number.isFinite(Number(maxEntries)) ? Math.floor(Number(maxEntries)) : MAX_TRANSCRIPT_ENTRIES);
  const byId = new Map();
  let order = 0;

  for (const list of [Array.isArray(existing) ? existing : [], Array.isArray(incoming) ? incoming : []]) {
    for (const raw of list) {
      if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string') continue;
      const entry = normalizeTranscriptEntry(raw);
      if (!entry) continue;
      const prev = byId.get(entry.id);
      if (prev) {
        // Update in place (matching iOS semantics) while keeping original arrival order for tie stability.
        byId.set(entry.id, { entry, ts: BigInt(entry.timestamp_ms), order: prev.order });
      } else {
        byId.set(entry.id, { entry, ts: BigInt(entry.timestamp_ms), order: order++ });
      }
    }
  }

  // When a real provider User turn arrives matching a temporary steer-* echo
  // within 120s, drop the temporary steer-* and paired steer-status-* entries.
  const realUserEntries = [];
  for (const record of byId.values()) {
    if (record.entry.role === 'User' && !record.entry.id.startsWith('steer-')) {
      const normalized = normalizeSteerBody(record.entry.body);
      if (normalized) realUserEntries.push({ ts: record.ts, body: normalized });
    }
  }
  if (realUserEntries.length > 0) {
    const statusTsBySuffix = new Map();
    for (const record of byId.values()) {
      if (record.entry.id.startsWith('steer-status-')) {
        statusTsBySuffix.set(record.entry.id.slice('steer-status-'.length), record.ts);
      }
    }
    const matchedSuffixes = new Set();
    for (const record of byId.values()) {
      if (record.entry.role !== 'User' || !record.entry.id.startsWith('steer-')) continue;
      const normalized = normalizeSteerBody(record.entry.body);
      if (!normalized) continue;
      const suffix = record.entry.id.slice('steer-'.length);
      const statusTs = statusTsBySuffix.get(suffix);
      for (const real of realUserEntries) {
        const deltaInitial = real.ts >= record.ts ? real.ts - record.ts : record.ts - real.ts;
        const deltaStatus = statusTs !== undefined
          ? (real.ts >= statusTs ? real.ts - statusTs : statusTs - real.ts)
          : deltaInitial;
        const delta = deltaStatus < deltaInitial ? deltaStatus : deltaInitial;
        if (delta <= STEER_DEDUP_WINDOW_MS && real.body === normalized) {
          matchedSuffixes.add(suffix);
          break;
        }
      }
    }
    for (const suffix of matchedSuffixes) {
      byId.delete(`steer-${suffix}`);
      byId.delete(`steer-status-${suffix}`);
    }
  }

  const indexed = Array.from(byId.values());
  indexed.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.order - b.order));
  const trimmed = indexed.length > safeMax ? indexed.slice(indexed.length - safeMax) : indexed;
  return trimmed.map(item => item.entry);
}

export const STATUS_META = Object.freeze({
  Running: Object.freeze({ label: 'Working', glyph: 'loader-circle', presence: 'working', state: 'running' }),
  WaitingPermission: Object.freeze({ label: 'Waiting for approval', glyph: 'shield-check', presence: 'reconnect', state: 'stale' }),
  WaitingQuestion: Object.freeze({ label: 'Waiting for answer', glyph: 'message-square', presence: 'reconnect', state: 'stale' }),
  Idle: Object.freeze({ label: 'Idle', glyph: 'pause', presence: 'quiet', state: 'unknown' }),
  Error: Object.freeze({ label: 'Error', glyph: 'circle-alert', presence: 'reconnect', state: 'failed' }),
  Exited: Object.freeze({ label: 'Exited', glyph: 'square', presence: 'quiet', state: 'completed' }),
});

export function tierMeta(tier) {
  if (tier === 'NativeRpc' || tier === 'LivePty' || tier === 'ObservedHook') return CONTROL_TIERS[tier];
  const normalized = String(tier || '').toLowerCase();
  if (normalized === 'native_rpc' || normalized === 'nativerpc' || normalized === 'native rpc') return CONTROL_TIERS.NativeRpc;
  if (normalized === 'live_pty' || normalized === 'livepty' || normalized === 'live pty') return CONTROL_TIERS.LivePty;
  return CONTROL_TIERS.ObservedHook;
}

export function statusMeta(status) {
  return STATUS_META[status] || STATUS_META.Idle;
}

export function normalizeTaintFlags(taint) {
  if (typeof taint === 'number' && Number.isFinite(taint)) return taint | 0;
  if (taint && typeof taint === 'object') {
    if (typeof taint.bits === 'number' && Number.isFinite(taint.bits)) return taint.bits | 0;
    if (Array.isArray(taint)) {
      let bits = 0;
      for (const item of taint) {
        const key = String(item || '').toUpperCase();
        if (key.includes('INPUT')) bits |= 1 << 0;
        else if (key.includes('FILE')) bits |= 1 << 1;
        else if (key.includes('NETWORK')) bits |= 1 << 2;
        else if (key.includes('TOOL')) bits |= 1 << 3;
        else bits |= 1 << 0;
      }
      return bits;
    }
  }
  if (typeof taint === 'string' && taint.trim()) {
    let bits = 0;
    const upper = taint.toUpperCase();
    if (upper.includes('INPUT')) bits |= 1 << 0;
    if (upper.includes('FILE')) bits |= 1 << 1;
    if (upper.includes('NETWORK')) bits |= 1 << 2;
    if (upper.includes('TOOL')) bits |= 1 << 3;
    return bits || (1 << 0);
  }
  return 0;
}

export function formatDigestPrefix(digest, prefixLen = 12) {
  if (!digest) return '';
  if (typeof digest === 'string') {
    const clean = digest.replace(/^sha256:/i, '').replace(/[^0-9a-f]/gi, '').toLowerCase();
    return clean ? clean.slice(0, prefixLen) : '';
  }
  if (digest instanceof Uint8Array || Array.isArray(digest)) {
    const hex = Array.from(digest, byte => (Number(byte) & 0xff).toString(16).padStart(2, '0')).join('');
    return hex.slice(0, prefixLen);
  }
  return '';
}

export function computeLocalFanOut(meanNeglectMs, meanInteractionMs, wasmMod = null) {
  const neglect = Math.max(0, Number(meanNeglectMs) || 0);
  const interaction = Math.max(0, Number(meanInteractionMs) || 0);
  if (wasmMod && typeof wasmMod.compute_fan_out_json === 'function') {
    try {
      const parsed = JSON.parse(wasmMod.compute_fan_out_json(neglect, interaction));
      if (Number.isFinite(parsed?.fan_out) && Number.isFinite(parsed?.attention_demand)) {
        return { fanOut: parsed.fan_out, attentionDemand: parsed.attention_demand };
      }
    } catch {
      // Fall back to identical formula below.
    }
  }
  if (interaction <= 0) return { fanOut: 0, attentionDemand: 0 };
  const cycle = neglect + interaction;
  return { fanOut: cycle / interaction, attentionDemand: interaction / cycle };
}

export function createEmptyTerminalState(cols = 80, rows = 24) {
  const safeCols = Math.max(1, Number.isFinite(cols) ? Math.floor(cols) : 80);
  const safeRows = Math.max(1, Number.isFinite(rows) ? Math.floor(rows) : 24);
  return {
    rev: 0,
    cols: safeCols,
    rows: safeRows,
    cursorRow: 0,
    cursorCol: 0,
    lines: Array.from({ length: safeRows }, () => ''),
  };
}

/**
 * Apply a vte TerminalPatch strictly following edith-proto sequencing rules:
 * - Ignore stale revisions (patch.rev <= state.rev).
 * - Apply full snapshots when patch.base_rev is null/undefined.
 * - Request a snapshot on any base_rev gap (patch.base_rev !== state.rev).
 */
export function applyTerminalPatch(current, patch) {
  const base = current && Array.isArray(current.lines) ? current : createEmptyTerminalState();
  if (!patch || typeof patch !== 'object') {
    return { state: base, applied: false, needsSnapshot: false, reason: 'invalid_patch' };
  }
  const rev = Number(patch.rev);
  if (!Number.isFinite(rev) || rev < 0) {
    return { state: base, applied: false, needsSnapshot: false, reason: 'invalid_rev' };
  }
  if (rev <= base.rev) {
    return { state: base, applied: false, needsSnapshot: false, reason: 'stale_rev' };
  }
  const hasBase = patch.base_rev !== null && patch.base_rev !== undefined && patch.base_rev !== '';
  const baseRev = hasBase ? Number(patch.base_rev) : null;
  if (hasBase && (!Number.isFinite(baseRev) || baseRev !== base.rev)) {
    return { state: base, applied: false, needsSnapshot: true, reason: 'base_rev_mismatch' };
  }

  const cols = Math.max(1, Number.isFinite(Number(patch.cols)) ? Math.floor(Number(patch.cols)) : base.cols);
  const rows = Math.max(1, Number.isFinite(Number(patch.rows)) ? Math.floor(Number(patch.rows)) : base.rows);
  const nextLines = hasBase
    ? base.lines.slice(0, rows)
    : Array.from({ length: rows }, () => '');
  while (nextLines.length < rows) nextLines.push('');

  const dirtyRows = Array.isArray(patch.dirty_rows) ? patch.dirty_rows : [];
  for (const dirty of dirtyRows) {
    const idx = Number(dirty?.row);
    if (!Number.isInteger(idx) || idx < 0 || idx >= rows) continue;
    nextLines[idx] = String(dirty?.text ?? '').slice(0, Math.max(cols, 512));
  }

  const cursorRow = Math.max(0, Math.min(rows - 1, Number.isFinite(Number(patch.cursor_row)) ? Math.floor(Number(patch.cursor_row)) : base.cursorRow));
  const cursorCol = Math.max(0, Math.min(cols - 1, Number.isFinite(Number(patch.cursor_col)) ? Math.floor(Number(patch.cursor_col)) : base.cursorCol));

  return {
    state: { rev, cols, rows, cursorRow, cursorCol, lines: nextLines },
    applied: true,
    needsSnapshot: false,
    reason: hasBase ? 'delta_applied' : 'snapshot_applied',
  };
}

/** Deterministic DecisionGate transition helper. */
export function transitionDecisionGate(gates, gateId, decision, meta = {}) {
  const list = Array.isArray(gates) ? gates : [];
  const nextState = decision === 'Approve'
    ? 'approved'
    : decision === 'Deny'
      ? 'denied'
      : decision === 'Reply'
        ? 'replied'
        : decision === 'Expire'
          ? 'expired'
          : 'pending';
  return list.map(gate => {
    if (!gate || gate.gate_id !== gateId) return gate;
    if (gate.state && gate.state !== 'pending' && gate.state !== 'submitting') return gate;
    return {
      ...gate,
      state: nextState,
      decision,
      replyText: typeof meta.replyText === 'string' ? meta.replyText : gate.replyText,
      resolvedAtMs: Number.isFinite(meta.nowMs) ? meta.nowMs : Date.now(),
      signed: Boolean(meta.signed),
      signatureAlg: meta.signatureAlg || gate.signatureAlg || null,
    };
  });
}

let cachedWasmPromise = null;
let cachedWasmModule = null;

/** Lazily loads the vendored edith-proto WASM package; gracefully returns null when unavailable. */
export function loadProtoWasm({ loader } = {}) {
  if (cachedWasmModule) return Promise.resolve(cachedWasmModule);
  if (cachedWasmPromise && !loader) return cachedWasmPromise;
  const run = async () => {
    try {
      const mod = loader ? await loader() : await import('./vendor/edith-proto-wasm/edith_proto.js');
      if (typeof mod?.default === 'function') {
        await mod.default();
      }
      cachedWasmModule = mod;
      return mod;
    } catch {
      return null;
    }
  };
  if (loader) return run();
  cachedWasmPromise = run();
  return cachedWasmPromise;
}

function bytesToHex(bytes) {
  return Array.from(bytes, b => (b & 0xff).toString(16).padStart(2, '0')).join('');
}

const KEY_DB_NAME = 'edith-remote-keys-v1';
const KEY_STORE = 'signing';
const DEFAULT_KEY_SCOPE = 'device-ecdsa-p256';
const DEFAULT_X25519_SCOPE = 'device-x25519';
const BINDINGS_STORAGE_PREFIX = 'edith-remote-bindings-v1';
const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const P256_HALF_N = P256_N >> 1n;

export const RELAY_PROTOCOL_VERSION = 1;
export const RELAY_ENVELOPE_BYTES = 8;
export const RELAY_HEADER_BYTES = 49;
const MAX_RELAY_FRAME_BYTES = 66_000;
const MAX_RELAY_CIPHERTEXT_BYTES = 65_543; // 8-byte counter + 65519-byte plaintext + 16-byte tag
const MAX_RELAY_TOKEN_BYTES = MAX_RELAY_FRAME_BYTES - RELAY_ENVELOPE_BYTES - 4;
const MAX_U64 = 0xffff_ffff_ffff_ffffn;

const RELAY_TAG = Object.freeze({
  Auth: 1,
  Packet: 2,
  Resume: 3,
  Ping: 4,
  Pong: 5,
  Error: 6,
});

const MAX_SNAPSHOT_CONCURRENT = 4;
const MAX_SNAPSHOT_PARTS = 1024;
const MAX_SNAPSHOT_BYTES = 256 * 1024;

function hexToBytes(hex) {
  const clean = String(hex || '').trim().toLowerCase();
  if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) return null;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function isValidHex32(hex) {
  return typeof hex === 'string' && /^[0-9a-f]{64}$/i.test(hex.trim());
}

function randomBytes(length, cryptoImpl = globalThis.crypto) {
  const out = new Uint8Array(length);
  if (cryptoImpl && typeof cryptoImpl.getRandomValues === 'function') {
    cryptoImpl.getRandomValues(out);
    return out;
  }
  throw new Error('Secure random source unavailable.');
}

function isLocalhostHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]';
}

export function isValidRelayUrl(url) {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.includes('?') || trimmed.includes('#')) return false;
  if (!/^wss?:\/\//i.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === 'wss:') return true;
    if (parsed.protocol === 'ws:') return isLocalhostHostname(parsed.hostname);
    return false;
  } catch {
    return false;
  }
}

function toU64BigInt(value, label) {
  if (typeof value === 'bigint') {
    if (value < 0n || value > MAX_U64) throw new RangeError(`Invalid u64 for ${label}`);
    return value;
  }
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
    return BigInt(value);
  }
  throw new RangeError(`Invalid u64 for ${label}`);
}

function asUint8Array(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected binary buffer.');
}

/**
 * Encodes an edith-proto::relay_wire frame byte-for-byte:
 * `[ver: u16 LE = 1][msg_type: u16 LE][len: u32 LE][body]`
 */
export function encodeRelayMsg(msg) {
  if (!msg || typeof msg !== 'object') throw new TypeError('Invalid relay message.');
  let tag;
  let body;

  switch (msg.type) {
    case 'Auth': {
      if (typeof msg.token !== 'string') throw new TypeError('Auth token must be a string.');
      const tokenBytes = new TextEncoder().encode(msg.token);
      if (tokenBytes.byteLength === 0 || tokenBytes.byteLength > MAX_RELAY_TOKEN_BYTES) {
        throw new RangeError('Invalid relay auth token length.');
      }
      tag = RELAY_TAG.Auth;
      body = new Uint8Array(4 + tokenBytes.byteLength);
      new DataView(body.buffer).setUint32(0, tokenBytes.byteLength, true);
      body.set(tokenBytes, 4);
      break;
    }
    case 'Packet': {
      const header = msg.header;
      if (!header || typeof header !== 'object') throw new TypeError('Packet header is required.');
      const routingId = header.routing_id ?? header.routingId;
      if (!(routingId instanceof Uint8Array) || routingId.byteLength !== 32) {
        throw new RangeError('Packet routing_id must be 32 bytes.');
      }
      const sessionEpoch = toU64BigInt(header.session_epoch ?? header.sessionEpoch, 'session_epoch');
      const seq = toU64BigInt(header.seq, 'seq');
      const flags = Number(header.flags);
      if (!Number.isInteger(flags) || flags < 0 || flags > 0xff) {
        throw new RangeError('Packet flags must be a u8.');
      }
      const ciphertext = asUint8Array(msg.ciphertext);
      if (ciphertext.byteLength === 0 || ciphertext.byteLength > MAX_RELAY_CIPHERTEXT_BYTES) {
        throw new RangeError('Invalid packet ciphertext length.');
      }
      tag = RELAY_TAG.Packet;
      body = new Uint8Array(RELAY_HEADER_BYTES + 4 + ciphertext.byteLength);
      const view = new DataView(body.buffer);
      body.set(routingId, 0);
      view.setBigUint64(32, sessionEpoch, true);
      view.setBigUint64(40, seq, true);
      view.setUint8(48, flags);
      view.setUint32(RELAY_HEADER_BYTES, ciphertext.byteLength, true);
      body.set(ciphertext, RELAY_HEADER_BYTES + 4);
      break;
    }
    case 'Resume': {
      const routingId = msg.routing_id ?? msg.routingId;
      if (!(routingId instanceof Uint8Array) || routingId.byteLength !== 32) {
        throw new RangeError('Resume routing_id must be 32 bytes.');
      }
      const sessionEpoch = toU64BigInt(msg.session_epoch ?? msg.sessionEpoch, 'session_epoch');
      const afterSeq = toU64BigInt(msg.after_seq ?? msg.afterSeq, 'after_seq');
      tag = RELAY_TAG.Resume;
      body = new Uint8Array(48);
      const view = new DataView(body.buffer);
      body.set(routingId, 0);
      view.setBigUint64(32, sessionEpoch, true);
      view.setBigUint64(40, afterSeq, true);
      break;
    }
    case 'Ping':
      tag = RELAY_TAG.Ping;
      body = new Uint8Array(0);
      break;
    case 'Pong':
      tag = RELAY_TAG.Pong;
      body = new Uint8Array(0);
      break;
    case 'Error': {
      const code = Number(msg.code);
      if (!Number.isInteger(code) || code < 0 || code > 0xffff) {
        throw new RangeError('Error code must be a u16.');
      }
      tag = RELAY_TAG.Error;
      body = new Uint8Array(2);
      new DataView(body.buffer).setUint16(0, code, true);
      break;
    }
    default:
      throw new Error(`Unknown relay message type: ${String(msg.type)}`);
  }

  const totalLen = RELAY_ENVELOPE_BYTES + body.byteLength;
  if (totalLen > MAX_RELAY_FRAME_BYTES) throw new RangeError('Relay frame exceeds maximum length.');
  const frame = new Uint8Array(totalLen);
  const envView = new DataView(frame.buffer);
  envView.setUint16(0, RELAY_PROTOCOL_VERSION, true);
  envView.setUint16(2, tag, true);
  envView.setUint32(4, body.byteLength, true);
  frame.set(body, RELAY_ENVELOPE_BYTES);
  return frame;
}

/**
 * Decodes and strictly validates an edith-proto::relay_wire binary frame.
 * Enforces version === 1, exact frame length, bounds checks, and UTF-8 validity.
 */
export function decodeRelayMsg(buffer) {
  const bytes = asUint8Array(buffer);
  if (bytes.byteLength < RELAY_ENVELOPE_BYTES || bytes.byteLength > MAX_RELAY_FRAME_BYTES) {
    throw new RangeError('Invalid relay frame length.');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(0, true);
  if (version !== RELAY_PROTOCOL_VERSION) {
    throw new Error(`Unsupported relay protocol version: ${version}`);
  }
  const tag = view.getUint16(2, true);
  const len = view.getUint32(4, true);
  if (RELAY_ENVELOPE_BYTES + len !== bytes.byteLength) {
    throw new RangeError('Relay frame length mismatch.');
  }

  switch (tag) {
    case RELAY_TAG.Auth: {
      if (len < 4) throw new RangeError('Truncated Auth frame.');
      const tokenLen = view.getUint32(RELAY_ENVELOPE_BYTES, true);
      if (tokenLen === 0 || tokenLen > MAX_RELAY_TOKEN_BYTES || 4 + tokenLen !== len) {
        throw new RangeError('Invalid Auth token length.');
      }
      const tokenBytes = bytes.subarray(RELAY_ENVELOPE_BYTES + 4, RELAY_ENVELOPE_BYTES + 4 + tokenLen);
      const token = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(tokenBytes);
      return { type: 'Auth', token };
    }
    case RELAY_TAG.Packet: {
      if (len < RELAY_HEADER_BYTES + 4) throw new RangeError('Truncated Packet frame.');
      const base = RELAY_ENVELOPE_BYTES;
      const routing_id = bytes.slice(base, base + 32);
      const session_epoch = view.getBigUint64(base + 32, true);
      const seq = view.getBigUint64(base + 40, true);
      const flags = view.getUint8(base + 48);
      const ctLen = view.getUint32(base + RELAY_HEADER_BYTES, true);
      if (ctLen === 0 || ctLen > MAX_RELAY_CIPHERTEXT_BYTES || RELAY_HEADER_BYTES + 4 + ctLen !== len) {
        throw new RangeError('Invalid Packet ciphertext length.');
      }
      const ctStart = base + RELAY_HEADER_BYTES + 4;
      return {
        type: 'Packet',
        header: { routing_id, session_epoch, seq, flags },
        ciphertext: bytes.slice(ctStart, ctStart + ctLen),
      };
    }
    case RELAY_TAG.Resume: {
      if (len !== 48) throw new RangeError('Invalid Resume frame length.');
      const base = RELAY_ENVELOPE_BYTES;
      return {
        type: 'Resume',
        routing_id: bytes.slice(base, base + 32),
        session_epoch: view.getBigUint64(base + 32, true),
        after_seq: view.getBigUint64(base + 40, true),
      };
    }
    case RELAY_TAG.Ping:
      if (len !== 0) throw new RangeError('Invalid Ping frame length.');
      return { type: 'Ping' };
    case RELAY_TAG.Pong:
      if (len !== 0) throw new RangeError('Invalid Pong frame length.');
      return { type: 'Pong' };
    case RELAY_TAG.Error:
      if (len !== 2) throw new RangeError('Invalid Error frame length.');
      return { type: 'Error', code: view.getUint16(RELAY_ENVELOPE_BYTES, true) };
    default:
      throw new Error(`Unknown relay message type: ${tag}`);
  }
}

function bindingsStorageKey(scope) {
  const clean = String(scope || '').trim();
  return clean ? `${BINDINGS_STORAGE_PREFIX}:${clean}` : BINDINGS_STORAGE_PREFIX;
}

function readStoredBindings(scope) {
  try {
    if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage) return {};
    const raw = globalThis.localStorage.getItem(bindingsStorageKey(scope));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeStoredBindings(scope, bindings) {
  try {
    if (typeof globalThis.localStorage === 'undefined' || !globalThis.localStorage) return false;
    globalThis.localStorage.setItem(bindingsStorageKey(scope), JSON.stringify(bindings || {}));
    return true;
  } catch {
    return false;
  }
}

function x25519KeyIdForScope(scope) {
  const clean = String(scope || '').trim();
  return clean ? `${DEFAULT_X25519_SCOPE}:${clean}` : DEFAULT_X25519_SCOPE;
}

export function normalizeP256LowS(rawSig) {
  if (!(rawSig instanceof Uint8Array) || rawSig.length !== 64) return rawSig;
  let s = 0n;
  for (let i = 32; i < 64; i++) s = (s << 8n) | BigInt(rawSig[i]);
  if (s === 0n || s >= P256_N || s <= P256_HALF_N) return rawSig;
  let lowS = P256_N - s;
  const out = rawSig.slice();
  for (let i = 63; i >= 32; i--) {
    out[i] = Number(lowS & 0xffn);
    lowS >>= 8n;
  }
  return out;
}

function keyIdForScope(scope) {
  const clean = String(scope || '').trim();
  return clean ? `${DEFAULT_KEY_SCOPE}:${clean}` : DEFAULT_KEY_SCOPE;
}

function openKeyDb() {
  if (typeof indexedDB === 'undefined' || !indexedDB) return Promise.resolve(null);
  return new Promise(resolve => {
    try {
      const req = indexedDB.open(KEY_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(KEY_STORE)) db.createObjectStore(KEY_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readStoredKeyPair(db, keyId) {
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(KEY_STORE, 'readonly');
      const req = tx.objectStore(KEY_STORE).get(keyId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function storeKeyPair(db, keyId, pair) {
  if (!db || !pair) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      tx.objectStore(KEY_STORE).put(pair, keyId);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

function clearStoredBindings(scope = '') {
  try {
    const storage = globalThis.localStorage;
    if (!storage) return false;
    if (scope) {
      storage.removeItem(bindingsStorageKey(scope));
      return true;
    }
    const keysToRemove = [];
    for (let i = 0; i < storage.length; i++) {
      const k = storage.key(i);
      if (k && k.startsWith(BINDINGS_STORAGE_PREFIX)) keysToRemove.push(k);
    }
    for (const k of keysToRemove) storage.removeItem(k);
    return true;
  } catch {
    return false;
  }
}

export async function clearStoredSigningKey(scope = '') {
  const bindingsCleared = clearStoredBindings(scope);
  const db = await openKeyDb();
  if (!db) return bindingsCleared;
  const dbCleared = await new Promise(resolve => {
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      if (scope) {
        tx.objectStore(KEY_STORE).delete(keyIdForScope(scope));
        tx.objectStore(KEY_STORE).delete(x25519KeyIdForScope(scope));
      } else {
        tx.objectStore(KEY_STORE).clear();
      }
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
  return bindingsCleared || dbCleared;
}

async function loadOrCreateX25519Secret({ cryptoImpl = globalThis.crypto, keyScope = '', cached = null } = {}) {
  if (cached instanceof Uint8Array && cached.byteLength === 32) return cached;
  const db = await openKeyDb();
  const keyId = x25519KeyIdForScope(keyScope);
  const stored = await readStoredKeyPair(db, keyId);
  if (stored?.secret instanceof Uint8Array && stored.secret.byteLength === 32) {
    return stored.secret.slice();
  }
  const secret = randomBytes(32, cryptoImpl);
  await storeKeyPair(db, keyId, { secret });
  return secret;
}

/**
 * Generates and stores a non-extractable ECDSA P-256 signing key pair via WebCrypto.
 * Only the raw SEC1 public key point (65 bytes, 04...) is ever exported. Private key
 * bytes never enter JS memory. Signatures are normalized to canonical low-S.
 */
export function createSigningKeyManager({ cryptoImpl = globalThis.crypto, keyScope = '' } = {}) {
  let cachedPair = null;
  let cachedPubHex = '';
  let status = 'idle';
  const keyId = keyIdForScope(keyScope);

  const subtle = cryptoImpl?.subtle || null;

  async function ensureKey() {
    if (cachedPair) {
      return { supported: true, algorithm: 'EcdsaP256', publicKeyHex: cachedPubHex, status: 'ready' };
    }
    if (!subtle || typeof subtle.generateKey !== 'function' || typeof subtle.sign !== 'function') {
      status = 'unavailable';
      return { supported: false, algorithm: 'EcdsaP256', publicKeyHex: '', status };
    }
    try {
      const db = await openKeyDb();
      let pair = await readStoredKeyPair(db, keyId);
      if (!pair?.privateKey || !pair?.publicKey || pair.privateKey.extractable !== false) {
        pair = await subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          false, // STRICT: non-extractable private signing key handle
          ['sign', 'verify'],
        );
        await storeKeyPair(db, keyId, pair);
      }
      cachedPair = pair;
      if (typeof subtle.exportKey === 'function') {
        const raw = await subtle.exportKey('raw', pair.publicKey);
        cachedPubHex = bytesToHex(new Uint8Array(raw));
      }
      status = 'ready';
      return { supported: true, algorithm: 'EcdsaP256', publicKeyHex: cachedPubHex, status };
    } catch {
      status = 'unavailable';
      return { supported: false, algorithm: 'EcdsaP256', publicKeyHex: '', status };
    }
  }

  async function signBytes(bytes) {
    const info = await ensureKey();
    if (!info.supported || !cachedPair?.privateKey) {
      return { ok: false, signature: null, algorithm: 'EcdsaP256', reason: 'webcrypto_unavailable' };
    }
    try {
      const input = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes || []);
      const sigBuffer = await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        cachedPair.privateKey,
        input,
      );
      return { ok: true, signature: normalizeP256LowS(new Uint8Array(sigBuffer)), algorithm: 'EcdsaP256', reason: null };
    } catch {
      return { ok: false, signature: null, algorithm: 'EcdsaP256', reason: 'sign_failed' };
    }
  }

  return {
    ensureKey,
    signBytes,
    getStatus: () => status,
    getPublicKeyHex: () => cachedPubHex,
  };
}

/** Built-in offline sample sessions covering all 3 control tiers, clearly marked as examples. */
export function buildDemoSessions(nowMs = Date.now()) {
  const iso = offsetMs => new Date(nowMs + offsetMs).toISOString();
  return [
    {
      id: 'demo-claude-auth',
      label: 'Claude Code',
      agent: 'claude-code',
      repo: 'edith/gateway',
      branch: 'feat/session-rotation',
      tier: 'NativeRpc',
      status: 'WaitingPermission',
      taint: (1 << 2) | (1 << 1),
      example: true,
      updatedAt: iso(-12_000),
      transcript: [],
      transcriptCursor: '0',
      surfaces: [],
      items: [
        {
          id: 'item-c1',
          kind: 'thinking',
          title: 'Reasoning',
          text: 'Checking whether the token rotation migration touches existing active sessions before running tests.',
          timestamp: iso(-48_000),
        },
        {
          id: 'item-c2',
          kind: 'text',
          role: 'assistant',
          text: 'I updated the refresh token rotation handler to preserve existing session epochs and added a rollback check. Please review the diff and approve the integration test command.',
          streaming: true,
          timestamp: iso(-30_000),
        },
        {
          id: 'item-c3',
          kind: 'tool',
          tool: 'git diff',
          summary: 'Inspected gateway/src/auth.ts (+14 / −3)',
          timestamp: iso(-22_000),
        },
        {
          id: 'item-c4',
          kind: 'diff',
          filePath: 'gateway/src/auth.ts',
          patch: [
            '@@ -118,5 +118,8 @@ export function rotateRefreshToken(session, nowMs) {',
            '   const nextId = randomTokenId();',
            '-  revokeAllTokens(session.id);',
            '+  if (!session.epoch) throw new Error("Missing session epoch");',
            '+  markTokenRotated(session.activeTokenId, nowMs);',
            '+  session.activeTokenId = nextId;',
            '   return issueToken(session.id, nextId, session.epoch);',
          ].join('\n'),
          timestamp: iso(-20_000),
        },
      ],
      gates: [
        {
          gate_id: '0a1b2c3d4e5f60718293a4b5c6d7e8f9',
          kind: 'Exec',
          summary: 'bun test gateway/src/auth.test.ts --env staging-fixtures',
          repo: 'edith/gateway',
          operation_digest: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
          expires_at_ms: nowMs + 180_000,
          taint: (1 << 2) | (1 << 1),
          state: 'pending',
          example: true,
        },
      ],
      terminal: {
        rev: 14,
        cols: 72,
        rows: 10,
        cursorRow: 7,
        cursorCol: 2,
        lines: [
          '~/repos/edith/gateway (feat/session-rotation)',
          '$ git status -s',
          ' M gateway/src/auth.ts',
          '?? gateway/src/auth.test.ts',
          '[edith] Waiting for signed approval before running Exec gate',
          '[edith] Operation sha256:9f86d081884c',
          '[edith] Taint: UNTRUSTED_FILE | UNTRUSTED_NETWORK',
          '> ',
          '',
          '',
        ],
      },
    },
    {
      id: 'demo-codex-pty',
      label: 'Codex',
      agent: 'codex',
      repo: 'edith/web',
      branch: 'fix/mobile-scroll',
      tier: 'LivePty',
      status: 'Running',
      taint: 0,
      example: true,
      updatedAt: iso(-6_000),
      transcript: [],
      transcriptCursor: '0',
      surfaces: [],
      items: [
        {
          id: 'item-x1',
          kind: 'tool',
          tool: 'shell',
          summary: 'bun run typecheck',
          timestamp: iso(-18_000),
        },
        {
          id: 'item-x2',
          kind: 'text',
          role: 'assistant',
          text: 'Typechecking finished cleanly. Re-checking mobile overflow on the diff hunk container at 390×844.',
          streaming: true,
          timestamp: iso(-6_000),
        },
      ],
      gates: [
        {
          gate_id: '11223344556677889900aabbccddeeff',
          kind: 'Question',
          summary: 'Should narrow viewports wrap long terminal rows or keep horizontal scroll?',
          repo: 'edith/web',
          operation_digest: '4e07408562bedb8b60ce05c1decfe3ad16b72230967de01f640b7e4729b49fce',
          expires_at_ms: nowMs + 300_000,
          taint: 0,
          state: 'pending',
          example: true,
        },
      ],
      terminal: {
        rev: 8,
        cols: 72,
        rows: 10,
        cursorRow: 6,
        cursorCol: 0,
        lines: [
          '~/repos/edith/web (fix/mobile-scroll)',
          '$ bun run typecheck',
          '$ bunx tsc --noEmit',
          'Done in 1.42s',
          '$ bun test test/hover-states.test.ts',
          '2 pass, 0 fail',
          '█',
          '',
          '',
          '',
        ],
      },
    },
    {
      id: 'demo-gemini-obs',
      label: 'Gemini CLI',
      agent: 'gemini-cli',
      repo: 'edith/docs',
      branch: 'main',
      tier: 'ObservedHook',
      status: 'Idle',
      taint: 0,
      example: true,
      updatedAt: iso(-95_000),
      transcript: [],
      transcriptCursor: '0',
      surfaces: [],
      items: [
        {
          id: 'item-g1',
          kind: 'text',
          role: 'assistant',
          text: 'Observed hook session connected. Live terminal input is disabled because this agent only reports events and approval hooks.',
          streaming: false,
          timestamp: iso(-95_000),
        },
      ],
      gates: [],
      terminal: {
        rev: 2,
        cols: 72,
        rows: 8,
        cursorRow: 3,
        cursorCol: 0,
        lines: [
          '[observed] Hook telemetry stream attached (read-only)',
          '[observed] Direct PTY write unavailable on Observed + Hook sessions',
          '[observed] Waiting for next hook event…',
          '',
          '',
          '',
          '',
          '',
        ],
      },
    },
  ];
}

// The hub sends display hints in a reserved Text record. Never use this record
// to change a session ID, tier or gate. A read-only hint may disable input.
// Device grants are enforced independently by the host.
const SESSION_RECORD = '\x1eedith-session:';
const ACTIVITY_RECORD = '\x1eedith-activity:';
const MAX_LIVE_FEED_EVENTS = 25;
const HOST_SESSION_ID = 'edith-host';
const HOST_CATALOG_PREFIX = '\x1eedith-host-catalog:';
const SPAWN_RESULT_PREFIX = '\x1eedith-spawn-result:';
export const DEVICE_CAP_SPAWN = 0x10;
const MAX_SPAWN_RESULT_BYTES = 4096;
const MAX_SPAWN_PATH_BYTES = 1024;
const MAX_HANDOFF_TEXT_BYTES = 16384;
const HANDOFF_HARNESS_SET = new Set(['claude-code', 'codex', 'gemini-cli']);

export const SPAWN_FAILURE_MESSAGES = Object.freeze({
  rate_limited: 'Your Mac is limiting new sessions. Wait about 20 seconds, then try again.',
  agent_unavailable: 'That agent isn’t installed or trusted on your Mac. Choose another agent.',
  repo_not_allowed: 'Your Mac didn’t allow that folder. Choose a Git repository under your home folder.',
  limit_reached: 'Your Mac has reached its live session limit. End a session, then try again.',
  spawn_failed: 'Your Mac couldn’t start the session. Check the agent on your Mac.',
  not_permitted: 'This browser can’t start sessions. Enable Start sessions for it in the Edith menu bar.',
  undelivered: 'Couldn’t reach your Mac. Check the Sessions list before trying again.',
  unknown: 'Your Mac didn’t start the session. Check the Edith menu bar on your Mac.',
});

export const CUSTOM_PATH_ERROR_MESSAGES = Object.freeze({
  empty: 'Enter a folder path.',
  notAbsolute: 'Start the path with / or ~/.',
  unknownHome: 'Enter the full path, starting with /Users/.',
  traversal: 'Remove . and .. from the path.',
  invalidCharacters: 'The path contains characters your Mac won’t accept.',
  tooLong: 'The path is too long.',
  outsideHome: 'Choose a folder under your home folder.',
});

function isUnsafeTerminalScalar(cp) {
  return cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)
    || (cp >= 0x200b && cp <= 0x200f)
    || (cp >= 0x2028 && cp <= 0x202e)
    || (cp >= 0x2066 && cp <= 0x2069)
    || cp === 0x061c || cp === 0xfeff
    || (cp >= 0xe0000 && cp <= 0xe007f);
}

function hasUnsafeTerminalScalar(text) {
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i);
    if (isUnsafeTerminalScalar(cp)) return true;
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

/**
 * Mirrors `SpawnResult.decode` in `SpawnOperation.swift`.
 * Returns null if the frame is malformed or violates session-ID safety rules.
 */
export function decodeSpawnResult(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    if (UTF8_ENCODER.encode(raw).byteLength > MAX_SPAWN_RESULT_BYTES) return null;
    try { obj = JSON.parse(raw); } catch { return null; }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (typeof obj.commandId !== 'string') return null;
  const commandId = obj.commandId.toLowerCase();
  if (commandId.length !== 32 || !/^[0-9a-f]{32}$/.test(commandId)) return null;
  if (typeof obj.ok !== 'boolean') return null;
  if (obj.ok) {
    if (typeof obj.sessionId !== 'string') return null;
    const sessionId = obj.sessionId;
    const byteLen = UTF8_ENCODER.encode(sessionId).byteLength;
    if (byteLen < 1 || byteLen > 96 || sessionId === HOST_SESSION_ID) return null;
    for (let i = 0; i < sessionId.length; ) {
      const cp = sessionId.codePointAt(i);
      if (cp > 0x7f || isUnsafeTerminalScalar(cp)) return null;
      i += cp > 0xffff ? 2 : 1;
    }
    return { commandId, ok: true, sessionId, errorCode: null, error: null };
  }
  const rawCode = typeof obj.error === 'string' ? obj.error : '';
  const errorCode = Object.hasOwn(SPAWN_FAILURE_MESSAGES, rawCode) ? rawCode : 'unknown';
  return {
    commandId,
    ok: false,
    sessionId: null,
    errorCode,
    error: SPAWN_FAILURE_MESSAGES[errorCode],
  };
}

/**
 * Infers `/Users/<name>` or `/home/<name>` from a host catalog's repo list,
 * used strictly to expand `~/` custom paths before host-side canonicalization.
 */
export function inferHomeFromCatalog(hostCatalog) {
  const repos = Array.isArray(hostCatalog?.repos) ? hostCatalog.repos : [];
  for (const repo of repos) {
    if (typeof repo?.path !== 'string') continue;
    const parts = repo.path.split('/').filter(Boolean);
    if (parts.length >= 2 && (parts[0] === 'Users' || parts[0] === 'home')) {
      return `/${parts[0]}/${parts[1]}`;
    }
  }
  return null;
}

/**
 * Mirrors `CustomPath.validate` in `SpawnOperation.swift`.
 * Client-side check only; the host canonicalizes and enforces Git work tree & denylist.
 */
export function validateCustomSpawnPath(raw, home = null) {
  if (typeof raw !== 'string') {
    return { ok: false, issue: 'empty', error: CUSTOM_PATH_ERROR_MESSAGES.empty };
  }
  let path = raw.trim();
  if (!path) {
    return { ok: false, issue: 'empty', error: CUSTOM_PATH_ERROR_MESSAGES.empty };
  }
  if (hasUnsafeTerminalScalar(path)) {
    return { ok: false, issue: 'invalidCharacters', error: CUSTOM_PATH_ERROR_MESSAGES.invalidCharacters };
  }
  const cleanHome = typeof home === 'string' && home.trim() ? home.trim() : null;
  if (path === '~' || path.startsWith('~/')) {
    if (!cleanHome) {
      return { ok: false, issue: 'unknownHome', error: CUSTOM_PATH_ERROR_MESSAGES.unknownHome };
    }
    path = cleanHome + path.slice(1);
  }
  if (!path.startsWith('/')) {
    return { ok: false, issue: 'notAbsolute', error: CUSTOM_PATH_ERROR_MESSAGES.notAbsolute };
  }
  const components = path.split('/').filter(Boolean);
  if (components.some(part => part === '.' || part === '..')) {
    return { ok: false, issue: 'traversal', error: CUSTOM_PATH_ERROR_MESSAGES.traversal };
  }
  const normalized = `/${components.join('/')}`;
  if (UTF8_ENCODER.encode(normalized).byteLength > MAX_SPAWN_PATH_BYTES) {
    return { ok: false, issue: 'tooLong', error: CUSTOM_PATH_ERROR_MESSAGES.tooLong };
  }
  if (cleanHome) {
    const homeParts = cleanHome.split('/').filter(Boolean);
    const matchesHome = components.length > homeParts.length
      && homeParts.every((part, idx) => components[idx] === part);
    if (!matchesHome) {
      return { ok: false, issue: 'outsideHome', error: CUSTOM_PATH_ERROR_MESSAGES.outsideHome };
    }
  }
  return { ok: true, path: normalized };
}

/** Returns true when the live connected host advertises the SPAWN capability (`0x10`). */
export function canSpawnSessions(state) {
  return Boolean(
    state?.connectionState === 'connected'
    && state?.liveDeviceId
    && (((state?.hostCatalog?.caps ?? 0) & DEVICE_CAP_SPAWN) !== 0),
  );
}

/** Normalizes a `/api/remote/handoffs` record, whitelisting known fields. */
export function normalizeHandoff(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = cleanHostText(raw.id, 128);
  if (!id) return null;
  const rawStatus = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : 'pending';
  const status = ['pending', 'claimed', 'transferring', 'running', 'completed', 'failed', 'expired'].includes(rawStatus)
    ? rawStatus
    : 'pending';
  const harnessRaw = cleanHostText(raw.harness, 32);
  return {
    id,
    sourceHostId: cleanHostText(raw.sourceHostId ?? raw.source_host_id, 128) || '',
    targetHostId: cleanHostText(raw.targetHostId ?? raw.target_host_id, 128) || '',
    sourceSessionId: cleanHostText(raw.sourceSessionId ?? raw.source_session_id, 128) || '',
    targetSessionId: cleanHostText(raw.targetSessionId ?? raw.target_session_id, 128) || null,
    harness: harnessRaw || 'claude-code',
    repoName: cleanHostText(raw.repoName ?? raw.repo_name, 160) || '',
    repoUrl: cleanHostText(raw.repoUrl ?? raw.repo_url, 512) || null,
    gitBranch: cleanHostText(raw.gitBranch ?? raw.git_branch, 160) || null,
    gitHeadSha: cleanHostText(raw.gitHeadSha ?? raw.git_head_sha, 64) || null,
    status,
    errorMessage: cleanHostText(raw.errorMessage ?? raw.error_message, 400) || null,
    createdAt: cleanHostText(raw.createdAt ?? raw.created_at, 64) || null,
    updatedAt: cleanHostText(raw.updatedAt ?? raw.updated_at, 64) || null,
    expiresAt: cleanHostText(raw.expiresAt ?? raw.expires_at, 64) || null,
  };
}

function normalizeHandoffHarness(agent) {
  const lower = String(agent || '').trim().toLowerCase();
  if (HANDOFF_HARNESS_SET.has(lower)) return lower;
  if (lower.includes('codex')) return 'codex';
  if (lower.includes('gemini')) return 'gemini-cli';
  return 'claude-code';
}

export const HOST_KINDS = Object.freeze({
  mac: Object.freeze({ id: 'mac', label: 'Mac', glyph: 'command', tone: 'neutral' }),
  linux: Object.freeze({ id: 'linux', label: 'Linux', glyph: 'terminal', tone: 'neutral' }),
  cloud: Object.freeze({ id: 'cloud', label: 'Cloud', glyph: 'cloud', tone: 'accent' }),
});

/** Returns display metadata for an allowlisted hostKind (`mac` | `linux` | `cloud`), or null. */
export function hostKindMeta(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(HOST_KINDS, kind)) return null;
  return HOST_KINDS[kind];
}

/** Formats host uptime seconds compactly (`45s`, `12m`, `3h`, `1d`, `2d 4h`). */
export function formatHostUptime(sec) {
  if (typeof sec !== 'number' || !Number.isFinite(sec) || sec < 0) return '';
  const total = Math.floor(sec);
  if (total < 60) return `${total}s`;
  if (total < 3600) return `${Math.floor(total / 60)}m`;
  if (total < 86400) return `${Math.floor(total / 3600)}h`;
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
}

function cleanHostText(value, maxLen = 160) {
  if (typeof value !== 'string') return '';
  let cleaned = '';
  for (let i = 0; i < value.length; i++) {
    const cp = value.charCodeAt(i);
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) {
      cleaned += ' ';
    } else {
      cleaned += value[i];
    }
  }
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

/**
 * Validates and normalizes an `edith-host-catalog:` v1 payload.
 * Preserves optional Cloud Host metadata (`hostKind`, `hostOs`, `hostArch`, `uptimeSec`).
 * Returns null if `v !== 1` or malformed.
 */
export function normalizeHostCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.v !== 'number' || raw.v !== 1) return null;

  const hostKind = typeof raw.hostKind === 'string' && Object.hasOwn(HOST_KINDS, raw.hostKind)
    ? raw.hostKind
    : null;
  const hostOs = cleanHostText(raw.hostOs, 32) || null;
  const hostArch = cleanHostText(raw.hostArch, 32) || null;
  const uptimeSec = typeof raw.uptimeSec === 'number' && Number.isSafeInteger(raw.uptimeSec) && raw.uptimeSec >= 0
    ? raw.uptimeSec
    : null;
  const caps = typeof raw.caps === 'number' && Number.isSafeInteger(raw.caps) && raw.caps >= 0
    ? raw.caps
    : null;
  const features = Array.isArray(raw.features)
    ? raw.features.filter(f => typeof f === 'string').slice(0, 32)
    : [];
  const maxRemoteSessions = typeof raw.limits?.maxRemoteSessions === 'number'
    && Number.isSafeInteger(raw.limits.maxRemoteSessions)
    && raw.limits.maxRemoteSessions >= 0
    ? raw.limits.maxRemoteSessions
    : null;

  const seenAgents = new Set();
  const agents = [];
  if (Array.isArray(raw.agents)) {
    for (const item of raw.agents.slice(0, 32)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id : '';
      if (!/^[a-z0-9_-]{1,32}$/.test(id) || seenAgents.has(id)) continue;
      seenAgents.add(id);
      const label = cleanHostText(item.label, 160) || id;
      agents.push({
        id,
        label,
        installed: item.installed === true,
        wrapped: item.wrapped === true,
      });
    }
  }

  const seenRepos = new Set();
  const repos = [];
  if (Array.isArray(raw.repos)) {
    for (const item of raw.repos.slice(0, 50)) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const id = typeof item.id === 'string' ? item.id : '';
      const path = typeof item.path === 'string' ? item.path : '';
      if (!/^[0-9a-f]{16}$/i.test(id) || !path.startsWith('/') || seenRepos.has(id)) continue;
      if (hasDisallowedTitleControlChar(path) || UTF8_ENCODER.encode(path).byteLength > 1024) continue;
      seenRepos.add(id);
      const fallback = path.split('/').filter(Boolean).pop() || path;
      const name = cleanHostText(item.name, 160) || fallback;
      const lastActiveMs = typeof item.lastActiveMs === 'number' && Number.isSafeInteger(item.lastActiveMs)
        ? item.lastActiveMs
        : 0;
      repos.push({ id, name, path, lastActiveMs });
    }
  }

  return {
    host: cleanHostText(raw.host, 160),
    hostKind,
    hostOs,
    hostArch,
    uptimeSec,
    caps,
    features,
    maxRemoteSessions,
    agents,
    repos,
  };
}

export const CLOUD_HOST_PROVIDERS = Object.freeze({
  cloudrun: Object.freeze({ id: 'cloudrun', label: 'Cloud computer', shortLabel: 'Cloud', hostKind: 'cloud', glyph: 'cloud', tone: 'accent' }),
  ssh_host: Object.freeze({ id: 'ssh_host', label: 'SSH host', shortLabel: 'SSH', hostKind: 'linux', glyph: 'terminal', tone: 'neutral' }),
  mac: Object.freeze({ id: 'mac', label: 'Mac', shortLabel: 'Mac', hostKind: 'mac', glyph: 'command', tone: 'neutral' }),
  linux: Object.freeze({ id: 'linux', label: 'Linux', shortLabel: 'Linux', hostKind: 'linux', glyph: 'terminal', tone: 'neutral' }),
});

export const CLOUD_HOST_STATUSES = Object.freeze({
  provisioning: Object.freeze({ id: 'provisioning', label: 'Provisioning', tone: 'warning', glyph: 'loader-circle' }),
  running: Object.freeze({ id: 'running', label: 'Running', tone: 'accent', glyph: 'circle-check' }),
  sleeping: Object.freeze({ id: 'sleeping', label: 'Sleeping', tone: 'neutral', glyph: 'pause' }),
  stopped: Object.freeze({ id: 'stopped', label: 'Stopped', tone: 'neutral', glyph: 'square' }),
  error: Object.freeze({ id: 'error', label: 'Error', tone: 'danger', glyph: 'circle-alert' }),
});

export const CLOUD_HOST_REGIONS = Object.freeze([
  'us-central1',
  'us-east1',
  'us-west1',
  'europe-west1',
  'asia-northeast1',
]);

export function hostProviderMeta(provider) {
  if (typeof provider !== 'string' || !Object.hasOwn(CLOUD_HOST_PROVIDERS, provider)) return null;
  return CLOUD_HOST_PROVIDERS[provider];
}

export function cloudHostStatusMeta(status) {
  if (typeof status !== 'string' || !Object.hasOwn(CLOUD_HOST_STATUSES, status)) {
    return CLOUD_HOST_STATUSES.stopped;
  }
  return CLOUD_HOST_STATUSES[status];
}

function cleanMultilineInstructions(value, maxLen = 4096) {
  if (typeof value !== 'string') return null;
  let cleaned = '';
  for (let i = 0; i < value.length; i++) {
    const cp = value.charCodeAt(i);
    if ((cp < 0x20 && cp !== 0x0a && cp !== 0x09) || (cp >= 0x7f && cp <= 0x9f)) {
      continue;
    }
    cleaned += value[i];
  }
  const trimmed = cleaned.trim().slice(0, maxLen);
  return trimmed || null;
}

/**
 * Strictly validates an RFC-safe SSH target (`user@host`).
 * Rejects leading `-`, whitespace, quotes, backticks, `;`, `|`, `&`, `$`, and shell metacharacters.
 */
export function validateSshTarget(target) {
  if (typeof target !== 'string') {
    return { ok: false, error: 'Enter an SSH target as user@host.' };
  }
  const trimmed = target.trim();
  if (!trimmed) {
    return { ok: false, error: 'Enter an SSH target as user@host.' };
  }
  if (trimmed.length > 318) {
    return { ok: false, error: 'SSH target is too long.' };
  }
  if (trimmed.startsWith('-')) {
    return { ok: false, error: 'SSH target cannot start with a hyphen.' };
  }
  if (/[\s\x00-\x1f\x7f;|&$`'"\\(){}[\]<>!*?~#:/]/.test(trimmed)) {
    return { ok: false, error: 'SSH target contains invalid characters. Use user@host only.' };
  }
  const parts = trimmed.split('@');
  if (parts.length !== 2) {
    return { ok: false, error: 'Use exact user@host format with a single @.' };
  }
  const [user, host] = parts;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(user) || user.startsWith('-') || user === '.' || user === '..') {
    return { ok: false, error: 'Username must be 1–64 safe characters (letters, numbers, ., _, -).' };
  }
  if (!/^[A-Za-z0-9.-]{1,253}$/.test(host) || host.startsWith('-') || host.endsWith('-') || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return { ok: false, error: 'Hostname must be a valid DNS name or IPv4 address.' };
  }
  const labels = host.split('.');
  for (const label of labels) {
    if (!label || label.length > 63 || label.startsWith('-') || label.endsWith('-')) {
      return { ok: false, error: 'Hostname contains an invalid label.' };
    }
  }
  if (labels.length === 4 && labels.every(l => /^\d+$/.test(l))) {
    for (const octet of labels) {
      const n = Number(octet);
      if (!Number.isInteger(n) || n < 0 || n > 255) {
        return { ok: false, error: 'IPv4 octet must be between 0 and 255.' };
      }
    }
  }
  return { ok: true, target: `${user}@${host}`, user, host };
}

export function validateHostLabel(label, { maxLen = 64, required = false } = {}) {
  if (label == null || label === '') {
    return required ? { ok: false, error: 'Host label is required.' } : { ok: true, label: '' };
  }
  if (typeof label !== 'string') {
    return { ok: false, error: 'Host label must be text.' };
  }
  const trimmed = label.trim();
  if (!trimmed) {
    return required ? { ok: false, error: 'Host label is required.' } : { ok: true, label: '' };
  }
  if (hasDisallowedTitleControlChar(trimmed)) {
    return { ok: false, error: 'Host label cannot contain control characters.' };
  }
  if (trimmed.length > maxLen) {
    return { ok: false, error: `Host label must be ${maxLen} characters or fewer.` };
  }
  return { ok: true, label: trimmed };
}

export function validateSshRelayUrl(relayUrl) {
  if (relayUrl == null || String(relayUrl).trim() === '') {
    return { ok: true, relayUrl: '' };
  }
  if (typeof relayUrl !== 'string') {
    return { ok: false, error: 'Relay URL must be text.' };
  }
  const trimmed = relayUrl.trim();
  if (/\s/.test(trimmed) || hasDisallowedTitleControlChar(trimmed) || trimmed.length > 2048) {
    return { ok: false, error: 'Relay URL must not contain whitespace or control characters.' };
  }
  if (!/^wss:\/\//i.test(trimmed)) {
    return { ok: false, error: 'Relay URL must use wss://.' };
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    return { ok: false, error: 'Relay URL must not include query strings or fragments.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'wss:' || !parsed.hostname) {
      return { ok: false, error: 'Relay URL must be a valid wss:// URL.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Relay URL must not include embedded credentials.' };
    }
    return { ok: true, relayUrl: trimmed };
  } catch {
    return { ok: false, error: 'Relay URL must be a valid wss:// URL.' };
  }
}

function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (h === 'localhost' || h === '::1' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) || /^0\./.test(h)) return true;
  const m172 = h.match(/^172\.(\d+)\./);
  if (m172) {
    const second = Number(m172[1]);
    if (second >= 16 && second <= 31) return true;
  }
  if (/^(fc|fd|fe80)/i.test(h) && h.includes(':')) return true;
  return false;
}

export function validateCloudRepoUrl(repoUrl) {
  if (repoUrl == null || String(repoUrl).trim() === '') {
    return { ok: true, repoUrl: null };
  }
  if (typeof repoUrl !== 'string') {
    return { ok: false, error: 'Repository URL must be text.' };
  }
  const trimmed = repoUrl.trim();
  if (hasDisallowedTitleControlChar(trimmed) || /\s/.test(trimmed) || trimmed.length > 512) {
    return { ok: false, error: 'Repository URL contains invalid characters.' };
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'Repository URL must use https://.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Repository URL must not include embedded credentials.' };
    }
    if (isPrivateOrLocalHostname(parsed.hostname)) {
      return { ok: false, error: 'Repository URL cannot point to localhost or a private network address.' };
    }
    return { ok: true, repoUrl: parsed.toString() };
  } catch {
    return { ok: false, error: 'Enter a valid https:// repository URL.' };
  }
}

export function shellQuoteSingle(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Builds a shell-safe bootstrap command referencing `scripts/edith-host-add.sh`
 * and `engramd host-bootstrap`. Returns `{ ok: false, error }` when invalid.
 */
export function buildSshBootstrapCommand({ target, label = '', relayUrl = '' } = {}) {
  const targetCheck = validateSshTarget(target);
  if (!targetCheck.ok) return targetCheck;

  const labelCheck = validateHostLabel(label, { maxLen: 64, required: false });
  if (!labelCheck.ok) return labelCheck;
  if (labelCheck.label && !/^[A-Za-z0-9._ -]{1,64}$/.test(labelCheck.label)) {
    return { ok: false, error: 'Label may only contain letters, numbers, spaces, dots, hyphens, and underscores.' };
  }

  const relayCheck = validateSshRelayUrl(relayUrl);
  if (!relayCheck.ok) return relayCheck;

  const scriptArgs = [shellQuoteSingle(targetCheck.target)];
  const cliArgs = [shellQuoteSingle(targetCheck.target)];
  if (labelCheck.label) {
    scriptArgs.push('--label', shellQuoteSingle(labelCheck.label));
    cliArgs.push('--label', shellQuoteSingle(labelCheck.label));
  }
  if (relayCheck.relayUrl) {
    scriptArgs.push('--relay', shellQuoteSingle(relayCheck.relayUrl));
    cliArgs.push('--relay', shellQuoteSingle(relayCheck.relayUrl));
  }

  return {
    ok: true,
    target: targetCheck.target,
    label: labelCheck.label,
    relayUrl: relayCheck.relayUrl,
    command: `scripts/edith-host-add.sh ${scriptArgs.join(' ')}`,
    cliCommand: `engramd host-bootstrap ${cliArgs.join(' ')}`,
  };
}

/**
 * Validates and normalizes a `/api/remote/hosts` host record.
 * Whitelists known fields so unexpected credentials or tokens are never retained.
 */
export function normalizeCloudHost(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || id.length > 128 || hasDisallowedTitleControlChar(id)) return null;
  const provider = typeof raw.provider === 'string' && Object.hasOwn(CLOUD_HOST_PROVIDERS, raw.provider)
    ? raw.provider
    : null;
  if (!provider) return null;
  const label = cleanHostText(raw.label, 80);
  if (!label) return null;
  const status = typeof raw.status === 'string' && Object.hasOwn(CLOUD_HOST_STATUSES, raw.status)
    ? raw.status
    : 'stopped';
  const region = cleanHostText(raw.region, 32) || (provider === 'cloudrun' ? 'us-central1' : '');
  const relayHostId = cleanHostText(raw.relayHostId ?? raw.relay_host_id, 128) || null;
  const repoUrlRaw = raw.repoUrl ?? raw.repo_url;
  const repoUrl = typeof repoUrlRaw === 'string' && repoUrlRaw.trim() ? cleanHostText(repoUrlRaw, 512) : null;
  const idleRaw = raw.idleTimeoutSec ?? raw.idle_timeout_sec;
  const idleTimeoutSec = typeof idleRaw === 'number' && Number.isSafeInteger(idleRaw) && idleRaw >= 300 && idleRaw <= 86400
    ? idleRaw
    : null;
  const lastActiveAt = cleanHostText(raw.lastActiveAt ?? raw.last_active_at, 64) || null;
  const createdAt = cleanHostText(raw.createdAt ?? raw.created_at, 64) || null;
  const updatedAt = cleanHostText(raw.updatedAt ?? raw.updated_at, 64) || null;
  const terminatedAt = cleanHostText(raw.terminatedAt ?? raw.terminated_at, 64) || null;
  const provisioningMode = cleanHostText(raw.provisioningMode ?? raw.provisioning_mode, 32) || null;
  const instructions = cleanMultilineInstructions(raw.instructions, 4096);
  const message = cleanHostText(raw.message, 400) || null;
  const hostKind = CLOUD_HOST_PROVIDERS[provider].hostKind;

  return {
    id,
    label,
    provider,
    hostKind,
    region,
    status,
    relayHostId,
    repoUrl,
    idleTimeoutSec,
    lastActiveAt,
    createdAt,
    updatedAt,
    terminatedAt,
    provisioningMode,
    instructions,
    message,
  };
}

/**
 * Combines locally paired bindings and fetched `/api/remote/hosts` records into a unified fleet list.
 */
export function buildFleetHosts({
  bindings = {},
  devices = [],
  cloudHosts = [],
  hostCatalog = null,
  liveDeviceId = null,
  connectionState = 'idle',
  selectedHostId = null,
} = {}) {
  const hosts = [];
  const seenIds = new Set();
  const seenRelayHostIds = new Set();
  const deviceById = new Map();
  for (const dev of Array.isArray(devices) ? devices : []) {
    const devId = String(dev?.id || dev?.device_id || '').trim().toLowerCase();
    if (devId) deviceById.set(devId, dev);
  }
  const activeLiveId = liveDeviceId ? String(liveDeviceId).trim().toLowerCase() : '';

  for (const [key, binding] of Object.entries(bindings && typeof bindings === 'object' ? bindings : {})) {
    if (!binding || typeof binding !== 'object') continue;
    const deviceId = String(binding.deviceId || key || '').trim();
    if (!deviceId) continue;
    const lowerId = deviceId.toLowerCase();
    if (seenIds.has(lowerId)) continue;
    const dev = deviceById.get(lowerId);
    if (dev?.revokedAt) continue;

    seenIds.add(lowerId);
    const isLive = Boolean(activeLiveId && lowerId === activeLiveId && connectionState === 'connected');
    const isConnecting = Boolean(activeLiveId && lowerId === activeLiveId && connectionState === 'connecting');
    const catalogKind = isLive ? hostKindMeta(hostCatalog?.hostKind)?.id : null;
    const hostKind = catalogKind || (binding.hostKind && Object.hasOwn(HOST_KINDS, binding.hostKind) ? binding.hostKind : 'mac');
    const kindInfo = HOST_KINDS[hostKind] || HOST_KINDS.mac;
    const hostLabel = cleanHostText(
      (isLive && hostCatalog?.host) || binding.label || dev?.label || dev?.name || `Paired host`,
      80,
    ) || 'Paired host';
    const canonicalHostId = cleanHostText(binding.hostId || dev?.hostId || '', 128) || '';
    const relayHostId = cleanHostText(canonicalHostId || binding.routingId || '', 128) || null;
    if (relayHostId) seenRelayHostIds.add(relayHostId.toLowerCase());

    const active = selectedHostId
      ? String(selectedHostId).toLowerCase() === lowerId
      : isLive || isConnecting;

    hosts.push({
      id: deviceId,
      hostId: canonicalHostId,
      source: 'paired',
      label: hostLabel,
      provider: hostKind === 'cloud' ? 'cloudrun' : hostKind,
      hostKind,
      glyph: kindInfo.glyph,
      status: isLive ? 'running' : isConnecting ? 'provisioning' : 'stopped',
      statusLabel: isLive ? 'Connected' : isConnecting ? 'Connecting' : 'Paired',
      active,
      connected: isLive,
      deviceId,
      routingId: binding.routingId || '',
      region: '',
      repoUrl: null,
      binding,
      cloudHost: null,
    });
  }

  for (const rawHost of Array.isArray(cloudHosts) ? cloudHosts : []) {
    const ch = normalizeCloudHost(rawHost);
    if (!ch || ch.terminatedAt) continue;
    const lowerId = ch.id.toLowerCase();
    if (seenIds.has(lowerId)) continue;
    if (ch.relayHostId && seenRelayHostIds.has(ch.relayHostId.toLowerCase())) continue;
    seenIds.add(lowerId);

    const statusInfo = cloudHostStatusMeta(ch.status);
    const kindInfo = HOST_KINDS[ch.hostKind] || HOST_KINDS.linux;
    const active = selectedHostId ? String(selectedHostId).toLowerCase() === lowerId : false;

    hosts.push({
      id: ch.id,
      hostId: ch.id,
      source: 'cloud',
      label: ch.label,
      provider: ch.provider,
      hostKind: ch.hostKind,
      glyph: kindInfo.glyph,
      status: ch.status,
      statusLabel: statusInfo.label,
      active,
      connected: ch.status === 'running',
      deviceId: '',
      routingId: ch.relayHostId || '',
      region: ch.region,
      repoUrl: ch.repoUrl,
      binding: null,
      cloudHost: ch,
    });
  }

  return hosts;
}

function sessionDisplay(raw) {
  const clean = value => typeof value === 'string' ? value.replace(/[\s\x00-\x1f\x7f]+/g, ' ').trim() : '';
  const label = clean(raw?.label) || clean(raw?.title);
  const agent = clean(raw?.agent) || clean(raw?.harness);
  return {
    ...(label && { label }),
    ...(agent && { agent }),
    ...(typeof raw?.repo === 'string' && { repo: clean(raw.repo) }),
  };
}

function normalizeRemoteSession(raw, idx = 0) {
  const tier = tierMeta(raw?.tier).id;
  const display = sessionDisplay(raw);
  const terminal = raw?.terminal && Array.isArray(raw.terminal.lines)
    ? {
        rev: Number(raw.terminal.rev) || 0,
        cols: Number(raw.terminal.cols) || 72,
        rows: Number(raw.terminal.rows) || 12,
        cursorRow: Number(raw.terminal.cursorRow ?? raw.terminal.cursor_row) || 0,
        cursorCol: Number(raw.terminal.cursorCol ?? raw.terminal.cursor_col) || 0,
        lines: raw.terminal.lines.map(line => String(line ?? '')),
      }
    : createEmptyTerminalState(72, 12);
  return {
    id: String(raw?.id || raw?.session_id || `session-${idx + 1}`),
    label: display.label || display.agent || 'Agent session',
    agent: display.agent || 'other',
    repo: display.repo || '',
    branch: String(raw?.branch || ''),
    tier,
    readOnly: Boolean(raw?.readOnly),
    status: STATUS_META[raw?.status] ? raw.status : 'Idle',
    taint: normalizeTaintFlags(raw?.taint),
    example: Boolean(raw?.example),
    updatedAt: raw?.updatedAt || raw?.updated_at || null,
    transcript: mergeTranscriptEntries([], Array.isArray(raw?.transcript) ? raw.transcript : []),
    transcriptCursor: parseUnsignedDecimalString(raw?.transcriptCursor ?? raw?.transcript_cursor) || '0',
    surfaces: Array.isArray(raw?.surfaces)
      ? raw.surfaces.reduce((acc, item) => {
          const doc = normalizeSurfaceDoc(item);
          return doc ? mergeSurfaceUpdate(acc, doc, MAX_SURFACES).list : acc;
        }, [])
      : [],
    items: Array.isArray(raw?.items) ? raw.items : [],
    gates: Array.isArray(raw?.gates) ? raw.gates.map(gate => ({
      ...gate,
      taint: normalizeTaintFlags(gate?.taint),
      state: gate?.state || 'pending',
    })) : [],
    terminal,
  };
}

/**
 * Controller state store for the Live Remote Control console (#remote).
 */
export function routeSuperAgentCommand(rawPrompt, sessions = []) {
  const cleaned = String(rawPrompt || '').trim().replace(/\s+/g, ' ');
  if (!cleaned) {
    return { kind: 'empty', message: 'Ask what’s running, approve a request, or tell an agent what to do.' };
  }
  const lower = cleaned.toLowerCase();
  const normalized = lower.replace(/[?!.,]+$/g, '');
  const list = Array.isArray(sessions) ? sessions : [];
  const pendingGates = [];
  for (const s of list) {
    for (const g of s.gates || []) {
      if (g.state === 'pending') pendingGates.push({ session: s, gate: g });
    }
  }
  const isSummary = [
    'status', 'summary', 'updates', 'update', 'fleet', 'agents',
    "what's running", 'whats running', 'what is running',
    "what's happening", 'whats happening', 'what is happening',
    'who is waiting', "who's waiting", 'anything waiting',
  ].includes(normalized) || normalized.startsWith("what's running") || normalized.startsWith('status of');

  if (isSummary) {
    const workingCount = list.filter(s =>
      s.status === 'Running' || ['working', 'running', 'generating', 'thinking', 'running_tool', 'responding'].includes(s.liveActivity?.phase),
    ).length;
    const waitingCount = pendingGates.length + list.filter(s => s.status === 'WaitingPermission' || s.status === 'WaitingQuestion').length;
    const headline = workingCount === 0 && waitingCount === 0
      ? `${list.length} session${list.length === 1 ? '' : 's'} connected`
      : workingCount > 0 && waitingCount === 0
        ? `${workingCount} working · none waiting`
        : workingCount === 0
          ? `${waitingCount} waiting for you`
          : `${workingCount} working · ${waitingCount} waiting for you`;
    const lines = [
      ...pendingGates.slice(0, 3).map(({ session, gate }) => `Needs approval · ${session.label} — ${gate.summary || 'Action'}`),
      ...list.slice(0, 5).map(s => `${s.label}${s.repo ? ` · ${s.repo}` : ''} — ${s.liveActivity?.detail || s.liveActivity?.latestFeed || s.status || 'Idle'}`),
    ];
    return { kind: 'summary', headline, lines, workingCount, waitingCount };
  }

  const aliases = [
    ['antigravity', ['antigravity', 'agy']],
    ['claude-desktop', ['claude desktop']],
    ['claude-code', ['claude code', 'claude']],
    ['codex', ['codex']],
    ['chatgpt', ['chatgpt', 'gpt']],
    ['cursor', ['cursor app', 'cursor desktop', 'cursor']],
    ['cursor-agent', ['cursor-agent', 'cursor agent']],
    ['gemini', ['gemini cli', 'gemini']],
  ];
  const matchesAlias = (session, wanted) => {
    const rt = String(session.agent || session.label || '').toLowerCase();
    if (rt.includes(wanted)) return true;
    if (wanted === 'claude-code') return rt.includes('claude');
    if (wanted === 'antigravity') return rt.includes('agy') || rt.includes('antigravity');
    if (wanted === 'chatgpt') return rt.includes('chat') || rt.includes('gpt');
    return false;
  };
  const stripLead = text => text.replace(/^(hey edith[, ]*|edith[, ]*)/i, '')
    .replace(/^(tell|ask|send to|message|ping|have|route to)\s+/i, '').trim();
  const findAgent = text => {
    const body = stripLead(text).replace(/^@/, '');
    const bLower = body.toLowerCase();
    for (const [rt, names] of aliases) {
      for (const alias of names) {
        if (bLower.startsWith(alias) && (bLower.length === alias.length || /[\s:,.\-]/.test(bLower[alias.length]))) {
          const rest = body.slice(alias.length).replace(/^[\s:,\-—]+(to\s+|that\s+)?/i, '').trim();
          return { rt, prompt: rest || cleaned };
        }
      }
    }
    return { rt: null, prompt: stripLead(text) || cleaned };
  };

  for (const [approve, verbs] of [[true, ['approve ', 'allow ', 'confirm ', 'accept ']], [false, ['deny ', 'reject ', 'decline ', 'block ']]]) {
    const verb = verbs.find(v => lower.startsWith(v));
    if (verb) {
      const rest = lower.slice(verb.length).trim();
      const { rt } = findAgent(rest);
      const hit = pendingGates.find(({ session, gate }) =>
        rt ? matchesAlias(session, rt) : (!rest || rest === 'it' || session.label.toLowerCase().includes(rest) || (gate.summary || '').toLowerCase().includes(rest)),
      );
      if (hit) {
        return { kind: 'decideGate', session: hit.session, gate: hit.gate, approve, confidence: 'high' };
      }
      return { kind: 'empty', message: 'No matching pending approval found right now.' };
    }
  }

  if (list.length === 0) return { kind: 'empty', message: 'No running sessions to route to yet.' };
  const { rt, prompt } = findAgent(cleaned);
  if (rt) {
    const hits = list.filter(s => matchesAlias(s, rt));
    if (hits.length === 1) return { kind: 'steer', target: hits[0], prompt, confidence: 'high' };
    if (hits.length > 1) {
      const byRepo = hits.find(s => s.repo && lower.includes(String(s.repo).toLowerCase()));
      if (byRepo) return { kind: 'steer', target: byRepo, prompt, confidence: 'high' };
      return { kind: 'ambiguous', prompt, message: `Multiple ${hits[0].label} sessions are running — pick one.`, candidates: hits };
    }
  }
  const byRepo = list.find(s => s.repo && lower.includes(String(s.repo).toLowerCase()));
  if (byRepo) return { kind: 'steer', target: byRepo, prompt, confidence: 'medium' };
  if (list.length === 1) return { kind: 'steer', target: list[0], prompt, confidence: 'medium' };
  return { kind: 'ambiguous', prompt, message: 'Which agent should receive this?', candidates: list.slice(0, 6) };
}

export function createRemoteControlClient({
  apiFetch = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  cryptoImpl = globalThis.crypto,
  keyManager = null,
  keyScope = '',
  wasmLoader = null,
  onChange = null,
  onAuthError = null,
} = {}) {
  const keys = keyManager || createSigningKeyManager({ cryptoImpl, keyScope });
  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  let wasmMod = null;
  let cachedX25519Secret = null;
  let liveConn = null;
  let lastConnectedDeviceId = null;
  let gateTimer = null;
  let reconnectTimer = null;
  let handoffPollTimer = null;
  let handoffLivePollAttempts = 0;
  let connectGen = 0;
  let handoffGen = 0;
  let pendingSpawnDelivery = null;
  let disposed = false;
  const HANDOFF_POLL_INTERVAL_MS = 3000;
  const MAX_LIVE_HANDOFF_POLL_ATTEMPTS = 20;

  let state = {
    sessions: [],
    activeSessionId: null,
    viewMode: 'cards',
    autonomy: 'Guarded',
    metrics: {
      maxParallelAgents: 0,
      meanNeglectMs: 28_000,
      meanInteractionMs: 11_000,
      attentionDemand: 0,
    },
    devices: [],
    bindings: readStoredBindings(keyScope),
    hosts: [],
    pairedHosts: [],
    cloudHosts: [],
    cloudHostsLoading: false,
    cloudHostsError: '',
    cloudRunnerConfigured: false,
    cloudInstructions: '',
    selectedHostId: null,
    liveDeviceId: null,
    hostCatalog: null,
    spawnState: {
      phase: 'idle',
      commandId: null,
      pendingPrompt: '',
      sessionId: null,
      error: '',
    },
    handoffs: [],
    handoffState: {
      phase: 'idle',
      handoffId: null,
      commandId: null,
      sessionId: null,
      targetHostId: null,
      targetHostLabel: '',
      mode: null,
      exampleOnly: false,
      error: '',
    },
    pairingOffer: null,
    relayToken: null,
    connectionState: 'idle',
    demoMode: false,
    error: '',
    signingStatus: 'idle',
    pendingSnapshotSessions: [],
    liveFeed: [],
  };

  function recomputeMetrics(nextState) {
    const { fanOut, attentionDemand } = computeLocalFanOut(
      nextState.metrics.meanNeglectMs,
      nextState.metrics.meanInteractionMs,
      wasmMod,
    );
    const hosts = buildFleetHosts({
      bindings: nextState.bindings,
      devices: nextState.devices,
      cloudHosts: nextState.cloudHosts,
      hostCatalog: nextState.hostCatalog,
      liveDeviceId: nextState.liveDeviceId,
      connectionState: nextState.connectionState,
      selectedHostId: nextState.selectedHostId,
    });
    return {
      ...nextState,
      hosts,
      metrics: {
        ...nextState.metrics,
        maxParallelAgents: fanOut,
        attentionDemand,
      },
    };
  }

  function commit(updater, terminalUpdateId = null) {
    if (disposed) return state;
    const updated = typeof updater === 'function' ? updater(state) : { ...state, ...updater };
    state = recomputeMetrics(updated);
    for (const listener of listeners) {
      try { listener(state, terminalUpdateId); } catch { /* listener error isolated */ }
    }
    return state;
  }

  async function requestJson(url, options = {}) {
    if (typeof apiFetch !== 'function') throw new Error('Network client unavailable.');
    const headers = {
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };
    const response = await apiFetch(url, {
      ...options,
      credentials: 'same-origin',
      headers,
    });
    if (response?.status === 401) {
      onAuthError?.();
    }
    if (!response?.ok) {
      const err = new Error(`Request failed (${response?.status || 'network'})`);
      err.status = response?.status || 0;
      throw err;
    }
    if (response.status === 204) return null;
    return response.json();
  }

  async function ensureWasm() {
    if (wasmMod) return wasmMod;
    wasmMod = await loadProtoWasm(wasmLoader ? { loader: wasmLoader } : undefined);
    return wasmMod;
  }

  async function ensureX25519Secret() {
    cachedX25519Secret = await loadOrCreateX25519Secret({
      cryptoImpl,
      keyScope,
      cached: cachedX25519Secret,
    });
    return cachedX25519Secret;
  }

  function saveBinding(binding) {
    const id = String(binding?.deviceId || '').trim();
    if (!id) return;
    const next = { ...state.bindings, [id]: binding };
    writeStoredBindings(keyScope, next);
    commit({ bindings: next });
  }

  function removeBinding(deviceId) {
    const id = String(deviceId || '').trim();
    if (!id || !Object.hasOwn(state.bindings, id)) return;
    const next = { ...state.bindings };
    delete next[id];
    writeStoredBindings(keyScope, next);
    commit({ bindings: next });
  }

  async function init() {
    commit({ connectionState: 'loading', error: '' });
    const [loadedWasm, keyInfo] = await Promise.all([
      ensureWasm(),
      keys.ensureKey(),
    ]);
    wasmMod = loadedWasm;
    commit({ signingStatus: keyInfo.status });
    await Promise.allSettled([loadDevices(), loadDemoSessions(), fetchCloudHosts(), listHandoffs()]);
    return state;
  }

  function formatHostApiError(error, fallback) {
    const status = Number(error?.status) || 0;
    if (status === 401) return 'Sign in again to manage hosts.';
    if (status === 403) return 'Managing hosts requires write access in this workspace.';
    if (status === 404) return 'Cloud hosts API is unavailable on this gateway.';
    if (status === 409) return error?.message && !error.message.startsWith('Request failed') ? error.message : 'Host limit reached or conflict detected.';
    if (status === 503) return 'Cloud host runner is temporarily unavailable.';
    return error?.message || fallback;
  }

  async function requestHostJson(url, options = {}) {
    if (typeof apiFetch !== 'function') throw new Error('Network client unavailable.');
    const method = String(options.method || 'GET').toUpperCase();
    const headers = {
      Accept: 'application/json',
      ...(method !== 'GET' && method !== 'HEAD' ? { 'X-Engram-Console': '1' } : {}),
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {}),
    };
    const response = await apiFetch(url, {
      ...options,
      credentials: 'same-origin',
      headers,
    });
    if (response?.status === 401) {
      onAuthError?.();
    }
    let data = null;
    if (response?.status !== 204) {
      try { data = await response.json(); } catch { data = null; }
    }
    if (!response?.ok) {
      const serverMsg = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';
      const err = new Error(serverMsg || `Request failed (${response?.status || 'network'})`);
      err.status = response?.status || 0;
      err.data = data;
      throw err;
    }
    return data;
  }

  let cloudHostsGen = 0;

  async function fetchCloudHosts() {
    const gen = ++cloudHostsGen;
    commit({ cloudHostsLoading: true, cloudHostsError: '' });
    try {
      const data = await requestHostJson('/api/remote/hosts');
      if (gen !== cloudHostsGen) return { ok: false, stale: true };
      const rawHosts = Array.isArray(data?.hosts) ? data.hosts : Array.isArray(data) ? data : [];
      const cloudHosts = rawHosts.map(normalizeCloudHost).filter(Boolean).filter(h => !h.terminatedAt);
      const pairedHosts = Array.isArray(data?.pairedHosts) ? data.pairedHosts : [];
      const runnerConfigured = data?.runnerConfigured === true;
      commit({
        cloudHosts,
        pairedHosts,
        cloudRunnerConfigured: runnerConfigured,
        cloudHostsLoading: false,
        cloudHostsError: '',
      });
      return { ok: true, hosts: cloudHosts, pairedHosts, runnerConfigured };
    } catch (error) {
      if (gen !== cloudHostsGen) return { ok: false, stale: true };
      const msg = formatHostApiError(error, 'Could not load cloud hosts.');
      commit({ cloudHostsLoading: false, cloudHostsError: msg });
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  async function createCloudHost(payload = {}) {
    const provider = typeof payload.provider === 'string' && Object.hasOwn(CLOUD_HOST_PROVIDERS, payload.provider)
      ? payload.provider
      : 'cloudrun';
    const labelCheck = validateHostLabel(payload.label, { maxLen: 80, required: true });
    if (!labelCheck.ok) return { ok: false, error: labelCheck.error, status: 400 };
    const repoCheck = validateCloudRepoUrl(payload.repoUrl);
    if (!repoCheck.ok) return { ok: false, error: repoCheck.error, status: 400 };
    const region = typeof payload.region === 'string' && /^[a-z0-9-]{2,32}$/.test(payload.region.trim())
      ? payload.region.trim()
      : 'us-central1';
    const idleTimeoutSec = typeof payload.idleTimeoutSec === 'number' && Number.isSafeInteger(payload.idleTimeoutSec)
      ? Math.min(86400, Math.max(300, payload.idleTimeoutSec))
      : undefined;

    const body = {
      label: labelCheck.label,
      provider,
      ...(provider === 'cloudrun' ? { region } : {}),
      ...(repoCheck.repoUrl ? { repoUrl: repoCheck.repoUrl } : {}),
      ...(idleTimeoutSec !== undefined ? { idleTimeoutSec } : {}),
    };

    const gen = ++cloudHostsGen;
    try {
      const data = await requestHostJson('/api/remote/hosts', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (gen !== cloudHostsGen) return { ok: false, stale: true };
      const runnerConfigured = data?.runnerConfigured === true;
      const instructions = cleanMultilineInstructions(
        data?.instructions || data?.bootstrap?.commands?.join?.('\n') || data?.host?.instructions || '',
        4096,
      ) || '';
      const rawHost = data?.host && typeof data.host === 'object'
        ? {
            ...data.host,
            ...(data.provisioningMode && !data.host.provisioningMode ? { provisioningMode: data.provisioningMode } : {}),
            ...(instructions && !data.host.instructions ? { instructions } : {}),
          }
        : null;
      const host = rawHost ? normalizeCloudHost(rawHost) : null;
      commit(prev => {
        const nextCloud = host
          ? [host, ...prev.cloudHosts.filter(h => h.id !== host.id)]
          : prev.cloudHosts;
        return {
          ...prev,
          cloudHosts: nextCloud,
          cloudRunnerConfigured: runnerConfigured,
          cloudInstructions: instructions || prev.cloudInstructions,
          cloudHostsError: '',
        };
      });
      return {
        ok: true,
        runnerConfigured,
        provisioningMode: data?.provisioningMode || host?.provisioningMode || null,
        instructions,
        host,
      };
    } catch (error) {
      const msg = formatHostApiError(error, 'Could not create host.');
      commit({ cloudHostsError: msg });
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  async function mutateCloudHostLifecycle(id, action) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return { ok: false, error: 'Missing host id.', status: 400 };
    const gen = ++cloudHostsGen;
    try {
      const data = await requestHostJson(`/api/remote/hosts/${encodeURIComponent(cleanId)}/${action}`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (gen !== cloudHostsGen) return { ok: false, stale: true };
      const runnerConfigured = typeof data?.runnerConfigured === 'boolean'
        ? data.runnerConfigured
        : state.cloudRunnerConfigured;
      const host = data?.host ? normalizeCloudHost(data.host) : null;
      const message = cleanHostText(data?.message, 400) || '';
      commit(prev => ({
        ...prev,
        cloudRunnerConfigured: runnerConfigured,
        cloudHosts: host
          ? prev.cloudHosts.map(h => (h.id === host.id ? { ...host, ...(message && !host.message ? { message } : {}) } : h))
          : prev.cloudHosts,
        cloudHostsError: '',
      }));
      return { ok: true, runnerConfigured, host, message };
    } catch (error) {
      const msg = formatHostApiError(error, `Could not ${action} host.`);
      commit({ cloudHostsError: msg });
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  const wakeCloudHost = id => mutateCloudHostLifecycle(id, 'wake');
  const sleepCloudHost = id => mutateCloudHostLifecycle(id, 'sleep');

  async function terminateCloudHost(id) {
    const cleanId = typeof id === 'string' ? id.trim() : '';
    if (!cleanId) return { ok: false, error: 'Missing host id.', status: 400 };
    const gen = ++cloudHostsGen;
    try {
      const data = await requestHostJson(`/api/remote/hosts/${encodeURIComponent(cleanId)}`, {
        method: 'DELETE',
      });
      if (gen !== cloudHostsGen) return { ok: false, stale: true };
      if (data?.terminated === false) {
        return { ok: false, error: data?.error || 'Could not terminate host.', terminated: false };
      }
      commit(prev => ({
        ...prev,
        cloudHosts: prev.cloudHosts.filter(h => h.id !== cleanId),
        selectedHostId: prev.selectedHostId === cleanId ? null : prev.selectedHostId,
        cloudHostsError: '',
      }));
      return { ok: true, id: cleanId, terminated: true };
    } catch (error) {
      const msg = formatHostApiError(error, 'Could not terminate host.');
      commit({ cloudHostsError: msg });
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  async function selectHost(bindingOrId) {
    if (bindingOrId && typeof bindingOrId === 'object') {
      const deviceId = String(bindingOrId.deviceId || '').trim();
      if (!deviceId || !bindingOrId.relayUrl) {
        return { ok: false, error: 'Host binding is incomplete.' };
      }
      commit({ selectedHostId: deviceId });
      const res = await connectLive(bindingOrId);
      return { ...res, hostId: deviceId };
    }
    const targetId = typeof bindingOrId === 'string' ? bindingOrId.trim() : '';
    if (!targetId) return { ok: false, error: 'Missing host id.' };
    const lowerId = targetId.toLowerCase();
    const matched = state.hosts.find(h => h.id.toLowerCase() === lowerId) || null;
    if (matched?.binding?.relayUrl) {
      commit({ selectedHostId: matched.id });
      const res = await connectLive(matched.binding);
      return { ...res, host: matched };
    }
    const directBinding = state.bindings?.[targetId] || state.bindings?.[lowerId] || null;
    if (directBinding?.relayUrl) {
      commit({ selectedHostId: directBinding.deviceId || targetId });
      const res = await connectLive(directBinding);
      return { ...res, hostId: directBinding.deviceId || targetId };
    }
    if (matched) {
      return { ok: true, host: matched, requiresPairing: true };
    }
    return { ok: false, error: 'Host not found.' };
  }

  async function loadDevices() {
    try {
      const data = await requestJson('/api/remote/devices');
      const devices = Array.isArray(data?.devices) ? data.devices : Array.isArray(data) ? data : [];
      commit({ devices, error: '' });
      return { ok: true, devices };
    } catch (error) {
      const msg = error?.message || 'Could not load paired devices.';
      commit({ error: msg });
      return { ok: false, error: msg };
    }
  }

  async function loadDemoSessions() {
    if (liveConn) return { ok: false, reason: 'live_connection' };
    commit({ connectionState: 'loading', error: '' });
    try {
      const data = await requestJson('/api/remote/demo-sessions');
      if (liveConn || disposed) return { ok: false, reason: 'superseded' };
      const rawSessions = Array.isArray(data?.sessions) ? data.sessions : Array.isArray(data) ? data : [];
      if (rawSessions.length > 0) {
        const sessions = rawSessions.map(normalizeRemoteSession);
        const isDemo = data?.demo !== false;
        commit({
          sessions,
          activeSessionId: sessions.some(s => s.id === state.activeSessionId) ? state.activeSessionId : sessions[0].id,
          connectionState: isDemo ? 'demo' : 'connected',
          demoMode: isDemo,
          metrics: {
            ...state.metrics,
            meanNeglectMs: Number.isFinite(Number(data?.meanNeglectMs)) ? Number(data.meanNeglectMs) : state.metrics.meanNeglectMs,
            meanInteractionMs: Number.isFinite(Number(data?.meanInteractionMs)) ? Number(data.meanInteractionMs) : state.metrics.meanInteractionMs,
          },
          error: '',
        });
        return { ok: true, sessions, demoMode: isDemo };
      }
    } catch {
      // Offline or route unavailable: use labeled local example sessions cleanly.
    }
    if (liveConn || disposed) return { ok: false, reason: 'superseded' };
    const fallback = buildDemoSessions(now());
    commit({
      sessions: fallback,
      activeSessionId: fallback[0]?.id || null,
      connectionState: 'demo',
      demoMode: true,
      error: '',
    });
    return { ok: true, sessions: fallback, demoMode: true };
  }

  function normalizePairingOffer(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const expiresRaw = raw.expiresAt ?? raw.expires_at ?? raw.expires_at_ms;
    const expiresAtMs = typeof expiresRaw === 'number'
      ? expiresRaw
      : typeof expiresRaw === 'string'
        ? Date.parse(expiresRaw) || 0
        : 0;
    return {
      ...raw,
      hostId: raw.hostId || raw.host_id || '',
      workspaceLabel: raw.workspaceLabel || raw.workspace_id || raw.hostId || raw.host_id || '',
      pairingCode: raw.pairingCode || raw.pairing_code || '',
      hostEd25519PubHex: raw.hostEd25519PubHex || raw.host_ed25519_pub_hex || raw.host_fingerprint || '',
      expiresAtMs,
    };
  }

  async function requestPairingOffer(params = null) {
    try {
      const data = await requestJson('/api/remote/pairing/offer', {
        method: 'POST',
        body: JSON.stringify(params || {}),
      });
      const offer = normalizePairingOffer(data?.offer || data);
      commit({ pairingOffer: offer, error: '' });
      return { ok: true, offer };
    } catch (error) {
      if (error?.status === 401 || error?.status === 403) {
        const msg = error?.status === 401 ? 'Sign in again to pair a device.' : 'Pairing requires write access in this workspace.';
        commit({ error: msg });
        return { ok: false, offer: null, error: msg };
      }
      const msg = error?.message || 'Could not create pairing offer.';
      commit({ error: msg });
      return { ok: false, offer: null, error: msg };
    }
  }

  async function fetchRelayToken(deviceId, role = 'controller', routingId = '') {
    const id = deviceId || state.devices.find(d => !d.revokedAt)?.id || '';
    if (!id) return { ok: false, error: 'No active paired device found.' };
    if (!/^[0-9a-f]{64}$/i.test(String(routingId || ''))) {
      return { ok: false, error: 'A 32-byte hex routingId is required.' };
    }
    try {
      const data = await requestJson('/api/remote/relay-token', {
        method: 'POST',
        body: JSON.stringify({ deviceId: id, role, routingId: String(routingId).toLowerCase() }),
      });
      commit({ relayToken: data });
      return { ok: true, token: data };
    } catch (error) {
      return { ok: false, error: error?.message || 'Relay token unavailable.' };
    }
  }

  async function completePairing({ pairingCode, label = 'Browser console', routingId = '' } = {}) {
    const code = String(pairingCode || '').trim();
    if (!code) return { ok: false, error: 'Pairing code is required.' };
    const cleanLabel = String(label || 'Browser console').trim() || 'Browser console';

    let resolvedRoutingId = String(routingId || '').trim().toLowerCase();
    if (resolvedRoutingId) {
      if (!isValidHex32(resolvedRoutingId)) {
        return { ok: false, error: 'Invalid routingId (expected 64 hex characters).' };
      }
    } else if (cryptoImpl?.subtle?.digest) {
      const encoded = new TextEncoder().encode(`edith-route-v1:${code}`);
      const digest = await cryptoImpl.subtle.digest('SHA-256', encoded);
      resolvedRoutingId = bytesToHex(new Uint8Array(digest));
    } else {
      resolvedRoutingId = bytesToHex(randomBytes(32, cryptoImpl));
    }

    const mod = await ensureWasm();
    if (!mod?.WasmNoiseInitiator) {
      return { ok: false, error: 'Protocol runtime (WASM) unavailable.' };
    }

    const keyInfo = await keys.ensureKey();
    if (!keyInfo.supported || !keyInfo.publicKeyHex) {
      return { ok: false, error: 'WebCrypto P-256 signing key unavailable.' };
    }

    let x25519PubHex = '';
    let tempInitiator = null;
    try {
      const secret = await ensureX25519Secret();
      tempInitiator = mod.WasmNoiseInitiator.from_static_secret(secret);
      x25519PubHex = bytesToHex(tempInitiator.static_public_key());
    } catch (error) {
      return { ok: false, error: error?.message || 'Could not derive X25519 pairing key.' };
    } finally {
      try { tempInitiator?.free?.(); } catch { /* ignore */ }
    }

    try {
      const data = await requestJson('/api/remote/pairing/complete', {
        method: 'POST',
        body: JSON.stringify({
          pairingCode: code,
          label: cleanLabel,
          kind: 'browser',
          displayProfile: 'RichMobile',
          sigAlg: 'EcdsaP256',
          verifyKeyHex: keyInfo.publicKeyHex,
          x25519PubHex,
          routingId: resolvedRoutingId,
        }),
      });
      const device = data?.device || null;
      const deviceId = String(device?.id || data?.deviceId || '');
      const binding = {
        deviceId,
        hostId: String(device?.hostId || data?.hostId || ''),
        hostEd25519PubHex: String(data?.hostEd25519PubHex || '').toLowerCase(),
        hostX25519PubHex: String(data?.hostX25519PubHex || '').toLowerCase(),
        relayUrl: data?.relayUrl || null,
        lanUrl: data?.lanUrl || null,
        routingId: resolvedRoutingId,
        label: String(device?.label || cleanLabel),
      };
      if (deviceId) saveBinding(binding);
      await loadDevices();
      return { ok: true, binding, device };
    } catch (error) {
      const msg = error?.status === 409
        ? 'Pairing code is invalid, expired, or already used.'
        : error?.message || 'Could not complete pairing.';
      commit({ error: msg });
      return { ok: false, error: msg };
    }
  }

  function freeSnapshotAssemblers(conn) {
    if (!conn?.wasmAssemblers) return;
    for (const assembler of conn.wasmAssemblers.values()) {
      try { assembler?.free?.(); } catch { /* ignore */ }
    }
    conn.wasmAssemblers.clear();
  }

  // The host enforces the signed deadline. Stop offering an expired action
  // even when the session is in the background and has no new output.
  function scheduleGateExpiry() {
    clearTimeout(gateTimer);
    let deadline = Infinity;
    for (const session of state.sessions) {
      for (const gate of session.gates) {
        if (!gate.example && (gate.state === 'pending' || gate.state === 'submitting')) {
          deadline = Math.min(deadline, gate.expires_at_ms);
        }
      }
    }
    if (!Number.isFinite(deadline)) return;
    gateTimer = setTimeout(() => {
      const time = now();
      commit(prev => ({
        ...prev,
        sessions: prev.sessions.map(s => ({
          ...s,
          gates: s.gates.map(g =>
            (g.state === 'pending' || g.state === 'submitting') && g.expires_at_ms <= time
              ? { ...g, state: 'expired' } : g),
        })),
      }));
      scheduleGateExpiry();
    }, Math.max(0, Math.min(deadline - now(), 300_000)));
  }

  function disconnectLive() {
    clearTimeout(gateTimer);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    connectGen += 1;
    const conn = liveConn;
    liveConn = null;
    if (conn) {
      conn.closed = true;
      if (conn.heartbeatTimer) {
        clearInterval(conn.heartbeatTimer);
        conn.heartbeatTimer = null;
      }
      conn.snapshots.clear();
      freeSnapshotAssemblers(conn);
      try { conn.ws?.close?.(); } catch { /* ignore */ }
      try { conn.initiator?.free?.(); } catch { /* ignore */ }
      if (conn.settleConnect) {
        const settle = conn.settleConnect;
        conn.settleConnect = null;
        settle({ ok: false, error: 'Disconnected.' });
      }
    }
    if (!disposed) {
      pendingSpawnDelivery = null;
      commit(prev => ({
        ...prev,
        liveDeviceId: null,
        hostCatalog: null,
        spawnState: prev.spawnState?.phase === 'starting'
          ? {
              phase: 'failed',
              commandId: prev.spawnState.commandId,
              pendingPrompt: '',
              sessionId: null,
              error: SPAWN_FAILURE_MESSAGES.undelivered,
            }
          : prev.spawnState,
        connectionState: prev.connectionState === 'connected' || prev.connectionState === 'connecting'
          ? 'disconnected'
          : prev.connectionState,
      }));
    }
  }

  function recordSnapshotChunk(conn, sessionId, chunk) {
    if (!chunk || typeof chunk !== 'object') return { complete: false, error: 'invalid_chunk' };
    const rev = String(chunk.rev ?? '0');
    const part = Number(chunk.part);
    const total = Number(chunk.total);
    const data = chunk.data instanceof Uint8Array
      ? chunk.data
      : Array.isArray(chunk.data)
        ? new Uint8Array(chunk.data)
        : null;
    if (!Number.isInteger(part) || !Number.isInteger(total) || total < 1 || total > MAX_SNAPSHOT_PARTS || part < 0 || part >= total || !data || data.byteLength === 0) {
      return { complete: false, error: 'invalid_chunk' };
    }
    const key = `${sessionId}:${rev}`;
    let totalBuffered = 0;
    for (const entry of conn.snapshots.values()) totalBuffered += entry.bytes;

    let entry = conn.snapshots.get(key);
    if (!entry) {
      while (conn.snapshots.size >= MAX_SNAPSHOT_CONCURRENT) {
        const oldestKey = conn.snapshots.keys().next().value;
        const oldest = conn.snapshots.get(oldestKey);
        conn.snapshots.delete(oldestKey);
        totalBuffered -= oldest?.bytes || 0;
      }
      entry = { rev, total, bytes: 0, parts: new Map() };
      conn.snapshots.set(key, entry);
    } else if (entry.total !== total) {
      return { complete: false, error: 'snapshot_conflict' };
    }
    const existing = entry.parts.get(part);
    if (existing) {
      if (existing.byteLength !== data.byteLength || existing.some((b, i) => b !== data[i])) {
        return { complete: false, error: 'snapshot_conflict' };
      }
      return { complete: false, duplicate: true };
    }
    if (totalBuffered + data.byteLength > MAX_SNAPSHOT_BYTES) {
      conn.snapshots.delete(key);
      return { complete: false, error: 'snapshot_capacity' };
    }
    entry.parts.set(part, data);
    entry.bytes += data.byteLength;
    if (entry.parts.size < entry.total) {
      return { complete: false, received: entry.parts.size, total: entry.total };
    }
    const assembled = new Uint8Array(entry.bytes);
    let offset = 0;
    for (let i = 0; i < entry.total; i++) {
      const piece = entry.parts.get(i);
      if (!piece) return { complete: false, error: 'missing_part' };
      assembled.set(piece, offset);
      offset += piece.byteLength;
    }
    conn.snapshots.delete(key);
    return { complete: true, rev, bytes: assembled };
  }

  function sendEncryptedEnvelope(conn, sessionId, body, { sessionEpoch = null } = {}) {
    if (!conn?.handshakeDone || !conn.initiator || !wasmMod?.encode_envelope_hex) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const meta = conn.sessionMeta.get(sessionId) || { sessionEpoch: 0n, lastSeq: 0n };
    const epoch = sessionEpoch !== null ? toU64BigInt(sessionEpoch, 'session_epoch') : meta.sessionEpoch;
    // IK's first packet uses header sequence one. Each subsequent envelope
    // advances the same sender sequence across all sessions on this route.
    const seq = conn.outboundSeq;
    meta.sessionEpoch = epoch;
    conn.sessionMeta.set(sessionId, meta);

    const envelope = {
      session_id: String(sessionId),
      session_epoch: epoch.toString(),
      seq: seq.toString(),
      timestamp_ms: String(now()),
      body,
    };
    const frameHex = wasmMod.encode_envelope_hex(JSON.stringify(envelope), 'RichMobile');
    const plainBytes = hexToBytes(frameHex);
    if (!plainBytes) return { ok: false, reason: 'encode_failed' };
    const ciphertext = conn.initiator.encrypt(plainBytes);
    conn.outboundSeq += 1n;
    const packet = encodeRelayMsg({
      type: 'Packet',
      header: {
        routing_id: conn.routingIdBytes,
        session_epoch: conn.sessionEpoch,
        seq: conn.outboundSeq,
        flags: 0,
      },
      ciphertext,
    });
    conn.ws.send(packet);
    return { ok: true, seq };
  }

  function parseDecimalBigInt(val, fallback = 0n) {
    try {
      if (typeof val === 'bigint') return val >= 0n ? val : fallback;
      if (typeof val === 'number' && Number.isFinite(val) && val >= 0) return BigInt(Math.floor(val));
      if (typeof val === 'string' && /^\d+$/.test(val.trim())) return BigInt(val.trim());
    } catch { /* fallback */ }
    return fallback;
  }

  function normalizeIncomingGateDecision(decision) {
    if (decision === 'Approve' || decision === 'Deny') return { type: decision, replyText: '' };
    if (decision && typeof decision === 'object' && typeof decision.Reply === 'string') {
      return { type: 'Reply', replyText: decision.Reply };
    }
    return { type: 'Expire', replyText: '' };
  }

  function handleIncomingEnvelope(conn, env, rawFrameHex) {
    if (!env || typeof env !== 'object') return;
    const sessionId = String(env.session_id || '');
    if (!sessionId) return;
    const envEpoch = parseDecimalBigInt(env.session_epoch, 0n);
    const envSeq = parseDecimalBigInt(env.seq, 0n);
    const prevMeta = conn.sessionMeta.get(sessionId) || { sessionEpoch: envEpoch, lastSeq: 0n };
    conn.sessionMeta.set(sessionId, {
      sessionEpoch: envEpoch,
      lastSeq: envSeq > prevMeta.lastSeq ? envSeq : prevMeta.lastSeq,
    });

    const body = env.body;
    if (body === 'Ping') {
      try { sendEncryptedEnvelope(conn, sessionId, 'Pong', { sessionEpoch: envEpoch }); } catch { /* ignore */ }
      return;
    }
    if (body === 'Pong') return;
    if (body && typeof body === 'object' && body.Ack && body.Ack.seq !== undefined) {
      const ackSeq = String(body.Ack.seq);
      const pending = conn.pendingAcks?.get(ackSeq);
      if (pending) {
        conn.pendingAcks.delete(ackSeq);
        if (pending.kind === 'surface') {
          commit(prev => ({
            ...prev,
            sessions: prev.sessions.map(item => item.id === pending.sessionId ? {
              ...item,
              surfaces: (item.surfaces || []).map(sf => sf.surface_id === pending.surfaceId ? {
                ...sf,
                pendingAction: null,
                lastInteraction: {
                  actionId: pending.actionId,
                  rev: pending.rev,
                  confirmed: true,
                  timestampMs: now(),
                  feedback: `Confirmed "${pending.actionLabel}" on host.`,
                },
              } : sf),
            } : item),
          }));
        }
      }
      return;
    }
    if (sessionId === HOST_SESSION_ID) {
      const text = body?.Event?.Output?.Text;
      if (typeof text === 'string' && text.startsWith(HOST_CATALOG_PREFIX)) {
        try {
          const parsed = JSON.parse(text.slice(HOST_CATALOG_PREFIX.length));
          const catalog = normalizeHostCatalog(parsed);
          if (catalog) commit({ hostCatalog: catalog });
        } catch { /* ignore malformed host catalog */ }
      } else if (typeof text === 'string' && text.startsWith(SPAWN_RESULT_PREFIX)) {
        const result = decodeSpawnResult(text.slice(SPAWN_RESULT_PREFIX.length));
        if (!result) return;
        const activeSpawn = state.spawnState;
        if (!activeSpawn || activeSpawn.phase !== 'starting' || activeSpawn.commandId !== result.commandId) {
          return;
        }
        if (!result.ok) {
          pendingSpawnDelivery = null;
          commit({
            spawnState: {
              phase: 'failed',
              commandId: result.commandId,
              pendingPrompt: '',
              sessionId: null,
              error: result.error,
            },
          });
          return;
        }
        const pendingPrompt = activeSpawn.pendingPrompt || '';
        const existingSession = state.sessions.find(s => s.id === result.sessionId) || null;
        commit(prev => ({
          ...prev,
          activeSessionId: existingSession ? result.sessionId : prev.activeSessionId,
          ...(existingSession ? { viewMode: sessionViewMode(existingSession) } : {}),
          spawnState: {
            phase: 'succeeded',
            commandId: result.commandId,
            pendingPrompt: '',
            sessionId: result.sessionId,
            error: '',
          },
        }));
        if (pendingPrompt) {
          const canDeliverNow = Boolean(
            existingSession
            && !existingSession.readOnly
            && existingSession.status !== 'Exited'
            && (tierMeta(existingSession.tier).canSteer || tierMeta(existingSession.tier).canPtyWrite),
          );
          if (canDeliverNow) {
            pendingSpawnDelivery = null;
            sendSteer(result.sessionId, pendingPrompt);
          } else {
            pendingSpawnDelivery = { sessionId: result.sessionId, prompt: pendingPrompt, selectPending: !existingSession };
          }
        } else if (!existingSession) {
          pendingSpawnDelivery = { sessionId: result.sessionId, prompt: '', selectPending: true };
        }
      }
      return;
    }
    if (!body || typeof body !== 'object') return;
    const timestamp = new Date(Number(parseDecimalBigInt(env.timestamp_ms, BigInt(now()))) || now()).toISOString();

    const event = body.Event && typeof body.Event === 'object' ? body.Event : null;
    const transcriptBatch = body.Transcript && typeof body.Transcript === 'object' && body.Transcript.Batch
      ? body.Transcript.Batch
      : null;
    const surfaceExt = body.Surface && typeof body.Surface === 'object' ? body.Surface : null;
    if (!event && !transcriptBatch && !surfaceExt) return;

    function updateSession(update, { terminalPatch = false, needsSnapshot = false } = {}) {
      const current = state.sessions.find(s => s.id === sessionId);
      const session = current || normalizeRemoteSession({
        id: sessionId,
        label: sessionId,
        tier: event?.DecisionGate || surfaceExt?.Update?.actions?.length ? 'NativeRpc' : 'ObservedHook',
        terminal: createEmptyTerminalState(),
      });
      const next = update(session);
      if (next === session && !terminalPatch) return;
      const sessions = current
        ? state.sessions.map(s => s.id === sessionId ? next : s)
        : [...state.sessions, next];
      const shouldAutoSelect = Boolean(pendingSpawnDelivery && pendingSpawnDelivery.sessionId === sessionId && pendingSpawnDelivery.selectPending);
      const activeSessionId = shouldAutoSelect ? sessionId : (state.activeSessionId || sessionId);
      const changes = { sessions, activeSessionId };
      if (activeSessionId === sessionId) changes.viewMode = sessionViewMode(next);
      if (terminalPatch) {
        const pending = new Set(state.pendingSnapshotSessions);
        if (needsSnapshot) pending.add(sessionId);
        else pending.delete(sessionId);
        changes.pendingSnapshotSessions = [...pending];
      }
      if (shouldAutoSelect && pendingSpawnDelivery) {
        pendingSpawnDelivery = { ...pendingSpawnDelivery, selectPending: false };
      }
      commit(changes, terminalPatch && current ? sessionId : null);
      if (pendingSpawnDelivery && pendingSpawnDelivery.sessionId === sessionId && pendingSpawnDelivery.prompt) {
        const caps = state.hostCatalog?.caps ?? 0;
        const tm = tierMeta(next.tier);
        const writable = !next.readOnly
          && next.status !== 'Exited'
          && (next.tier === 'LivePty'
            ? (tm.canPtyWrite && (caps & 0x04) !== 0 && (caps & 0x08) !== 0)
            : tm.canSteer);
        if (writable) {
          const promptToDeliver = pendingSpawnDelivery.prompt;
          pendingSpawnDelivery = null;
          sendSteer(sessionId, promptToDeliver);
        }
      } else if (pendingSpawnDelivery && pendingSpawnDelivery.sessionId === sessionId && !pendingSpawnDelivery.prompt && !pendingSpawnDelivery.selectPending) {
        pendingSpawnDelivery = null;
      }
    }

    if (surfaceExt) {
      if (surfaceExt.Update !== undefined) {
        const doc = normalizeSurfaceDoc(surfaceExt.Update);
        if (!doc) return;
        updateSession(s => {
          const merged = mergeSurfaceUpdate(s.surfaces, doc, MAX_SURFACES);
          if (!merged.applied) return s;
          return {
            ...s,
            surfaces: merged.list,
            updatedAt: timestamp,
          };
        });
      } else if (surfaceExt.Dismiss !== undefined) {
        const dismiss = normalizeSurfaceDismiss(surfaceExt.Dismiss);
        if (!dismiss) return;
        updateSession(s => {
          const prevList = Array.isArray(s.surfaces) ? s.surfaces : [];
          const nextList = prevList.filter(item => item.surface_id !== dismiss.surface_id);
          if (nextList.length === prevList.length) return s;
          const nextViewMode = s.viewMode === 'surface' && nextList.length === 0 ? 'cards' : s.viewMode;
          return {
            ...s,
            surfaces: nextList,
            ...(nextViewMode ? { viewMode: nextViewMode } : {}),
            updatedAt: timestamp,
          };
        });
      }
      return;
    }

    if (transcriptBatch) {
      const normalized = normalizeTranscriptBatch(transcriptBatch);
      if (!normalized) return;
      let pushedEv = null;
      updateSession(s => {
        const prevCursor = BigInt(parseUnsignedDecimalString(s.transcriptCursor) || '0');
        const nextCursor = BigInt(normalized.cursor);
        const transcriptCursor = (nextCursor > prevCursor ? nextCursor : prevCursor).toString();
        const transcript = normalized.entries.length > 0
          ? mergeTranscriptEntries(s.transcript, normalized.entries, MAX_TRANSCRIPT_ENTRIES)
          : (Array.isArray(s.transcript) ? s.transcript : []);
        const prevList = Array.isArray(s.transcript) ? s.transcript : [];
        const unchanged = transcriptCursor === s.transcriptCursor
          && transcript.length === prevList.length
          && transcript.every((entry, idx) => {
            const prev = prevList[idx];
            return prev
              && entry.id === prev.id
              && entry.role === prev.role
              && entry.title === prev.title
              && entry.body === prev.body
              && entry.is_error === prev.is_error
              && entry.timestamp_ms === prev.timestamp_ms;
          });
        if (unchanged) {
          return s;
        }
        const latest = normalized.entries[normalized.entries.length - 1];
        if (latest) {
          const text = String(latest.body || latest.title || '').trim().replace(/\s+/g, ' ').slice(0, 200);
          if (text) {
            const phase = latest.role === 'ToolUse' ? 'running_tool' : latest.role === 'Thinking' ? 'thinking' : 'responding';
            pushedEv = {
              id: `tx-${sessionId}-${latest.id || timestamp}`,
              sessionId,
              label: s.label || 'Agent',
              repo: s.repo || '',
              phase,
              text: latest.role === 'ToolUse' && latest.title ? `Running ${latest.title}` : text,
              timestampMs: Number(latest.timestamp_ms) || timestamp,
            };
          }
        }
        return {
          ...s,
          transcript,
          transcriptCursor,
          updatedAt: timestamp,
        };
      });
      if (pushedEv) {
        commit(prev => {
          if (prev.liveFeed.slice(0, 8).some(item => item.sessionId === pushedEv.sessionId && item.text === pushedEv.text)) {
            return prev;
          }
          return { ...prev, liveFeed: [pushedEv, ...prev.liveFeed].slice(0, MAX_LIVE_FEED_EVENTS) };
        });
      }
      return;
    }

    function applyLivePatch(patch) {
      const session = state.sessions.find(s => s.id === sessionId);
      const result = applyTerminalPatch(session?.terminal, patch);
      if (!result.applied && !result.needsSnapshot) return;
      const alreadyRequested = state.pendingSnapshotSessions.includes(sessionId);
      updateSession(s => ({ ...s, terminal: result.state, updatedAt: timestamp }),
        { terminalPatch: true, needsSnapshot: result.needsSnapshot });
      if (result.needsSnapshot && !alreadyRequested) {
        sendEncryptedEnvelope(conn, sessionId, {
          Control: { RequestSnapshot: { command_id: Array.from(randomBytes(16, cryptoImpl)) } },
        });
      }
    }

    if (event.Status && typeof event.Status === 'object') {
      const { tier, status } = event.Status;
      updateSession(s => ({
        ...s,
        // A replacement holder can start at revision one under the same ID.
        ...(s.status === 'Exited' && status !== 'Exited' && tier === 'LivePty'
          ? { terminal: createEmptyTerminalState() } : {}),
        tier: tierMeta(tier).id,
        status: STATUS_META[status] ? status : s.status,
        updatedAt: timestamp,
      }));
      return;
    }

    if (event.Output && typeof event.Output === 'object') {
      const out = event.Output;
      if (typeof out.Text === 'string' || typeof out.Diff === 'string') {
        const diff = typeof out.Diff === 'string';
        if (!diff && out.Text.startsWith(SESSION_RECORD)) {
          let display;
          try {
            const record = JSON.parse(out.Text.slice(SESSION_RECORD.length));
            const rawReason = typeof record?.readOnlyReason === 'string' ? record.readOnlyReason.trim().slice(0, 160) : '';
            display = {
              ...sessionDisplay(record),
              readOnly: record?.readOnly === true,
              readOnlyReason: record?.readOnly === true && rawReason ? rawReason : null,
            };
          }
          catch { return; }
          updateSession(s => ({ ...s, ...display, hubSession: true, updatedAt: timestamp }));
          return;
        }
        if (!diff && out.Text.startsWith(ACTIVITY_RECORD)) {
          let act;
          try {
            const raw = JSON.parse(out.Text.slice(ACTIVITY_RECORD.length));
            const allowedPhases = new Set(['generating', 'thinking', 'running_tool', 'responding', 'waiting', 'idle']);
            const phase = typeof raw?.phase === 'string' && allowedPhases.has(raw.phase) ? raw.phase : 'idle';
            const detail = typeof raw?.detail === 'string' ? raw.detail.trim().slice(0, 160) : null;
            const tool = typeof raw?.tool === 'string' ? raw.tool.trim().slice(0, 64) : null;
            const latestFeed = typeof raw?.latestFeed === 'string' ? raw.latestFeed.trim().slice(0, 240) : null;
            const sinceMs = Number.isFinite(Number(raw?.sinceMs)) ? Number(raw.sinceMs) : timestamp;
            act = { phase, detail: detail || null, tool: tool || null, sinceMs, latestFeed: latestFeed || null };
          } catch { return; }
          commit(prev => {
            const sessions = prev.sessions.map(s => (s.id === sessionId ? { ...s, liveActivity: act, updatedAt: timestamp } : s));
            const target = sessions.find(s => s.id === sessionId);
            const feedText = act.latestFeed || act.detail;
            if (!target || !feedText || (act.phase === 'idle' && !act.latestFeed)) {
              return { ...prev, sessions };
            }
            if (prev.liveFeed.slice(0, 8).some(item => item.sessionId === sessionId && item.text === feedText)) {
              return { ...prev, sessions };
            }
            const ev = {
              id: `${sessionId}-${timestamp}-${Math.random().toString(36).slice(2, 6)}`,
              sessionId,
              label: target.label || 'Agent',
              repo: target.repo || '',
              phase: act.phase,
              text: feedText,
              timestampMs: timestamp,
            };
            return { ...prev, sessions, liveFeed: [ev, ...prev.liveFeed].slice(0, MAX_LIVE_FEED_EVENTS) };
          });
          return;
        }
        // Single record separators introduce control records, including future ones.
        if (!diff && out.Text.startsWith('\x1e') && !out.Text.startsWith('\x1e\x1e')) return;
        const item = diff
          ? { kind: 'diff', filePath: 'patch.diff', patch: out.Diff }
          : { kind: 'text', role: 'assistant', text: out.Text.replace(/^\x1e\x1e/, '\x1e') };
        updateSession(s => ({
          ...s,
          updatedAt: timestamp,
          items: [...s.items, { ...item, id: `${item.kind}-${envSeq}-${now()}`, timestamp }],
        }));
      } else if (out.TerminalPatch && typeof out.TerminalPatch === 'object') {
        applyLivePatch(out.TerminalPatch);
      } else if (out.SnapshotChunk && typeof out.SnapshotChunk === 'object') {
        const chunk = out.SnapshotChunk;
        if (typeof wasmMod?.WasmSnapshotAssembler === 'function') {
          try {
            let assembler = conn.wasmAssemblers.get(sessionId);
            if (!assembler) {
              assembler = new wasmMod.WasmSnapshotAssembler(4, MAX_SNAPSHOT_BYTES);
              conn.wasmAssemblers.set(sessionId, assembler);
            }
            const normalizedChunk = {
              snapshot_id: chunk.snapshot_id ?? 0,
              rev: chunk.rev ?? 0,
              part: chunk.part,
              total: chunk.total,
              data: chunk.data instanceof Uint8Array ? Array.from(chunk.data) : chunk.data,
            };
            const patchJson = assembler.push_chunk_json(JSON.stringify(normalizedChunk));
            if (patchJson) applyLivePatch(JSON.parse(patchJson));
          } catch {
            commit(prev => ({
              ...prev,
              pendingSnapshotSessions: prev.pendingSnapshotSessions.filter(id => id !== sessionId),
            }));
          }
        } else {
          const res = recordSnapshotChunk(conn, sessionId, chunk);
          if (res.complete) {
            commit(prev => ({
              ...prev,
              demoMode: false,
              pendingSnapshotSessions: prev.pendingSnapshotSessions.filter(id => id !== sessionId),
            }));
          }
        }
      }
      return;
    }

    if (event.DecisionGate && typeof event.DecisionGate === 'object') {
      const rawGate = event.DecisionGate;
      const digestHex = Array.isArray(rawGate.operation_digest) || rawGate.operation_digest instanceof Uint8Array
        ? bytesToHex(rawGate.operation_digest)
        : String(rawGate.operation_digest || '');
      const gateObj = {
        ...rawGate,
        operation_digest: digestHex,
        expires_at_ms: Number(parseDecimalBigInt(rawGate.expires_at_ms, 0n)),
        boot_epoch: rawGate.boot_epoch,
        taint: normalizeTaintFlags(rawGate.taint),
        state: 'pending',
        example: false,
        rawFrameHex,
      };
      updateSession(s => {
        const existing = s.gates.find(g => g.gate_id === gateObj.gate_id);
        if (existing && existing.state !== 'pending') return s;
        return {
          ...s,
          repo: s.repo || gateObj.repo || '',
          status: gateObj.kind === 'Question' ? 'WaitingQuestion' : 'WaitingPermission',
          gates: existing
            ? s.gates.map(g => g.gate_id === gateObj.gate_id ? gateObj : g)
            : [...s.gates, gateObj],
          updatedAt: timestamp,
        };
      });
      scheduleGateExpiry();
      return;
    }

    if (event.GateResolved && typeof event.GateResolved === 'object') {
      const { gate_id, decision } = event.GateResolved;
      const { type, replyText } = normalizeIncomingGateDecision(decision);
      updateSession(s => {
        const gate = s.gates.find(g => g.gate_id === gate_id);
        if (!gate) return s;
        // The authenticated verdict wins if it crosses the local timer.
        const pending = gate.state === 'expired'
          ? s.gates.map(g => g === gate ? { ...g, state: 'pending' } : g)
          : s.gates;
        const gates = transitionDecisionGate(pending, gate_id, type, { replyText, nowMs: now(), signed: gate.signed });
        const stillPending = gates.some(g => g.state === 'pending' || g.state === 'submitting');
        return {
          ...s,
          gates,
          status: stillPending || s.status === 'Exited' ? s.status : 'Running',
          updatedAt: timestamp,
        };
      });
      scheduleGateExpiry();
      return;
    }

    if (event.AutonomyChanged && AUTONOMY_LEVELS.includes(event.AutonomyChanged)) {
      commit({ autonomy: event.AutonomyChanged });
      return;
    }

    if (event.TaintChanged !== undefined) {
      const bits = normalizeTaintFlags(event.TaintChanged);
      updateSession(s => ({ ...s, taint: bits, updatedAt: timestamp }));
    }
  }

  function bytesEqual(a, b) {
    if (!(a instanceof Uint8Array) || !(b instanceof Uint8Array) || a.byteLength !== b.byteLength) return false;
    let diff = 0;
    for (let i = 0; i < a.byteLength; i++) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  async function connectLive(connectOptions = {}) {
    const {
      deviceId,
      relayUrl,
      routingId,
      hostX25519PubHex,
      hostEd25519PubHex,
      sessionId = '',
      webSocketFactory = url => new WebSocket(url),
      timeoutMs = 15_000,
    } = connectOptions;
    disconnectLive();
    const myGen = ++connectGen;

    const cleanDeviceId = String(deviceId || '').trim().toLowerCase();
    const cleanRoutingId = String(routingId || '').trim().toLowerCase();
    const cleanHostX = String(hostX25519PubHex || '').trim().toLowerCase();
    const cleanHostEd = String(hostEd25519PubHex || '').trim().toLowerCase();
    const cleanSessionId = String(sessionId || '').trim();

    if (!cleanDeviceId) return { ok: false, error: 'Missing deviceId.' };
    if (!isValidRelayUrl(relayUrl)) {
      const msg = 'Relay URL must use wss:// (or ws:// on localhost only).';
      commit({ error: msg, connectionState: 'error' });
      return { ok: false, error: msg };
    }
    if (!isValidHex32(cleanRoutingId)) return { ok: false, error: 'Invalid routingId (expected 64 hex chars).' };
    if (!isValidHex32(cleanHostX)) return { ok: false, error: 'Invalid hostX25519PubHex (expected 64 hex chars).' };
    if (!isValidHex32(cleanHostEd)) return { ok: false, error: 'Invalid hostEd25519PubHex (expected 64 hex chars).' };

    const mod = await ensureWasm();
    if (disposed || myGen !== connectGen) return { ok: false, error: 'Disconnected.' };
    if (!mod?.WasmNoiseInitiator || typeof mod.decode_envelope_json !== 'function' || typeof mod.encode_envelope_hex !== 'function') {
      const msg = 'Protocol runtime (WASM) unavailable.';
      commit({ error: msg, connectionState: 'error' });
      return { ok: false, error: msg };
    }

    const tokenRes = await fetchRelayToken(cleanDeviceId, 'controller', cleanRoutingId);
    if (disposed || myGen !== connectGen) return { ok: false, error: 'Disconnected.' };
    if (!tokenRes.ok || !tokenRes.token?.token) {
      const msg = tokenRes.error || 'Could not obtain relay token.';
      commit({ error: msg, connectionState: 'error' });
      return { ok: false, error: msg };
    }

    let initiator = null;
    try {
      const secret = await ensureX25519Secret();
      if (disposed || myGen !== connectGen) return { ok: false, error: 'Disconnected.' };
      initiator = mod.WasmNoiseInitiator.from_static_secret(secret);
    } catch (error) {
      if (disposed || myGen !== connectGen) {
        try { initiator?.free?.(); } catch { /* ignore */ }
        return { ok: false, error: 'Disconnected.' };
      }
      const msg = error?.message || 'Could not initialize Noise initiator.';
      commit({ error: msg, connectionState: 'error' });
      return { ok: false, error: msg };
    }
    if (disposed || myGen !== connectGen) {
      try { initiator?.free?.(); } catch { /* ignore */ }
      return { ok: false, error: 'Disconnected.' };
    }

    const routingIdBytes = hexToBytes(cleanRoutingId);
    const hostXBytes = hexToBytes(cleanHostX);
    const hostEdBytes = hexToBytes(cleanHostEd);
    const deviceIdBytes = hexToBytes(cleanDeviceId);

    commit({ connectionState: 'connecting', liveDeviceId: cleanDeviceId, error: '' });

    return new Promise(resolve => {
      let timer = null;
      let settled = false;
      const settle = result => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (settled) return;
        settled = true;
        conn.settleConnect = null;
        resolve(result);
      };

      const conn = {
        ws: null,
        initiator,
        deviceId: cleanDeviceId,
        deviceIdBytes,
        routingId: cleanRoutingId,
        routingIdBytes,
        hostXBytes,
        hostEdBytes,
        handshakeDone: false,
        hostConfirmed: false,
        outboundSeq: 0n,
        sessionEpoch: 0n,
        sessionMeta: new Map(),
        snapshots: new Map(),
        pendingAcks: new Map(),
        wasmAssemblers: new Map(),
        closed: false,
        lastHostMessageAt: now(),
        heartbeatTimer: null,
        settleConnect: settle,
      };
      liveConn = conn;

      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          if (liveConn === conn && !conn.hostConfirmed) {
            const err = 'Relay handshake timed out.';
            commit({ error: err, connectionState: 'error', liveDeviceId: null });
            disconnectLive();
            settle({ ok: false, error: err });
          }
        }, timeoutMs);
      }

      let ws;
      try {
        ws = webSocketFactory(relayUrl);
        ws.binaryType = 'arraybuffer';
        conn.ws = ws;
      } catch (error) {
        const msg = error?.message || 'Could not open relay WebSocket.';
        liveConn = null;
        try { initiator.free?.(); } catch { /* ignore */ }
        commit({ error: msg, connectionState: 'error', liveDeviceId: null });
        settle({ ok: false, error: msg });
        return;
      }

      const handleOpen = () => {
        if (liveConn !== conn || conn.closed) return;
        try {
          ws.send(encodeRelayMsg({ type: 'Auth', token: tokenRes.token.token }));
          const msg1 = conn.initiator.start(conn.hostXBytes);
          conn.outboundSeq = 1n;
          ws.send(encodeRelayMsg({
            type: 'Packet',
            header: {
              routing_id: conn.routingIdBytes,
              session_epoch: conn.sessionEpoch,
              seq: conn.outboundSeq,
              flags: 0,
            },
            ciphertext: msg1,
          }));
        } catch (error) {
          const msg = error?.message || 'Noise handshake start failed.';
          commit({ error: msg, connectionState: 'error', liveDeviceId: null });
          disconnectLive();
          settle({ ok: false, error: msg });
        }
      };

      const handleMessage = event => {
        if (liveConn !== conn || conn.closed) return;
        try {
          const frame = decodeRelayMsg(event.data);
          if (frame.type === 'Ping') {
            ws.send(encodeRelayMsg({ type: 'Pong' }));
            return;
          }
          if (frame.type === 'Pong') return;
          if (frame.type === 'Error') {
            const msg = `Relay error (${frame.code}).`;
            commit({ error: msg, connectionState: 'error' });
            if (!conn.hostConfirmed) {
              disconnectLive();
              settle({ ok: false, error: msg });
            }
            return;
          }
          if (frame.type !== 'Packet' || !bytesEqual(frame.header.routing_id, conn.routingIdBytes)) return;

          if (!conn.handshakeDone) {
            // While reconnecting, the relay may still deliver old PTY frames.
            // Only the fixed-length Noise IK response can finish this handshake.
            if (frame.ciphertext.byteLength !== 48) return;
            conn.initiator.finish(frame.ciphertext);
            conn.handshakeDone = true;
            conn.sessionEpoch = frame.header.session_epoch;
            const resumeTarget = lastConnectedDeviceId === cleanDeviceId
              ? state.sessions.find(s => !s.example && s.id === state.activeSessionId)
              : null;
            const targetSessionId = cleanSessionId || resumeTarget?.id || 'control';
            if (resumeTarget && (!cleanSessionId || resumeTarget.id === cleanSessionId)) {
              const meta = conn.sessionMeta.get(resumeTarget.id) || { sessionEpoch: conn.sessionEpoch, lastSeq: 0n };
              const resumeLastSeq = meta.sessionEpoch === conn.sessionEpoch ? meta.lastSeq : 0n;
              sendEncryptedEnvelope(conn, resumeTarget.id, {
                ResumeFrom: {
                  session_epoch: conn.sessionEpoch.toString(),
                  last_seq: resumeLastSeq.toString(),
                  display_profile: 'RichMobile',
                },
              }, { sessionEpoch: conn.sessionEpoch });
            } else {
              sendEncryptedEnvelope(conn, targetSessionId, 'Ping', { sessionEpoch: conn.sessionEpoch });
            }
            return;
          }

          let plaintext;
          try {
            plaintext = conn.initiator.decrypt(frame.ciphertext);
          } catch (error) {
            // Never accept output from the old transport as confirmation.
            if (!conn.hostConfirmed) return;
            throw error;
          }
          const plainHex = bytesToHex(plaintext);
          const envJson = mod.decode_envelope_json(plainHex, 'RichMobile');
          const env = JSON.parse(envJson);
          if (env !== null) {
            conn.lastHostMessageAt = now();
            if (!conn.hostConfirmed) {
              conn.hostConfirmed = true;
              lastConnectedDeviceId = cleanDeviceId;
              // Start application-level heartbeat so host 480s token rotation is detected
              // instead of silently blackholing the console.
              if (conn.heartbeatTimer) clearInterval(conn.heartbeatTimer);
              conn.heartbeatTimer = setInterval(() => {
                if (liveConn !== conn || conn.closed || !conn.hostConfirmed) {
                  clearInterval(conn.heartbeatTimer);
                  conn.heartbeatTimer = null;
                  return;
                }
                if (now() - conn.lastHostMessageAt > 45_000) {
                  try { conn.ws?.close?.(); } catch { /* ignore */ }
                  return;
                }
                try {
                  sendEncryptedEnvelope(conn, targetSessionId, 'Ping', { sessionEpoch: conn.sessionEpoch });
                } catch {
                  try { conn.ws?.close?.(); } catch { /* ignore */ }
                }
              }, 20_000);
              // A fresh authenticated connection is authoritative. Session IDs
              // and gate IDs can recur on another host or a replacement holder.
              pendingSpawnDelivery = null;
              commit({
                connectionState: 'connected', demoMode: false, liveDeviceId: cleanDeviceId, error: '',
                hostCatalog: null, sessions: [], activeSessionId: null, pendingSnapshotSessions: [], viewMode: 'cards',
                spawnState: { phase: 'idle', commandId: null, pendingPrompt: '', sessionId: null, error: '' },
              });
              void listHandoffs();
              settle({ ok: true, deviceId: cleanDeviceId });
            }
            handleIncomingEnvelope(conn, env, plainHex);
          }
        } catch (error) {
          const msg = error?.message || 'Relay message error.';
          if (!conn.hostConfirmed) {
            commit({ error: msg, connectionState: 'error', liveDeviceId: null });
            disconnectLive();
            settle({ ok: false, error: msg });
          } else {
            commit({ error: msg });
          }
        }
      };

      const handleError = () => {
        if (liveConn !== conn || conn.closed) return;
        const msg = 'Relay WebSocket error.';
        if (!conn.hostConfirmed) {
          commit({ error: msg, connectionState: 'error', liveDeviceId: null });
          disconnectLive();
          settle({ ok: false, error: msg });
        } else {
          commit({ error: msg });
        }
      };

      const handleClose = () => {
        if (liveConn !== conn) return;
        const wasConfirmed = conn.hostConfirmed;
        clearTimeout(gateTimer);
        if (conn.heartbeatTimer) {
          clearInterval(conn.heartbeatTimer);
          conn.heartbeatTimer = null;
        }
        liveConn = null;
        conn.closed = true;
        conn.snapshots.clear();
        conn.pendingAcks?.clear();
        freeSnapshotAssemblers(conn);
        try { conn.initiator?.free?.(); } catch { /* ignore */ }
        if (!disposed) {
          commit(prev => ({
            ...prev,
            connectionState: 'disconnected',
            liveDeviceId: null,
            hostCatalog: null,
            sessions: prev.sessions.map(s =>
              Array.isArray(s.surfaces) && s.surfaces.some(sf => sf.pendingAction)
                ? { ...s, surfaces: s.surfaces.map(sf => ({ ...sf, pendingAction: null })) }
                : s
            ),
          }));
          // Auto-reconnect after host token rotation or transient drop.
          if (wasConfirmed && myGen === connectGen && typeof setTimeout === 'function') {
            if (reconnectTimer) clearTimeout(reconnectTimer);
            const retryDelay = Math.min(15_000, 1000 * Math.max(1, conn.retryAttempt || 1));
            reconnectTimer = setTimeout(() => {
              reconnectTimer = null;
              if (!disposed && myGen === connectGen && !liveConn) {
                connectLive({ ...connectOptions, timeoutMs });
              }
            }, retryDelay);
          }
        }
        if (!wasConfirmed) settle({ ok: false, error: 'Relay connection closed before handshake completed.' });
      };

      if (typeof ws.addEventListener === 'function') {
        ws.addEventListener('open', handleOpen);
        ws.addEventListener('message', handleMessage);
        ws.addEventListener('error', handleError);
        ws.addEventListener('close', handleClose);
      } else {
        ws.onopen = handleOpen;
        ws.onmessage = handleMessage;
        ws.onerror = handleError;
        ws.onclose = handleClose;
      }
    });
  }

  async function revokeDevice(deviceId) {
    if (!deviceId) return { ok: false, error: 'Missing device id.' };
    try {
      const res = await requestJson(`/api/remote/devices/${encodeURIComponent(String(deviceId))}`, { method: 'DELETE' });
      const revokedAt = new Date(now()).toISOString();
      if (liveConn?.deviceId === String(deviceId).toLowerCase()) disconnectLive();
      removeBinding(deviceId);
      commit(prev => ({
        ...prev,
        devices: prev.devices.map(d =>
          String(d.id || d.device_id) === String(deviceId)
            ? { ...d, revokedAt: d.revokedAt || revokedAt }
            : d,
        ),
      }));
      return {
        ok: true,
        revocationScope: res?.revocationScope || 'account_mirror',
        hostRevocationPending: res?.hostRevocationPending !== false,
        relayRevoked: res?.relayRevoked === true,
      };
    } catch (error) {
      return { ok: false, error: error?.message || 'Could not revoke device.' };
    }
  }

  function sessionViewMode(session) {
    return session.viewMode || (session.tier === 'LivePty' ? 'terminal' : 'cards');
  }

  function selectSession(sessionId) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session || sessionId === state.activeSessionId) return;
    commit({ activeSessionId: sessionId, viewMode: sessionViewMode(session) });
  }

  function setViewMode(mode) {
    if (mode !== 'cards' && mode !== 'surface' && mode !== 'terminal') return;
    commit({
      viewMode: mode,
      sessions: state.sessions.map(s => s.id === state.activeSessionId ? { ...s, viewMode: mode } : s),
    });
  }

  function setAutonomy(level) {
    if (!AUTONOMY_LEVELS.includes(level)) return { ok: false, reason: 'invalid_level' };
    const active = state.sessions.find(s => s.id === state.activeSessionId) || state.sessions[0] || null;
    if (liveConn?.hostConfirmed && active && !active.example) {
      if (!tierMeta(active.tier).canDecide) return { ok: false, reason: 'tier_read_only' };
      const res = sendEncryptedEnvelope(liveConn, active.id, {
        Control: {
          SetAutonomy: {
            command_id: Array.from(randomBytes(16, cryptoImpl)),
            level,
          },
        },
      });
      return res.ok ? { ok: true, pendingHostConfirmation: true } : res;
    }
    commit({ autonomy: level });
    return { ok: true, exampleOnly: state.demoMode };
  }

  function applyPatch(sessionId, patch) {
    let outcome = { applied: false, needsSnapshot: false, reason: 'session_not_found' };
    commit(prev => {
      const sessions = prev.sessions.map(session => {
        if (session.id !== sessionId) return session;
        const result = applyTerminalPatch(session.terminal, patch);
        outcome = { applied: result.applied, needsSnapshot: result.needsSnapshot, reason: result.reason };
        return result.applied ? { ...session, terminal: result.state } : session;
      });
      const pending = new Set(prev.pendingSnapshotSessions);
      if (outcome.needsSnapshot) pending.add(sessionId);
      else if (outcome.applied) pending.delete(sessionId);
      return { ...prev, sessions, pendingSnapshotSessions: [...pending] };
    });
    return outcome;
  }

  function rollbackSubmittingGate(sessionId, gateId) {
    if (disposed) return;
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => (
        item.id === sessionId
          ? {
              ...item,
              gates: item.gates.map(g => (
                g.gate_id === gateId && g.state === 'submitting'
                  ? { ...g, state: 'pending', signed: false, signatureAlg: null }
                  : g
              )),
            }
          : item
      )),
    }));
  }

  async function submitSignedGateControl(session, gate, controlVariant, decisionVariant) {
    const conn = liveConn;
    if (!conn?.hostConfirmed) return { ok: false, signed: false, reason: 'no_live_transport' };
    if (gate?.state !== 'pending' || gate.expires_at_ms <= now()) return { ok: false, signed: false, reason: 'gate_not_pending' };
    if (!gate?.rawFrameHex) return { ok: false, signed: false, reason: 'missing_gate_frame' };
    if (!wasmMod?.WasmGateDecision) return { ok: false, signed: false, reason: 'missing_wasm' };
    if (!(conn.hostEdBytes instanceof Uint8Array) || conn.hostEdBytes.byteLength !== 32) {
      return { ok: false, signed: false, reason: 'missing_host_key' };
    }
    if (!(conn.deviceIdBytes instanceof Uint8Array) || conn.deviceIdBytes.byteLength !== 16) {
      return { ok: false, signed: false, reason: 'invalid_device_id' };
    }

    // Reserve submitting synchronously before awaiting WebCrypto to prevent double-submit races.
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => (
        item.id === session.id
          ? {
              ...item,
              gates: item.gates.map(g => (
                g.gate_id === gate.gate_id && g.state === 'pending'
                  ? { ...g, state: 'submitting' }
                  : g
              )),
            }
          : item
      )),
    }));

    let challenge = null;
    try {
      challenge = new wasmMod.WasmGateDecision(
        gate.rawFrameHex,
        conn.hostEdBytes,
        conn.deviceIdBytes,
        JSON.stringify(decisionVariant),
        'EcdsaP256',
      );
      const signingBytes = challenge.signing_bytes();
      const sigResult = await keys.signBytes(signingBytes);
      if (disposed || liveConn !== conn || !conn.hostConfirmed) {
        try { challenge.free?.(); } catch { /* ignore */ }
        challenge = null;
        rollbackSubmittingGate(session.id, gate.gate_id);
        return { ok: false, signed: false, reason: 'no_live_transport' };
      }
      if (!sigResult.ok || !sigResult.signature) {
        try { challenge.free?.(); } catch { /* ignore */ }
        challenge = null;
        rollbackSubmittingGate(session.id, gate.gate_id);
        return { ok: false, signed: false, reason: sigResult.reason || 'sign_failed' };
      }
      if (gate.expires_at_ms <= now()) {
        challenge.free?.();
        return { ok: false, signed: false, reason: 'gate_not_pending' };
      }
      const signedJson = challenge.finish(sigResult.signature);
      challenge = null; // consumed by finish()
      const signedDecision = JSON.parse(signedJson);
      const cmdId = Array.from(randomBytes(16, cryptoImpl));
      const controlBody = controlVariant === 'ClearTaint'
        ? { Control: { ClearTaint: { command_id: cmdId, decision: signedDecision } } }
        : { Control: { Decide: { command_id: cmdId, decision: signedDecision } } };
      const sent = sendEncryptedEnvelope(conn, session.id, controlBody);
      if (!sent.ok) {
        rollbackSubmittingGate(session.id, gate.gate_id);
        return { ok: false, signed: true, reason: sent.reason };
      }

      commit(prev => ({
        ...prev,
        sessions: prev.sessions.map(item => (
          item.id === session.id
            ? {
                ...item,
                gates: item.gates.map(g => (
                  g.gate_id === gate.gate_id && g.state === 'submitting'
                    ? { ...g, signed: true, signatureAlg: 'EcdsaP256' }
                    : g
                )),
              }
            : item
        )),
      }));
      return { ok: true, signed: true, pendingHostConfirmation: true, exampleOnly: false };
    } catch (error) {
      if (challenge) {
        try { challenge.free?.(); } catch { /* ignore */ }
      }
      rollbackSubmittingGate(session.id, gate.gate_id);
      return { ok: false, signed: false, reason: error?.message || 'gate_sign_failed' };
    }
  }

  async function decideGate(sessionId, gateId, decision, replyText = '') {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!tierMeta(session.tier).canDecide || session.status === 'Exited') return { ok: false, reason: 'tier_read_only' };
    if (!session.example && liveConn?.hostConfirmed) {
      const gate = session.gates.find(g => g.gate_id === gateId);
      if (!gate) return { ok: false, signed: false, reason: 'gate_not_found' };
      const decisionVariant = decision === 'Approve'
        ? 'Approve'
        : decision === 'Deny'
          ? 'Deny'
          : { Reply: String(replyText || '') };
      return submitSignedGateControl(session, gate, 'Decide', decisionVariant);
    }
    if (!session.example && !state.demoMode) {
      return { ok: false, signed: false, reason: 'no_live_transport' };
    }
    const payload = new TextEncoder().encode(JSON.stringify({ sessionId, gateId, decision, replyText, ts: now() }));
    const sigResult = await keys.signBytes(payload);
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => {
        if (item.id !== sessionId) return item;
        const gates = transitionDecisionGate(item.gates, gateId, decision, {
          replyText,
          nowMs: now(),
          signed: sigResult.ok,
          signatureAlg: sigResult.ok ? sigResult.algorithm : null,
        });
        const stillPending = gates.some(g => g.state === 'pending');
        return {
          ...item,
          gates,
          status: stillPending ? item.status : 'Running',
        };
      }),
    }));
    return { ok: true, signed: sigResult.ok, exampleOnly: true, reason: sigResult.reason };
  }

  async function clearTaint(sessionId, gateId = '') {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (!session.example && liveConn?.hostConfirmed) {
      const gate = gateId
        ? session.gates.find(g => g.gate_id === gateId)
        : session.gates.find(g => g.kind === 'ClearTaint' && g.state === 'pending');
      if (!gate) return { ok: false, signed: false, reason: 'gate_not_found' };
      return submitSignedGateControl(session, gate, 'ClearTaint', 'Approve');
    }
    if (!session.example && !state.demoMode) {
      return { ok: false, signed: false, reason: 'no_live_transport' };
    }
    const payload = new TextEncoder().encode(JSON.stringify({ action: 'ClearTaint', sessionId, gateId, ts: now() }));
    const sigResult = await keys.signBytes(payload);
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => {
        if (item.id !== sessionId) return item;
        return {
          ...item,
          taint: 0,
          gates: item.gates.map(gate => (gate.gate_id === gateId || !gateId) ? { ...gate, taint: 0 } : gate),
        };
      }),
    }));
    return { ok: true, signed: sigResult.ok, exampleOnly: true, reason: sigResult.reason };
  }

  function sendPtyInput(sessionId, data) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!tierMeta(session.tier).canPtyWrite || session.readOnly || session.status === 'Exited') {
      return { ok: false, reason: 'tier_read_only' };
    }
    const text = String(data ?? '');
    if (!text) return { ok: false, reason: 'empty_input' };
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > 4096) {
      return { ok: false, reason: 'input_too_large' };
    }
    if (!session.example && liveConn?.hostConfirmed) {
      const sent = sendEncryptedEnvelope(liveConn, sessionId, {
        Control: {
          PtyInput: {
            command_id: Array.from(randomBytes(16, cryptoImpl)),
            data: Array.from(bytes),
          },
        },
      });
      return sent.ok ? { ok: true, exampleOnly: false } : sent;
    }
    if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => {
        if (item.id !== sessionId) return item;
        const term = item.terminal || createEmptyTerminalState();
        const lines = term.lines.slice();
        const row = Math.min(lines.length - 1, Math.max(0, term.cursorRow));
        const printable = text === '\x03' ? '^C' : text === '\x1b' ? '<Esc>' : text === '\t' ? '<Tab>' : text === '\r' ? '' : text.replace(/[\x00-\x1f]/g, '');
        if (printable) lines[row] = `${lines[row] || ''}${printable}`.slice(0, term.cols);
        const nextRow = text === '\r' || text === '\x03' ? Math.min(term.rows - 1, row + 1) : row;
        return {
          ...item,
          updatedAt: new Date(now()).toISOString(),
          terminal: {
            ...term,
            // Keep terminal.rev strictly host-authoritative so local echo never rejects the next patch.
            lines,
            cursorRow: nextRow,
            cursorCol: nextRow === row ? Math.min(term.cols - 1, (lines[row] || '').length) : 0,
          },
        };
      }),
    }));
    return { ok: true, exampleOnly: true };
  }

  function isValidSteerHex(id) {
    return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id);
  }

  function sendSteer(sessionId, text) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!(tierMeta(session.tier).canSteer || tierMeta(session.tier).canPtyWrite) || session.readOnly || session.status === 'Exited') {
      return { ok: false, reason: 'tier_read_only' };
    }
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, reason: 'empty_message' };
    const commandIdBytes = Array.from(randomBytes(16, cryptoImpl));
    const commandIdHex = commandIdBytes.map(b => b.toString(16).padStart(2, '0')).join('');
    if (!session.example && liveConn?.hostConfirmed) {
      const sent = sendEncryptedEnvelope(liveConn, sessionId, {
        Control: {
          Steer: {
            command_id: commandIdBytes,
            text: clean,
          },
        },
      });
      if (!sent.ok) return sent;
    } else if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const ts = now();
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => {
        if (item.id !== sessionId) return item;
        const useTranscript = tierMeta(item.tier).id !== 'LivePty'
          && (!item.example || (Array.isArray(item.transcript) && item.transcript.length > 0));
        if (useTranscript) {
          const nextTranscript = mergeTranscriptEntries(item.transcript, [
            { id: `steer-${commandIdHex}`, role: 'User', title: null, body: clean, is_error: false, timestamp_ms: ts },
            { id: `steer-status-${commandIdHex}`, role: 'System', title: null, body: 'Queued…', is_error: false, timestamp_ms: ts + 1 },
          ]);
          return {
            ...item,
            updatedAt: new Date(ts).toISOString(),
            transcript: nextTranscript,
          };
        }
        return {
          ...item,
          updatedAt: new Date(ts).toISOString(),
          items: [...item.items, { id: `steer-${ts}`, kind: 'text', role: 'user', text: clean, timestamp: new Date(ts).toISOString() }],
        };
      }),
    }));
    return { ok: true, commandIdHex, exampleOnly: Boolean(session.example || state.demoMode) };
  }

  function forceSendQueuedSteer(sessionId, steerSuffix, text) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!(tierMeta(session.tier).canSteer || tierMeta(session.tier).canPtyWrite) || session.readOnly || session.status === 'Exited') {
      return { ok: false, reason: 'tier_read_only' };
    }
    const suffix = String(steerSuffix || '').trim().toLowerCase();
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, reason: 'empty_message' };
    const isLive = !session.example && !state.demoMode;
    if (isLive && !isValidSteerHex(suffix)) return { ok: false, reason: 'invalid_steer_id' };
    if (!suffix) return { ok: false, reason: 'invalid_steer_id' };
    if (!session.example && liveConn?.hostConfirmed) {
      const sent = sendEncryptedEnvelope(liveConn, sessionId, {
        Control: {
          Steer: {
            command_id: Array.from(randomBytes(16, cryptoImpl)),
            text: `\x1eedith-steer-now:${suffix}:${clean}`,
          },
        },
      });
      if (!sent.ok) return sent;
    } else if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const ts = now();
    const nextBody = (session.example || state.demoMode) ? 'Sent now (example)' : 'Sending now…';
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => item.id === sessionId ? {
        ...item,
        updatedAt: new Date(ts).toISOString(),
        transcript: mergeTranscriptEntries(item.transcript, [{
          id: `steer-status-${suffix}`,
          role: 'System',
          title: null,
          body: nextBody,
          is_error: false,
          timestamp_ms: ts,
        }]),
      } : item),
    }));
    return { ok: true, exampleOnly: Boolean(session.example || state.demoMode) };
  }

  function cancelQueuedSteer(sessionId, steerSuffix) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!(tierMeta(session.tier).canSteer || tierMeta(session.tier).canPtyWrite) || session.readOnly || session.status === 'Exited') {
      return { ok: false, reason: 'tier_read_only' };
    }
    const suffix = String(steerSuffix || '').trim().toLowerCase();
    const isLive = !session.example && !state.demoMode;
    if (isLive && !isValidSteerHex(suffix)) return { ok: false, reason: 'invalid_steer_id' };
    if (!suffix) return { ok: false, reason: 'invalid_steer_id' };
    if (!session.example && liveConn?.hostConfirmed) {
      const sent = sendEncryptedEnvelope(liveConn, sessionId, {
        Control: {
          Steer: {
            command_id: Array.from(randomBytes(16, cryptoImpl)),
            text: `\x1eedith-steer-cancel:${suffix}`,
          },
        },
      });
      if (!sent.ok) return sent;
    } else if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const ts = now();
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => item.id === sessionId ? {
        ...item,
        updatedAt: new Date(ts).toISOString(),
        transcript: mergeTranscriptEntries(item.transcript, [{
          id: `steer-status-${suffix}`,
          role: 'System',
          title: 'cancelled',
          body: 'Cancelled',
          is_error: false,
          timestamp_ms: ts,
        }]),
      } : item),
    }));
    return { ok: true, exampleOnly: Boolean(session.example || state.demoMode) };
  }

  function startSession({ harness = 'claude-code', repo = '', prompt = '' } = {}) {
    if (!state.demoMode) return { ok: false, reason: 'example_only' };
    const id = `local-${now()}`;
    const newSession = normalizeRemoteSession({
      id,
      label: harness === 'codex' ? 'Codex' : harness === 'gemini-cli' ? 'Gemini CLI' : 'Claude Code',
      agent: harness,
      repo: String(repo || 'workspace').trim(),
      branch: 'main',
      tier: harness === 'gemini-cli' ? 'ObservedHook' : 'NativeRpc',
      status: 'Idle',
      taint: 0,
      example: true,
      updatedAt: new Date(now()).toISOString(),
      items: prompt ? [{ id: `prompt-${now()}`, kind: 'text', role: 'user', text: prompt, timestamp: new Date(now()).toISOString() }] : [],
      gates: [],
      terminal: createEmptyTerminalState(72, 10),
    });
    commit(prev => ({
      ...prev,
      sessions: [newSession, ...prev.sessions],
      activeSessionId: newSession.id,
    }));
    return { ok: true, exampleOnly: true, session: newSession };
  }

  function spawnSession({ agentId, cwd, repoId = null, initialPrompt = '' } = {}) {
    if (!liveConn?.hostConfirmed) {
      const error = SPAWN_FAILURE_MESSAGES.undelivered;
      commit({
        spawnState: { phase: 'failed', commandId: null, pendingPrompt: '', sessionId: null, error },
      });
      return { ok: false, reason: 'no_live_transport', error };
    }
    if (((state.hostCatalog?.caps ?? 0) & DEVICE_CAP_SPAWN) === 0) {
      const error = SPAWN_FAILURE_MESSAGES.not_permitted;
      commit({
        spawnState: { phase: 'failed', commandId: null, pendingPrompt: '', sessionId: null, error },
      });
      return { ok: false, reason: 'not_permitted', error };
    }
    const cleanAgentId = typeof agentId === 'string' ? agentId.trim() : '';
    if (!/^[a-z0-9_-]{1,32}$/.test(cleanAgentId)) {
      const error = SPAWN_FAILURE_MESSAGES.agent_unavailable;
      commit({
        spawnState: { phase: 'failed', commandId: null, pendingPrompt: '', sessionId: null, error },
      });
      return { ok: false, reason: 'invalid_agent', error };
    }
    const cleanRepoId = repoId != null && String(repoId).trim() ? String(repoId).trim() : null;
    let normalizedCwd = typeof cwd === 'string' ? cwd.trim() : '';
    if (!cleanRepoId) {
      const check = validateCustomSpawnPath(normalizedCwd, inferHomeFromCatalog(state.hostCatalog));
      if (!check.ok) {
        commit({
          spawnState: { phase: 'failed', commandId: null, pendingPrompt: '', sessionId: null, error: check.error },
        });
        return { ok: false, reason: 'invalid_path', issue: check.issue, error: check.error };
      }
      normalizedCwd = check.path;
    } else if (!normalizedCwd || !normalizedCwd.startsWith('/') || hasUnsafeTerminalScalar(normalizedCwd) || UTF8_ENCODER.encode(normalizedCwd).byteLength > MAX_SPAWN_PATH_BYTES) {
      const error = SPAWN_FAILURE_MESSAGES.repo_not_allowed;
      commit({
        spawnState: { phase: 'failed', commandId: null, pendingPrompt: '', sessionId: null, error },
      });
      return { ok: false, reason: 'invalid_path', error };
    }

    const cleanPrompt = typeof initialPrompt === 'string' ? initialPrompt.trim() : '';
    const cmdBytes = Array.from(randomBytes(16, cryptoImpl));
    const commandId = bytesToHex(cmdBytes);
    const controlBody = {
      Control: {
        Spawn: {
          command_id: cmdBytes,
          operation: {
            harness: cleanAgentId,
            tool_name: 'Spawn',
            argv: [cleanAgentId],
            cwd: normalizedCwd,
            repo: cleanRepoId,
            target_path: null,
            content_sha256: null,
            env_delta: [],
          },
        },
      },
    };
    pendingSpawnDelivery = null;
    commit({
      spawnState: { phase: 'starting', commandId, pendingPrompt: cleanPrompt, sessionId: null, error: '' },
    });
    const sent = sendEncryptedEnvelope(liveConn, HOST_SESSION_ID, controlBody);
    if (!sent.ok) {
      const error = SPAWN_FAILURE_MESSAGES.undelivered;
      commit({
        spawnState: { phase: 'failed', commandId, pendingPrompt: '', sessionId: null, error },
      });
      return { ok: false, reason: sent.reason, error };
    }
    return { ok: true, commandId };
  }

  function resetSpawnState() {
    if (state.spawnState?.phase === 'idle' && !state.spawnState.error) return;
    commit({
      spawnState: { phase: 'idle', commandId: null, pendingPrompt: '', sessionId: null, error: '' },
    });
  }

  function refreshHostCatalog() {
    if (!liveConn?.hostConfirmed) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const sent = sendEncryptedEnvelope(liveConn, HOST_SESSION_ID, {
      Control: {
        RequestSnapshot: {
          command_id: Array.from(randomBytes(16, cryptoImpl)),
        },
      },
    });
    return sent.ok ? { ok: true } : sent;
  }

  function findHostByIdOrHostId(rawId) {
    const key = String(rawId || '').trim().toLowerCase();
    if (!key) return null;
    return state.hosts.find(h => (
      (h.hostId && h.hostId.toLowerCase() === key)
      || (h.id && h.id.toLowerCase() === key)
    )) || null;
  }

  function resolveCanonicalHostId(rawId) {
    const clean = cleanHostText(rawId, 128);
    if (!clean) return { host: null, hostId: '' };
    const matched = findHostByIdOrHostId(clean);
    if (matched) {
      // Never substitute deviceId for a missing canonical hostId on a paired host.
      return {
        host: matched,
        hostId: cleanHostText(matched.hostId || '', 128) || '',
      };
    }
    return { host: null, hostId: clean };
  }

  function isPendingHandoffStatus(status) {
    return status === 'pending' || status === 'claimed' || status === 'transferring';
  }

  function stopHandoffPolling() {
    if (handoffPollTimer !== null) {
      clearTimeout(handoffPollTimer);
      handoffPollTimer = null;
    }
  }

  function scheduleHandoffPolling() {
    stopHandoffPolling();
    if (disposed || state.handoffState?.exampleOnly) return;
    const hasPendingRecord = Array.isArray(state.handoffs)
      && state.handoffs.some(h => isPendingHandoffStatus(h?.status));
    const awaitingLiveCorrelation = state.handoffState?.phase === 'transferring'
      && !state.handoffState?.handoffId
      && handoffLivePollAttempts < MAX_LIVE_HANDOFF_POLL_ATTEMPTS;
    if (!hasPendingRecord && !awaitingLiveCorrelation) {
      handoffLivePollAttempts = 0;
      return;
    }
    handoffPollTimer = setTimeout(() => {
      handoffPollTimer = null;
      if (disposed) return;
      if (awaitingLiveCorrelation && !hasPendingRecord) {
        handoffLivePollAttempts += 1;
      }
      void listHandoffs();
    }, HANDOFF_POLL_INTERVAL_MS);
  }

  function idleHandoffState() {
    return {
      phase: 'idle',
      handoffId: null,
      commandId: null,
      sessionId: null,
      targetHostId: null,
      targetHostLabel: '',
      mode: null,
      exampleOnly: false,
      error: '',
    };
  }

  function handoffStateFromRecord(record, extra = {}) {
    if (!record) return idleHandoffState();
    const targetHost = findHostByIdOrHostId(record.targetHostId);
    const phase = (record.status === 'running' || record.status === 'completed')
      ? 'running'
      : (record.status === 'failed' || record.status === 'expired')
        ? 'failed'
        : 'transferring';
    return {
      phase,
      handoffId: record.id,
      commandId: extra.commandId ?? null,
      sessionId: record.sourceSessionId || null,
      targetHostId: record.targetHostId || null,
      targetHostLabel: targetHost?.label || record.targetHostId || '',
      mode: extra.mode ?? (state.handoffState?.handoffId === record.id ? state.handoffState?.mode : null),
      exampleOnly: false,
      error: record.errorMessage || '',
    };
  }

  async function listHandoffs(params = {}) {
    const gen = ++handoffGen;
    const query = new URLSearchParams();
    if (params?.targetHostId) query.set('targetHostId', String(params.targetHostId));
    if (params?.status) query.set('status', String(params.status));
    const url = query.toString() ? `/api/remote/handoffs?${query.toString()}` : '/api/remote/handoffs';
    try {
      const data = await requestHostJson(url);
      if (gen !== handoffGen) return { ok: false, stale: true };
      const rawList = Array.isArray(data?.handoffs) ? data.handoffs : Array.isArray(data) ? data : [];
      const handoffs = rawList.map(normalizeHandoff).filter(Boolean);
      const prevHandoff = state.handoffState;
      let matched = null;
      if (prevHandoff?.handoffId) {
        matched = handoffs.find(h => h.id === prevHandoff.handoffId) || null;
      } else if (prevHandoff?.phase === 'transferring' && !prevHandoff?.exampleOnly) {
        matched = handoffs.find(h => (
          (!prevHandoff.sessionId || h.sourceSessionId === prevHandoff.sessionId)
          && (!prevHandoff.targetHostId || h.targetHostId.toLowerCase() === String(prevHandoff.targetHostId).toLowerCase())
          && (!prevHandoff.startedAt || (h.createdAt && Date.parse(h.createdAt) >= prevHandoff.startedAt - 2000))
        )) || null;
      }
      const nextHandoffState = prevHandoff?.exampleOnly
        ? prevHandoff
        : matched
          ? handoffStateFromRecord(matched, {
              commandId: prevHandoff?.commandId || null,
              mode: prevHandoff?.mode || null,
            })
          : (prevHandoff?.phase === 'transferring' && !prevHandoff?.handoffId)
            ? (handoffLivePollAttempts >= 10
              ? { ...prevHandoff, phase: 'failed', error: 'Handoff dispatch timed out without confirmation from the host.' }
              : prevHandoff)
            : idleHandoffState();
      if (matched && !isPendingHandoffStatus(matched.status)) {
        handoffLivePollAttempts = 0;
      }
      commit({ handoffs, handoffState: nextHandoffState });
      scheduleHandoffPolling();
      return { ok: true, handoffs };
    } catch (error) {
      if (gen !== handoffGen) return { ok: false, stale: true };
      const msg = formatHostApiError(error, 'Could not load handoffs.');
      stopHandoffPolling();
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  async function createHandoff(payload = {}) {
    const rawTarget = cleanHostText(payload.targetHostId ?? payload.target_host_id, 128);
    if (!rawTarget) return { ok: false, error: 'Choose a target host.', status: 400 };
    const resolvedTarget = resolveCanonicalHostId(rawTarget);
    const targetHost = resolvedTarget.host;
    const targetHostId = resolvedTarget.hostId;
    if (!targetHostId) {
      return { ok: false, error: 'Selected host is missing a canonical host ID. Re-pair the host first.', status: 400 };
    }
    const sourceSessionId = cleanHostText(payload.sourceSessionId ?? payload.source_session_id, 128);
    const explicitSource = cleanHostText(payload.sourceHostId ?? payload.source_host_id, 128);
    const activeHost = findHostByIdOrHostId(state.liveDeviceId || state.selectedHostId);
    const sourceHostId = explicitSource
      ? (resolveCanonicalHostId(explicitSource).hostId || explicitSource)
      : (cleanHostText(activeHost?.hostId || '', 128) || 'local');
    const harness = normalizeHandoffHarness(payload.harness);
    const repoName = cleanHostText(payload.repoName ?? payload.repo_name, 160);
    const body = {
      sourceHostId,
      targetHostId,
      ...(sourceSessionId ? { sourceSessionId } : {}),
      harness,
      ...(repoName ? { repoName } : {}),
      ...(payload.repoUrl ? { repoUrl: cleanHostText(payload.repoUrl, 512) } : {}),
      ...(payload.gitBranch ? { gitBranch: cleanHostText(payload.gitBranch, 160) } : {}),
      ...(payload.gitHeadSha ? { gitHeadSha: cleanHostText(payload.gitHeadSha, 40) } : {}),
      ...(payload.contextSummary ? { contextSummary: String(payload.contextSummary).slice(0, MAX_HANDOFF_TEXT_BYTES) } : {}),
      ...(payload.resumePrompt ? { resumePrompt: String(payload.resumePrompt).slice(0, 8192) } : {}),
    };

    const gen = ++handoffGen;
    stopHandoffPolling();
    commit({
      handoffState: {
        phase: 'transferring',
        handoffId: null,
        commandId: null,
        sessionId: sourceSessionId || null,
        targetHostId,
        targetHostLabel: targetHost?.label || targetHostId,
        mode: 'metadata_only',
        exampleOnly: false,
        error: '',
      },
    });
    try {
      const data = await requestHostJson('/api/remote/handoffs', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (gen !== handoffGen) return { ok: false, stale: true };
      const record = normalizeHandoff(data?.handoff || data);
      if (!record) {
        const msg = 'Unexpected handoff response from gateway.';
        commit({
          handoffState: {
            phase: 'failed',
            handoffId: null,
            commandId: null,
            sessionId: sourceSessionId || null,
            targetHostId,
            targetHostLabel: targetHost?.label || targetHostId,
            mode: 'metadata_only',
            exampleOnly: false,
            error: msg,
          },
        });
        return { ok: false, error: msg };
      }
      commit(prev => ({
        ...prev,
        handoffs: [record, ...prev.handoffs.filter(h => h.id !== record.id)],
        handoffState: handoffStateFromRecord(record, { mode: 'metadata_only' }),
      }));
      scheduleHandoffPolling();
      return { ok: true, mode: 'metadata_only', handoff: record };
    } catch (error) {
      if (gen !== handoffGen) return { ok: false, stale: true };
      const msg = formatHostApiError(error, 'Could not start handoff.');
      commit({
        handoffState: {
          phase: 'failed',
          handoffId: null,
          commandId: null,
          sessionId: sourceSessionId || null,
          targetHostId,
          targetHostLabel: targetHost?.label || targetHostId,
          mode: 'metadata_only',
          exampleOnly: false,
          error: msg,
        },
      });
      return { ok: false, error: msg, status: Number(error?.status) || 0 };
    }
  }

  function handoffSession(sessionIdOrOptions, targetHostId, extra = {}) {
    // Legacy demo-preview object signature kept for compatibility.
    if (sessionIdOrOptions && typeof sessionIdOrOptions === 'object') {
      const { fromSessionId, targetHarness = 'codex', note = '' } = sessionIdOrOptions;
      if (!state.demoMode) return { ok: false, reason: 'example_only' };
      const source = state.sessions.find(s => s.id === fromSessionId);
      const created = startSession({
        harness: targetHarness,
        repo: source?.repo || 'workspace',
        prompt: note || `Continued from ${source?.label || 'previous session'}.`,
      });
      if (!created.ok) return created;
      return { ok: true, exampleOnly: true, fromSessionId, session: created.session };
    }

    const sessionId = typeof sessionIdOrOptions === 'string' ? sessionIdOrOptions.trim() : '';
    const cleanTarget = typeof targetHostId === 'string' ? targetHostId.trim() : '';
    const session = state.sessions.find(s => s.id === sessionId) || null;
    if (!state.demoMode && !liveConn?.hostConfirmed && !session) {
      return { ok: false, reason: 'example_only' };
    }
    if (!cleanTarget) {
      return { ok: false, reason: 'missing_target', error: 'Choose a target host.' };
    }
    const resolvedTarget = resolveCanonicalHostId(cleanTarget);
    const targetHost = resolvedTarget.host;
    const canonicalTarget = resolvedTarget.hostId;
    const targetHostLabel = targetHost?.label || canonicalTarget || cleanTarget;

    // Demo/example sessions must stay local preview only — never POST /api/remote/handoffs.
    if (session?.example || (state.demoMode && !liveConn?.hostConfirmed)) {
      stopHandoffPolling();
      handoffGen += 1;
      const previewTargetId = canonicalTarget || cleanTarget;
      commit({
        handoffState: {
          phase: 'running',
          handoffId: null,
          commandId: null,
          sessionId: session?.id || sessionId || null,
          targetHostId: previewTargetId,
          targetHostLabel,
          mode: 'demo_preview',
          exampleOnly: true,
          error: '',
        },
      });
      return {
        ok: true,
        exampleOnly: true,
        mode: 'demo_preview',
        targetHostId: previewTargetId,
      };
    }

    if (!canonicalTarget) {
      const error = 'Selected host is missing a canonical host ID. Re-pair the host first.';
      commit({
        handoffState: {
          phase: 'failed',
          handoffId: null,
          commandId: null,
          sessionId: session?.id || sessionId || null,
          targetHostId: null,
          targetHostLabel,
          mode: null,
          exampleOnly: false,
          error,
        },
      });
      return { ok: false, reason: 'missing_host_id', error };
    }

    const hasSpawnCap = ((state.hostCatalog?.caps ?? 0) & DEVICE_CAP_SPAWN) !== 0;

    if (liveConn?.hostConfirmed && session && !session.example) {
      // Never silently bypass missing SPAWN capability on a live handoff.
      if (!hasSpawnCap) {
        const error = SPAWN_FAILURE_MESSAGES.not_permitted;
        commit({
          handoffState: {
            phase: 'failed',
            handoffId: null,
            commandId: null,
            sessionId: session.id,
            targetHostId: canonicalTarget,
            targetHostLabel,
            mode: 'live_control',
            exampleOnly: false,
            error,
          },
        });
        return { ok: false, reason: 'not_permitted', error };
      }
      const cmdBytes = Array.from(randomBytes(16, cryptoImpl));
      const commandId = bytesToHex(cmdBytes);
      handoffGen += 1;
      handoffLivePollAttempts = 0;
      const sent = sendEncryptedEnvelope(liveConn, session.id, {
        Control: {
          Handoff: {
            command_id: cmdBytes,
            target: canonicalTarget,
          },
        },
      });
      if (!sent.ok) {
        commit({
          handoffState: {
            phase: 'failed',
            handoffId: null,
            commandId,
            sessionId: session.id,
            targetHostId: canonicalTarget,
            targetHostLabel,
            mode: 'live_control',
            exampleOnly: false,
            error: SPAWN_FAILURE_MESSAGES.undelivered,
          },
        });
        return { ok: false, reason: sent.reason, error: SPAWN_FAILURE_MESSAGES.undelivered };
      }
      commit({
        handoffState: {
          phase: 'transferring',
          handoffId: null,
          commandId,
          sessionId: session.id,
          targetHostId: canonicalTarget,
          targetHostLabel,
          mode: 'live_control',
          exampleOnly: false,
          error: '',
        },
      });
      scheduleHandoffPolling();
      return { ok: true, mode: 'live_control', commandId, targetHostId: canonicalTarget };
    }

    const activeHost = findHostByIdOrHostId(state.liveDeviceId || state.selectedHostId);
    const sourceHostId = cleanHostText(activeHost?.hostId || '', 128) || 'local';
    return createHandoff({
      sourceHostId,
      targetHostId: canonicalTarget,
      sourceSessionId: session?.id || sessionId || '',
      harness: normalizeHandoffHarness(session?.agent || extra?.harness),
      repoName: session?.repo || extra?.repoName || '',
      gitBranch: session?.branch || extra?.gitBranch || '',
      contextSummary: extra?.contextSummary || `Handed off from ${session?.label || 'session'}.`,
      resumePrompt: extra?.resumePrompt || '',
    });
  }

  function applyTranscriptBatch(sessionId, rawBatch) {
    const normalized = normalizeTranscriptBatch(rawBatch);
    if (!normalized) return { ok: false, reason: 'invalid_transcript_batch' };
    let applied = false;
    let cursor = normalized.cursor;
    commit(prev => {
      const exists = prev.sessions.some(s => s.id === sessionId);
      if (!exists) return prev;
      applied = true;
      return {
        ...prev,
        sessions: prev.sessions.map(session => {
          if (session.id !== sessionId) return session;
          const prevCursor = BigInt(parseUnsignedDecimalString(session.transcriptCursor) || '0');
          const nextCursor = BigInt(normalized.cursor);
          cursor = (nextCursor > prevCursor ? nextCursor : prevCursor).toString();
          const transcript = normalized.entries.length > 0
            ? mergeTranscriptEntries(session.transcript, normalized.entries, MAX_TRANSCRIPT_ENTRIES)
            : (Array.isArray(session.transcript) ? session.transcript : []);
          return {
            ...session,
            transcript,
            transcriptCursor: cursor,
          };
        }),
      };
    });
    return applied
      ? { ok: true, cursor, count: normalized.entries.length }
      : { ok: false, reason: 'session_not_found' };
  }

  function applySurfaceUpdate(sessionId, rawDoc) {
    const doc = normalizeSurfaceDoc(rawDoc);
    if (!doc) return { ok: false, reason: 'invalid_surface' };
    let outcome = { ok: false, reason: 'session_not_found' };
    commit(prev => {
      const exists = prev.sessions.some(s => s.id === sessionId);
      if (!exists) return prev;
      return {
        ...prev,
        sessions: prev.sessions.map(session => {
          if (session.id !== sessionId) return session;
          const merged = mergeSurfaceUpdate(session.surfaces, doc, MAX_SURFACES);
          outcome = merged.applied
            ? { ok: true, applied: true, rev: doc.rev, reason: merged.reason }
            : { ok: true, applied: false, rev: doc.rev, reason: merged.reason };
          return merged.applied ? { ...session, surfaces: merged.list } : session;
        }),
      };
    });
    return outcome;
  }

  function applySurfaceDismiss(sessionId, rawDismiss) {
    const dismiss = normalizeSurfaceDismiss(rawDismiss);
    if (!dismiss) return { ok: false, reason: 'invalid_surface_dismiss' };
    let outcome = { ok: false, reason: 'session_not_found' };
    commit(prev => {
      const exists = prev.sessions.some(s => s.id === sessionId);
      if (!exists) return prev;
      let fellBack = false;
      const sessions = prev.sessions.map(session => {
        if (session.id !== sessionId) return session;
        const prevList = Array.isArray(session.surfaces) ? session.surfaces : [];
        const nextList = prevList.filter(item => item.surface_id !== dismiss.surface_id);
        const dismissed = nextList.length !== prevList.length;
        outcome = { ok: true, dismissed, surface_id: dismiss.surface_id };
        if (!dismissed) return session;
        const nextViewMode = session.viewMode === 'surface' && nextList.length === 0 ? 'cards' : session.viewMode;
        if (prev.activeSessionId === sessionId && prev.viewMode === 'surface' && nextList.length === 0) {
          fellBack = true;
        }
        return {
          ...session,
          surfaces: nextList,
          ...(nextViewMode ? { viewMode: nextViewMode } : {}),
        };
      });
      return fellBack ? { ...prev, sessions, viewMode: 'cards' } : { ...prev, sessions };
    });
    return outcome;
  }

  function sendSurfaceInteraction(sessionId, { surfaceId, rev, actionId, selectedIds = [], note = null } = {}) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (session.hubSession && state.activeSessionId !== sessionId) return { ok: false, reason: 'inactive_session' };
    if (!(tierMeta(session.tier).canSteer || tierMeta(session.tier).canPtyWrite) || session.readOnly || session.status === 'Exited') {
      return { ok: false, reason: 'tier_read_only' };
    }
    if (!isValidSurfaceId(surfaceId)) return { ok: false, reason: 'invalid_surface_id' };
    if (!isValidSurfaceId(actionId)) return { ok: false, reason: 'invalid_action_id' };
    const normRev = parseUnsignedDecimalString(rev);
    if (normRev === null) return { ok: false, reason: 'invalid_rev' };
    const list = Array.isArray(session.surfaces) ? session.surfaces : [];
    const surface = list.find(item => item.surface_id === surfaceId);
    if (!surface) return { ok: false, reason: 'surface_not_found' };
    if (BigInt(parseUnsignedDecimalString(surface.rev) || '0') !== BigInt(normRev)) {
      return { ok: false, reason: 'stale_surface_rev' };
    }
    const cleanSelectedIds = [];
    const seen = new Set();
    if (!Array.isArray(selectedIds)) return { ok: false, reason: 'invalid_selected_ids' };
    for (const id of selectedIds) {
      if (!isValidSurfaceId(id)) return { ok: false, reason: 'invalid_selected_ids' };
      if (!seen.has(id)) {
        seen.add(id);
        cleanSelectedIds.push(id);
      }
    }
    if (cleanSelectedIds.length > MAX_SURFACE_SELECTED_IDS) {
      return { ok: false, reason: 'too_many_selected_ids' };
    }
    let cleanNote = null;
    if (note !== null && note !== undefined) {
      if (typeof note !== 'string') return { ok: false, reason: 'invalid_note' };
      const trimmed = note.trim();
      if (trimmed) {
        if (!isValidSurfaceMultiLine(trimmed, MAX_SURFACE_NOTE_BYTES)) {
          return { ok: false, reason: 'invalid_note' };
        }
        cleanNote = trimmed;
      }
    }

    if (!session.example && liveConn?.hostConfirmed) {
      if (surface.pendingAction) {
        return { ok: false, reason: 'action_in_flight' };
      }
      const actionLabel = surface.actions?.find(a => a.id === actionId)?.label || actionId;
      const sent = sendEncryptedEnvelope(liveConn, sessionId, {
        Surface: {
          Interact: {
            command_id: Array.from(randomBytes(16, cryptoImpl)),
            surface_id: surfaceId,
            rev: normRev,
            action_id: actionId,
            selected_ids: cleanSelectedIds,
            note: cleanNote,
          },
        },
      });
      if (!sent.ok) return sent;
      const seqStr = sent.seq.toString();
      liveConn.pendingAcks?.set(seqStr, {
        kind: 'surface',
        sessionId,
        surfaceId,
        actionId,
        actionLabel,
        rev: normRev,
      });
      commit(prev => ({
        ...prev,
        sessions: prev.sessions.map(item => item.id === sessionId ? {
          ...item,
          surfaces: (item.surfaces || []).map(sf => sf.surface_id === surfaceId ? {
            ...sf,
            pendingAction: { actionId, actionLabel, seq: seqStr },
          } : sf),
        } : item),
      }));
      return { ok: true, exampleOnly: false, pendingHostConfirmation: true, seq: seqStr };
    }
    if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }

    const actionLabel = surface.actions?.find(a => a.id === actionId)?.label || actionId;
    const feedback = cleanSelectedIds.length > 0
      ? `Example preview: "${actionLabel}" recorded (${cleanSelectedIds.length} selected).`
      : `Example preview: "${actionLabel}" recorded.`;
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => item.id === sessionId ? {
        ...item,
        updatedAt: new Date(now()).toISOString(),
        surfaces: (item.surfaces || []).map(sf => sf.surface_id === surfaceId ? {
          ...sf,
          lastInteraction: {
            actionId,
            selectedIds: cleanSelectedIds,
            note: cleanNote,
            rev: normRev,
            timestampMs: now(),
            exampleOnly: true,
            feedback,
          },
        } : sf),
      } : item),
    }));
    return { ok: true, exampleOnly: true, feedback };
  }

  function applyHostCatalog(rawCatalog) {
    const catalog = normalizeHostCatalog(rawCatalog);
    if (!catalog) return { ok: false, reason: 'invalid_host_catalog' };
    commit({ hostCatalog: catalog });
    return { ok: true, hostCatalog: catalog };
  }

  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
    init,
    loadDevices,
    loadDemoSessions,
    fetchCloudHosts,
    createCloudHost,
    wakeCloudHost,
    sleepCloudHost,
    terminateCloudHost,
    selectHost,
    requestPairingOffer,
    completePairing,
    fetchRelayToken,
    connectLive,
    disconnectLive,
    getBinding: deviceId => state.bindings?.[String(deviceId || '').toLowerCase()] || state.bindings?.[String(deviceId || '')] || null,
    revokeDevice,
    selectSession,
    setViewMode,
    setAutonomy,
    applyHostCatalog,
    applyPatch,
    applyTranscriptBatch,
    applySurfaceUpdate,
    applySurfaceDismiss,
    decideGate,
    clearTaint,
    sendPtyInput,
    sendSteer,
    forceSendQueuedSteer,
    cancelQueuedSteer,
    steerSession: sendSteer,
    sendSurfaceInteraction,
    spawnSession,
    resetSpawnState,
    refreshHostCatalog,
    listHandoffs,
    createHandoff,
    startSession,
    handoffSession,
    dispose() {
      disposed = true;
      connectGen += 1;
      stopHandoffPolling();
      disconnectLive();
      if (cachedX25519Secret instanceof Uint8Array) {
        cachedX25519Secret.fill(0);
        cachedX25519Secret = null;
      }
      listeners.clear();
    },
  };
}

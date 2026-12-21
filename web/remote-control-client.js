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
    if (gate.state && gate.state !== 'pending') return gate;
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
const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const P256_HALF_N = P256_N >> 1n;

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

export async function clearStoredSigningKey(scope = '') {
  const db = await openKeyDb();
  if (!db) return false;
  return new Promise(resolve => {
    try {
      const tx = db.transaction(KEY_STORE, 'readwrite');
      if (scope) tx.objectStore(KEY_STORE).delete(keyIdForScope(scope));
      else tx.objectStore(KEY_STORE).clear();
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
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

function normalizeRemoteSession(raw, idx = 0) {
  const tier = tierMeta(raw?.tier).id;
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
    label: String(raw?.label || raw?.agent || 'Agent session'),
    agent: String(raw?.agent || raw?.harness || 'other'),
    repo: String(raw?.repo || ''),
    branch: String(raw?.branch || ''),
    tier,
    readOnly: Boolean(raw?.readOnly),
    status: STATUS_META[raw?.status] ? raw.status : 'Idle',
    taint: normalizeTaintFlags(raw?.taint),
    example: Boolean(raw?.example),
    updatedAt: raw?.updatedAt || raw?.updated_at || null,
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
export function createRemoteControlClient({
  apiFetch = (...args) => globalThis.fetch(...args),
  now = () => Date.now(),
  keyManager = null,
  keyScope = '',
  onChange = null,
  onAuthError = null,
} = {}) {
  const keys = keyManager || createSigningKeyManager({ keyScope });
  const listeners = new Set();
  if (typeof onChange === 'function') listeners.add(onChange);

  let wasmMod = null;
  let disposed = false;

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
    pairingOffer: null,
    relayToken: null,
    connectionState: 'idle',
    demoMode: false,
    error: '',
    signingStatus: 'idle',
    pendingSnapshotSessions: [],
  };

  function recomputeMetrics(nextState) {
    const { fanOut, attentionDemand } = computeLocalFanOut(
      nextState.metrics.meanNeglectMs,
      nextState.metrics.meanInteractionMs,
      wasmMod,
    );
    return {
      ...nextState,
      metrics: {
        ...nextState.metrics,
        maxParallelAgents: fanOut,
        attentionDemand,
      },
    };
  }

  function commit(updater) {
    if (disposed) return state;
    const updated = typeof updater === 'function' ? updater(state) : { ...state, ...updater };
    state = recomputeMetrics(updated);
    for (const listener of listeners) {
      try { listener(state); } catch { /* listener error isolated */ }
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

  async function init() {
    commit({ connectionState: 'loading', error: '' });
    const [loadedWasm, keyInfo] = await Promise.all([
      loadProtoWasm(),
      keys.ensureKey(),
    ]);
    wasmMod = loadedWasm;
    commit({ signingStatus: keyInfo.status });
    await Promise.allSettled([loadDevices(), loadDemoSessions()]);
    return state;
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
    commit({ connectionState: 'loading', error: '' });
    try {
      const data = await requestJson('/api/remote/demo-sessions');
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

  async function revokeDevice(deviceId) {
    if (!deviceId) return { ok: false, error: 'Missing device id.' };
    try {
      const res = await requestJson(`/api/remote/devices/${encodeURIComponent(String(deviceId))}`, { method: 'DELETE' });
      const revokedAt = new Date(now()).toISOString();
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
      };
    } catch (error) {
      return { ok: false, error: error?.message || 'Could not revoke device.' };
    }
  }

  function selectSession(sessionId) {
    if (!state.sessions.some(s => s.id === sessionId)) return;
    commit({ activeSessionId: sessionId });
  }

  function setViewMode(mode) {
    if (mode !== 'cards' && mode !== 'terminal') return;
    commit({ viewMode: mode });
  }

  function setAutonomy(level) {
    if (!AUTONOMY_LEVELS.includes(level)) return;
    commit({ autonomy: level });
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

  async function decideGate(sessionId, gateId, decision, replyText = '') {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (!tierMeta(session.tier).canDecide) return { ok: false, reason: 'tier_read_only' };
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
    if (!tierMeta(session.tier).canPtyWrite || session.readOnly) {
      return { ok: false, reason: 'tier_read_only' };
    }
    if (!session.example && !state.demoMode) {
      return { ok: false, reason: 'no_live_transport' };
    }
    const text = String(data ?? '');
    if (!text) return { ok: false, reason: 'empty_input' };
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

  function sendSteer(sessionId, text) {
    const session = state.sessions.find(s => s.id === sessionId);
    if (!session) return { ok: false, reason: 'session_not_found' };
    if (!tierMeta(session.tier).canSteer) {
      return { ok: false, reason: 'tier_read_only' };
    }
    const clean = String(text || '').trim();
    if (!clean) return { ok: false, reason: 'empty_message' };
    commit(prev => ({
      ...prev,
      sessions: prev.sessions.map(item => item.id === sessionId ? {
        ...item,
        updatedAt: new Date(now()).toISOString(),
        items: [...item.items, { id: `steer-${now()}`, kind: 'text', role: 'user', text: clean, timestamp: new Date(now()).toISOString() }],
      } : item),
    }));
    return { ok: true };
  }

  function startSession({ harness = 'claude-code', repo = '', prompt = '' } = {}) {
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
      example: state.demoMode,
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
    return { ok: true, session: newSession };
  }

  function handoffSession({ fromSessionId, targetHarness = 'codex', note = '' } = {}) {
    const source = state.sessions.find(s => s.id === fromSessionId);
    const created = startSession({
      harness: targetHarness,
      repo: source?.repo || 'workspace',
      prompt: note || `Continued from ${source?.label || 'previous session'}.`,
    });
    return { ok: true, fromSessionId, session: created.session };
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
    requestPairingOffer,
    fetchRelayToken,
    revokeDevice,
    selectSession,
    setViewMode,
    setAutonomy,
    applyPatch,
    decideGate,
    clearTaint,
    sendPtyInput,
    sendSteer,
    startSession,
    handoffSession,
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
}

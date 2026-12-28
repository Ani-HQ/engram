import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { autonomySwitch, diffView, qrPairCard, surfaceCard, taintBanner, terminalGrid } from './design-system.js';
import {
  MAX_SURFACES,
  MAX_TRANSCRIPT_BATCH,
  MAX_TRANSCRIPT_BODY_BYTES,
  MAX_TRANSCRIPT_ENTRIES,
  MAX_TRANSCRIPT_TITLE_BYTES,
  RELAY_ENVELOPE_BYTES,
  RELAY_HEADER_BYTES,
  RELAY_PROTOCOL_VERSION,
  applyTerminalPatch,
  buildDemoSessions,
  buildFleetHosts,
  buildSshBootstrapCommand,
  canSpawnSessions,
  clearStoredSigningKey,
  computeLocalFanOut,
  createEmptyTerminalState,
  createRemoteControlClient,
  createSigningKeyManager,
  decodeRelayMsg,
  decodeSpawnResult,
  encodeRelayMsg,
  formatDigestPrefix,
  formatHostUptime,
  hostKindMeta,
  inferHomeFromCatalog,
  isValidRelayUrl,
  mergeSurfaceUpdate,
  mergeTranscriptEntries,
  normalizeCloudHost,
  normalizeHandoff,
  normalizeHostCatalog,
  normalizeP256LowS,
  normalizeSurfaceDismiss,
  normalizeSurfaceDoc,
  normalizeTranscriptBatch,
  SPAWN_FAILURE_MESSAGES,
  tierMeta,
  transitionDecisionGate,
  validateCloudRepoUrl,
  validateCustomSpawnPath,
  validateSshTarget,
} from './remote-control-client.js';
import {
  remoteControlView,
  renderAddHostDialog,
  renderCardsStream,
  renderDecisionGateCard,
  renderHandoffDialog,
  renderHandoffStatusBanner,
  renderHostBadge,
  renderHostSwitcher,
  renderNewSessionDialog,
  renderSessionStrip,
  renderSurfacesStream,
  renderTerminalPanel,
  renderTranscript,
} from './remote-control-view.js';
import { routeSuperAgentCommand } from './remote-control-client.js';

class MockTextNode {
  constructor(public data: string) {}
  get textContent() { return this.data; }
}

class MockElement {
  tag: string;
  attrs: Record<string, string> = {};
  children: (MockElement | MockTextNode)[] = [];
  listeners: Record<string, Function[]> = {};
  dataset: Record<string, string> = {};
  classList = {
    add: (...names: string[]) => {
      const current = new Set((this.attrs.class || '').split(/\s+/).filter(Boolean));
      for (const n of names) current.add(n);
      this.attrs.class = [...current].join(' ');
    },
    remove: (...names: string[]) => {
      const current = new Set((this.attrs.class || '').split(/\s+/).filter(Boolean));
      for (const n of names) current.delete(n);
      this.attrs.class = [...current].join(' ');
    },
  };
  disabled = false;
  checked = false;
  hidden = false;
  open = false;
  value = '';
  name = '';
  max = 0;
  title = '';
  type = '';
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  private _text = '';

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
  }
  setAttribute(name: string, val: string) {
    this.attrs[name] = String(val);
    if (name === 'disabled') this.disabled = true;
  }
  getAttribute(name: string) {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name: string) {
    delete this.attrs[name];
    if (name === 'disabled') this.disabled = false;
  }
  hasAttribute(name: string) {
    return Object.hasOwn(this.attrs, name);
  }
  append(...items: (MockElement | MockTextNode | string)[]) {
    for (const item of items) {
      this.children.push(typeof item === 'string' ? new MockTextNode(item) : item);
    }
  }
  replaceChildren(...items: (MockElement | MockTextNode | string)[]) {
    this.children = [];
    this._text = '';
    this.append(...items);
  }
  addEventListener(type: string, fn: Function) {
    (this.listeners[type] ||= []).push(fn);
  }
  dispatch(type: string, event: Record<string, unknown> = {}) {
    for (const fn of this.listeners[type] || []) fn({ preventDefault() {}, ...event });
  }
  querySelectorAll(selector: string): MockElement[] {
    if (!selector.startsWith('[data-draft-key]')) return [];
    return walk(this).filter(node => node.hasAttribute('data-draft-key')
      || (selector.includes('[data-focus-key]') && node.hasAttribute('data-focus-key')));
  }
  querySelector() { return null; }
  remove() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
  get textContent(): string {
    return this._text + this.children.map(c => c.textContent).join('');
  }
  set textContent(val: string) {
    this.children = [];
    this._text = String(val);
  }
}

function walk(node: MockElement | MockTextNode): MockElement[] {
  if (!(node instanceof MockElement)) return [];
  return [node, ...node.children.flatMap(walk)];
}

const origDoc = globalThis.document;
const origNode = globalThis.Node;

beforeEach(() => {
  Object.assign(globalThis, {
    Node: MockElement,
    document: {
      documentElement: { dataset: {} },
      createElement: (tag: string) => new MockElement(tag),
      createElementNS: (_ns: string, tag: string) => new MockElement(tag),
      createTextNode: (data: string) => new MockTextNode(data),
    },
  });
});

afterEach(() => {
  Object.assign(globalThis, { document: origDoc, Node: origNode });
});

describe('remote control tier truthfulness', () => {
  test('switching restores the per-session view, drafts and pending gates, and ignores stale controls', async () => {
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    await client.loadDemoSessions();
    const view = remoteControlView({ client: { ...client, init: async () => {} } });
    const root = view.element as unknown as MockElement;
    const find = (name: string, value: string) => walk(root).find(el => el.getAttribute(name) === value)!;
    const select = (id: string) => find('data-session-id', id).dispatch('click');
    const [agent, pty, observed] = client.getState().sessions;
    const oldApprove = find('data-action', 'approve');
    const draft = find('data-draft-key', `steer:${agent.id}`);
    draft.value = 'Keep the staging configuration';

    select(pty.id);
    expect(client.getState().viewMode).toBe('terminal');
    const input = find('data-draft-key', `pty:${pty.id}`);
    expect(input.value).toBe('');
    input.value = 'pwd';
    oldApprove.dispatch('click');
    find('data-view-mode', 'cards').dispatch('click');
    select(observed.id);
    expect(find('data-session-id', observed.id).textContent).toContain('Observed + Hook');
    expect(find('data-readonly-bar', 'true').textContent).toContain('Read-only');
    expect(find('data-draft-key', `steer:${observed.id}`)).toBeUndefined();
    select(pty.id);
    expect(client.getState().viewMode).toBe('cards');
    find('data-view-mode', 'terminal').dispatch('click');
    expect(find('data-draft-key', `pty:${pty.id}`).value).toBe('pwd');
    select(agent.id);
    expect(find('data-session-id', agent.id).getAttribute('aria-pressed')).toBe('true');
    expect(find('data-draft-key', `steer:${agent.id}`).value).toBe(draft.value);
    expect(find('data-gate-id', agent.gates[0].gate_id).getAttribute('data-state')).toBe('pending');
    find('class', 'ds-rc-pty-input').dispatch('submit');
    expect(find('data-draft-key', `steer:${agent.id}`).value).toBe('');
    expect(client.getState().sessions[0].items.at(-1)?.text).toBe(draft.value);
    view.dispose();
    client.dispose();
  });

  test('ObservedHook disables PTY input, quick keys, and send button with an honest read-only notice', () => {
    const obsSession = buildDemoSessions().find(s => s.tier === 'ObservedHook')!;
    expect(tierMeta(obsSession.tier).canPtyWrite).toBe(false);
    expect(tierMeta(obsSession.tier).label).toBe('Observed + Hook');

    const panel = renderTerminalPanel(obsSession, { onSendInput: () => {} }) as unknown as MockElement;
    const nodes = walk(panel);
    const quickButtons = nodes.filter(n => n.hasAttribute('data-quick-key'));
    expect(quickButtons.length).toBeGreaterThanOrEqual(6);
    for (const btn of quickButtons) {
      expect(btn.disabled).toBe(true);
    }
    const textInput = nodes.find(n => n.tag === 'input');
    expect(textInput?.disabled).toBe(true);
    expect(panel.textContent).toContain('read-only');
    expect(panel.textContent).toContain('Observed + Hook');

    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    const res = client.sendPtyInput('missing', 'ls');
    expect(res.ok).toBe(false);
  });

  test('client refuses sendPtyInput on ObservedHook sessions even when session exists', async () => {
    const client = createRemoteControlClient({
      apiFetch: async () => ({ ok: false, status: 404 }),
    });
    await client.loadDemoSessions();
    const obs = client.getState().sessions.find(s => s.tier === 'ObservedHook')!;
    const result = client.sendPtyInput(obs.id, 'echo hi\r');
    expect(result).toEqual({ ok: false, reason: 'tier_read_only' });
    const pty = client.getState().sessions.find(s => s.tier === 'LivePty')!;
    const okResult = client.sendPtyInput(pty.id, 'ls\r');
    expect(okResult.ok).toBe(true);
  });
});

describe('TerminalPatch application and sequencing', () => {
  test('applies matching base_rev cleanly, ignores stale rev, and requests snapshot on gap', () => {
    const initial = createEmptyTerminalState(40, 4);
    const snap = applyTerminalPatch(initial, {
      rev: 5,
      base_rev: null,
      cols: 40,
      rows: 4,
      cursor_row: 1,
      cursor_col: 2,
      dirty_rows: [{ row: 0, text: '$ whoami' }, { row: 1, text: '> ' }],
    });
    expect(snap.applied).toBe(true);
    expect(snap.needsSnapshot).toBe(false);
    expect(snap.state.rev).toBe(5);
    expect(snap.state.lines[0]).toBe('$ whoami');

    const delta = applyTerminalPatch(snap.state, {
      rev: 6,
      base_rev: 5,
      cols: 40,
      rows: 4,
      cursor_row: 2,
      cursor_col: 0,
      dirty_rows: [{ row: 1, text: '> ls' }],
    });
    expect(delta.applied).toBe(true);
    expect(delta.needsSnapshot).toBe(false);
    expect(delta.state.rev).toBe(6);
    expect(delta.state.lines[0]).toBe('$ whoami');
    expect(delta.state.lines[1]).toBe('> ls');

    const stale = applyTerminalPatch(delta.state, {
      rev: 6,
      base_rev: 5,
      cols: 40,
      rows: 4,
      cursor_row: 0,
      cursor_col: 0,
      dirty_rows: [{ row: 0, text: 'STALE' }],
    });
    expect(stale.applied).toBe(false);
    expect(stale.needsSnapshot).toBe(false);
    expect(stale.state.lines[0]).toBe('$ whoami');

    const gap = applyTerminalPatch(delta.state, {
      rev: 9,
      base_rev: 7,
      cols: 40,
      rows: 4,
      cursor_row: 0,
      cursor_col: 0,
      dirty_rows: [{ row: 0, text: 'JUMP' }],
    });
    expect(gap.applied).toBe(false);
    expect(gap.needsSnapshot).toBe(true);
    expect(gap.reason).toBe('base_rev_mismatch');
    expect(gap.state.rev).toBe(6);
  });
});

describe('DecisionGate rendering and taint warning', () => {
  test('renders taint banner, exact command, SHA-256 prefix, and Approve/Deny actions', () => {
    const decided: Array<[string, string]> = [];
    let clearClicks = 0;
    const gate = {
      gate_id: 'abc123',
      kind: 'Exec',
      summary: 'rm -rf ./tmp-cache',
      repo: 'edith/core',
      operation_digest: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
      taint: (1 << 2) | (1 << 1),
      state: 'pending',
      example: true,
    };
    const card = renderDecisionGateCard(gate, {
      onDecide: (id, decision) => decided.push([id, decision]),
      onClearTaint: () => { clearClicks += 1; },
    }) as unknown as MockElement;
    const nodes = walk(card);

    expect(card.textContent).toContain('rm -rf ./tmp-cache');
    expect(card.textContent).toContain('9f86d081884c');
    expect(card.textContent).toContain('Example');
    expect(card.textContent).toContain('Untrusted file content');
    expect(card.textContent).toContain('Untrusted network response');
    expect(nodes.some(n => n.attrs.class?.includes('ds-taint-banner'))).toBe(true);
    expect(formatDigestPrefix(gate.operation_digest, 12)).toBe('9f86d081884c');

    const approve = nodes.find(n => n.getAttribute('data-action') === 'approve')!;
    const deny = nodes.find(n => n.getAttribute('data-action') === 'deny')!;
    const clearBtn = nodes.find(n => n.attrs.class?.includes('ds-taint-action'))!;
    approve.dispatch('click');
    deny.dispatch('click');
    clearBtn.dispatch('click');
    expect(decided).toEqual([['abc123', 'Approve'], ['abc123', 'Deny']]);
    expect(clearClicks).toBe(1);

    const updated = transitionDecisionGate([gate], 'abc123', 'Approve', { signed: true, signatureAlg: 'EcdsaP256' });
    expect(updated[0].state).toBe('approved');
    expect(updated[0].signed).toBe(true);
  });
});

describe('autonomy switch, fan-out metric, and design system primitives', () => {
  test('autonomySwitch updates active level and plain-English boundary description', () => {
    const seen: string[] = [];
    const el = autonomySwitch({ value: 'Guarded', onChange: lvl => seen.push(lvl) }) as unknown as MockElement;
    const buttons = walk(el).filter(n => n.tag === 'button');
    expect(buttons.map(b => b.textContent)).toEqual(['Manual', 'Guarded', 'Autopilot']);
    buttons[2].dispatch('click');
    expect(seen).toEqual(['Autopilot']);
    expect(el.getAttribute('data-value')).toBe('Autopilot');
    expect(el.textContent).toContain('Always asks before pushes to main');
  });

  test('fan-out metric matches edith-proto formula and renders in session strip', () => {
    expect(computeLocalFanOut(3000, 1000)).toEqual({ fanOut: 4, attentionDemand: 0.25 });
    expect(computeLocalFanOut(10, 0)).toEqual({ fanOut: 0, attentionDemand: 0 });
    const strip = renderSessionStrip(
      buildDemoSessions(),
      'demo-claude-auth',
      { maxParallelAgents: 3.5, meanInteractionMs: 11_000 },
    ) as unknown as MockElement;
    expect(strip.textContent).toContain('3.5×');
    expect(strip.textContent).toContain('11.0 s avg reply');
    expect(strip.textContent).toContain('Max parallel agents');
  });

  test('diffView, terminalGrid, taintBanner, and qrPairCard render cleanly without inline style attrs', () => {
    const nodes = [
      diffView({ filePath: 'a.ts', patch: '@@ -1,2 +1,2 @@\n-old\n+new' }),
      terminalGrid({ cols: 20, rows: 3, lines: ['$ ok'], cursorRow: 0, cursorCol: 4, rev: 1 }),
      taintBanner({ flags: 1 << 3 }),
      qrPairCard({ pairingCode: 'ABCD-1234', hostFingerprint: 'ed25519:dead beef', expiresAtMs: Date.now() + 60_000 }),
    ] as unknown as MockElement[];

    for (const root of nodes) {
      for (const el of walk(root)) {
        expect(el.getAttribute('style')).toBeNull();
      }
    }
    expect(nodes[0].textContent).toContain('+1');
    expect(nodes[0].textContent).toContain('−1');
    expect(nodes[1].textContent).toContain('20×3');
    expect(nodes[2].textContent).toContain('Untrusted tool output');
    expect(nodes[3].textContent).toContain('ABCD-1234');
  });
});

describe('non-extractable WebCrypto fallback', () => {
  test('never throws when subtle crypto is absent and enforces extractable: false when present', async () => {
    const fallbackMgr = createSigningKeyManager({ cryptoImpl: null });
    const info = await fallbackMgr.ensureKey();
    expect(info.supported).toBe(false);
    expect(info.status).toBe('unavailable');
    const sig = await fallbackMgr.signBytes(new Uint8Array([1, 2, 3]));
    expect(sig.ok).toBe(false);

    let capturedExtractable: boolean | null = null;
    let capturedExportFormat: string | null = null;
    const fakeSubtle = {
      generateKey: async (_alg: unknown, extractable: boolean) => {
        capturedExtractable = extractable;
        return {
          privateKey: { extractable },
          publicKey: { extractable: true },
        };
      },
      exportKey: async (format: string) => {
        capturedExportFormat = format;
        return new Uint8Array([0x04, 0xab, 0xcd]).buffer;
      },
      sign: async () => {
        // Valid high-S scalar: P256_N - 1
        const buf = new Uint8Array(64);
        const nMinus1 = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632550');
        let v = nMinus1;
        for (let i = 63; i >= 32; i--) {
          buf[i] = Number(v & 0xffn);
          v >>= 8n;
        }
        return buf.buffer;
      },
    };
    const mgr = createSigningKeyManager({ cryptoImpl: { subtle: fakeSubtle }, keyScope: 'ws:ada' });
    const ready = await mgr.ensureKey();
    expect(capturedExtractable).toBe(false);
    expect(capturedExportFormat).toBe('raw');
    expect(ready.supported).toBe(true);
    expect(ready.publicKeyHex).toBe('04abcd');
    const signed = await mgr.signBytes(new Uint8Array([9, 8, 7]));
    expect(signed.ok).toBe(true);
    expect(signed.signature?.length).toBe(64);
    // High-S input must be normalized to low-S (<= half curve order).
    const halfOrderMsb = 0x7f;
    expect(signed.signature![32]).toBeLessThanOrEqual(halfOrderMsb);
    const idempotent = normalizeP256LowS(signed.signature!);
    expect(idempotent).toEqual(signed.signature);
  });

  test('Answer form renders only for Question gates and client matches daemon tier permissions', () => {
    const execGate = {
      gate_id: 'g-exec',
      kind: 'Exec',
      summary: 'rm -rf dist',
      taint: 0,
      state: 'pending',
    };
    const execCard = renderDecisionGateCard(execGate) as unknown as MockElement;
    expect(walk(execCard).some(n => n.getAttribute('data-action') === 'answer')).toBe(false);

    const qGate = { ...execGate, gate_id: 'g-q', kind: 'Question', summary: 'Which branch?' };
    const qCard = renderDecisionGateCard(qGate) as unknown as MockElement;
    expect(walk(qCard).some(n => n.getAttribute('data-action') === 'answer')).toBe(true);

    expect(tierMeta('NativeRpc')).toMatchObject({ canPtyWrite: false, canSteer: true, canDecide: true });
    expect(tierMeta('LivePty')).toMatchObject({ canPtyWrite: true, canSteer: false, canDecide: false });
    expect(tierMeta('ObservedHook')).toMatchObject({ canPtyWrite: false, canSteer: false, canDecide: false });
  });
});

// --- Minimal Node/Bun Noise_IK_25519_ChaChaPoly_SHA256 responder for real WASM tests ---
const NOISE_PROTOCOL_NAME = Buffer.from('Noise_IK_25519_ChaChaPoly_SHA256', 'ascii');
const NOISE_PROLOGUE = Buffer.from('EDITH-NOISE-IK-v1', 'ascii');
const X25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function sha256(parts: Uint8Array[]): Buffer {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest();
}

function hkdf2(salt: Uint8Array, ikm: Uint8Array): [Buffer, Buffer] {
  const prk = createHmac('sha256', salt).update(ikm).digest();
  const t1 = createHmac('sha256', prk).update(Buffer.from([1])).digest();
  const t2 = createHmac('sha256', prk).update(Buffer.concat([t1, Buffer.from([2])])).digest();
  return [t1, t2];
}

function x25519Keypair() {
  const pair = generateKeyPairSync('x25519');
  const privDer = pair.privateKey.export({ format: 'der', type: 'pkcs8' }) as Buffer;
  const pubDer = pair.publicKey.export({ format: 'der', type: 'spki' }) as Buffer;
  return {
    privRaw: privDer.subarray(privDer.length - 32),
    pubRaw: pubDer.subarray(pubDer.length - 32),
  };
}

function x25519Dh(privRaw: Uint8Array, pubRaw: Uint8Array): Buffer {
  const privKey = createPrivateKey({
    key: Buffer.concat([X25519_PKCS8_PREFIX, privRaw]),
    format: 'der',
    type: 'pkcs8',
  });
  const pubKey = createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, pubRaw]),
    format: 'der',
    type: 'spki',
  });
  return diffieHellman({ privateKey: privKey, publicKey: pubKey });
}

function nonce12(counter: bigint): Buffer {
  const buf = Buffer.alloc(12);
  buf.writeBigUInt64LE(counter, 4);
  return buf;
}

// --- Minimal RFC 8439 ChaCha20-Poly1305 (pure TS; Bun's node:crypto omits it) ---
function rotl32(v: number, n: number): number {
  return ((v << n) | (v >>> (32 - n))) >>> 0;
}

function qround(s: Uint32Array, a: number, b: number, c: number, d: number) {
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b]) >>> 0; s[d] = rotl32(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0; s[b] = rotl32(s[b] ^ s[c], 7);
}

function chacha20Block(key: Uint8Array, counter: number, nonce: Uint8Array): Uint8Array {
  const kv = new DataView(key.buffer, key.byteOffset, key.byteLength);
  const nv = new DataView(nonce.buffer, nonce.byteOffset, nonce.byteLength);
  const init = new Uint32Array([
    0x61707865, 0x3320646e, 0x79622d32, 0x6b206574,
    kv.getUint32(0, true), kv.getUint32(4, true), kv.getUint32(8, true), kv.getUint32(12, true),
    kv.getUint32(16, true), kv.getUint32(20, true), kv.getUint32(24, true), kv.getUint32(28, true),
    counter >>> 0, nv.getUint32(0, true), nv.getUint32(4, true), nv.getUint32(8, true),
  ]);
  const s = init.slice();
  for (let i = 0; i < 10; i++) {
    qround(s, 0, 4, 8, 12); qround(s, 1, 5, 9, 13); qround(s, 2, 6, 10, 14); qround(s, 3, 7, 11, 15);
    qround(s, 0, 5, 10, 15); qround(s, 1, 6, 11, 12); qround(s, 2, 7, 8, 13); qround(s, 3, 4, 9, 14);
  }
  const out = new Uint8Array(64);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 16; i++) ov.setUint32(i * 4, (s[i] + init[i]) >>> 0, true);
  return out;
}

function chacha20Xor(key: Uint8Array, counter: number, nonce: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.length);
  for (let offset = 0, blk = 0; offset < data.length; offset += 64, blk++) {
    const ks = chacha20Block(key, counter + blk, nonce);
    const end = Math.min(64, data.length - offset);
    for (let i = 0; i < end; i++) out[offset + i] = data[offset + i] ^ ks[i];
  }
  return out;
}

function readLeBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function poly1305Tag(oneTimeKey: Uint8Array, msg: Uint8Array): Uint8Array {
  const rBytes = oneTimeKey.slice(0, 16);
  rBytes[3] &= 15; rBytes[7] &= 15; rBytes[11] &= 15; rBytes[15] &= 15;
  rBytes[4] &= 252; rBytes[8] &= 252; rBytes[12] &= 252;
  const r = readLeBigInt(rBytes);
  const s = readLeBigInt(oneTimeKey.subarray(16, 32));
  const p = (1n << 130n) - 5n;
  let acc = 0n;
  for (let offset = 0; offset < msg.length; offset += 16) {
    const chunk = msg.subarray(offset, Math.min(offset + 16, msg.length));
    const n = readLeBigInt(chunk) | (1n << BigInt(chunk.length * 8));
    acc = ((acc + n) * r) % p;
  }
  acc = (acc + s) & ((1n << 128n) - 1n);
  const tag = new Uint8Array(16);
  for (let i = 0; i < 16; i++) {
    tag[i] = Number((acc >> BigInt(i * 8)) & 0xffn);
  }
  return tag;
}

function poly1305MacData(ad: Uint8Array, ct: Uint8Array): Uint8Array {
  const pad16 = (len: number) => (len % 16 === 0 ? 0 : 16 - (len % 16));
  const total = ad.length + pad16(ad.length) + ct.length + pad16(ct.length) + 16;
  const mac = new Uint8Array(total);
  mac.set(ad, 0);
  const ctOff = ad.length + pad16(ad.length);
  mac.set(ct, ctOff);
  const dv = new DataView(mac.buffer);
  dv.setBigUint64(total - 16, BigInt(ad.length), true);
  dv.setBigUint64(total - 8, BigInt(ct.length), true);
  return mac;
}

function aeadEncrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, plaintext: Uint8Array): Buffer {
  const nonce = nonce12(counter);
  const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
  const ct = chacha20Xor(key, 1, nonce, plaintext);
  const tag = poly1305Tag(otk, poly1305MacData(ad, ct));
  return Buffer.concat([ct, tag]);
}

function aeadDecrypt(key: Uint8Array, counter: bigint, ad: Uint8Array, ciphertext: Uint8Array): Buffer {
  const nonce = nonce12(counter);
  const ct = ciphertext.subarray(0, ciphertext.length - 16);
  const tag = ciphertext.subarray(ciphertext.length - 16);
  const otk = chacha20Block(key, 0, nonce).subarray(0, 32);
  const expected = poly1305Tag(otk, poly1305MacData(ad, ct));
  let diff = 0;
  for (let i = 0; i < 16; i++) diff |= tag[i] ^ expected[i];
  if (diff !== 0) throw new Error('AEAD authentication failed');
  return Buffer.from(chacha20Xor(key, 1, nonce, ct));
}

function createNoiseResponder(hostStatic: { privRaw: Buffer; pubRaw: Buffer }) {
  let hash = NOISE_PROTOCOL_NAME;
  let ck = NOISE_PROTOCOL_NAME;
  let k = Buffer.alloc(32);
  let sendKey: Buffer | null = null;
  let recvKey: Buffer | null = null;
  let nextSend = 0n;

  const mixHash = (b: Uint8Array) => { hash = sha256([hash, b]); };
  const mixDh = (priv: Uint8Array, pub: Uint8Array) => {
    const [nextCk, nextK] = hkdf2(ck, x25519Dh(priv, pub));
    ck = nextCk;
    k = nextK;
  };
  const encryptAndHash = (pt: Uint8Array) => {
    const out = aeadEncrypt(k, 0n, hash, pt);
    mixHash(out);
    return out;
  };
  const decryptAndHash = (ct: Uint8Array) => {
    const pt = aeadDecrypt(k, 0n, hash, ct);
    mixHash(ct);
    return pt;
  };

  mixHash(NOISE_PROLOGUE);
  mixHash(hostStatic.pubRaw);

  return {
    respond(msg1: Uint8Array) {
      expect(msg1.byteLength).toBe(96);
      const remoteE = msg1.subarray(0, 32);
      mixHash(remoteE);
      mixDh(hostStatic.privRaw, remoteE);
      const remoteS = decryptAndHash(msg1.subarray(32, 80));
      mixDh(hostStatic.privRaw, remoteS);
      decryptAndHash(msg1.subarray(80));

      const eph = x25519Keypair();
      mixHash(eph.pubRaw);
      mixDh(eph.privRaw, remoteE);
      mixDh(eph.privRaw, remoteS);
      const tag = encryptAndHash(new Uint8Array(0));
      const msg2 = new Uint8Array(Buffer.concat([eph.pubRaw, tag]));

      const [i2r, r2i] = hkdf2(ck, new Uint8Array(0));
      recvKey = i2r;
      sendKey = r2i;
      return { msg2, peerStatic: new Uint8Array(remoteS) };
    },
    encrypt(pt: Uint8Array): Uint8Array {
      const prefix = Buffer.alloc(8);
      prefix.writeBigUInt64LE(nextSend, 0);
      const body = aeadEncrypt(sendKey!, nextSend, new Uint8Array(0), pt);
      nextSend += 1n;
      return new Uint8Array(Buffer.concat([prefix, body]));
    },
    decrypt(frame: Uint8Array): Uint8Array {
      const counter = Buffer.from(frame.buffer, frame.byteOffset, 8).readBigUInt64LE(0);
      return new Uint8Array(aeadDecrypt(recvKey!, counter, new Uint8Array(0), frame.subarray(8)));
    },
  };
}

class FakeWebSocket {
  binaryType = 'arraybuffer';
  listeners: Record<string, Function[]> = {};
  sent: Uint8Array[] = [];
  closed = false;
  constructor(public url: string) {}
  addEventListener(type: string, fn: Function) {
    (this.listeners[type] ||= []).push(fn);
  }
  send(data: Uint8Array) {
    this.sent.push(new Uint8Array(data));
  }
  close() {
    this.closed = true;
    this.emit('close', {});
  }
  emit(type: string, event: Record<string, unknown>) {
    for (const fn of this.listeners[type] || []) fn(event);
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

describe('edith-proto relay_wire binary codec', () => {
  test('round-trips all 6 frame types byte-for-byte with BigInt u64 LE and rejects malformed frames', () => {
    expect(RELAY_PROTOCOL_VERSION).toBe(1);
    expect(RELAY_ENVELOPE_BYTES).toBe(8);
    expect(RELAY_HEADER_BYTES).toBe(49);

    const routingId = new Uint8Array(32).fill(0xab);
    const messages = [
      { type: 'Auth', token: 'pair-token-xyz' },
      {
        type: 'Packet',
        header: {
          routing_id: routingId,
          session_epoch: 0x0102030405060708n,
          seq: 0x1234n,
          flags: 0xfe,
        },
        ciphertext: new Uint8Array(96).fill(0x55),
      },
      {
        type: 'Resume',
        routing_id: new Uint8Array(32).fill(1),
        session_epoch: 9n,
        after_seq: 0xffffffffffffffffn,
      },
      { type: 'Ping' },
      { type: 'Pong' },
      { type: 'Error', code: 404 },
    ] as const;

    messages.forEach((msg, idx) => {
      const encoded = encodeRelayMsg(msg);
      const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength);
      expect(view.getUint16(0, true)).toBe(1);
      expect(view.getUint16(2, true)).toBe(idx + 1);
      expect(view.getUint32(4, true)).toBe(encoded.byteLength - 8);

      // Verify decoding from a sub-slice with non-zero byteOffset
      const padded = new Uint8Array(encoded.byteLength + 7);
      padded.set(encoded, 3);
      const sub = padded.subarray(3, 3 + encoded.byteLength);
      expect(decodeRelayMsg(sub)).toEqual(msg);

      // Verify Packet header exact byte layout (matches relay_wire.rs header_has_a_fixed_layout)
      if (msg.type === 'Packet') {
        expect(Array.from(encoded.subarray(8 + 32, 8 + 49))).toEqual([
          8, 7, 6, 5, 4, 3, 2, 1, 0x34, 0x12, 0, 0, 0, 0, 0, 0, 0xfe,
        ]);
      }

      // Truncated and trailing bytes must throw
      expect(() => decodeRelayMsg(encoded.subarray(0, encoded.byteLength - 1))).toThrow();
      const extra = new Uint8Array(encoded.byteLength + 1);
      extra.set(encoded);
      expect(() => decodeRelayMsg(extra)).toThrow();
    });

    // Wrong version
    expect(() => decodeRelayMsg(new Uint8Array([2, 0, 4, 0, 0, 0, 0, 0]))).toThrow();
    // Unknown tag
    expect(() => decodeRelayMsg(new Uint8Array([1, 0, 0xff, 0, 0, 0, 0, 0]))).toThrow();
    // Invalid UTF-8 in Auth token
    expect(() => decodeRelayMsg(new Uint8Array([1, 0, 1, 0, 5, 0, 0, 0, 1, 0, 0, 0, 0xff]))).toThrow();
    // Empty Auth token
    expect(() => encodeRelayMsg({ type: 'Auth', token: '' })).toThrow();
    // Empty Packet ciphertext
    expect(() => encodeRelayMsg({
      type: 'Packet',
      header: { routing_id: routingId, session_epoch: 0n, seq: 1n, flags: 0 },
      ciphertext: new Uint8Array(0),
    })).toThrow();

    // Relay URL policy checks
    expect(isValidRelayUrl('wss://relay.engram.example/ws')).toBe(true);
    expect(isValidRelayUrl('ws://127.0.0.1:8787/ws')).toBe(true);
    expect(isValidRelayUrl('ws://localhost:8787/ws')).toBe(true);
    expect(isValidRelayUrl('ws://relay.engram.example/ws')).toBe(false);
    expect(isValidRelayUrl('wss://user:pass@relay.example/ws')).toBe(false);
    expect(isValidRelayUrl('wss://relay.example/ws?token=leak')).toBe(false);

    // Auth token preserves leading UTF-8 BOM
    const bomToken = '\ufefftok';
    const bomDecoded = decodeRelayMsg(encodeRelayMsg({ type: 'Auth', token: bomToken }));
    expect(bomDecoded).toEqual({ type: 'Auth', token: bomToken });
  });
});

describe('real vendored WASM Noise IK transport and signed DecisionGate flow', () => {
  test('multiplexes interleaved PTY and Mac events over one Noise connection while switching sessions', async () => {
    const wasm = await import('./vendor/edith-proto-wasm/edith_proto.js');
    wasm.initSync({ module: readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url)) });
    const host = x25519Keypair();
    const responder = createNoiseResponder(host);
    const routingId = '44'.repeat(32);
    const client = createRemoteControlClient({
      keyScope: 'test-live-mux',
      wasmLoader: async () => wasm,
      apiFetch: async (url: string) => ({
        ok: url === '/api/remote/relay-token',
        json: async () => ({ token: 'test-token' }),
      }),
    });
    await client.loadDemoSessions();
    const socket = new FakeWebSocket('ws://localhost:9191/ws');
    let created!: () => void;
    const ready = new Promise<void>(resolve => { created = resolve; });
    const connecting = client.connectLive({
      deviceId: '33'.repeat(16),
      relayUrl: socket.url,
      routingId,
      hostX25519PubHex: bytesToHex(host.pubRaw),
      hostEd25519PubHex: '22'.repeat(32),
      webSocketFactory: () => { created(); return socket as unknown as WebSocket; },
    });
    await ready;
    socket.emit('open', {});
    const incoming = (index: number) => {
      const frame = decodeRelayMsg(socket.sent[index]);
      if (frame.type !== 'Packet') throw new Error('expected relay packet');
      return frame.ciphertext;
    };
    let seq = 0n;
    const deliver = (ciphertext: Uint8Array) => {
      const packet = encodeRelayMsg({
        type: 'Packet',
        header: { routing_id: hexToBytes(routingId), session_epoch: 42n, seq: ++seq, flags: 0 },
        ciphertext,
      });
      socket.emit('message', { data: packet });
    };
    const send = (sessionId: string, event: object) => {
      const hex = wasm.encode_envelope_hex(JSON.stringify({
        session_id: sessionId, session_epoch: '42', seq: String(seq), timestamp_ms: String(Date.now()),
        body: { Event: event },
      }), 'RichMobile');
      deliver(responder.encrypt(hexToBytes(hex)));
    };
    let nextCommand = 2;
    const read = () => {
      const env = JSON.parse(wasm.decode_envelope_json(
        bytesToHex(responder.decrypt(incoming(nextCommand++))), 'RichMobile',
      ));
      expect(BigInt(env.seq)).toBe(BigInt(nextCommand - 2));
      return env;
    };
    // Frames from a prior transport can still be in flight on reconnect.
    deliver(new Uint8Array(120));
    deliver(responder.respond(incoming(1)).msg2);
    expect(read().body).toBe('Ping');
    deliver(new Uint8Array(96));

    const mac = 'mac-1', pty = 'pty-1', other = 'pty-2';
    const badge = (id: string, tier: string, status = 'Running') => send(id, { Status: { tier, status } });
    const text = (id: string, value: string) => send(id, { Output: { Text: value } });
    const patch = (id: string, value: string, rev = 1, base: number | null = null) => send(id, {
      Output: { TerminalPatch: {
        rev: String(rev), base_rev: base === null ? null : String(base), cols: 60, rows: 4,
        cursor_row: 0, cursor_col: 0, dirty_rows: [{ row: 0, text: value }],
      } },
    });
    badge(mac, 'NativeRpc');
    expect((await connecting).ok).toBe(true);
    text(mac, '\x1eedith-session:' + JSON.stringify({
      label: '  Restore\n dashboard  ', agent: 'codex', repo: 'team/site', tier: 'LivePty', id: 'ignored',
    }));
    text(mac, 'Ready to test.');
    badge(pty, 'LivePty');
    text(pty, '\x1eedith-session:{"label":"Shell","agent":"sh","repo":"team/site"}');
    patch(pty, '$ first');
    badge(other, 'LivePty');
    text(other, '\x1eedith-session:{"label":"Shell","agent":"sh","repo":"team/site","readOnly":true}');
    patch(other, '$ second');
    const gateId = 'aa'.repeat(16);
    send(mac, { DecisionGate: {
      boot_epoch: '7', gate_id: gateId, operation_digest: Array(32).fill(11),
      expires_at_ms: String(Date.now() + 60_000), kind: 'Permission', repo: 'team/site',
      summary: 'bun test', taint: '',
    } });
    const session = (id: string) => client.getState().sessions.find(s => s.id === id)!;
    expect(client.getState().sessions.map(s => s.id)).toEqual([mac, pty, other]);
    expect(client.getState().activeSessionId).toBe(mac);
    expect(session(mac)).toMatchObject({ label: 'Restore dashboard', agent: 'codex', tier: 'NativeRpc', repo: 'team/site' });
    expect(session(mac).items.map(item => item.text)).toEqual(['Ready to test.']);
    expect(session(pty)).toMatchObject({ label: 'Shell', agent: 'sh', tier: 'LivePty' });

    const view = remoteControlView({ client: { ...client, init: async () => {} } });
    const root = view.element as unknown as MockElement;
    const select = (id: string) => walk(root).find(n => n.getAttribute('data-session-id') === id)!.dispatch('click');
    const submit = (value: string) => {
      const form = walk(root).find(n => n.attrs.class === 'ds-rc-pty-input')!;
      walk(form).find(n => n.tag === 'input')!.value = value;
      form.dispatch('submit');
      return read();
    };
    select(pty);
    patch(other, 'Update in background', 2, 1);
    expect(root.textContent).toContain('$ first');
    expect(root.textContent).not.toContain('Update in background');
    expect(root.textContent).toContain('1 gate');
    expect(client.sendSteer(mac, 'wrong target')).toMatchObject({ ok: false, reason: 'inactive_session' });
    expect(await client.decideGate(mac, gateId, 'Approve')).toMatchObject({ ok: false, reason: 'inactive_session' });
    expect(submit('pwd')).toMatchObject({
      session_id: pty, body: { Control: { PtyInput: { data: [112, 119, 100, 13] } } },
    });
    select(other);
    expect(root.textContent).toContain('Update in background');
    expect(walk(root).find(n => n.getAttribute('data-draft-key') === 'pty:' + other)!.disabled).toBe(true);
    expect(client.sendPtyInput(other, 'pwd')).toMatchObject({ ok: false, reason: 'tier_read_only' });
    expect(walk(root).find(n => n.getAttribute('data-session-id') === other)!.textContent).toContain(other);
    patch(pty, 'Unusable delta', 4, 3);
    expect(read()).toMatchObject({ session_id: pty, body: { Control: { RequestSnapshot: {} } } });
    expect(client.getState().pendingSnapshotSessions).toEqual([pty]);
    patch(pty, '/work', 5);
    select(mac);
    expect(root.textContent).toContain('bun test');
    expect(submit('Review first')).toMatchObject({ session_id: mac, body: { Control: { Steer: { text: 'Review first' } } } });
    const decision = client.decideGate(mac, gateId, 'Approve');
    select(pty);
    expect(root.textContent).toContain('/work');
    expect((await decision).signed).toBe(true);
    expect(read()).toMatchObject({ session_id: mac, body: { Control: { Decide: { decision: {
      gate_id: gateId, operation_digest: Array(32).fill(11), signature: { alg: 'EcdsaP256' },
    } } } } });
    send(mac, { GateResolved: { gate_id: gateId, decision: 'Approve' } });
    expect(session(mac).gates[0].state).toBe('approved');
    expect(client.getState().activeSessionId).toBe(pty);
    expect(client.getState().pendingSnapshotSessions).toEqual([]);
    badge(pty, 'LivePty', 'Exited');
    expect(client.sendPtyInput(pty, 'pwd')).toMatchObject({ ok: false });
    badge(pty, 'LivePty');
    patch(pty, 'New shell');
    expect(session(pty).terminal.lines[0]).toBe('New shell');
    expect(session(other).terminal.lines[0]).toBe('Update in background');

    const expired = 'bb'.repeat(16);
    send(mac, { DecisionGate: {
      boot_epoch: '7', gate_id: expired, operation_digest: Array(32).fill(12),
      expires_at_ms: String(Date.now() - 1000), kind: 'Permission', repo: 'team/site',
      summary: 'Expired request', taint: '',
    } });
    select(mac);
    expect((await client.decideGate(mac, expired, 'Approve')).ok).toBe(false);
    await new Promise(resolve => setTimeout(resolve, 5));
    expect(session(mac).gates[1].state).toBe('expired');
    expect(session(mac).gates[0].state).toBe('approved');
    expect(socket.sent).toHaveLength(nextCommand);
    view.dispose();
    client.dispose();
  });

  test('completes pairing, Noise IK handshake, gate receipt with rawFrameHex, submits without optimistic approval, resolves on host GateResolved, and cleans up', async () => {
    const wasmMod = await import('./vendor/edith-proto-wasm/edith_proto.js');
    const wasmBytes = readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url));
    wasmMod.initSync({ module: wasmBytes });

    const hostStatic = x25519Keypair();
    const hostEdPub = new Uint8Array(32).fill(0x22);
    const deviceId = '11223344556677889900aabbccddeeff';
    const relayUrl = 'ws://127.0.0.1:9191/ws';
    const hostXHex = bytesToHex(hostStatic.pubRaw);
    const hostEdHex = bytesToHex(hostEdPub);

    let capturedCompleteBody: Record<string, unknown> | null = null;
    const client = createRemoteControlClient({
      keyScope: 'test-live-s11',
      wasmLoader: async () => wasmMod,
      apiFetch: async (url: string, init?: RequestInit) => {
        if (url === '/api/remote/pairing/complete') {
          capturedCompleteBody = JSON.parse(String(init?.body || '{}'));
          return {
            ok: true,
            status: 201,
            json: async () => ({
              device: { id: deviceId, hostId: 'host-mac', label: 'Test browser', kind: 'browser' },
              hostEd25519PubHex: hostEdHex,
              hostX25519PubHex: hostXHex,
              relayUrl,
              lanUrl: null,
            }),
          };
        }
        if (url === '/api/remote/devices') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              devices: [{ id: deviceId, hostId: 'host-mac', label: 'Test browser', revokedAt: null }],
            }),
          };
        }
        if (url === '/api/remote/relay-token') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ token: 'relay-jwt-test', expiresAt: new Date(Date.now() + 600_000).toISOString() }),
          };
        }
        if (url === '/api/remote/devices/' + deviceId && init?.method === 'DELETE') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, relayRevoked: true, revocationScope: 'account_mirror', hostRevocationPending: false }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    // 1. Complete pairing
    const pairRes = await client.completePairing({ pairingCode: 'PAIR-1234', label: 'Test browser' });
    expect(pairRes.ok).toBe(true);
    expect(capturedCompleteBody?.sigAlg).toBe('EcdsaP256');
    expect(String(capturedCompleteBody?.verifyKeyHex || '')).toMatch(/^04[0-9a-f]{128}$/);
    expect(String(capturedCompleteBody?.x25519PubHex || '')).toMatch(/^[0-9a-f]{64}$/);
    expect(String(capturedCompleteBody?.routingId || '')).toMatch(/^[0-9a-f]{64}$/);
    expect(pairRes.binding.relayUrl).toBe(relayUrl);

    // 2. Connect live over fake WebSocket using real Noise IK responder
    const responder = createNoiseResponder(hostStatic);
    let socket!: FakeWebSocket;
    const connectPromise = client.connectLive({
      ...pairRes.binding,
      sessionId: 'live-sess-1',
      webSocketFactory: (url: string) => {
        socket = new FakeWebSocket(url);
        return socket as unknown as WebSocket;
      },
    });

    // Wait a tick for async token fetch + WS creation
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(socket).toBeDefined();
    socket.emit('open', {});

    // Verify Auth frame + msg1 Packet
    expect(socket.sent.length).toBe(2);
    const authFrame = decodeRelayMsg(socket.sent[0]);
    expect(authFrame).toEqual({ type: 'Auth', token: 'relay-jwt-test' });
    const msg1Frame = decodeRelayMsg(socket.sent[1]);
    expect(msg1Frame.type).toBe('Packet');
    if (msg1Frame.type !== 'Packet') throw new Error('expected Packet');
    expect(msg1Frame.header.seq).toBe(1n);

    const { msg2, peerStatic } = responder.respond(msg1Frame.ciphertext);
    expect(bytesToHex(peerStatic)).toBe(capturedCompleteBody?.x25519PubHex);

    // Deliver msg2 from relay to browser with non-zero session_epoch
    const msg2Packet = encodeRelayMsg({
      type: 'Packet',
      header: { routing_id: hexToBytes(pairRes.binding.routingId), session_epoch: 42n, seq: 1n, flags: 0 },
      ciphertext: msg2,
    });
    socket.emit('message', { data: msg2Packet.buffer.slice(msg2Packet.byteOffset, msg2Packet.byteOffset + msg2Packet.byteLength) });

    // Must remain 'connecting' until first authenticated host reply arrives
    expect(client.getState().connectionState).toBe('connecting');

    // Browser sends encrypted Ping with adopted epoch and explicit sessionId as first transport frame
    expect(socket.sent.length).toBe(3);
    const firstTransport = decodeRelayMsg(socket.sent[2]);
    expect(firstTransport.type).toBe('Packet');
    if (firstTransport.type !== 'Packet') throw new Error('expected Packet');
    expect(firstTransport.header.session_epoch).toBe(42n);
    const pingPlain = responder.decrypt(firstTransport.ciphertext);
    const pingEnv = JSON.parse(wasmMod.decode_envelope_json(bytesToHex(pingPlain), 'RichMobile'));
    expect(pingEnv.body).toBe('Ping');
    expect(pingEnv.session_epoch).toBe(42);
    expect(pingEnv.session_id).toBe('live-sess-1');

    let hostSeq = 1n;
    const sendHostEnvelope = (hex: string, epoch: bigint = 42n) => {
      hostSeq += 1n;
      const ct = responder.encrypt(hexToBytes(hex));
      const pkt = encodeRelayMsg({
        type: 'Packet',
        header: { routing_id: hexToBytes(pairRes.binding.routingId), session_epoch: epoch, seq: hostSeq, flags: 0 },
        ciphertext: ct,
      });
      socket.emit('message', { data: pkt.buffer.slice(pkt.byteOffset, pkt.byteOffset + pkt.byteLength) });
    };

    // Host sends authenticated Pong -> only now flips to 'connected' and resolves connectLive
    const pongHex = wasmMod.encode_envelope_hex(JSON.stringify({
      session_id: 'live-sess-1',
      session_epoch: '42',
      seq: '0',
      timestamp_ms: String(Date.now()),
      body: 'Pong',
    }), 'RichMobile');
    sendHostEnvelope(pongHex);

    const connRes = await connectPromise;
    expect(connRes).toEqual({ ok: true, deviceId });
    expect(client.getState().connectionState).toBe('connected');
    expect(client.getState().demoMode).toBe(false);

    // 3. Host sends encrypted DecisionGate frame
    const gateId = 'aabbccddeeff00112233445566778899';
    const gateEnv = {
      session_id: 'live-sess-1',
      session_epoch: '42',
      seq: '1',
      timestamp_ms: String(Date.now()),
      body: {
        Event: {
          DecisionGate: {
            boot_epoch: '7',
            gate_id: gateId,
            operation_digest: Array.from(new Uint8Array(32).fill(0x9a)),
            expires_at_ms: String(Date.now() + 120_000),
            repo: 'edith/core',
            kind: 'Exec',
            summary: 'bun test',
            taint: 'UNTRUSTED_FILE',
          },
        },
      },
    };
    const gateHex = wasmMod.encode_envelope_hex(JSON.stringify(gateEnv), 'RichMobile');
    sendHostEnvelope(gateHex);

    const sessionAfterGate = client.getState().sessions.find((s: any) => s.id === 'live-sess-1');
    expect(sessionAfterGate).toBeDefined();
    expect(sessionAfterGate.gates[0].rawFrameHex).toBe(gateHex);
    expect(sessionAfterGate.gates[0].state).toBe('pending');

    // 4. Controller signs & submits decision — reserves 'submitting' synchronously and rejects double-submit!
    const decidePromise = client.decideGate('live-sess-1', gateId, 'Approve');
    expect(client.getState().sessions.find((s: any) => s.id === 'live-sess-1').gates[0].state).toBe('submitting');
    const duplicateClickRes = await client.decideGate('live-sess-1', gateId, 'Deny');
    expect(duplicateClickRes).toMatchObject({ ok: false, signed: false, reason: 'gate_not_pending' });

    const decideRes = await decidePromise;
    expect(decideRes).toMatchObject({ ok: true, signed: true, pendingHostConfirmation: true, exampleOnly: false });
    const gateSubmitting = client.getState().sessions.find((s: any) => s.id === 'live-sess-1').gates[0];
    expect(gateSubmitting.state).toBe('submitting');
    expect(gateSubmitting.signed).toBe(true);

    // Duplicate DecisionGate while submitting must be ignored
    sendHostEnvelope(gateHex);
    expect(client.getState().sessions.find((s: any) => s.id === 'live-sess-1').gates[0].state).toBe('submitting');

    // Host decrypts ControlCmd::Decide and checks signature metadata
    const decidePacket = decodeRelayMsg(socket.sent[socket.sent.length - 1]);
    expect(decidePacket.type).toBe('Packet');
    if (decidePacket.type !== 'Packet') throw new Error('expected Packet');
    const decideEnv = JSON.parse(wasmMod.decode_envelope_json(bytesToHex(responder.decrypt(decidePacket.ciphertext)), 'RichMobile'));
    expect(decideEnv.body.Control.Decide.decision.gate_id).toBe(gateId);
    expect(decideEnv.body.Control.Decide.decision.signature.alg).toBe('EcdsaP256');
    expect(decideEnv.body.Control.Decide.decision.signature.bytes.length).toBe(64);

    // 5. Host confirms with GateResolved -> only now transitions to 'approved'
    const resolvedHex = wasmMod.encode_envelope_hex(JSON.stringify({
      session_id: 'live-sess-1',
      session_epoch: '42',
      seq: '2',
      timestamp_ms: String(Date.now()),
      body: { Event: { GateResolved: { gate_id: gateId, decision: 'Approve' } } },
    }), 'RichMobile');
    sendHostEnvelope(resolvedHex);
    expect(client.getState().sessions.find((s: any) => s.id === 'live-sess-1').gates[0].state).toBe('approved');

    // Duplicate DecisionGate after resolution must remain 'approved'
    sendHostEnvelope(gateHex);
    expect(client.getState().sessions.find((s: any) => s.id === 'live-sess-1').gates[0].state).toBe('approved');

    // 5b. Live PtyInput sends encrypted ControlCmd::PtyInput without mutating terminal.rev, and rejects >4096 UTF-8 bytes
    const ptyStatusHex = wasmMod.encode_envelope_hex(JSON.stringify({
      session_id: 'live-pty-1',
      session_epoch: '42',
      seq: '1',
      timestamp_ms: String(Date.now()),
      body: { Event: { Status: { tier: 'LivePty', status: 'Running' } } },
    }), 'RichMobile');
    sendHostEnvelope(ptyStatusHex);
    const ptyPatchHex = wasmMod.encode_envelope_hex(JSON.stringify({
      session_id: 'live-pty-1',
      session_epoch: '42',
      seq: '2',
      timestamp_ms: String(Date.now()),
      body: {
        Event: {
          Output: {
            TerminalPatch: {
              rev: '5',
              base_rev: null,
              cols: 40,
              rows: 6,
              cursor_row: 0,
              cursor_col: 0,
              dirty_rows: [{ row: 0, text: '$ ' }],
            },
          },
        },
      },
    }), 'RichMobile');
    sendHostEnvelope(ptyPatchHex);
    const beforePty = client.getState().sessions.find((s: any) => s.id === 'live-pty-1');
    expect(beforePty.terminal.rev).toBe(5);
    expect(client.sendPtyInput('live-pty-1', 'é'.repeat(2049))).toEqual({ ok: false, reason: 'input_too_large' });
    const ptyRes = client.sendPtyInput('live-pty-1', 'ls\r');
    expect(ptyRes).toEqual({ ok: true, exampleOnly: false });
    const afterPty = client.getState().sessions.find((s: any) => s.id === 'live-pty-1');
    expect(afterPty.terminal.rev).toBe(5);
    const ptyPacket = decodeRelayMsg(socket.sent[socket.sent.length - 1]);
    expect(ptyPacket.type).toBe('Packet');
    if (ptyPacket.type !== 'Packet') throw new Error('expected Packet');
    const ptyEnv = JSON.parse(wasmMod.decode_envelope_json(bytesToHex(responder.decrypt(ptyPacket.ciphertext)), 'RichMobile'));
    expect(new TextDecoder().decode(new Uint8Array(ptyEnv.body.Control.PtyInput.data))).toBe('ls\r');

    // 6. disconnectLive closes socket cleanly and updates state; sendSteer refuses disconnected live session
    client.disconnectLive();
    expect(socket.closed).toBe(true);
    expect(client.getState().connectionState).toBe('disconnected');
    expect(client.sendSteer('live-sess-1', 'keep going')).toEqual({ ok: false, reason: 'no_live_transport' });

    // 6b. disconnectLive settles a pending connectLive promise cleanly instead of hanging
    let pendingSocket!: FakeWebSocket;
    const pendingConnect = client.connectLive({
      ...pairRes.binding,
      webSocketFactory: (url: string) => {
        pendingSocket = new FakeWebSocket(url);
        return pendingSocket as unknown as WebSocket;
      },
    });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(pendingSocket).toBeDefined();
    client.disconnectLive();
    expect(await pendingConnect).toEqual({ ok: false, error: 'Disconnected.' });
    expect(pendingSocket.closed).toBe(true);

    // 7. revokeDevice passes through relayRevoked: true
    const revRes = await client.revokeDevice(deviceId);
    expect(revRes.relayRevoked).toBe(true);

    client.dispose();
  });

  test('clearStoredSigningKey removes matching localStorage bindings even without indexedDB', async () => {
    const origStorage = (globalThis as any).localStorage;
    const map = new Map<string, string>([
      ['edith-remote-bindings-v1:ws1', '{"a":{"routingId":"11"}}'],
      ['edith-remote-bindings-v1:ws2', '{"b":{"routingId":"22"}}'],
      ['unrelated-key', 'keep'],
    ]);
    (globalThis as any).localStorage = {
      get length() { return map.size; },
      key: (i: number) => [...map.keys()][i] ?? null,
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, v); },
      removeItem: (k: string) => { map.delete(k); },
    };
    try {
      const okScoped = await clearStoredSigningKey('ws1');
      expect(okScoped).toBe(true);
      expect(map.has('edith-remote-bindings-v1:ws1')).toBe(false);
      expect(map.has('edith-remote-bindings-v1:ws2')).toBe(true);
      expect(map.has('unrelated-key')).toBe(true);

      const okAll = await clearStoredSigningKey('');
      expect(okAll).toBe(true);
      expect(map.has('edith-remote-bindings-v1:ws2')).toBe(false);
      expect(map.has('unrelated-key')).toBe(true);
    } finally {
      (globalThis as any).localStorage = origStorage;
    }
  });

  test('pairing dialog renders Pair this browser form and Connect/Disconnect buttons with zero inline styles', async () => {
    const bodyChildren: MockElement[] = [];
    const origBody = (globalThis.document as any).body;
    (globalThis.document as any).body = {
      append: (el: MockElement) => { bodyChildren.push(el); },
    };
    try {
      const boundId = '33'.repeat(16);
      const mockClient = {
        getState: () => ({
          sessions: buildDemoSessions(),
          activeSessionId: 'demo-claude-auth',
          viewMode: 'cards',
          autonomy: 'Guarded',
          metrics: { maxParallelAgents: 3.5, meanNeglectMs: 28_000, meanInteractionMs: 11_000, attentionDemand: 0.28 },
          devices: [{ id: boundId, label: 'Work browser', revokedAt: null }],
          bindings: {
            [boundId]: {
              deviceId: boundId,
              hostId: 'studio-mac',
              hostEd25519PubHex: '22'.repeat(32),
              hostX25519PubHex: '44'.repeat(32),
              relayUrl: 'wss://relay.example.test/ws',
              lanUrl: null,
              routingId: '55'.repeat(32),
              label: 'Work browser',
            },
          },
          liveDeviceId: null,
          pairingOffer: { pairingCode: 'PAIR-9999', hostEd25519PubHex: '22'.repeat(32), expiresAtMs: Date.now() + 60_000 },
          connectionState: 'demo',
          demoMode: true,
          error: '',
          signingStatus: 'ready',
          pendingSnapshotSessions: [],
        }),
        getBinding: (id: string) => mockClient.getState().bindings[id as keyof ReturnType<typeof mockClient.getState>['bindings']] || null,
        subscribe: () => () => {},
        init: async () => {},
        loadDevices: async () => {},
        requestPairingOffer: async () => ({ ok: true }),
        completePairing: async () => ({ ok: true }),
        connectLive: async () => ({ ok: true }),
        disconnectLive: () => {},
        revokeDevice: async () => ({ ok: true, relayRevoked: true }),
        dispose: () => {},
      };

      const view = remoteControlView({ client: mockClient });
      const rootEl = view.element as unknown as MockElement;
      const pairBtn = walk(rootEl).find(n => n.getAttribute('data-action') === 'pair-device')!;
      expect(pairBtn).toBeDefined();
      pairBtn.dispatch('click');

      const dialog = bodyChildren.find(el => el.tag === 'dialog')!;
      expect(dialog).toBeDefined();
      const allNodes = walk(dialog);
      for (const el of allNodes) {
        expect(el.getAttribute('style')).toBeNull();
      }
      expect(allNodes.some(n => n.getAttribute('data-form') === 'complete-pairing')).toBe(true);
      expect(allNodes.some(n => n.getAttribute('data-action') === 'connect-live' && n.textContent === 'Connect')).toBe(true);
      view.dispose();
    } finally {
      (globalThis.document as any).body = origBody;
    }
  });

  test('opening pairing dialog with null pairingOffer does not auto-call requestPairingOffer', async () => {
    const bodyChildren: MockElement[] = [];
    const origBody = (globalThis.document as any).body;
    (globalThis.document as any).body = {
      append: (el: MockElement) => { bodyChildren.push(el); },
    };
    try {
      let offerCalls = 0;
      const mockClient = {
        getState: () => ({
          sessions: buildDemoSessions(),
          activeSessionId: 'demo-claude-auth',
          viewMode: 'cards',
          autonomy: 'Guarded',
          metrics: { maxParallelAgents: 3.5, meanNeglectMs: 28_000, meanInteractionMs: 11_000, attentionDemand: 0.28 },
          devices: [],
          bindings: {},
          liveDeviceId: null,
          pairingOffer: null,
          connectionState: 'demo',
          demoMode: true,
          error: '',
          signingStatus: 'ready',
          pendingSnapshotSessions: [],
        }),
        subscribe: () => () => {},
        init: async () => {},
        loadDevices: async () => {},
        requestPairingOffer: async () => { offerCalls += 1; return { ok: false, error: 'nope' }; },
        dispose: () => {},
      };

      const view = remoteControlView({ client: mockClient });
      const pairBtn = walk(view.element as unknown as MockElement).find(n => n.getAttribute('data-action') === 'pair-device')!;
      pairBtn.dispatch('click');
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(offerCalls).toBe(0);
      view.dispose();
    } finally {
      (globalThis.document as any).body = origBody;
    }
  });

  test('WasmSnapshotAssembler is exported from vendored WASM and validates multi-chunk inputs', async () => {
    const wasmMod = await import('./vendor/edith-proto-wasm/edith_proto.js');
    const wasmBytes = readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url));
    wasmMod.initSync({ module: wasmBytes });
    expect(typeof wasmMod.WasmSnapshotAssembler).toBe('function');
    const assembler = new wasmMod.WasmSnapshotAssembler(2, 65536);
    try {
      expect(() => assembler.push_chunk_json('{"snapshot_id":1,"rev":1,"part":0,"total":2000,"data":[1]}')).toThrow();
      expect(() => assembler.discard('not-a-number')).toThrow();
      assembler.discard('1');
      assembler.clear();
    } finally {
      assembler.free();
    }
  });

  test('completePairing derives deterministic routingId from SHA-256("edith-route-v1:" + code)', async () => {
    const code = 'test-pair-code-42';
    const expectedRoutingId = createHash('sha256').update(`edith-route-v1:${code}`).digest('hex');
    let sentBody: Record<string, unknown> | null = null;
    const wasmMod = await import('./vendor/edith-proto-wasm/edith_proto.js');
    const wasmBytes = readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url));
    wasmMod.initSync({ module: wasmBytes });
    const mockFetch = async (url: string, init?: RequestInit) => {
      if (url === '/api/remote/pairing/complete') {
        sentBody = JSON.parse(String(init?.body || '{}'));
        return {
          ok: true,
          status: 201,
          json: async () => ({
            device: { id: 'a'.repeat(32), hostId: 'mac-1', label: 'iPhone', revokedAt: null },
            hostEd25519PubHex: '11'.repeat(32),
            hostX25519PubHex: '22'.repeat(32),
            relayUrl: 'wss://relay.example.test/ws',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ devices: [] }) };
    };
    const client = createRemoteControlClient({
      keyScope: 'test-deterministic-route',
      wasmLoader: async () => wasmMod,
      apiFetch: mockFetch,
    });
    const res = await client.completePairing({ pairingCode: code, label: 'iPhone' });
    expect(res.ok).toBe(true);
    expect(sentBody?.routingId).toBe(expectedRoutingId);
    expect(res.binding?.routingId).toBe(expectedRoutingId);
    client.dispose();
  });

  test('startSession and handoffSession refuse local preview creation outside demoMode', async () => {
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    expect(client.getState().demoMode).toBe(false);
    expect(client.startSession({ agent: 'codex', cwd: '~/repo' })).toEqual({ ok: false, reason: 'example_only' });
    expect(client.handoffSession('missing', 'claude')).toEqual({ ok: false, reason: 'example_only' });
    await client.loadDemoSessions();
    const created = client.startSession({ harness: 'codex', repo: '~/repo' });
    expect(created.ok).toBe(true);
    expect(created.exampleOnly).toBe(true);
    expect(created.session?.example).toBe(true);
    expect(created.session?.label).toBe('Codex');
    client.dispose();
  });

  test('tracks host-revocation warnings per device ID with device names', async () => {
    const bodyChildren: MockElement[] = [];
    const origBody = (globalThis.document as any).body;
    (globalThis.document as any).body = {
      append: (el: MockElement) => { bodyChildren.push(el); },
      contains: () => true,
    };
    try {
      const idA = 'aa'.repeat(16);
      const idB = 'bb'.repeat(16);
      const devices = [
        { id: idA, label: 'Mac Studio', revokedAt: null as string | null },
        { id: idB, label: 'Laptop Air', revokedAt: null as string | null },
      ];
      const mockClient = {
        getState: () => ({
          sessions: buildDemoSessions(),
          activeSessionId: 'demo-claude-auth',
          viewMode: 'cards',
          autonomy: 'Guarded',
          metrics: { maxParallelAgents: 3.5, meanNeglectMs: 28_000, meanInteractionMs: 11_000, attentionDemand: 0.28 },
          devices,
          bindings: {},
          liveDeviceId: null,
          pairingOffer: null,
          connectionState: 'demo',
          demoMode: true,
          error: '',
          signingStatus: 'ready',
          pendingSnapshotSessions: [],
        }),
        getBinding: () => null,
        subscribe: () => () => {},
        init: async () => {},
        loadDevices: async () => {},
        requestPairingOffer: async () => ({ ok: true }),
        completePairing: async () => ({ ok: true }),
        connectLive: async () => ({ ok: true }),
        disconnectLive: () => {},
        revokeDevice: async (id: string) => {
          const target = devices.find(d => d.id === id);
          if (target) target.revokedAt = '2026-12-20T00:00:00Z';
          return { ok: true, relayRevoked: id === idB, hostRevocationPending: id === idA };
        },
        dispose: () => {},
      };

      const view = remoteControlView({ client: mockClient });
      const pairBtn = walk(view.element as unknown as MockElement).find(n => n.getAttribute('data-action') === 'pair-device')!;
      pairBtn.dispatch('click');

      const latestDialog = () => bodyChildren.filter(el => el.tag === 'dialog').at(-1)!;
      const revokeBtnFor = (label: string) => {
        const rows = walk(latestDialog()).filter(n => n.getAttribute('class') === 'ds-rc-device-row');
        const row = rows.find(r => r.textContent.includes(label))!;
        return walk(row).find(n => n.tag === 'button' && n.textContent === 'Revoke')!;
      };

      revokeBtnFor('Mac Studio').dispatch('click');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(latestDialog().textContent).toContain('Mac Studio');
      expect(latestDialog().textContent).toContain('Host revocation pending');

      revokeBtnFor('Laptop Air').dispatch('click');
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(latestDialog().textContent).toContain('Mac Studio');
      expect(latestDialog().textContent).not.toContain('Laptop Air: Host revocation pending');
      view.dispose();
    } finally {
      (globalThis.document as any).body = origBody;
    }
  });
});

describe('live transcript (MessageBody::Transcript tag 9)', () => {
  test('normalizes decimal-string cursors and timestamps beyond MAX_SAFE_INTEGER and rejects malformed payloads', () => {
    const valid = normalizeTranscriptBatch({
      cursor: '9007199254740993',
      entries: [
        {
          id: 'entry-1',
          role: 'ToolUse',
          title: 'Bash',
          body: 'cargo test',
          is_error: false,
          timestamp_ms: '9007199254740995',
        },
        {
          id: 'entry-2',
          role: 'Assistant',
          title: null,
          body: 'Done.',
          is_error: false,
          timestamp_ms: 1700000000123,
        },
      ],
    });
    expect(valid).toEqual({
      cursor: '9007199254740993',
      entries: [
        {
          id: 'entry-1',
          role: 'ToolUse',
          title: 'Bash',
          body: 'cargo test',
          is_error: false,
          timestamp_ms: '9007199254740995',
        },
        {
          id: 'entry-2',
          role: 'Assistant',
          title: null,
          body: 'Done.',
          is_error: false,
          timestamp_ms: '1700000000123',
        },
      ],
    });

    const baseEntry = {
      id: 'ok-1',
      role: 'User',
      title: null,
      body: 'hello',
      is_error: false,
      timestamp_ms: 1000,
    };

    const badBatches = [
      null,
      [],
      { cursor: -1, entries: [] },
      { cursor: 'not-a-number', entries: [] },
      { cursor: '18446744073709551616', entries: [] }, // u64 overflow
      { cursor: 1, entries: 'nope' },
      {
        cursor: 1,
        entries: Array.from({ length: MAX_TRANSCRIPT_BATCH + 1 }, (_, i) => ({
          ...baseEntry,
          id: `e-${i}`,
        })),
      },
      { cursor: 1, entries: [{ ...baseEntry, id: '' }] },
      { cursor: 1, entries: [{ ...baseEntry, id: 'bad id' }] },
      { cursor: 1, entries: [{ ...baseEntry, id: 'x'.repeat(65) }] },
      { cursor: 1, entries: [{ ...baseEntry, role: 'UnknownRole' }] },
      { cursor: 1, entries: [{ ...baseEntry, title: 'bad\ntitle' }] },
      { cursor: 1, entries: [{ ...baseEntry, title: 't'.repeat(MAX_TRANSCRIPT_TITLE_BYTES + 1) }] },
      { cursor: 1, entries: [{ ...baseEntry, title: 123 }] },
      { cursor: 1, entries: [{ ...baseEntry, body: 'b'.repeat(MAX_TRANSCRIPT_BODY_BYTES + 1) }] },
      { cursor: 1, entries: [{ ...baseEntry, body: 42 }] },
      { cursor: 1, entries: [{ ...baseEntry, is_error: 'false' }] },
      { cursor: 1, entries: [{ ...baseEntry, timestamp_ms: 'abc' }] },
      { cursor: 1, entries: [{ ...baseEntry, timestamp_ms: 12.5 }] },
      { cursor: 1, entries: [baseEntry, baseEntry] }, // duplicate id inside batch
    ];

    for (const bad of badBatches) {
      expect(normalizeTranscriptBatch(bad)).toBeNull();
    }
  });

  test('deduplicates by id, preserves chronological order, caps at 200 dropping oldest, and keeps cursor monotonic', async () => {
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    await client.loadDemoSessions();
    const targetId = client.getState().sessions.find(s => s.tier === 'NativeRpc')!.id;

    // Initial out-of-order entries with cursor beyond MAX_SAFE_INTEGER
    const res1 = client.applyTranscriptBatch(targetId, {
      cursor: '9007199254740993',
      entries: [
        { id: 'e2', role: 'Assistant', title: null, body: 'second', is_error: false, timestamp_ms: 2000 },
        { id: 'e1', role: 'User', title: null, body: 'first', is_error: false, timestamp_ms: 1000 },
      ],
    });
    expect(res1).toEqual({ ok: true, cursor: '9007199254740993', count: 2 });

    // Replayed id replaces in place (matching iOS semantics) while older cursor never moves backward
    const res2 = client.applyTranscriptBatch(targetId, {
      cursor: '500',
      entries: [
        { id: 'e1', role: 'User', title: null, body: 'updated-entry', is_error: false, timestamp_ms: 9999 },
        { id: 'e3', role: 'System', title: null, body: 'third', is_error: false, timestamp_ms: 2000 },
      ],
    });
    expect(res2.cursor).toBe('9007199254740993');
    let session = client.getState().sessions.find(s => s.id === targetId)!;
    expect(session.transcriptCursor).toBe('9007199254740993');
    expect(session.transcript.map((e: any) => e.id)).toEqual(['e2', 'e3', 'e1']);
    expect(session.transcript[2].body).toBe('updated-entry');

    // Feed 8 batches of 30 entries (240 new -> 243 total) and verify cap at 200 drops oldest
    for (let b = 0; b < 8; b++) {
      const batch = Array.from({ length: 30 }, (_, idx) => {
        const n = b * 30 + idx;
        return {
          id: `cap-${n}`,
          role: 'Assistant',
          title: null,
          body: `msg ${n}`,
          is_error: false,
          timestamp_ms: 10_000 + n,
        };
      });
      const r = client.applyTranscriptBatch(targetId, {
        cursor: String(9007199254740994n + BigInt(b)),
        entries: batch,
      });
      expect(r.ok).toBe(true);
    }

    session = client.getState().sessions.find(s => s.id === targetId)!;
    expect(session.transcript.length).toBe(MAX_TRANSCRIPT_ENTRIES);
    expect(session.transcript[0].id).toBe('cap-40');
    expect(session.transcript[199].id).toBe('cap-239');
    expect(session.transcriptCursor).toBe('9007199254741001');

    // Direct mergeTranscriptEntries also preserves order and caps
    const merged = mergeTranscriptEntries(
      [{ id: 'a', role: 'User', title: null, body: 'a', is_error: false, timestamp_ms: '9007199254740999' }],
      [{ id: 'b', role: 'User', title: null, body: 'b', is_error: false, timestamp_ms: '9007199254740993' }],
    );
    expect(merged.map((e: any) => e.id)).toEqual(['b', 'a']);

    // Malformed batch leaves state untouched
    expect(client.applyTranscriptBatch(targetId, { cursor: 'bad', entries: [] })).toEqual({
      ok: false,
      reason: 'invalid_transcript_batch',
    });
    expect(client.getState().sessions.find(s => s.id === targetId)!.transcript.length).toBe(MAX_TRANSCRIPT_ENTRIES);
    client.dispose();
  });

  test('decodes tag-9 Transcript.Batch envelopes over real vendored WASM Noise IK transport', async () => {
    const wasm = await import('./vendor/edith-proto-wasm/edith_proto.js');
    wasm.initSync({ module: readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url)) });
    const host = x25519Keypair();
    const responder = createNoiseResponder(host);
    const routingId = '66'.repeat(32);
    const client = createRemoteControlClient({
      keyScope: 'test-transcript-wire',
      wasmLoader: async () => wasm,
      apiFetch: async (url: string) => ({
        ok: url === '/api/remote/relay-token',
        json: async () => ({ token: 'tok-transcript' }),
      }),
    });
    const socket = new FakeWebSocket('ws://localhost:9292/ws');
    let created!: () => void;
    const ready = new Promise<void>(resolve => { created = resolve; });
    const connecting = client.connectLive({
      deviceId: '55'.repeat(16),
      relayUrl: socket.url,
      routingId,
      hostX25519PubHex: bytesToHex(host.pubRaw),
      hostEd25519PubHex: '77'.repeat(32),
      webSocketFactory: () => { created(); return socket as unknown as WebSocket; },
    });
    await ready;
    socket.emit('open', {});
    let seq = 0n;
    const deliver = (ciphertext: Uint8Array) => {
      socket.emit('message', {
        data: encodeRelayMsg({
          type: 'Packet',
          header: { routing_id: hexToBytes(routingId), session_epoch: 1n, seq: ++seq, flags: 0 },
          ciphertext,
        }),
      });
    };
    const msg1Frame = decodeRelayMsg(socket.sent[1]);
    if (msg1Frame.type !== 'Packet') throw new Error('expected packet');
    deliver(responder.respond(msg1Frame.ciphertext).msg2);

    const sendEnv = (body: object) => {
      const hex = wasm.encode_envelope_hex(JSON.stringify({
        session_id: 'claude-live-1',
        session_epoch: '1',
        seq: String(seq),
        timestamp_ms: '1700000000123',
        body,
      }), 'RichMobile');
      expect(hexToBytes(hex)[2]).toBe(body && 'Transcript' in body ? 9 : 1);
      deliver(responder.encrypt(hexToBytes(hex)));
    };

    sendEnv({ Event: { Status: { tier: 'NativeRpc', status: 'Running' } } });
    expect((await connecting).ok).toBe(true);
    sendEnv({
      Transcript: {
        Batch: {
          cursor: '9007199254740993',
          entries: [
            {
              id: 't-1',
              role: 'User',
              title: null,
              body: 'Run tests',
              is_error: false,
              timestamp_ms: '1700000000100',
            },
            {
              id: 't-2',
              role: 'ToolUse',
              title: 'Bash',
              body: 'bun test',
              is_error: false,
              timestamp_ms: '1700000000200',
            },
          ],
        },
      },
    });

    const liveSession = client.getState().sessions.find(s => s.id === 'claude-live-1')!;
    expect(liveSession.transcriptCursor).toBe('9007199254740993');
    expect(liveSession.transcript.map((e: any) => e.id)).toEqual(['t-1', 't-2']);
    expect(liveSession.items).toEqual([]);
    client.dispose();
  });

  test('renders all 7 roles safely (no XSS, no inline styles), danger tone on error ToolResult, collapsed Thinking, and diffView reuse', () => {
    const xssTitle = '<img src=x onerror=alert(1)>';
    const xssBody = '<script>alert("xss")</script>';
    const entries = [
      { id: 'r1', role: 'User', title: null, body: xssBody, is_error: false, timestamp_ms: '1700000000100' },
      { id: 'r2', role: 'Assistant', title: xssTitle, body: 'All checks passed.', is_error: false, timestamp_ms: '1700000000200' },
      { id: 'r3', role: 'ToolUse', title: 'Bash', body: 'bun test', is_error: false, timestamp_ms: '1700000000300' },
      { id: 'r4', role: 'ToolResult', title: 'Bash output', body: 'exit 1: boom', is_error: true, timestamp_ms: '1700000000400' },
      { id: 'r5', role: 'ToolResult', title: 'Read output', body: 'ok', is_error: false, timestamp_ms: '1700000000450' },
      { id: 'r6', role: 'Thinking', title: 'Reasoning', body: 'Evaluating options.', is_error: false, timestamp_ms: '1700000000500' },
      { id: 'r7', role: 'Diff', title: 'web/app.js', body: '@@ -1,2 +1,2 @@\n-old\n+new', is_error: false, timestamp_ms: '1700000000600' },
      { id: 'r8', role: 'System', title: 'Hook', body: 'Session resumed', is_error: false, timestamp_ms: '1700000000700' },
    ];

    const session = {
      ...buildDemoSessions().find(s => s.tier === 'NativeRpc')!,
      transcript: entries,
      transcriptCursor: '128',
    };
    const stream = renderCardsStream(session) as unknown as MockElement;
    const nodes = walk(stream);

    // Every entry rendered, zero script/img elements injected, zero inline style attributes
    expect(nodes.some(n => n.tag === 'script')).toBe(false);
    expect(nodes.some(n => n.tag === 'img')).toBe(false);
    for (const el of nodes) {
      expect(el.getAttribute('style')).toBeNull();
    }
    expect(stream.textContent).toContain(xssBody);
    expect(stream.textContent).toContain(xssTitle);

    const byId = (id: string) => nodes.find(n => n.getAttribute('data-entry-id') === id)!;
    expect(byId('r1').getAttribute('data-role')).toBe('User');
    expect(byId('r2').getAttribute('data-role')).toBe('Assistant');
    expect(byId('r3').tag).toBe('details');
    expect(byId('r3').open).toBe(false);

    // Error ToolResult uses danger tone + circle-alert Lucide icon + Error pill
    const errNode = byId('r4');
    expect(errNode.tag).toBe('details');
    expect(errNode.getAttribute('data-error')).toBe('true');
    expect(errNode.getAttribute('data-tone')).toBe('danger');
    expect(walk(errNode).some(n => n.getAttribute('data-icon') === 'circle-alert')).toBe(true);
    expect(errNode.textContent).toContain('Error');

    // Non-error ToolResult stays neutral
    const okNode = byId('r5');
    expect(okNode.getAttribute('data-error')).toBe('false');
    expect(okNode.getAttribute('data-tone')).toBe('neutral');

    // Thinking is collapsed by default
    const thinking = byId('r6');
    expect(thinking.tag).toBe('details');
    expect(thinking.open).toBe(false);
    expect(thinking.hasAttribute('open')).toBe(false);

    // Diff reuses shared diffView primitive
    const diffNode = byId('r7');
    expect(walk(diffNode).some(n => (n.attrs.class || '').includes('ds-diff'))).toBe(true);
    expect(diffNode.textContent).toContain('web/app.js');
    expect(diffNode.textContent).toContain('+1');
    expect(diffNode.textContent).toContain('−1');

    // System subtle note
    const sysNode = byId('r8');
    expect(sysNode.getAttribute('data-role')).toBe('System');
    expect(sysNode.textContent).toContain('Hook: Session resumed');

    // ObservedHook also shows transcript automatically when non-empty
    const obsSession = {
      ...buildDemoSessions().find(s => s.tier === 'ObservedHook')!,
      transcript: [entries[0]],
    };
    const obsStream = renderCardsStream(obsSession) as unknown as MockElement;
    expect(walk(obsStream).some(n => (n.attrs.class || '').includes('ds-rc-transcript'))).toBe(true);

    // Empty transcript preserves fallback output items
    const fallbackSession = buildDemoSessions().find(s => s.tier === 'NativeRpc')!;
    expect(fallbackSession.transcript).toEqual([]);
    const fallbackStream = renderCardsStream(fallbackSession) as unknown as MockElement;
    expect(walk(fallbackStream).some(n => (n.attrs.class || '').includes('ds-rc-transcript'))).toBe(false);
    expect(fallbackStream.textContent).toContain('refresh token rotation handler');

    // LivePty does NOT switch to transcript automatically
    const ptySession = {
      ...buildDemoSessions().find(s => s.tier === 'LivePty')!,
      transcript: [entries[0]],
    };
    const ptyStream = renderCardsStream(ptySession) as unknown as MockElement;
    expect(walk(ptyStream).some(n => (n.attrs.class || '').includes('ds-rc-transcript'))).toBe(false);

    // Direct renderTranscript handles empty array safely
    const emptyTx = renderTranscript([], session) as unknown as MockElement;
    expect(emptyTx.children).toEqual([]);
  });
});

function buildAllBlocksSurface(overrides: Record<string, unknown> = {}) {
  return {
    surface_id: 'surf-deploy-1',
    rev: '2',
    title: 'Deploy review',
    subtitle: 'Staging -> prod rollout',
    kind: 'Decision',
    blocks: [
      { Markdown: { text: '# Readiness\n- Tests `green` and **verified**\n\n```\necho ok\n```' } },
      {
        Metrics: {
          items: [
            { label: 'Pass', value: '148', tone: 'Success' },
            { label: 'Latency', value: '12 ms', tone: 'Accent' },
          ],
        },
      },
      { KeyValue: { rows: [{ key: 'Branch', value: 'feat/phase3' }, { key: 'Host', value: 'mac-mini' }] } },
      { Diff: { path: 'crates/edith-proto/src/surface.rs', additions: 4, deletions: 1, hunk: '@@ -1,2 +1,2 @@\n-old\n+new' } },
      {
        Choices: {
          group_id: 'rollout-mode',
          prompt: 'Select rollout strategy',
          multi: false,
          options: [
            { id: 'canary', label: 'Canary 10%', description: 'Watch errors for 10m' },
            { id: 'hold', label: 'Hold in staging', description: null },
          ],
        },
      },
      {
        Checklist: {
          group_id: 'pre-checks',
          items: [
            { id: 'chk-tests', label: 'Tests passing', checked: true },
            { id: 'chk-rollback', label: 'Rollback verified', checked: false },
          ],
        },
      },
      {
        Timeline: {
          steps: [
            { label: 'Build', detail: '4.2s', status: 'Done' },
            { label: 'Review', detail: 'waiting', status: 'Active' },
            { label: 'Ship', detail: null, status: 'Pending' },
          ],
        },
      },
      { Code: { language: 'rust', text: 'fn deploy() -> bool { true }' } },
      { Notice: { tone: 'Warning', text: 'Requires confirmation before shipping.' } },
      { Progress: { label: 'Checks complete', current: 3, total: 4 } },
    ],
    actions: [
      { id: 'ship', label: 'Ship rollout', style: 'Primary', requires_confirm: true },
      { id: 'defer', label: 'Defer', style: 'Secondary', requires_confirm: false },
      { id: 'abort', label: 'Abort', style: 'Destructive', requires_confirm: true },
    ],
    timestamp_ms: '1700000000500',
    ...overrides,
  };
}

describe('ephemeral live visual surfaces (MessageBody::Surface tag 10)', () => {
  test('validates all 10 block shapes, enforces monotonic rev and 16-surface cap, and rejects malformed docs', () => {
    const valid = normalizeSurfaceDoc(buildAllBlocksSurface());
    expect(valid).not.toBeNull();
    expect(valid!.blocks.length).toBe(10);
    expect(valid!.rev).toBe('2');
    expect(valid!.timestamp_ms).toBe('1700000000500');

    // Beyond MAX_SAFE_INTEGER decimal strings preserved losslessly
    const bigRev = normalizeSurfaceDoc(buildAllBlocksSurface({
      rev: '9007199254740995',
      timestamp_ms: '9007199254740999',
    }));
    expect(bigRev?.rev).toBe('9007199254740995');
    expect(bigRev?.timestamp_ms).toBe('9007199254740999');

    // Monotonic rev: equal or lower ignored, higher replaces in place
    let list = mergeSurfaceUpdate([], valid!).list;
    expect(mergeSurfaceUpdate(list, normalizeSurfaceDoc(buildAllBlocksSurface({ rev: '2', title: 'Same' }))!).applied).toBe(false);
    expect(mergeSurfaceUpdate(list, normalizeSurfaceDoc(buildAllBlocksSurface({ rev: '1', title: 'Older' }))!).applied).toBe(false);
    const updated = mergeSurfaceUpdate(list, normalizeSurfaceDoc(buildAllBlocksSurface({ rev: '3', title: 'Newer' }))!);
    expect(updated.applied).toBe(true);
    expect(updated.list.length).toBe(1);
    expect(updated.list[0].title).toBe('Newer');
    expect(updated.list[0].rev).toBe('3');

    // Cap at 16 surfaces drops oldest
    list = [];
    for (let i = 0; i < MAX_SURFACES + 4; i++) {
      const doc = normalizeSurfaceDoc(buildAllBlocksSurface({ surface_id: `s-${i}`, rev: '1' }))!;
      list = mergeSurfaceUpdate(list, doc, MAX_SURFACES).list;
    }
    expect(list.length).toBe(MAX_SURFACES);
    expect(list[0].surface_id).toBe('s-4');
    expect(list[MAX_SURFACES - 1].surface_id).toBe(`s-${MAX_SURFACES + 3}`);

    // Malformed payloads rejected
    const badDocs = [
      null,
      buildAllBlocksSurface({ surface_id: 'bad id' }),
      buildAllBlocksSurface({ rev: -1 }),
      buildAllBlocksSurface({ title: '' }),
      buildAllBlocksSurface({ title: 'bad\ntitle' }),
      buildAllBlocksSurface({ kind: 'UnknownKind' }),
      buildAllBlocksSurface({ blocks: [{ UnknownBlock: {} }] }),
      buildAllBlocksSurface({ blocks: [{ Markdown: { text: 'a' }, Notice: { tone: 'Neutral', text: 'b' } }] }),
      buildAllBlocksSurface({ blocks: [{ Progress: { label: 'Bad', current: 5, total: 4 } }] }),
      buildAllBlocksSurface({ blocks: [{ Progress: { label: 'Zero', current: 0, total: 0 } }] }),
      buildAllBlocksSurface({ blocks: [{ Choices: { group_id: 'g', prompt: 'p', multi: false, options: [] } }] }),
      buildAllBlocksSurface({
        blocks: [{
          Choices: {
            group_id: 'g',
            prompt: 'p',
            multi: false,
            options: [
              { id: 'dup', label: 'A', description: null },
              { id: 'dup', label: 'B', description: null },
            ],
          },
        }],
      }),
      buildAllBlocksSurface({ blocks: [{ Metrics: { items: [{ label: 'x', value: '1', tone: 'BadTone' }] } }] }),
      buildAllBlocksSurface({ actions: [{ id: 'a', label: 'Go', style: 'BadStyle', requires_confirm: false }] }),
      buildAllBlocksSurface({
        actions: [
          { id: 'dup', label: 'One', style: 'Primary', requires_confirm: false },
          { id: 'dup', label: 'Two', style: 'Secondary', requires_confirm: false },
        ],
      }),
      buildAllBlocksSurface({ timestamp_ms: 'nope' }),
    ];
    for (const bad of badDocs) {
      expect(normalizeSurfaceDoc(bad)).toBeNull();
    }
    expect(normalizeSurfaceDismiss({ surface_id: '' })).toBeNull();
    expect(normalizeSurfaceDismiss({ surface_id: 'ok-1' })).toEqual({ surface_id: 'ok-1' });
  });

  test('decodes tag-10 Surface.Update (all 10 blocks) & Dismiss and sends Surface.Interact over real WASM Noise IK', async () => {
    const wasm = await import('./vendor/edith-proto-wasm/edith_proto.js');
    wasm.initSync({ module: readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url)) });
    const host = x25519Keypair();
    const responder = createNoiseResponder(host);
    const routingId = '88'.repeat(32);
    const client = createRemoteControlClient({
      keyScope: 'test-surface-wire',
      wasmLoader: async () => wasm,
      apiFetch: async (url: string) => ({
        ok: url === '/api/remote/relay-token',
        json: async () => ({ token: 'tok-surface' }),
      }),
    });
    const socket = new FakeWebSocket('ws://localhost:9393/ws');
    let created!: () => void;
    const ready = new Promise<void>(resolve => { created = resolve; });
    const connecting = client.connectLive({
      deviceId: '99'.repeat(16),
      relayUrl: socket.url,
      routingId,
      hostX25519PubHex: bytesToHex(host.pubRaw),
      hostEd25519PubHex: 'aa'.repeat(32),
      webSocketFactory: () => { created(); return socket as unknown as WebSocket; },
    });
    await ready;
    socket.emit('open', {});
    let seq = 0n;
    const deliver = (ciphertext: Uint8Array) => {
      socket.emit('message', {
        data: encodeRelayMsg({
          type: 'Packet',
          header: { routing_id: hexToBytes(routingId), session_epoch: 1n, seq: ++seq, flags: 0 },
          ciphertext,
        }),
      });
    };
    const msg1Frame = decodeRelayMsg(socket.sent[1]);
    if (msg1Frame.type !== 'Packet') throw new Error('expected packet');
    deliver(responder.respond(msg1Frame.ciphertext).msg2);

    const sendEnv = (body: object) => {
      const hex = wasm.encode_envelope_hex(JSON.stringify({
        session_id: 'claude-surface-1',
        session_epoch: '1',
        seq: String(seq),
        timestamp_ms: '1700000000500',
        body,
      }), 'RichMobile');
      const expectedTag = 'Surface' in body ? 10 : 'Ack' in body ? 5 : 1;
      expect(hexToBytes(hex)[2]).toBe(expectedTag);
      deliver(responder.encrypt(hexToBytes(hex)));
    };

    sendEnv({ Event: { Status: { tier: 'NativeRpc', status: 'Running' } } });
    expect((await connecting).ok).toBe(true);

    // Send Surface.Update with all 10 blocks
    sendEnv({ Surface: { Update: buildAllBlocksSurface() } });
    let liveSession = client.getState().sessions.find(s => s.id === 'claude-surface-1')!;
    expect(liveSession.surfaces.length).toBe(1);
    expect(liveSession.surfaces[0].blocks.length).toBe(10);
    expect(liveSession.surfaces[0].rev).toBe('2');

    // Older rev is ignored over wire
    sendEnv({ Surface: { Update: buildAllBlocksSurface({ rev: '1', title: 'Stale' }) } });
    liveSession = client.getState().sessions.find(s => s.id === 'claude-surface-1')!;
    expect(liveSession.surfaces[0].title).toBe('Deploy review');

    // Outbound Surface.Interact encodes as tag 10 and round-trips through host Noise responder + WASM
    const beforeSentCount = socket.sent.length;
    const interactRes = client.sendSurfaceInteraction('claude-surface-1', {
      surfaceId: 'surf-deploy-1',
      rev: '2',
      actionId: 'ship',
      selectedIds: ['canary', 'chk-tests'],
      note: 'Proceed with canary',
    });
    expect(interactRes).toEqual({ ok: true, exampleOnly: false, pendingHostConfirmation: true, seq: '2' });
    // Duplicate in-flight click is rejected while awaiting host Ack.
    expect(client.sendSurfaceInteraction('claude-surface-1', {
      surfaceId: 'surf-deploy-1',
      rev: '2',
      actionId: 'ship',
      selectedIds: ['canary'],
      note: 'dup',
    })).toEqual({ ok: false, reason: 'action_in_flight' });
    // Host Ack clears pendingAction and marks interaction confirmed.
    sendEnv({ Ack: { seq: '2' } });
    const confirmed = client.getState().sessions.find(s => s.id === 'claude-surface-1')!.surfaces[0];
    expect(confirmed.pendingAction).toBeNull();
    expect(confirmed.lastInteraction?.confirmed).toBe(true);
    expect(socket.sent.length).toBe(beforeSentCount + 1);
    const outFrame = decodeRelayMsg(socket.sent[socket.sent.length - 1]);
    if (outFrame.type !== 'Packet') throw new Error('expected outbound packet');
    const outPlain = responder.decrypt(outFrame.ciphertext);
    expect(outPlain[2]).toBe(10);
    const decodedOut = JSON.parse(wasm.decode_envelope_json(bytesToHex(outPlain), 'RichMobile'));
    expect(decodedOut.body.Surface.Interact.command_id.length).toBe(16);
    expect(decodedOut.body.Surface.Interact.surface_id).toBe('surf-deploy-1');
    expect(String(decodedOut.body.Surface.Interact.rev)).toBe('2');
    expect(decodedOut.body.Surface.Interact.action_id).toBe('ship');
    expect(decodedOut.body.Surface.Interact.selected_ids).toEqual(['canary', 'chk-tests']);
    expect(decodedOut.body.Surface.Interact.note).toBe('Proceed with canary');

    // Dismiss removes the surface cleanly
    client.setViewMode('surface');
    expect(client.getState().viewMode).toBe('surface');
    sendEnv({ Surface: { Dismiss: { surface_id: 'surf-deploy-1' } } });
    liveSession = client.getState().sessions.find(s => s.id === 'claude-surface-1')!;
    expect(liveSession.surfaces).toEqual([]);
    expect(client.getState().viewMode).toBe('cards');
    client.dispose();
  });

  test('escapes XSS payloads in title, markdown, choices, and code with zero inline styles and uses design-system tokens', () => {
    const xss = '<script>alert(1)</script><img src=x onerror=alert(2)>';
    const doc = buildAllBlocksSurface({
      title: `Title ${xss}`,
      subtitle: `Sub ${xss}`,
      blocks: [
        { Markdown: { text: `Paragraph ${xss}\n- **Bold** \`code\` ${xss}` } },
        { Choices: { group_id: 'g1', prompt: `Prompt ${xss}`, multi: true, options: [{ id: 'o1', label: `Opt ${xss}`, description: `Desc ${xss}` }] } },
        { Code: { language: 'html', text: xss } },
        { Notice: { tone: 'Danger', text: `Notice ${xss}` } },
        { Progress: { label: 'Upload', current: 1, total: 2 } },
      ],
    });
    const el = surfaceCard(doc, {
      selectedByGroup: { g1: ['o1'] },
      note: '',
      feedback: 'Example preview',
      onSelect: () => {},
      onNoteChange: () => {},
      onAction: () => {},
      onDismiss: () => {},
    }) as unknown as MockElement;
    const nodes = walk(el);

    expect(nodes.some(n => n.tag === 'script')).toBe(false);
    expect(nodes.some(n => n.tag === 'img')).toBe(false);
    for (const node of nodes) {
      expect(node.getAttribute('style')).toBeNull();
    }
    expect(el.textContent).toContain(xss);
    expect(nodes.some(n => n.tag === 'progress')).toBe(true);
    expect(nodes.some(n => n.tag === 'strong' && n.textContent === 'Bold')).toBe(true);
    expect(nodes.some(n => n.tag === 'code' && n.textContent === 'code')).toBe(true);

    // Check design-system CSS & gallery HTML reuse tokens and have zero inline styles
    const dsCss = readFileSync(new URL('./design-system.css', import.meta.url), 'utf8');
    expect(dsCss).toContain('.ds-surface-card');
    expect(dsCss).toContain('.ds-surface-metrics');
    expect(dsCss).toContain('.ds-surface-progress-bar');
    expect(dsCss).toContain('var(--ds-accent)');
    expect(dsCss).toContain('var(--ds-surface)');

    const dsHtml = readFileSync(new URL('./design-system.html', import.meta.url), 'utf8');
    expect(dsHtml).toContain('id="visual-surfaces"');
    expect(dsHtml).not.toMatch(/id="visual-surfaces"[\s\S]*?style="/);
  });

  test('gates sendSurfaceInteraction by STEER capability and supports Surface <-> Terminal toggle and confirm prompt', async () => {
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    await client.loadDemoSessions();
    const sessions = client.getState().sessions;
    const native = sessions.find(s => s.tier === 'NativeRpc')!;
    const pty = sessions.find(s => s.tier === 'LivePty')!;
    const obs = sessions.find(s => s.tier === 'ObservedHook')!;

    expect(client.applySurfaceUpdate(native.id, buildAllBlocksSurface()).ok).toBe(true);
    expect(client.applySurfaceUpdate(pty.id, buildAllBlocksSurface()).ok).toBe(true);
    expect(client.applySurfaceUpdate(obs.id, buildAllBlocksSurface()).ok).toBe(true);

    // ObservedHook does not allow surface interactions; writable LivePty matches iOS.
    expect(client.sendSurfaceInteraction(obs.id, { surfaceId: 'surf-deploy-1', rev: '2', actionId: 'ship', selectedIds: [] })).toEqual({ ok: false, reason: 'tier_read_only' });
    expect(client.sendSurfaceInteraction(pty.id, { surfaceId: 'surf-deploy-1', rev: '2', actionId: 'ship', selectedIds: [] }).ok).toBe(true);

    // Stale rev rejected
    expect(client.sendSurfaceInteraction(native.id, { surfaceId: 'surf-deploy-1', rev: '1', actionId: 'ship', selectedIds: [] })).toEqual({ ok: false, reason: 'stale_surface_rev' });

    // View mounts Surface toggle when session has surfaces, and auto-shows surface above transcript in card view
    const origConfirm = (globalThis as any).confirm;
    let confirmCalls = 0;
    let confirmResult = false;
    (globalThis as any).confirm = () => { confirmCalls += 1; return confirmResult; };
    try {
      client.applyTranscriptBatch(native.id, {
        cursor: '1',
        entries: [{ id: 'tx-1', role: 'Assistant', title: null, body: 'Summary ready below.', is_error: false, timestamp_ms: 1000 }],
      });
      const view = remoteControlView({ client: { ...client, init: async () => {} } });
      const root = view.element as unknown as MockElement;
      const findAttr = (name: string, value: string) => walk(root).find(el => el.getAttribute(name) === value);

      expect(findAttr('data-view-mode', 'surface')).toBeDefined();
      expect(findAttr('data-view-mode', 'terminal')).toBeDefined();

      // In default cards mode, surface appears above transcript
      const cardNodes = walk(root);
      const surfaceIdx = cardNodes.findIndex(n => (n.attrs.class || '').includes('ds-surface-card'));
      const txIdx = cardNodes.findIndex(n => (n.attrs.class || '').includes('ds-rc-transcript'));
      expect(surfaceIdx).toBeGreaterThan(-1);
      expect(txIdx).toBeGreaterThan(surfaceIdx);

      // Switch to dedicated Surface mode
      findAttr('data-view-mode', 'surface')!.dispatch('click');
      expect(client.getState().viewMode).toBe('surface');
      expect(findAttr('data-view-mode', 'surface')!.getAttribute('aria-pressed')).toBe('true');

      // Select a choice option locally
      const canaryLabel = walk(root).find(n => n.getAttribute('data-option-id') === 'canary')!;
      const canaryInput = walk(canaryLabel).find(n => n.tag === 'input')!;
      canaryInput.checked = true;
      canaryInput.dispatch('change');

      // Clicking confirm-required action when confirm returns false aborts
      findAttr('data-surface-action', 'ship')!.dispatch('click');
      expect(confirmCalls).toBe(1);
      expect(client.getState().sessions.find(s => s.id === native.id)!.surfaces[0].lastInteraction).toBeUndefined();

      // Confirm returns true -> records preview feedback with selectedIds (canary + pre-checked chk-tests)
      confirmResult = true;
      findAttr('data-surface-action', 'ship')!.dispatch('click');
      expect(confirmCalls).toBe(2);
      const last = client.getState().sessions.find(s => s.id === native.id)!.surfaces[0].lastInteraction;
      expect(last.exampleOnly).toBe(true);
      expect(last.actionId).toBe('ship');
      expect(last.selectedIds).toEqual(['canary', 'chk-tests']);
      expect(root.textContent).toContain('Example preview: "Ship rollout" recorded (2 selected).');

      // Dismiss hides surface and falls back from 'surface' to 'cards'
      findAttr('data-action', 'dismiss-surface')!.dispatch('click');
      expect(client.getState().sessions.find(s => s.id === native.id)!.surfaces).toEqual([]);
      expect(client.getState().viewMode).toBe('cards');
      expect(findAttr('data-view-mode', 'surface')).toBeUndefined();

      // Direct renderSurfacesStream marks ObservedHook controls disabled
      const obsStream = renderSurfacesStream(client.getState().sessions.find(s => s.id === obs.id)!) as unknown as MockElement;
      const obsAction = walk(obsStream).find(n => n.getAttribute('data-surface-action') === 'ship')!;
      expect(obsAction.disabled).toBe(true);

      view.dispose();
    } finally {
      (globalThis as any).confirm = origConfirm;
      client.dispose();
    }
  });
});

describe('Cloud Host metadata in HostCatalog', () => {
  test('normalizes Mac, Linux, Cloud, unknown hostKind, and absent optional fields safely', () => {
    const cloud = normalizeHostCatalog({
      v: 1,
      host: 'ani-cloud-1',
      hostKind: 'cloud',
      hostOs: 'linux',
      hostArch: 'aarch64',
      uptimeSec: 187200,
      caps: 31,
      agents: [{ id: 'claude', label: 'Claude Code', installed: true, wrapped: true }],
      repos: [{ id: '0123456789abcdef', name: 'engram', path: '/home/ani/engram', lastActiveMs: 123 }],
    });
    expect(cloud).toMatchObject({
      host: 'ani-cloud-1',
      hostKind: 'cloud',
      hostOs: 'linux',
      hostArch: 'aarch64',
      uptimeSec: 187200,
    });
    expect(hostKindMeta(cloud?.hostKind)).toMatchObject({ label: 'Cloud', glyph: 'cloud', tone: 'accent' });

    const mac = normalizeHostCatalog({ v: 1, host: 'Studio', hostKind: 'mac', hostOs: 'macos', hostArch: 'arm64', uptimeSec: 10800 });
    expect(mac?.hostKind).toBe('mac');
    expect(hostKindMeta(mac?.hostKind)).toMatchObject({ label: 'Mac', glyph: 'command', tone: 'neutral' });

    const linux = normalizeHostCatalog({ v: 1, host: 'box', hostKind: 'linux', hostArch: 'x86_64' });
    expect(linux?.hostKind).toBe('linux');
    expect(hostKindMeta(linux?.hostKind)).toMatchObject({ label: 'Linux', glyph: 'terminal', tone: 'neutral' });

    // Unknown kind and invalid optional values ignored safely
    const unknown = normalizeHostCatalog({
      v: 1,
      host: 'legacy\u0007host',
      hostKind: 'windows',
      hostOs: '   ',
      hostArch: '',
      uptimeSec: -10,
    });
    expect(unknown).toMatchObject({
      host: 'legacy host',
      hostKind: null,
      hostOs: null,
      hostArch: null,
      uptimeSec: null,
    });
    expect(hostKindMeta('windows')).toBeNull();

    // Non-integer / bool uptime rejected
    expect(normalizeHostCatalog({ v: 1, host: 'a', uptimeSec: true })?.uptimeSec).toBeNull();
    expect(normalizeHostCatalog({ v: 1, host: 'a', uptimeSec: 12.5 })?.uptimeSec).toBeNull();

    // Older host omits optional fields cleanly
    const legacy = normalizeHostCatalog({ v: 1, host: 'Old Mac' });
    expect(legacy).toMatchObject({ host: 'Old Mac', hostKind: null, hostOs: null, hostArch: null, uptimeSec: null });

    // Strict v === 1 check
    expect(normalizeHostCatalog({ v: 2, host: 'a' })).toBeNull();
    expect(normalizeHostCatalog({ v: true, host: 'a' })).toBeNull();
    expect(normalizeHostCatalog(null)).toBeNull();
  });

  test('formats host uptime compactly and rejects invalid inputs', () => {
    expect(formatHostUptime(0)).toBe('0s');
    expect(formatHostUptime(45)).toBe('45s');
    expect(formatHostUptime(59)).toBe('59s');
    expect(formatHostUptime(60)).toBe('1m');
    expect(formatHostUptime(720)).toBe('12m');
    expect(formatHostUptime(10800)).toBe('3h');
    expect(formatHostUptime(86400)).toBe('1d');
    expect(formatHostUptime(187200)).toBe('2d 4h');
    expect(formatHostUptime(-1)).toBe('');
    expect(formatHostUptime(NaN)).toBe('');
    expect(formatHostUptime(Infinity)).toBe('');
    expect(formatHostUptime(null)).toBe('');
    expect(formatHostUptime(true as any)).toBe('');
    expect(formatHostUptime('45' as any)).toBe('');
  });

  test('renders host badge with Lucide icon, no inline styles, and no dangling bullets', async () => {
    const cloudEl = renderHostBadge(normalizeHostCatalog({
      v: 1,
      host: 'ani-cloud-1',
      hostKind: 'cloud',
      hostOs: 'linux',
      hostArch: 'aarch64',
      uptimeSec: 187200,
    })) as unknown as MockElement;
    expect(cloudEl.getAttribute('data-host-kind')).toBe('cloud');
    expect(cloudEl.textContent).toContain('ani-cloud-1');
    expect(cloudEl.textContent).toContain('Cloud');
    expect(cloudEl.textContent).toContain('aarch64 · 2d 4h');
    expect(walk(cloudEl).some(n => n.getAttribute('data-icon') === 'cloud')).toBe(true);
    for (const el of walk(cloudEl)) {
      expect(el.getAttribute('style')).toBeNull();
    }

    const legacyEl = renderHostBadge(normalizeHostCatalog({
      v: 1,
      host: 'Old Mac',
    })) as unknown as MockElement;
    expect(legacyEl.textContent).toBe('Old Mac');
    expect(legacyEl.textContent).not.toContain('·');
    expect(walk(legacyEl).some(n => (n.attrs.class || '').includes('ds-pill'))).toBe(false);

    const archOnlyEl = renderHostBadge(normalizeHostCatalog({
      v: 1,
      host: 'box',
      hostKind: 'linux',
      hostArch: 'x86_64',
    })) as unknown as MockElement;
    expect(archOnlyEl.textContent).toContain('x86_64');
    expect(archOnlyEl.textContent).not.toContain('·');
    expect(walk(archOnlyEl).some(n => n.getAttribute('data-icon') === 'terminal')).toBe(true);

    // Client integration: renders inside #remote without inline styles
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    await client.loadDemoSessions();
    expect(client.applyHostCatalog({
      v: 1,
      host: 'ani-cloud-1',
      hostKind: 'cloud',
      hostOs: 'linux',
      hostArch: 'aarch64',
      uptimeSec: 720,
    }).ok).toBe(true);
    const view = remoteControlView({ client: { ...client, init: async () => {} } });
    const root = view.element as unknown as MockElement;
    expect(root.textContent).toContain('ani-cloud-1');
    expect(root.textContent).toContain('aarch64 · 12m');
    expect(walk(root).some(n => n.getAttribute('data-host-kind') === 'cloud')).toBe(true);
    view.dispose();
    client.dispose();
  });

  test('orders interactive sessions (pending gates, LivePty, NativeRpc) ahead of ObservedHook', () => {
    const strip = renderSessionStrip(
      [
        { id: 'obs-1', label: 'Grok Bot', agent: 'other', repo: 'bots', tier: 'ObservedHook', status: 'Running', gates: [] },
        { id: 'rpc-1', label: 'Claude Code', agent: 'claude-code', repo: 'commerce', tier: 'NativeRpc', status: 'Running', gates: [] },
        { id: 'pty-1', label: 'Codex', agent: 'codex', repo: 'engram', tier: 'LivePty', status: 'Running', gates: [] },
        { id: 'gate-1', label: 'Claude Code', agent: 'claude-code', repo: 'infra', tier: 'NativeRpc', status: 'WaitingPermission', gates: [{ gate_id: 'g1', state: 'pending' }] },
      ],
      'pty-1',
      null,
    ) as unknown as MockElement;
    const ids = walk(strip)
      .map(n => n.getAttribute('data-session-id'))
      .filter(Boolean);
    expect(ids).toEqual(['gate-1', 'pty-1', 'rpc-1', 'obs-1']);
  });

  test('deduplicates temporary steer-* and steer-status-* when real provider User turn arrives', () => {
    const cmdId = '0123456789abcdef0123456789abcdef';
    const existing = [
      { id: `steer-${cmdId}`, role: 'User', title: null, body: 'run cargo test', is_error: false, timestamp_ms: '1700000000000' },
      { id: `steer-status-${cmdId}`, role: 'System', title: null, body: 'Sent to Claude Code — resuming session…', is_error: false, timestamp_ms: '1700000000000' },
    ];
    const incoming = [
      { id: 'cc-1-10-0', role: 'User', title: null, body: '[Operator steering via Engram]: run cargo test', is_error: false, timestamp_ms: '1700000005000' },
    ];
    const merged = mergeTranscriptEntries(existing, incoming);
    expect(merged.map(e => e.id)).toEqual(['cc-1-10-0']);

    // Outside 120s window: keep temporary entry so distinct later turns aren't dropped.
    const lateIncoming = [
      { id: 'cc-1-20-0', role: 'User', title: null, body: 'run cargo test', is_error: false, timestamp_ms: '1700000150000' },
    ];
    const mergedLate = mergeTranscriptEntries(existing, lateIncoming);
    expect(mergedLate.map(e => e.id)).toEqual([`steer-${cmdId}`, `steer-status-${cmdId}`, 'cc-1-20-0']);
  });

  test('renders prose and Question gates with rich Markdown while preserving command pre blocks', () => {
    const proseGate = renderDecisionGateCard({
      gate_id: 'g-prose',
      kind: 'Question',
      summary: 'Stop · **Next:** confirm `cd10ab0` deploy?\n- **Tests:** passed',
      state: 'pending',
    }) as unknown as MockElement;
    const proseEl = walk(proseGate).find(n => (n.attrs.class || '').includes('ds-rc-gate-prose'));
    expect(proseEl).toBeDefined();
    expect(walk(proseGate).some(n => (n.attrs.class || '').includes('ds-rc-gate-cmd'))).toBe(false);
    expect(proseEl!.textContent).toContain('Next:');
    expect(proseEl!.textContent).not.toContain('**');
    expect(proseEl!.textContent).not.toContain('Stop · ');

    const cmdGate = renderDecisionGateCard({
      gate_id: 'g-cmd',
      kind: 'Permission',
      summary: 'Bash · cargo test --workspace',
      state: 'pending',
    }) as unknown as MockElement;
    const cmdEl = walk(cmdGate).find(n => (n.attrs.class || '').includes('ds-rc-gate-cmd'));
    expect(cmdEl).toBeDefined();
    expect(cmdEl!.textContent).toBe('Bash · cargo test --workspace');
  });
});

describe('multi-host fleet switcher, SSH bootstrap, and Cloud Computer management', () => {
  test('validateSshTarget accepts RFC-safe user@host and rejects shell injection vectors', () => {
    expect(validateSshTarget('ani@dev-box.example.com')).toEqual({
      ok: true,
      target: 'ani@dev-box.example.com',
      user: 'ani',
      host: 'dev-box.example.com',
    });
    expect(validateSshTarget('deploy_1@192.0.2.10')).toMatchObject({ ok: true, target: 'deploy_1@192.0.2.10' });
    expect(validateSshTarget('  ops@box-1.internal  ')).toMatchObject({ ok: true, target: 'ops@box-1.internal' });

    const rejected = [
      '',
      '   ',
      '-oProxyCommand=evil@host',
      'ani@host; rm -rf /',
      'ani@$(whoami).example.com',
      '$(id)@example.com',
      'ani@`id`.example.com',
      "ani@host'quote",
      'ani@host"double',
      'ani@host | nc evil 4444',
      'ani@host && id',
      'ani host@example.com',
      'ani@bad host.com',
      'no-at-sign.example.com',
      'a@b@example.com',
      'ani@-leading-dash.com',
      'ani@trailing-dash-.com',
      'ani@double..dot.com',
      'ani@.leading-dot.com',
      'ani@host:22',
      'ani@host/path',
      'ani@999.0.0.1',
      '.@host.com',
      '..@host.com',
    ];
    for (const input of rejected) {
      expect(validateSshTarget(input).ok).toBe(false);
    }
  });

  test('buildSshBootstrapCommand returns shell-quoted command and rejects invalid label or relay URL', () => {
    const ok = buildSshBootstrapCommand({
      target: 'ani@box-1.example.com',
      label: 'build box 1',
      relayUrl: 'wss://relay.engram.example/ws',
    });
    expect(ok.ok).toBe(true);
    expect(ok.command).toBe(
      "scripts/edith-host-add.sh 'ani@box-1.example.com' --label 'build box 1' --relay 'wss://relay.engram.example/ws'",
    );
    expect(ok.cliCommand).toBe(
      "engramd host-bootstrap 'ani@box-1.example.com' --label 'build box 1' --relay 'wss://relay.engram.example/ws'",
    );

    expect(buildSshBootstrapCommand({ target: 'ani@box; rm -rf /' }).ok).toBe(false);
    expect(buildSshBootstrapCommand({ target: 'ani@box', label: 'bad;id' }).ok).toBe(false);
    expect(buildSshBootstrapCommand({ target: 'ani@box', relayUrl: 'http://relay.example/ws' }).ok).toBe(false);
    expect(buildSshBootstrapCommand({ target: 'ani@box', relayUrl: 'ws://relay.example/ws' }).ok).toBe(false);
    expect(buildSshBootstrapCommand({ target: 'ani@box', relayUrl: 'wss://user:pass@relay.example/ws' }).ok).toBe(false);
    expect(buildSshBootstrapCommand({ target: 'ani@box', relayUrl: 'wss://relay.example/ws?tok=1' }).ok).toBe(false);
  });

  test('validateCloudRepoUrl enforces HTTPS public hosts only', () => {
    expect(validateCloudRepoUrl('')).toEqual({ ok: true, repoUrl: null });
    expect(validateCloudRepoUrl('https://github.com/org/repo')).toEqual({
      ok: true,
      repoUrl: 'https://github.com/org/repo',
    });
    for (const bad of [
      'http://github.com/org/repo',
      'ssh://git@github.com/org/repo',
      'file:///etc/passwd',
      'https://user:pass@github.com/org/repo',
      'https://localhost/repo',
      'https://127.0.0.1/repo',
      'https://10.0.0.5/repo',
      'https://172.16.1.1/repo',
      'https://192.168.1.5/repo',
      'https://169.254.169.254/latest/meta-data',
      'https://[::1]/repo',
      'https://dev.local/repo',
      'https://box.internal/repo',
    ]) {
      expect(validateCloudRepoUrl(bad).ok).toBe(false);
    }
  });

  test('normalizeCloudHost whitelists fields, preserves multiline instructions, and rejects invalid rows', () => {
    const host = normalizeCloudHost({
      id: 'host-cloud-1',
      label: 'Cloud Runner 1',
      provider: 'cloudrun',
      region: 'us-central1',
      status: 'stopped',
      relay_host_id: 'relay-abc',
      repo_url: 'https://github.com/ani/engram',
      idle_timeout_sec: 1800,
      provisioning_mode: 'manual_docker',
      instructions: 'docker run --rm -e EDITH_HOST_KIND=cloud \\\n  ghcr.io/ani/engram-host:latest',
      apiToken: 'must-be-dropped',
    });
    expect(host).not.toBeNull();
    expect(host!.hostKind).toBe('cloud');
    expect(host!.relayHostId).toBe('relay-abc');
    expect(host!.repoUrl).toBe('https://github.com/ani/engram');
    expect(host!.provisioningMode).toBe('manual_docker');
    expect(host!.instructions).toContain('docker run');
    expect(host!.instructions).toContain('\n');
    expect('apiToken' in (host as unknown as Record<string, unknown>)).toBe(false);

    expect(normalizeCloudHost(null)).toBeNull();
    expect(normalizeCloudHost({ id: '', label: 'x', provider: 'cloudrun' })).toBeNull();
    expect(normalizeCloudHost({ id: 'h1', label: 'x', provider: 'unknown_provider' })).toBeNull();
    expect(normalizeCloudHost({ id: 'h1', label: '', provider: 'linux' })).toBeNull();
    expect(normalizeCloudHost({ id: 'h1', label: 'x', provider: 'mac', status: 'mystery' })?.status).toBe('stopped');
  });

  test('renderHostSwitcher renders icons, status dots, active state, and zero inline styles', () => {
    const hosts = buildFleetHosts({
      bindings: {
        'dev-mac': { deviceId: 'dev-mac', label: 'Mac Studio', hostKind: 'mac', relayUrl: 'wss://relay.example/ws', routingId: '11'.repeat(32) },
      },
      cloudHosts: [
        { id: 'ch-1', label: 'Cloud Box', provider: 'cloudrun', region: 'us-central1', status: 'running' },
        { id: 'ssh-1', label: 'Debian Dev', provider: 'ssh_host', status: 'sleeping' },
      ],
      liveDeviceId: 'dev-mac',
      connectionState: 'connected',
      selectedHostId: 'dev-mac',
    });
    expect(hosts.map(h => h.id)).toEqual(['dev-mac', 'ch-1', 'ssh-1']);

    const picked: string[] = [];
    let added = 0;
    const bar = renderHostSwitcher(hosts, 'dev-mac', {
      onSelectHost: h => picked.push(h.id),
      onAddHost: () => { added += 1; },
    }) as unknown as MockElement;
    const allNodes = walk(bar);
    for (const el of allNodes) {
      expect(el.getAttribute('style')).toBeNull();
    }

    const macChip = allNodes.find(n => n.getAttribute('data-host-id') === 'dev-mac')!;
    const cloudChip = allNodes.find(n => n.getAttribute('data-host-id') === 'ch-1')!;
    const sshChip = allNodes.find(n => n.getAttribute('data-host-id') === 'ssh-1')!;
    expect(macChip.getAttribute('aria-pressed')).toBe('true');
    expect(cloudChip.getAttribute('aria-pressed')).toBe('false');
    expect(walk(macChip).some(n => n.getAttribute('data-icon') === 'command')).toBe(true);
    expect(walk(cloudChip).some(n => n.getAttribute('data-icon') === 'cloud')).toBe(true);
    expect(walk(sshChip).some(n => n.getAttribute('data-icon') === 'terminal')).toBe(true);
    expect(walk(cloudChip).some(n => (n.attrs.class || '').includes('ds-rc-host-dot') && n.getAttribute('data-status') === 'running')).toBe(true);

    cloudChip.dispatch('click');
    allNodes.find(n => n.getAttribute('data-action') === 'add-host')!.dispatch('click');
    expect(picked).toEqual(['ch-1']);
    expect(added).toBe(1);
  });

  test('renderAddHostDialog exposes 3 accessible keyboard-navigable tabs, live SSH validation, and zero inline styles', () => {
    const tabChanges: string[] = [];
    const dialog = renderAddHostDialog({
      initialTab: 'pair',
      sshDraft: { target: 'ani@box.example.com', label: 'box-1', relayUrl: 'wss://relay.example/ws' },
      state: {
        cloudRunnerConfigured: false,
        cloudHostsLoading: false,
        cloudHostsError: '',
        cloudHosts: [],
        cloudInstructions: 'docker run --rm ghcr.io/ani/engram-host:latest',
      },
      onTabChange: t => tabChanges.push(t),
    }) as unknown as MockElement;
    const nodes = walk(dialog);
    for (const el of nodes) {
      expect(el.getAttribute('style')).toBeNull();
    }

    const tablist = nodes.find(n => n.getAttribute('role') === 'tablist');
    expect(tablist).toBeDefined();
    const tabs = nodes.filter(n => n.getAttribute('role') === 'tab');
    const panels = nodes.filter(n => n.getAttribute('role') === 'tabpanel');
    expect(tabs.length).toBe(3);
    expect(panels.length).toBe(3);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(panels[0].hidden).toBe(false);
    expect(panels[1].hidden).toBe(true);

    // ArrowRight moves Pair -> SSH
    tabs[0].dispatch('keydown', { key: 'ArrowRight' });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(panels[1].hidden).toBe(false);
    expect(panels[0].hidden).toBe(true);
    expect(tabChanges.at(-1)).toBe('ssh');

    // Valid SSH draft renders copyable command
    expect(panels[1].textContent).toContain('scripts/edith-host-add.sh');
    expect(panels[1].textContent).toContain('engramd host-bootstrap');

    // Injection attempt triggers inline validation error and hides command output
    const targetInput = nodes.find(n => n.getAttribute('data-field') === 'ssh-target')!;
    targetInput.value = 'ani@box; rm -rf /';
    targetInput.dispatch('input');
    expect(targetInput.getAttribute('aria-invalid')).toBe('true');
    expect(panels[1].textContent).not.toContain('scripts/edith-host-add.sh');

    // ArrowRight moves SSH -> Cloud, ArrowLeft moves back
    tabs[1].dispatch('keydown', { key: 'ArrowRight' });
    expect(tabs[2].getAttribute('aria-selected')).toBe('true');
    expect(panels[2].hidden).toBe(false);
    expect(panels[2].textContent).toContain('Cloud runner not configured');
    expect(panels[2].textContent).toContain('docker run --rm ghcr.io/ani/engram-host:latest');
    expect(panels[2].textContent).toContain('No cloud hosts yet');
    tabs[2].dispatch('keydown', { key: 'ArrowLeft' });
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
  });

  test('Cloud Computer CRUD handles runnerConfigured: false truthfully, wake/sleep/terminate, and API errors', async () => {
    const requests: Array<{ url: string; method: string; csrf: string | null }> = [];
    let nextStatus = 200;
    const hostStore = new Map<string, Record<string, unknown>>();
    const client = createRemoteControlClient({
      apiFetch: async (url: string, init: RequestInit = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        const headers = (init.headers || {}) as Record<string, string>;
        requests.push({ url, method, csrf: headers['X-Engram-Console'] || null });

        if (nextStatus !== 200) {
          return {
            ok: false,
            status: nextStatus,
            json: async () => ({ error: nextStatus === 503 ? 'runner offline' : 'denied' }),
          };
        }
        if (url === '/api/remote/hosts' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ ok: true, runnerConfigured: false, hosts: [...hostStore.values()], pairedHosts: [] }),
          };
        }
        if (url === '/api/remote/hosts' && method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          const created = {
            id: 'ch-1',
            label: body.label,
            provider: body.provider,
            region: body.region || 'us-central1',
            status: 'stopped',
            repoUrl: body.repoUrl || null,
            provisioningMode: 'manual_docker',
            instructions: 'docker run --rm ghcr.io/ani/engram-host:latest',
          };
          hostStore.set(created.id, created);
          return {
            ok: true,
            status: 201,
            json: async () => ({
              ok: true,
              runnerConfigured: false,
              provisioningMode: 'manual_docker',
              instructions: created.instructions,
              host: created,
            }),
          };
        }
        if (url === '/api/remote/hosts/ch-1/wake' && method === 'POST') {
          const updated = { ...hostStore.get('ch-1')!, status: 'running', message: 'Host woke up.' };
          hostStore.set('ch-1', updated);
          return { ok: true, status: 200, json: async () => ({ ok: true, runnerConfigured: true, host: updated, message: 'Host woke up.' }) };
        }
        if (url === '/api/remote/hosts/ch-1/sleep' && method === 'POST') {
          const updated = { ...hostStore.get('ch-1')!, status: 'sleeping', message: 'Host sleeping.' };
          hostStore.set('ch-1', updated);
          return { ok: true, status: 200, json: async () => ({ ok: true, runnerConfigured: true, host: updated, message: 'Host sleeping.' }) };
        }
        if (url === '/api/remote/hosts/ch-1' && method === 'DELETE') {
          hostStore.delete('ch-1');
          return { ok: true, status: 200, json: async () => ({ ok: true, id: 'ch-1', terminated: true }) };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    // Initial fetch
    const fetched = await client.fetchCloudHosts();
    expect(fetched.ok).toBe(true);
    expect(client.getState().cloudRunnerConfigured).toBe(false);
    expect(client.getState().cloudHosts).toEqual([]);

    // Create with runnerConfigured: false keeps truthful 'stopped' status + instructions
    const created = await client.createCloudHost({
      label: 'Build VM',
      provider: 'cloudrun',
      region: 'us-east1',
      repoUrl: 'https://github.com/ani/engram',
    });
    expect(created.ok).toBe(true);
    expect(created.runnerConfigured).toBe(false);
    expect(created.host?.status).toBe('stopped');
    expect(client.getState().cloudInstructions).toContain('docker run');
    expect(client.getState().hosts.some(h => h.id === 'ch-1' && h.status === 'stopped')).toBe(true);

    // Reject invalid repo URL before hitting network
    const badCreate = await client.createCloudHost({ label: 'Bad', provider: 'cloudrun', repoUrl: 'http://localhost/x' });
    expect(badCreate.ok).toBe(false);

    // Wake -> Sleep -> Terminate
    const woke = await client.wakeCloudHost('ch-1');
    expect(woke.ok).toBe(true);
    expect(client.getState().cloudHosts[0].status).toBe('running');

    const slept = await client.sleepCloudHost('ch-1');
    expect(slept.ok).toBe(true);
    expect(client.getState().cloudHosts[0].status).toBe('sleeping');

    // Render dialog with populated host and check Wake + Terminate buttons and zero inline styles
    const dialog = renderAddHostDialog({
      initialTab: 'cloud',
      state: client.getState(),
    }) as unknown as MockElement;
    for (const el of walk(dialog)) expect(el.getAttribute('style')).toBeNull();
    expect(dialog.textContent).toContain('Build VM');
    expect(dialog.textContent).toContain('Sleeping');
    expect(walk(dialog).some(n => n.getAttribute('data-action') === 'wake-cloud-host')).toBe(true);
    expect(walk(dialog).some(n => n.getAttribute('data-action') === 'terminate-cloud-host')).toBe(true);

    // Select cloud host without binding returns requiresPairing and never falsely switches active live host
    const sel = await client.selectHost('ch-1');
    expect(sel.ok).toBe(true);
    expect(sel.requiresPairing).toBe(true);
    expect(client.getState().selectedHostId).toBeNull();

    // Terminate removes host
    const term = await client.terminateCloudHost('ch-1');
    expect(term.ok).toBe(true);
    expect(client.getState().cloudHosts).toEqual([]);
    expect(client.getState().selectedHostId).toBeNull();

    // Verify CSRF header sent on all mutating calls
    for (const req of requests.filter(r => r.method !== 'GET')) {
      expect(req.csrf).toBe('1');
    }

    // Graceful 401/403/503 errors
    for (const status of [401, 403, 503]) {
      nextStatus = status;
      const errRes = await client.fetchCloudHosts();
      expect(errRes.ok).toBe(false);
      expect(errRes.status).toBe(status);
      expect(client.getState().cloudHostsError.length).toBeGreaterThan(0);
    }

    client.dispose();
  });
});

describe('remote session spawn and cross-host handoff', () => {
  test('validateCustomSpawnPath mirrors CustomPath.validate rules exactly', () => {
    const home = '/Users/ani';
    expect(validateCustomSpawnPath('', home)).toMatchObject({ ok: false, issue: 'empty' });
    expect(validateCustomSpawnPath('   ', home)).toMatchObject({ ok: false, issue: 'empty' });
    expect(validateCustomSpawnPath('repos/engram', home)).toMatchObject({ ok: false, issue: 'notAbsolute' });
    expect(validateCustomSpawnPath('~/repos/engram', null)).toMatchObject({ ok: false, issue: 'unknownHome' });
    expect(validateCustomSpawnPath('~/repos/engram/', home)).toEqual({ ok: true, path: '/Users/ani/repos/engram' });
    expect(validateCustomSpawnPath('/Users/ani//repos/./engram', home)).toMatchObject({ ok: false, issue: 'traversal' });
    expect(validateCustomSpawnPath('/Users/ani/repos/../secret', home)).toMatchObject({ ok: false, issue: 'traversal' });
    expect(validateCustomSpawnPath('/Users/ani/repos/\x00bad', home)).toMatchObject({ ok: false, issue: 'invalidCharacters' });
    expect(validateCustomSpawnPath('/Users/ani/repos/\u202ebad', home)).toMatchObject({ ok: false, issue: 'invalidCharacters' });
    expect(validateCustomSpawnPath('/etc/passwd', home)).toMatchObject({ ok: false, issue: 'outsideHome' });
    expect(validateCustomSpawnPath('/Users/ani', home)).toMatchObject({ ok: false, issue: 'outsideHome' });
    expect(validateCustomSpawnPath(`/Users/ani/${'a'.repeat(1020)}`, home)).toMatchObject({ ok: false, issue: 'tooLong' });
    expect(validateCustomSpawnPath('/Users/ani/code/engram/', home)).toEqual({ ok: true, path: '/Users/ani/code/engram' });
    expect(validateCustomSpawnPath('/opt/shared/repo', null)).toEqual({ ok: true, path: '/opt/shared/repo' });

    expect(inferHomeFromCatalog({ repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 1 }] })).toBe('/Users/ani');
    expect(inferHomeFromCatalog({ repos: [{ id: '0123456789abcdef', name: 'app', path: '/home/dev/app', lastActiveMs: 1 }] })).toBe('/home/dev');
    expect(inferHomeFromCatalog({ repos: [{ id: '0123456789abcdef', name: 'srv', path: '/srv/app', lastActiveMs: 1 }] })).toBeNull();
  });

  test('decodeSpawnResult validates commandId, sessionId safety, and maps SpawnFailure codes', () => {
    const cmdHex = 'ab'.repeat(16);
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex.toUpperCase(), ok: true, sessionId: 'sess-42' }))).toEqual({
      commandId: cmdHex,
      ok: true,
      sessionId: 'sess-42',
      errorCode: null,
      error: null,
    });
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: true, sessionId: 'edith-host' }))).toBeNull();
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: true, sessionId: '' }))).toBeNull();
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: true, sessionId: 'a'.repeat(97) }))).toBeNull();
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: true, sessionId: 'bad\x1bsess' }))).toBeNull();
    expect(decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: true, sessionId: 'café' }))).toBeNull();
    expect(decodeSpawnResult(JSON.stringify({ commandId: 'short', ok: false, error: 'rate_limited' }))).toBeNull();
    expect(decodeSpawnResult('x'.repeat(4097))).toBeNull();

    for (const code of ['rate_limited', 'agent_unavailable', 'repo_not_allowed', 'limit_reached', 'spawn_failed', 'not_permitted'] as const) {
      const decoded = decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: false, error: code }));
      expect(decoded).toEqual({
        commandId: cmdHex,
        ok: false,
        sessionId: null,
        errorCode: code,
        error: SPAWN_FAILURE_MESSAGES[code],
      });
    }
    const unknown = decodeSpawnResult(JSON.stringify({ commandId: cmdHex, ok: false, error: 'future_code' }));
    expect(unknown?.errorCode).toBe('unknown');
    expect(unknown?.error).toBe(SPAWN_FAILURE_MESSAGES.unknown);
  });

  test('spawnSession encodes Control.Spawn on edith-host, delivers pendingPrompt via Steer, and handles refreshHostCatalog + Control.Handoff over real WASM', async () => {
    const wasm = await import('./vendor/edith-proto-wasm/edith_proto.js');
    wasm.initSync({ module: readFileSync(new URL('./vendor/edith-proto-wasm/edith_proto_bg.wasm', import.meta.url)) });
    const host = x25519Keypair();
    const responder = createNoiseResponder(host);
    const routingId = '55'.repeat(32);
    const client = createRemoteControlClient({
      keyScope: 'test-live-spawn',
      wasmLoader: async () => wasm,
      apiFetch: async (url: string) => ({
        ok: url === '/api/remote/relay-token',
        json: async () => ({ token: 'test-token' }),
      }),
    });
    const socket = new FakeWebSocket('ws://localhost:9292/ws');
    let created!: () => void;
    const ready = new Promise<void>(resolve => { created = resolve; });
    const connecting = client.connectLive({
      deviceId: '66'.repeat(16),
      relayUrl: socket.url,
      routingId,
      hostX25519PubHex: bytesToHex(host.pubRaw),
      hostEd25519PubHex: '77'.repeat(32),
      webSocketFactory: () => { created(); return socket as unknown as WebSocket; },
    });
    await ready;
    socket.emit('open', {});
    const incoming = (index: number) => {
      const frame = decodeRelayMsg(socket.sent[index]);
      if (frame.type !== 'Packet') throw new Error('expected relay packet');
      return frame.ciphertext;
    };
    let seq = 0n;
    const deliver = (ciphertext: Uint8Array) => {
      const packet = encodeRelayMsg({
        type: 'Packet',
        header: { routing_id: hexToBytes(routingId), session_epoch: 10n, seq: ++seq, flags: 0 },
        ciphertext,
      });
      socket.emit('message', { data: packet });
    };
    const sendHostEvent = (sessionId: string, event: object) => {
      const hex = wasm.encode_envelope_hex(JSON.stringify({
        session_id: sessionId,
        session_epoch: '10',
        seq: String(seq),
        timestamp_ms: String(Date.now()),
        body: { Event: event },
      }), 'RichMobile');
      deliver(responder.encrypt(hexToBytes(hex)));
    };
    let nextCommand = 2;
    const readCommand = () => JSON.parse(wasm.decode_envelope_json(
      bytesToHex(responder.decrypt(incoming(nextCommand++))), 'RichMobile',
    ));

    deliver(responder.respond(incoming(1)).msg2);
    expect(readCommand().body).toBe('Ping');
    sendHostEvent('edith-host', {
      Output: {
        Text: '\x1eedith-host-catalog:' + JSON.stringify({
          v: 1,
          host: 'Studio Mac',
          hostKind: 'mac',
          caps: 0x07, // missing SPAWN (0x10)
          agents: [{ id: 'claude', label: 'Claude Code', installed: true, wrapped: false }],
          repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 100 }],
        }),
      },
    });
    expect((await connecting).ok).toBe(true);

    // Refused when host catalog lacks SPAWN cap
    expect(canSpawnSessions(client.getState())).toBe(false);
    const denied = client.spawnSession({
      agentId: 'claude',
      cwd: '/Users/ani/code/engram',
      repoId: '0123456789abcdef',
      initialPrompt: 'Fix the failing test',
    });
    expect(denied.ok).toBe(false);
    expect(denied.reason).toBe('not_permitted');

    // refreshHostCatalog sends Control.RequestSnapshot on edith-host
    const refreshRes = client.refreshHostCatalog();
    expect(refreshRes.ok).toBe(true);
    const snapCmd = readCommand();
    expect(snapCmd.session_id).toBe('edith-host');
    expect(snapCmd.body?.Control?.RequestSnapshot?.command_id).toHaveLength(16);

    // Now host grants SPAWN capability (0x10)
    sendHostEvent('edith-host', {
      Output: {
        Text: '\x1eedith-host-catalog:' + JSON.stringify({
          v: 1,
          host: 'Studio Mac',
          hostKind: 'mac',
          caps: 0x1f,
          agents: [
            { id: 'claude', label: 'Claude Code', installed: true, wrapped: false },
            { id: 'codex', label: 'Codex', installed: false, wrapped: false },
          ],
          repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 100 }],
        }),
      },
    });
    expect(canSpawnSessions(client.getState())).toBe(true);

    // 1. Spawn failure result updates spawnState with human message
    const failSpawn = client.spawnSession({
      agentId: 'claude',
      cwd: '/Users/ani/code/engram',
      repoId: '0123456789abcdef',
      initialPrompt: 'Never put this in argv',
    });
    expect(failSpawn.ok).toBe(true);
    expect(client.getState().spawnState.phase).toBe('starting');
    const failCmd = readCommand();
    expect(failCmd.session_id).toBe('edith-host');
    expect(failCmd.body.Control.Spawn.operation).toEqual({
      harness: 'claude',
      tool_name: 'Spawn',
      argv: ['claude'],
      cwd: '/Users/ani/code/engram',
      repo: '0123456789abcdef',
      target_path: null,
      content_sha256: null,
      env_delta: [],
    });
    sendHostEvent('edith-host', {
      Output: {
        Text: '\x1eedith-spawn-result:' + JSON.stringify({
          commandId: failSpawn.commandId,
          ok: false,
          error: 'rate_limited',
        }),
      },
    });
    expect(client.getState().spawnState.phase).toBe('failed');
    expect(client.getState().spawnState.error).toBe(SPAWN_FAILURE_MESSAGES.rate_limited);

    // 2. Spawn success result before Status selects new session and delivers pendingPrompt via Steer once Status arrives
    const okSpawn = client.spawnSession({
      agentId: 'claude',
      cwd: '/Users/ani/code/engram',
      repoId: '0123456789abcdef',
      initialPrompt: 'Run cargo test and report failures',
    });
    expect(okSpawn.ok).toBe(true);
    const spawnEnv = readCommand();
    expect(spawnEnv.body.Control.Spawn.operation.argv).toEqual(['claude']);
    sendHostEvent('edith-host', {
      Output: {
        Text: '\x1eedith-spawn-result:' + JSON.stringify({
          commandId: okSpawn.commandId,
          ok: true,
          sessionId: 'spawned-1',
        }),
      },
    });
    expect(client.getState().spawnState).toMatchObject({ phase: 'succeeded', sessionId: 'spawned-1' });
    // Status arrives for spawned-1 as LivePty (actual spawned holder tier) -> auto-selected & Steer sent!
    sendHostEvent('spawned-1', { Status: { tier: 'LivePty', status: 'Running' } });
    expect(client.getState().activeSessionId).toBe('spawned-1');
    expect(client.getState().sessions.find(s => s.id === 'spawned-1')?.tier).toBe('LivePty');
    const steerCmd = readCommand();
    expect(steerCmd.session_id).toBe('spawned-1');
    expect(steerCmd.body.Control.Steer.text).toBe('Run cargo test and report failures');

    // 3. Live handoffSession on LivePty sends Control.Handoff over Noise IK and tracks commandId separately from handoffId
    const handoffRes = client.handoffSession('spawned-1', 'cloud-box-1');
    expect(handoffRes.ok).toBe(true);
    expect(handoffRes.mode).toBe('live_control');
    const handoffCmd = readCommand();
    expect(handoffCmd.session_id).toBe('spawned-1');
    expect(handoffCmd.body.Control.Handoff.target).toBe('cloud-box-1');
    expect(client.getState().handoffState).toMatchObject({
      phase: 'transferring',
      handoffId: null,
      commandId: handoffRes.commandId,
      sessionId: 'spawned-1',
      targetHostId: 'cloud-box-1',
      mode: 'live_control',
    });

    // 4. Missing SPAWN capability on live session refuses handoff instead of silently posting metadata fallback
    sendHostEvent('edith-host', {
      Output: {
        Text: '\x1eedith-host-catalog:' + JSON.stringify({
          v: 1,
          host: 'Studio Mac',
          hostKind: 'mac',
          caps: 0x07, // no SPAWN
          agents: [{ id: 'claude', label: 'Claude Code', installed: true, wrapped: false }],
          repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 100 }],
        }),
      },
    });
    const blockedHandoff = client.handoffSession('spawned-1', 'cloud-box-1');
    expect(blockedHandoff).toMatchObject({
      ok: false,
      reason: 'not_permitted',
      error: SPAWN_FAILURE_MESSAGES.not_permitted,
    });

    client.dispose();
  });

  test('New session button, modal validation/loading/error states, and zero inline styles', async () => {
    const client = createRemoteControlClient({ apiFetch: async () => ({ ok: false, status: 404 }) });
    await client.loadDemoSessions();
    const view = remoteControlView({ client: { ...client, init: async () => {} } });
    const root = view.element as unknown as MockElement;
    const newBtn = walk(root).find(el => el.getAttribute('data-action') === 'new-session')!;
    expect(newBtn).toBeDefined();
    expect(newBtn.disabled).toBe(true);
    expect(root.textContent).toContain('Connect a paired host to start a new session.');

    // Render New Session dialog with catalog, custom path toggle, loading, and error states
    const submitted: any[] = [];
    const dialog = renderNewSessionDialog({
      state: {
        hostCatalog: {
          host: 'Studio Mac',
          caps: 0x1f,
          agents: [
            { id: 'claude', label: 'Claude Code', installed: true, wrapped: false },
            { id: 'codex', label: 'Codex', installed: false, wrapped: false },
          ],
          repos: [
            { id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 1 },
          ],
        },
        spawnState: { phase: 'failed', commandId: 'aa'.repeat(16), pendingPrompt: '', sessionId: null, error: SPAWN_FAILURE_MESSAGES.repo_not_allowed },
      },
      draft: { agentId: 'claude', repoId: '0123456789abcdef', useCustomPath: false, customPath: '', initialPrompt: '' },
      onSubmit: payload => submitted.push(payload),
    }) as unknown as MockElement;

    for (const el of walk(dialog)) expect(el.getAttribute('style')).toBeNull();
    expect(dialog.textContent).toContain('Could not start session');
    expect(dialog.textContent).toContain(SPAWN_FAILURE_MESSAGES.repo_not_allowed);
    const options = walk(dialog).filter(el => el.tag === 'option');
    expect(options.find(o => o.getAttribute('value') === 'codex')?.disabled).toBe(true);

    // Toggle custom path on and test live validation
    const toggle = walk(dialog).find(el => el.getAttribute('data-action') === 'toggle-custom-path')!;
    const pathInput = walk(dialog).find(el => el.getAttribute('data-field') === 'spawn-custom-path')!;
    const submitBtn = walk(dialog).find(el => el.getAttribute('data-action') === 'submit-new-session')!;
    toggle.checked = true;
    toggle.dispatch('change');
    expect(submitBtn.disabled).toBe(true);
    pathInput.value = '/etc/passwd';
    pathInput.dispatch('input');
    expect(pathInput.getAttribute('aria-invalid')).toBe('true');
    expect(dialog.textContent).toContain('Choose a folder under your home folder.');
    expect(submitBtn.disabled).toBe(true);

    pathInput.value = '~/code/other';
    pathInput.dispatch('input');
    expect(pathInput.getAttribute('aria-invalid')).toBeNull();
    expect(submitBtn.disabled).toBe(false);
    walk(dialog).find(el => el.getAttribute('data-form') === 'new-session')!.dispatch('submit');
    expect(submitted).toEqual([{
      agentId: 'claude',
      cwd: '/Users/ani/code/other',
      repoId: null,
      initialPrompt: '',
    }]);

    // Loading state disables submit and shows Starting…
    const loadingDialog = renderNewSessionDialog({
      state: {
        hostCatalog: {
          host: 'Studio Mac',
          caps: 0x1f,
          agents: [{ id: 'claude', label: 'Claude Code', installed: true, wrapped: false }],
          repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/ani/code/engram', lastActiveMs: 1 }],
        },
        spawnState: { phase: 'starting', commandId: 'bb'.repeat(16), pendingPrompt: '', sessionId: null, error: '' },
      },
    }) as unknown as MockElement;
    const loadingBtn = walk(loadingDialog).find(el => el.getAttribute('data-action') === 'submit-new-session')!;
    expect(loadingBtn.disabled).toBe(true);
    expect(loadingBtn.textContent).toContain('Starting…');

    view.dispose();
    client.dispose();
  });

  test('handoffSession blocks demo POST, enforces canonical hostId, polls pending handoffs, and guards dialog submit', async () => {
    let resolveStaleList!: (val: any) => void;
    let postedBodies: any[] = [];
    let listCalls = 0;
    const requests: Array<{ url: string; method: string; csrf: string | null }> = [];
    const client = createRemoteControlClient({
      apiFetch: async (url: string, init: RequestInit = {}) => {
        const method = String(init.method || 'GET').toUpperCase();
        const headers = (init.headers || {}) as Record<string, string>;
        requests.push({ url, method, csrf: headers['X-Engram-Console'] || null });
        if (url === '/api/remote/hosts' && method === 'GET') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              runnerConfigured: true,
              hosts: [
                { id: 'mac-host', label: 'Studio Mac', provider: 'mac', status: 'running' },
                { id: 'cloud-1', label: 'Cloud Box', provider: 'cloudrun', region: 'us-central1', status: 'running' },
              ],
            }),
          };
        }
        if (url.startsWith('/api/remote/handoffs') && method === 'GET') {
          listCalls += 1;
          if (listCalls === 1) {
            return new Promise(resolve => { resolveStaleList = resolve; });
          }
          return {
            ok: true,
            status: 200,
            json: async () => ({
              ok: true,
              handoffs: [{
                id: 'ho-new',
                sourceHostId: 'mac-host',
                targetHostId: 'cloud-1',
                sourceSessionId: 'real-sess-1',
                harness: 'claude-code',
                status: 'running',
              }],
            }),
          };
        }
        if (url === '/api/remote/handoffs' && method === 'POST') {
          const body = JSON.parse(String(init.body || '{}'));
          postedBodies.push(body);
          return {
            ok: true,
            status: 201,
            json: async () => ({
              ok: true,
              handoff: {
                id: 'ho-new',
                sourceHostId: body.sourceHostId,
                targetHostId: body.targetHostId,
                sourceSessionId: body.sourceSessionId,
                harness: body.harness,
                status: 'running',
              },
            }),
          };
        }
        return { ok: false, status: 404, json: async () => ({}) };
      },
    });

    await client.loadDemoSessions();
    await client.fetchCloudHosts();
    expect(client.getState().hosts.length).toBe(2);

    // Demo/example sessions must stay local preview only — never POST /api/remote/handoffs.
    const demoRes = await client.handoffSession('demo-claude-auth', 'cloud-1');
    expect(demoRes).toMatchObject({ ok: true, exampleOnly: true, mode: 'demo_preview', targetHostId: 'cloud-1' });
    expect(postedBodies.length).toBe(0);

    // Canonical hostId stays separate from deviceId on paired hosts.
    const fleet = buildFleetHosts({
      bindings: {
        'deadbeef000000000000000000000001': {
          deviceId: 'deadbeef000000000000000000000001',
          hostId: 'mac-canonical-1',
          label: 'Mac mini',
          relayUrl: 'wss://relay.example/ws',
        },
      },
      cloudHosts: [
        { id: 'ch_cloud_1', label: 'Cloud Runner', provider: 'cloudrun', status: 'running', relayHostId: 'edith-host-legacy' },
      ],
    });
    expect(fleet[0].deviceId).toBe('deadbeef000000000000000000000001');
    expect(fleet[0].hostId).toBe('mac-canonical-1');
    expect(fleet[1].hostId).toBe('ch_cloud_1');

    // Monotonic generation guard: start stale GET, then newer explicit metadata POST finishes first.
    const staleListPromise = client.listHandoffs();
    const createRes = await client.createHandoff({
      sourceHostId: 'mac-host',
      targetHostId: 'cloud-1',
      sourceSessionId: 'real-sess-1',
      harness: 'claude-code',
      repoName: 'engram',
    });
    expect(createRes.ok).toBe(true);
    expect(createRes.mode).toBe('metadata_only');
    expect(postedBodies[0].targetHostId).toBe('cloud-1');
    expect(client.getState().handoffState).toMatchObject({
      phase: 'running',
      handoffId: 'ho-new',
      targetHostId: 'cloud-1',
      mode: 'metadata_only',
    });
    // Now stale GET resolves with old 'pending' handoff — must be ignored!
    resolveStaleList({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        handoffs: [{ id: 'ho-old', sourceHostId: 'mac-host', targetHostId: 'mac-host', sourceSessionId: 'old', status: 'pending' }],
      }),
    });
    const staleOut = await staleListPromise;
    expect(staleOut).toEqual({ ok: false, stale: true });
    expect(client.getState().handoffState.handoffId).toBe('ho-new');
    expect(client.getState().handoffState.phase).toBe('running');
    expect(requests.find(r => r.url === '/api/remote/handoffs' && r.method === 'POST')?.csrf).toBe('1');

    // View shows Running on banner with honest metadata-only label and Switch host button.
    const view = remoteControlView({ client: { ...client, init: async () => {} } });
    const root = view.element as unknown as MockElement;
    expect(root.textContent).toContain('Running on Cloud Box (metadata only)');
    expect(walk(root).some(el => el.getAttribute('data-action') === 'handoff-switch-host')).toBe(true);

    // Demo session must NOT expose real live Hand off button in the control bar.
    expect(walk(root).some(el => el.getAttribute('data-action') === 'handoff-host')).toBe(false);

    // Dialog submit guards live busy state and shows metadata-only notice + preserves inline error.
    let liveBusy = false;
    let submits = 0;
    const handoffDlg = renderHandoffDialog({
      session: { id: 'real-sess-1', label: 'Claude Code', example: false },
      hosts: fleet,
      activeHostId: 'mac-canonical-1',
      mode: 'metadata_only',
      error: 'Host rejected handoff.',
      getBusy: () => liveBusy,
      onSubmit: () => { submits += 1; liveBusy = true; },
    }) as unknown as MockElement;
    for (const el of walk(handoffDlg)) expect(el.getAttribute('style')).toBeNull();
    expect(handoffDlg.textContent).toContain('Metadata-only handoff');
    expect(handoffDlg.textContent).toContain('Host rejected handoff.');
    const form = walk(handoffDlg).find(el => el.getAttribute('data-form') === 'handoff-session')!;
    form.dispatch('submit');
    form.dispatch('submit');
    expect(submits).toBe(1);

    // Closed dialogs must stay hidden: display: grid is scoped strictly to [open].
    const css = readFileSync(new URL('./remote-control.css', import.meta.url), 'utf8');
    expect(css).toContain('.ds-rc-add-host-dialog[open]');
    expect(css).toContain('.ds-rc-new-session-dialog[open]');
    expect(css).toContain('.ds-rc-handoff-dialog[open]');
    expect(css).not.toMatch(/\.ds-rc-handoff-dialog\s*\{/);

    expect(normalizeHandoff({ id: 'h1', target_host_id: 'cloud-1', status: 'claimed', secretToken: 'drop' })?.targetHostId).toBe('cloud-1');

    view.dispose();
    client.dispose();
  });

  test('ObservedHook read-only card replaces disabled steer form and prefills Continue interactively', () => {
    const readOnlySession = {
      id: 'ro-agy-1',
      label: 'Antigravity',
      tier: 'ObservedHook',
      status: 'Running',
      repo: 'engram',
      readOnly: true,
      items: [],
      gates: [],
      surfaces: [],
      transcript: [],
    };

    // Without spawn capability: shows read-only copy, omits steer input and continue button.
    const noSpawnStream = renderCardsStream(readOnlySession, { canSpawn: false }) as unknown as MockElement;
    expect(walk(noSpawnStream).some(el => el.getAttribute('data-readonly-bar') === 'true')).toBe(true);
    expect(walk(noSpawnStream).some(el => el.tagName === 'FORM')).toBe(false);
    expect(walk(noSpawnStream).some(el => el.getAttribute('data-action') === 'continue-interactively')).toBe(false);
    for (const el of walk(noSpawnStream)) expect(el.getAttribute('style')).toBeNull();

    // When readOnlyReason is set (e.g. Mac is locked), displays it truthfully.
    const lockedStream = renderCardsStream({
      ...readOnlySession,
      readOnlyReason: 'Mac is locked — unlock to control desktop apps.',
    }, { canSpawn: false }) as unknown as MockElement;
    expect(lockedStream.textContent).toContain('Mac is locked — unlock to control desktop apps.');

    // With spawn capability: renders single-line Continue interactively button that invokes callback.
    let continued: unknown = null;
    const spawnStream = renderCardsStream(readOnlySession, {
      canSpawn: true,
      onContinueInteractively: s => { continued = s; },
    }) as unknown as MockElement;
    const btn = walk(spawnStream).find(el => el.getAttribute('data-action') === 'continue-interactively');
    expect(btn).toBeDefined();
    expect(btn!.textContent).toContain('Continue interactively');
    btn!.dispatch('click');
    expect(continued).toBe(readOnlySession);

    // Full view integration: clicking Continue interactively opens New session dialog pre-filled with matched repo and prompt.
    const baseClient = createRemoteControlClient({ fetch: async () => new Response('{}', { status: 200 }) });
    const mockState = {
      ...baseClient.getState(),
      demoMode: false,
      connectionState: 'connected',
      liveDeviceId: 'dev-1',
      deviceCaps: 31,
      activeSessionId: 'ro-agy-1',
      sessions: [readOnlySession],
      hostCatalog: {
        version: 1,
        caps: 1 << 4,
        agents: [{ id: 'claude', label: 'Claude Code', installed: true, wrapped: true }],
        repos: [{ id: '0123456789abcdef', name: 'engram', path: '/Users/dev/repos/os/engram' }],
      },
    };
    const fakeClient = {
      ...baseClient,
      init: async () => {},
      getState: () => mockState,
      subscribe: () => () => {},
      resetSpawnState: () => {},
      refreshHostCatalog: () => {},
    };
    const doc = globalThis.document as unknown as { body?: { children: MockElement[]; append: (...els: MockElement[]) => void } };
    const origBody = doc.body;
    const mockBody = {
      children: [] as MockElement[],
      append(...els: MockElement[]) { this.children.push(...els); },
    };
    doc.body = mockBody;
    try {
      const view = remoteControlView({ client: fakeClient });
      const root = view.element as unknown as MockElement;
      const viewBtn = walk(root).find(el => el.getAttribute('data-action') === 'continue-interactively');
      expect(viewBtn).toBeDefined();
      viewBtn!.dispatch('click');
      const dlg = mockBody.children.find(el => el.getAttribute('data-dialog') === 'new-session');
      expect(dlg).toBeDefined();
      const repoField = walk(dlg!).find(el => el.getAttribute('data-field') === 'spawn-repo');
      const promptField = walk(dlg!).find(el => el.getAttribute('data-field') === 'spawn-prompt');
      expect(repoField?.value).toBe('0123456789abcdef');
      expect(String(promptField?.value || '')).toContain('Continue the read-only Antigravity session in engram interactively.');
      view.dispose();
    } finally {
      doc.body = origBody;
      baseClient.dispose();
    }
  });

  test('routeSuperAgentCommand handles summary, steer, repo disambiguation, and gates', () => {
    const sessions = [
      { id: 's-agy', agent: 'antigravity', label: 'Antigravity', repo: 'engram', status: 'Running', liveActivity: { phase: 'thinking', detail: 'Checking shaders' }, gates: [] },
      { id: 's-cc-1', agent: 'claude-code', label: 'Claude Code', repo: 'commerce', status: 'WaitingPermission', gates: [{ gate_id: 'g1', state: 'pending', summary: 'Run cargo test' }] },
      { id: 's-cc-2', agent: 'claude-code', label: 'Claude Code', repo: 'inference', status: 'Idle', gates: [] },
    ];
    const sum = routeSuperAgentCommand("what's running?", sessions);
    expect(sum.kind).toBe('summary');
    expect(sum.workingCount).toBe(1);
    expect(sum.waitingCount).toBe(2);

    const steer = routeSuperAgentCommand('Tell Antigravity to run iOS tests', sessions);
    expect(steer.kind).toBe('steer');
    expect(steer.target.id).toBe('s-agy');
    expect(steer.prompt).toBe('run iOS tests');

    const disamb = routeSuperAgentCommand('ask claude on commerce to check tests', sessions);
    expect(disamb.kind).toBe('steer');
    expect(disamb.target.id).toBe('s-cc-1');

    const ambig = routeSuperAgentCommand('tell claude to check logs', sessions);
    expect(ambig.kind).toBe('ambiguous');
    expect(ambig.candidates.length).toBe(2);

    const gate = routeSuperAgentCommand('approve claude', sessions);
    expect(gate.kind).toBe('decideGate');
    expect(gate.approve).toBe(true);
    expect(gate.gate.gate_id).toBe('g1');
  });

  test('renderCardsStream shows live activity loader footer when session is working', () => {
    const stream = renderCardsStream({
      id: 's-agy',
      agent: 'antigravity',
      label: 'Antigravity',
      tier: 'NativeRpc',
      status: 'Running',
      gates: [],
      transcript: [],
      items: [],
      liveActivity: { phase: 'running_tool', detail: 'Running cargo test --workspace', tool: 'cargo test', sinceMs: Date.now() - 4000 },
    }) as unknown as MockElement;
    const footer = walk(stream).find(el => el.getAttribute('data-live-footer') === 'true');
    expect(footer).toBeDefined();
    expect(footer!.textContent).toContain('Running cargo test --workspace');
  });

  test('Super-Agent gate confirm calls selectSession + decideGate with Approve/Deny casing and Escape clears preview', async () => {
    const calls: { selected: string[]; gates: Array<[string, string, string]> } = { selected: [], gates: [] };
    const doc = globalThis.document as unknown as {
      addEventListener?: (t: string, fn: (e: unknown) => void) => void;
      removeEventListener?: (t: string, fn: (e: unknown) => void) => void;
    };
    const keyListeners: Array<(e: unknown) => void> = [];
    const origAdd = doc.addEventListener;
    const origRemove = doc.removeEventListener;
    doc.addEventListener = (t: string, fn: (e: unknown) => void) => {
      if (t === 'keydown') keyListeners.push(fn);
    };
    doc.removeEventListener = (t: string, fn: (e: unknown) => void) => {
      if (t === 'keydown') {
        const i = keyListeners.indexOf(fn);
        if (i >= 0) keyListeners.splice(i, 1);
      }
    };

    try {
      const baseClient = createRemoteControlClient({ baseUrl: 'http://127.0.0.1:0', autoReconnect: false });
      const fakeState = {
        ...baseClient.getState(),
        authState: 'ready',
        paired: true,
        sessions: [
          {
            id: 's-cc-1',
            agent: 'claude-code',
            label: 'Claude Code',
            repo: 'commerce',
            status: 'WaitingPermission',
            gates: [{ gate_id: 'g-1', state: 'pending', summary: 'Run cargo test' }],
            transcript: [],
            items: [],
          },
        ],
      };
      const fakeClient = Object.assign(Object.create(baseClient), {
        getState: () => fakeState,
        selectSession: (id: string) => { calls.selected.push(id); },
        decideGate: async (sid: string, gid: string, decision: string) => {
          calls.gates.push([sid, gid, decision]);
          return { ok: true };
        },
        init: async () => {},
        loadDevices: async () => {},
        dispose: () => {},
      });
      const view = remoteControlView({ client: fakeClient });
      const root = view.element as unknown as MockElement;
      const input = walk(root).find(el => el.getAttribute('data-draft-key') === 'super-agent-prompt');
      expect(input).toBeDefined();

      // Submit "approve claude" -> preview -> Escape clears it
      input!.value = 'approve claude';
      const form = walk(root).find(el => el.tag === 'form' && walk(el).includes(input!));
      expect(form).toBeDefined();
      form!.dispatch('submit', { preventDefault() {} });
      expect(walk(root).find(el => el.getAttribute('data-route-kind') === 'decideGate')).toBeDefined();

      for (const fn of [...keyListeners]) fn({ key: 'Escape', preventDefault() {} });
      expect(walk(root).find(el => el.getAttribute('data-route-kind') === 'decideGate')).toBeUndefined();

      // Submit "approve claude" -> Approve once -> exact 'Approve' casing + selectSession
      input!.value = 'approve claude';
      form!.dispatch('submit', { preventDefault() {} });
      const approveBtn = walk(root).find(el => el.tag === 'button' && el.textContent.trim() === 'Approve once');
      expect(approveBtn).toBeDefined();
      await approveBtn!.dispatch('click');
      expect(calls.selected).toEqual(['s-cc-1']);
      expect(calls.gates).toEqual([['s-cc-1', 'g-1', 'Approve']]);

      // Submit "deny claude" -> Deny -> exact 'Deny' casing
      input!.value = 'deny claude';
      form!.dispatch('submit', { preventDefault() {} });
      const denyBtn = walk(root).find(el => el.tag === 'button' && el.textContent.trim() === 'Deny');
      expect(denyBtn).toBeDefined();
      await denyBtn!.dispatch('click');
      expect(calls.gates).toEqual([
        ['s-cc-1', 'g-1', 'Approve'],
        ['s-cc-1', 'g-1', 'Deny'],
      ]);

      view.dispose();
      expect(keyListeners.length).toBe(0);
      baseClient.dispose();
    } finally {
      doc.addEventListener = origAdd;
      doc.removeEventListener = origRemove;
    }
  });

  test('queued steer cards pair steer-* and steer-status-* with zero inline styles and wire Send now + Cancel', () => {
    const cmdQueued = '00112233445566778899aabbccddeeff';
    const cmdSent = '11223344556677889900aabbccddeeff';
    const cmdCancelled = '22334455667788990011aabbccddeeff';
    const cmdError = '33445566778899001122aabbccddeeff';
    const sentCalls: Array<[string, string, string]> = [];
    const cancelCalls: Array<[string, string]> = [];

    const tree = renderTranscript(
      [
        { id: `steer-${cmdQueued}`, role: 'User', title: null, body: 'What’s running?', is_error: false, timestamp_ms: 1000 },
        { id: `steer-status-${cmdQueued}`, role: 'System', title: null, body: 'Queued for agent’s next tool turn', is_error: false, timestamp_ms: 1001 },
        { id: `steer-${cmdSent}`, role: 'User', title: null, body: 'Looks good, ship it', is_error: false, timestamp_ms: 1010 },
        { id: `steer-status-${cmdSent}`, role: 'System', title: null, body: 'Sent now to Antigravity on your Mac', is_error: false, timestamp_ms: 1011 },
        { id: `steer-${cmdCancelled}`, role: 'User', title: null, body: 'Hold off on deploy', is_error: false, timestamp_ms: 1020 },
        { id: `steer-status-${cmdCancelled}`, role: 'System', title: 'cancelled', body: 'Cancelled', is_error: false, timestamp_ms: 1021 },
        { id: `steer-${cmdError}`, role: 'User', title: null, body: 'Run snapshot suite', is_error: false, timestamp_ms: 1030 },
        { id: `steer-status-${cmdError}`, role: 'System', title: null, body: 'Claude Code steering turn timed out — queued for next tool turn', is_error: true, timestamp_ms: 1031 },
      ],
      { id: 'sess-agy', label: 'Antigravity' },
      {
        canSteer: true,
        onSendQueuedNow: (sid, steerId, text) => sentCalls.push([sid, steerId, text]),
        onCancelQueued: (sid, steerId) => cancelCalls.push([sid, steerId]),
      },
    ) as unknown as MockElement;

    const nodes = walk(tree);
    // Paired steer-status-* entries must not render as separate floating system notes.
    expect(nodes.filter(el => (el.attrs.class || '').includes('ds-rc-transcript-system'))).toHaveLength(0);
    // Strict CSP: zero inline styles on any rendered queued steer node.
    expect(nodes.filter(el => typeof el.attrs.style === 'string' && el.attrs.style.length > 0)).toHaveLength(0);

    const cards = nodes.filter(el => (el.attrs.class || '').includes('ds-queued-steer-card'));
    expect(cards).toHaveLength(4);
    expect(cards.map(c => c.getAttribute('data-state'))).toEqual(['queued', 'sent', 'cancelled', 'error']);

    // Queued card exposes Cancel + Send now and dispatches with exact steerId + text.
    const queuedCard = cards[0];
    const sendBtn = walk(queuedCard).find(el => el.getAttribute('data-action') === 'send-queued-now');
    const cancelBtn = walk(queuedCard).find(el => el.getAttribute('data-action') === 'cancel-queued-steer');
    expect(sendBtn?.textContent.trim()).toBe('Send now');
    expect(cancelBtn?.textContent.trim()).toBe('Cancel');
    sendBtn!.dispatch('click');
    cancelBtn!.dispatch('click');
    expect(sentCalls).toEqual([['sess-agy', cmdQueued, 'What’s running?']]);
    expect(cancelCalls).toEqual([['sess-agy', cmdQueued]]);

    // Sent and cancelled cards hide action buttons.
    expect(walk(cards[1]).filter(el => el.tag === 'button')).toHaveLength(0);
    expect(walk(cards[2]).filter(el => el.tag === 'button')).toHaveLength(0);

    // Error card exposes Retry now + Cancel.
    const retryBtn = walk(cards[3]).find(el => el.getAttribute('data-action') === 'send-queued-now');
    expect(retryBtn?.textContent.trim()).toBe('Retry now');
    retryBtn!.dispatch('click');
    expect(sentCalls[1]).toEqual(['sess-agy', cmdError, 'Run snapshot suite']);
  });

  test('client forceSendQueuedSteer and cancelQueuedSteer update status in-place without duplicating user entries', async () => {
    const client = createRemoteControlClient({
      apiFetch: async () => ({ ok: false, status: 404 }),
    });
    await client.loadDemoSessions();
    const target = client.getState().sessions.find(s => s.tier === 'NativeRpc' && !s.readOnly);
    expect(target).toBeDefined();
    client.selectSession(target!.id);

    // Seed a transcript entry so sendSteer writes into transcript directly.
    client.applyTranscriptBatch(target!.id, {
      cursor: 1,
      entries: [{ id: 'a1', role: 'Assistant', title: null, body: 'Working on build…', is_error: false, timestamp_ms: 1000 }],
    });

    const steerRes = client.sendSteer(target!.id, 'What’s running?');
    expect(steerRes.ok).toBe(true);
    const cmdHex = steerRes.commandIdHex as string;
    expect(cmdHex).toMatch(/^[0-9a-f]{32}$/);

    let updated = client.getState().sessions.find(s => s.id === target!.id)!;
    expect(updated.transcript.filter(e => e.id === `steer-${cmdHex}`)).toHaveLength(1);
    expect(updated.transcript.find(e => e.id === `steer-status-${cmdHex}`)?.body).toBe('Queued…');

    const forceRes = client.forceSendQueuedSteer(target!.id, cmdHex, 'What’s running?');
    expect(forceRes.ok).toBe(true);
    updated = client.getState().sessions.find(s => s.id === target!.id)!;
    // Still exactly one User steer entry, status updated in-place.
    expect(updated.transcript.filter(e => e.id === `steer-${cmdHex}`)).toHaveLength(1);
    expect(updated.transcript.find(e => e.id === `steer-status-${cmdHex}`)?.body).toContain('Sent now');

    const cancelRes = client.cancelQueuedSteer(target!.id, cmdHex);
    expect(cancelRes.ok).toBe(true);
    updated = client.getState().sessions.find(s => s.id === target!.id)!;
    expect(updated.transcript.filter(e => e.id === `steer-${cmdHex}`)).toHaveLength(1);
    const status = updated.transcript.find(e => e.id === `steer-status-${cmdHex}`);
    expect(status?.title).toBe('cancelled');
    expect(status?.body).toBe('Cancelled');

    client.dispose();
  });
});

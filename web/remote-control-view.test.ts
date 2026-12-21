import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { autonomySwitch, diffView, qrPairCard, taintBanner, terminalGrid } from './design-system.js';
import {
  applyTerminalPatch,
  buildDemoSessions,
  computeLocalFanOut,
  createEmptyTerminalState,
  createRemoteControlClient,
  createSigningKeyManager,
  formatDigestPrefix,
  normalizeP256LowS,
  tierMeta,
  transitionDecisionGate,
} from './remote-control-client.js';
import {
  renderDecisionGateCard,
  renderSessionStrip,
  renderTerminalPanel,
} from './remote-control-view.js';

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
  hidden = false;
  open = false;
  value = '';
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
  querySelectorAll() { return []; }
  querySelector() { return null; }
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

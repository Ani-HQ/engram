import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { executionAttentionView } from './execution-attention-view.js';
import { jobsBoardView } from './jobs-board-view.js';
import { attentionAvailability, attentionStatus, filterAttention, filterJobs, groupJobs, jobState, stableWorkOrder, workFreshness } from './work-board-model.js';

let onDetach: ((node: Element) => void) | null = null;
class Element {
  tag: string; attrs: Record<string, string> = {}; dataset: Record<string, string> = {}; children: Element[] = []; events: Record<string, Function> = {}; parent: Element | null = null;
  text = ''; value = ''; hidden = false; open = false; scrollTop = 0; style = { removeProperty() {} };
  constructor(tag: string, text = '') { this.tag = tag; this.text = text; }
  setAttribute(key: string, value: string) { this.attrs[key] = String(value); if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = String(value); if (key === 'value') this.value = String(value); if (key === 'hidden') this.hidden = true; }
  getAttribute(key: string) { return this.attrs[key] ?? null; }
  removeAttribute(key: string) { delete this.attrs[key]; }
  addEventListener(key: string, callback: Function) { this.events[key] = callback; }
  append(...children: (Element | string)[]) { for (const value of children) { const child = value instanceof Element ? value : new Element('#text', String(value)); if (child.parent) child.remove(); child.parent = this; this.children.push(child); } }
  insertBefore(child: Element, reference: Element) { if (child === reference) return; if (child.parent) child.remove(); const index = this.children.indexOf(reference); if (index < 0) throw new Error('Reference is not a child'); child.parent = this; this.children.splice(index, 0, child); }
  replaceChildren(...children: Element[]) { this.children.forEach(child => { onDetach?.(child); child.parent = null; }); this.children = []; this.text = ''; this.append(...children); }
  replaceWith(node: Element) { if (this.parent) { onDetach?.(this); const parent = this.parent; const index = parent.children.indexOf(this); parent.children[index] = node; node.parent = parent; this.parent = null; } }
  remove() { if (this.parent) { onDetach?.(this); this.parent.children = this.parent.children.filter(child => child !== this); } this.parent = null; }
  contains(node: Element | null): boolean { return node === this || this.children.some(child => child.contains(node)); }
  get childElementCount() { return this.children.filter(child => child.tag !== '#text').length; }
  get lastElementChild() { return this.children.filter(child => child.tag !== '#text').at(-1)!; }
  set textContent(value: string) { this.text = String(value); this.children = []; }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(''); }
  querySelectorAll(selector: string): Element[] {
    const attribute = selector.match(/^(\w+)?\[([^=\]]+)(?:="([^"]*)")?\]$/);
    return nodes(this).slice(1).filter(node => attribute ? (!attribute[1] || node.tag === attribute[1]) && node.getAttribute(attribute[2]) !== null && (attribute[3] === undefined || node.getAttribute(attribute[2]) === attribute[3]) : selector.startsWith('.') ? (node.attrs.class || '').split(' ').includes(selector.slice(1)) : node.tag === selector);
  }
  querySelector(selector: string) { return this.querySelectorAll(selector)[0] || null; }
  focus() { (globalThis.document as any).activeElement = this; }
  fire(type: string, extra: Record<string, unknown> = {}) { return this.events[type]?.({ currentTarget: this, target: this, preventDefault() {}, defaultPrevented: false, ...extra }); }
}
const nodes = (node: Element): Element[] => [node, ...node.children.flatMap(nodes)];
const find = (root: Element, text: string) => nodes(root).find(node => node.tag === 'button' && node.textContent === text)!;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const original = { Node: globalThis.Node, document: globalThis.document };
const mounted: { dispose(): void }[] = [];
beforeEach(() => Object.assign(globalThis, { Node: Element, document: { activeElement: null, hidden: false, createElement: (tag: string) => new Element(tag), createElementNS: (_ns: string, tag: string) => new Element(tag), createTextNode: (text: string) => new Element('#text', text) } }));
afterEach(() => { onDetach = null; mounted.splice(0).forEach(view => view.dispose()); Object.assign(globalThis, original); });

const now = Date.parse('2026-11-29T12:00:00Z');
const request = { id: 'ear_1', kind: 'permission', title: 'Run reporting tests', summary: 'Run the repository test command once.', reason: 'Verify the reporting change.', project: 'Engram', taskId: 'task_1', runtimeId: 'ert_1', product: 'claude-code', host: 'Example Lenovo', profile: 'Default', sessionId: 's1', nativeRequestId: 'n1', operation: { tool: 'Bash', command: 'bun test test/actions.test.ts', cwd: '/example/engram' }, operationDigest: 'a'.repeat(64), scopeRedacted: false, status: 'pending', createdAt: new Date(now - 45000).toISOString(), updatedAt: new Date(now - 2000).toISOString(), expiresAt: new Date(now + 600000).toISOString(), canDecide: true, source: 'native', decision: null };
const job = { id: 'task_1', title: 'Improve activity reporting', project: 'Engram', state: 'open', objective: 'Explain work with truthful evidence.', currentStep: 'Waiting to run tests.', next: 'Review the test result.', updatedAt: request.updatedAt, lastSignalAt: new Date(now - 3600000).toISOString(), attentionCount: 1, lineages: 1, contributors: [{ agent: 'Example Claude Code', product: 'claude-code', host: 'Example Lenovo' }] };
const payload = (item = request) => ({ request: { ...item }, runtime: { status: 'online', lastSeenAt: request.updatedAt }, events: [] });
const listResult = (requests = [request]) => ({ requests, coverage: { paired: 1, online: 1 }, serverNow: new Date(now).toISOString() });

describe('work board evidence and capability boundaries', () => {
  test('remote decisions require the exact supported, current, reviewable native request', () => {
    for (const product of ['claude-code', 'codex', 'openclaw', 'cursor', 'gemini-cli', 'devin']) expect(attentionAvailability({ ...request, product }, { now }).available).toBe(true);
    for (const override of [{ product: 'hermes' }, { product: 'antigravity' }, { product: 'windsurf' }, { source: 'reported' }, { canDecide: false }, { operationDigest: null }, { scopeRedacted: true }, { status: 'decision_queued' }, { expiresAt: new Date(now - 1).toISOString() }]) expect(attentionAvailability({ ...request, ...override }, { now }).available).toBe(false);
    expect(attentionAvailability(request, { now, stale: true }).available).toBe(false);
  });
  test('delivery, native acceptance and execution keep separate labels', () => {
    expect(attentionStatus({ status: 'decision_queued' })).toContain('waiting for agent');
    expect(attentionStatus({ status: 'decision_returned' })).toContain('awaiting native confirmation');
    expect(attentionStatus({ status: 'acknowledged' })).toContain('awaiting work update');
    expect(attentionStatus({ status: 'started' })).toBe('Action started');
    expect(attentionStatus({ status: 'answered_elsewhere' })).toBe('Resolved in terminal or agent');
    expect(attentionStatus({ status: 'response_window_ended' })).toBe('Edith response window ended');
    expect(attentionStatus({ status: 'superseded' })).toBe('Superseded by newer job context');
    expect(workFreshness(job.lastSignalAt, now)).toContain('Updates quiet');
    expect(jobState(job)).toBe('Open');
    expect(jobState({ state: 'closed' })).toContain('completion not confirmed');
  });
  test('filters keep reported blockers and distinct durable jobs without guessing links', () => {
    const blocker = { ...request, id: 'erp_1', kind: 'blocked', source: 'reported', canDecide: false, runtimeId: null, product: null };
    expect(filterAttention([request, blocker], { status: 'pending', kind: 'blocked' }).map(item => item.id)).toEqual(['erp_1']);
    expect(filterJobs([job, { ...job, id: 'task_2', state: 'completed', attentionCount: 0 }], { status: 'attention' }).map(item => item.id)).toEqual(['task_1']);
    expect(groupJobs([job, { ...job, id: 'task_2' }])[0].jobs).toHaveLength(2);
    expect(stableWorkOrder([{ id: 'a' }, { id: 'b' }], [{ id: 'b', updatedAt: 'new' }, { id: 'a' }, { id: 'c' }]).map(item => item.id)).toEqual(['a', 'b', 'c']);
  });
});

describe('attention decision flow', () => {
  test('submits the reviewed digest once and waits for the native agent after queue acceptance', async () => {
    const calls: any[] = []; let settle: (value: any) => void = () => {};
    const api = { attention: async () => listResult(), attentionRequest: async () => payload(), decideAttention: (id: string, body: any) => { calls.push({ id, body }); return new Promise(resolve => settle = resolve); } };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    expect(root.textContent).toContain('bun test test/actions.test.ts');
    const approve = find(root, 'Approve once'); approve.focus(); const pending = approve.fire('click'); approve.fire('click');
    expect(calls).toEqual([{ id: request.id, body: { choice: 'approve', operationDigest: request.operationDigest } }]);
    settle(payload({ ...request, status: 'decision_queued', canDecide: false, decision: 'approve' } as any)); await pending;
    expect(root.textContent).toContain('Decision saved · waiting for agent');
    expect(root.textContent).not.toContain('Work resumed');
    expect(find(root, 'Approve once')).toBeUndefined();
    expect((globalThis.document as any).activeElement.textContent).toBe('Check status');
  });
  test('submits optional steering note and saves rule to workspace memory after decision confirmation', async () => {
    const calls: any[] = [], captures: any[] = [];
    const api = {
      attention: async () => listResult(),
      attentionRequest: async () => payload(),
      decideAttention: async (id: string, body: any) => { calls.push({ id, body }); return payload({ ...request, status: 'decision_queued', canDecide: false, decision: body.choice, steeringNote: body.steeringNote, rememberRule: Boolean(body.rememberRule) } as any); },
      capture: async (entry: any) => { captures.push(entry); return { ok: true }; },
    };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    const steerField = root.querySelector('input[aria-label="Optional steering note"]')!;
    const rememberBox = root.querySelector('input[aria-label="Save steering note to memory"]')! as any;
    steerField.value = 'Run bun test --bail before publishing';
    rememberBox.checked = true;
    await find(root, 'Deny').fire('click');
    expect(calls).toEqual([{ id: request.id, body: { choice: 'deny', operationDigest: request.operationDigest, steeringNote: 'Run bun test --bail before publishing', rememberRule: true } }]);
    expect(captures).toEqual([{ title: 'Engram steering rule', text: 'Operator steering rule: Run bun test --bail before publishing' }]);
    expect(root.textContent).toContain('Run bun test --bail before publishing');
  });
  test('uncertain mutation delivery offers status reconciliation and preserves the reviewed scope', async () => {
    let statusChecks = 0;
    const api = { attention: async () => listResult(), attentionRequest: async () => { statusChecks++; return payload(); }, decideAttention: async () => { throw new Error('network lost'); } };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    await find(root, 'Approve once').fire('click');
    expect(find(root, 'Approve once')).toBeUndefined();
    expect(root.textContent).toContain('Decision delivery not confirmed');
    expect(root.textContent).toContain(request.operation.command);
    await find(root, 'Check status').fire('click');
    expect(statusChecks).toBe(2);
    expect(find(root, 'Approve once')).toBeDefined();
  });
  test('a pending status read cannot undo an accepted decision or restore approval controls', async () => {
    let reads = 0, settleOldRead: (value: any) => void = () => {};
    const api = { attention: async () => listResult(), attentionRequest: async () => {
      if (++reads === 1) return payload();
      return new Promise(resolve => settleOldRead = resolve);
    }, decideAttention: async () => payload({ ...request, status: 'decision_queued', decision: 'approve', canDecide: false } as any) };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    view.refresh(); await tick();
    expect(reads).toBe(2);
    await find(root, 'Approve once').fire('click');
    settleOldRead(payload()); await tick();
    expect(root.textContent).toContain('Decision saved · waiting for agent');
    expect(find(root, 'Approve once')).toBeUndefined(); expect(find(root, 'Deny')).toBeUndefined();
  });
  test('close and reopen preserves the in-flight request lock and ignores the old mutation view', async () => {
    let settle: (value: any) => void = () => {}; let submits = 0;
    const api = { attention: async () => listResult(), attentionRequest: async () => payload(), decideAttention: async () => { submits++; return new Promise(resolve => settle = resolve); } };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    const mutation = find(root, 'Approve once').fire('click');
    view.closeDetail(); view.openRequest(request.id); await tick();
    const sending = find(root, 'Sending decision…'); expect(sending.attrs['aria-disabled']).toBe('true'); sending.fire('click'); expect(submits).toBe(1);
    settle(payload({ ...request, status: 'decision_queued', decision: 'approve', canDecide: false } as any)); await mutation;
    view.refresh(); await tick();
    expect(root.textContent).toContain('Decision saved · waiting for agent');
    expect(find(root, 'Approve once')).toBeUndefined();
  });
  test('a remounted view shares only the delivery lock and retains it until status reconciliation', async () => {
    let reject: (error: Error) => void = () => {};
    const api = { attention: async () => listResult(), attentionRequest: async () => payload(), decideAttention: async () => new Promise((_resolve, fail) => reject = fail) };
    const first = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(first); await tick();
    const mutation = find(first.element as unknown as Element, 'Approve once').fire('click'); const saved = first.snapshot();
    expect(JSON.stringify([...saved.decisionStates])).not.toContain(request.operation.command);
    first.dispose();
    const second = executionAttentionView({ api, requestId: request.id, initialState: saved, now: () => now, pollMs: 0 }); mounted.push(second); await tick();
    const root = second.element as unknown as Element;
    expect(find(root, 'Sending decision…')?.attrs['aria-disabled']).toBe('true');
    reject(new Error('Transport outcome unknown')); await mutation;
    // Polling may refresh context, but an uncertain write requires the person's
    // explicit Check status before a new decision becomes available.
    second.closeDetail(); second.openRequest(request.id); await tick();
    expect(find(root, 'Approve once')).toBeUndefined();
    expect(root.textContent).toContain('Decision delivery not confirmed');
    await find(root, 'Check status').fire('click');
    expect(find(root, 'Approve once')).toBeDefined();
    expect(saved.decisionStates.size).toBe(0);
    expect(JSON.stringify([...saved.decisionStates])).not.toContain(request.operation.command);
  });
  test('reported and unsupported sessions never get actionable approve/deny controls', async () => {
    const item = { ...request, id: 'erp_1', product: 'hermes', source: 'reported', kind: 'blocked', runtimeId: null, operation: {}, canDecide: false, handoff: { instructions: 'Open Hermes on the example Fleet VM.' } };
    const view = executionAttentionView({ api: { attention: async () => listResult([item] as any), attentionRequest: async () => payload(item as any) }, requestId: item.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    expect(find(root, 'Approve once')).toBeUndefined(); expect(find(root, 'Deny')).toBeUndefined();
    expect(root.textContent).toContain('Open Hermes on the example Fleet VM.');
    expect(root.textContent).toContain('Agent-reported');
  });
  test('late responses after a workspace switch are discarded', async () => {
    let live = true, settle: (value: any) => void = () => {};
    const view = executionAttentionView({ api: { attention: () => new Promise(resolve => settle = resolve) }, isCurrent: () => live, pollMs: 0 }); mounted.push(view);
    live = false; settle(listResult([{ ...request, title: 'Previous workspace private request' }])); await tick();
    expect(view.element.textContent).not.toContain('Previous workspace private request');
  });
  test('live refresh preserves the selected decision control and disclosure', async () => {
    let updated = 0;
    const view = executionAttentionView({ api: { attention: async () => listResult(), attentionRequest: async () => ({ ...payload(), events: [{ id: String(updated++), type: 'requested', at: request.createdAt }] }) }, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    find(root, 'Approve once').focus(); root.querySelector('details[data-work-disclosure]')!.open = true;
    view.refresh(); await tick();
    expect((globalThis.document as any).activeElement.textContent).toBe('Approve once');
    expect(root.querySelector('details[data-work-disclosure]')!.open).toBe(true);
  });
});

describe('stable native decision controls', () => {
  test('contact polls keep pressed controls continuously connected and update sending state in place', async () => {
    let contact = now, submits = 0, detached = 0, settle: (value: any) => void = () => {};
    const api = { attention: async () => listResult(), attentionRequest: async () => ({ ...payload(), runtime: { status: 'online', lastSeenAt: new Date(contact).toISOString() } }),
      decideAttention: async () => { submits++; return new Promise(resolve => settle = resolve); } };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    const approve = find(root, 'Approve once'), deny = find(root, 'Deny'); approve.focus();
    onDetach = node => { if (node.contains(approve) || node.contains(deny)) detached++; };
    contact += 5000; view.refresh(); await tick();
    expect(find(root, 'Approve once')).toBe(approve); expect(find(root, 'Deny')).toBe(deny);
    expect(detached).toBe(0); expect(root.contains(approve)).toBe(true);
    const mutation = approve.fire('click');
    expect(find(root, 'Sending decision…')).toBe(approve); expect(approve.attrs['aria-disabled']).toBe('true'); expect(deny.attrs['aria-disabled']).toBe('true');
    expect(detached).toBe(0); expect(submits).toBe(1);
    approve.fire('click'); deny.fire('click'); expect(submits).toBe(1);
    onDetach = null;
    settle(payload({ ...request, status: 'decision_queued', decision: 'approve', canDecide: false } as any)); await mutation;
    expect(find(root, 'Approve once')).toBeUndefined(); expect(find(root, 'Check status')).toBeDefined();
  });
  test('a changed scope awaiting linked-job context cannot use the previously rendered approval control', async () => {
    let updated = false, settleJob: (value: any) => void = () => {};
    const changed = { ...request, operationDigest: 'b'.repeat(64), operation: { ...request.operation, command: 'bun test changed.test.ts' }, taskId: 'task_2' };
    const calls: any[] = [];
    const api = { attention: async () => listResult(), attentionRequest: async () => payload(updated ? changed : request),
      job: async (id: string) => id === 'task_2' ? new Promise(resolve => settleJob = resolve) : { job },
      decideAttention: async (id: string, body: any) => { calls.push({ id, body }); return payload({ ...changed, status: 'decision_queued', canDecide: false } as any); } };
    const view = executionAttentionView({ api, requestId: request.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    const previous = find(root, 'Approve once'); previous.focus();
    updated = true; view.refresh(); await tick();
    expect(root.textContent).toContain(request.operation.command);
    await previous.fire('click');
    expect(calls).toEqual([]); expect(root.contains(previous)).toBe(false);
    expect(root.textContent).toContain(changed.operation.command);
    expect((globalThis.document as any).activeElement.getAttribute('data-work-heading')).toBe('');
    settleJob({ job: { ...job, id: 'task_2' } }); await tick();
    expect((globalThis.document as any).activeElement.getAttribute('data-work-heading')).toBe('');
    await find(root, 'Approve once').fire('click');
    expect(calls).toEqual([{ id: request.id, body: { choice: 'approve', operationDigest: changed.operationDigest } }]);
  });
  test('an expired response window refreshes the unavailable reason without submitting', async () => {
    let clock = now, submits = 0;
    const item = { ...request, responseWindowEndsAt: new Date(now + 1000).toISOString() };
    const view = executionAttentionView({ api: { attention: async () => listResult(), attentionRequest: async () => payload(item), decideAttention: async () => { submits++; } }, requestId: request.id, now: () => clock, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    clock += 2000; await find(root, 'Approve once').fire('click');
    expect(submits).toBe(0); expect(find(root, 'Approve once').attrs['aria-disabled']).toBe('true');
    expect(root.textContent).toContain('The Edith response window has ended');
  });
  test('renders exact nativeOptions and submits optionId when selected', async () => {
    const nativeOptions = [
      { id: 'approve', label: 'Allow', description: 'Once', decision: 'approve', tone: 'primary', interactive: true },
      { id: 'suggestion:0', label: 'Always allow Bash(bun test)', description: 'In this project', decision: 'approve', tone: 'secondary', interactive: true },
      { id: 'deny', label: 'Deny', decision: 'deny', tone: 'danger', interactive: true },
    ];
    const item = { ...request, nativeOptions };
    const calls: any[] = [];
    const view = executionAttentionView({
      api: {
        attention: async () => ({ requests: [item], runtimes: [], coverage: { paired: 1, online: 1 } }),
        attentionRequest: async () => payload(item),
        decideAttention: async (id: string, body: any) => {
          calls.push({ id, body });
          return payload({ ...item, status: 'decision_queued', canDecide: false, decision: body.choice, decisionOptionId: body.optionId } as any);
        },
      },
      requestId: item.id,
      now: () => now,
      pollMs: 0,
    });
    mounted.push(view);
    const root = view.element as unknown as Element;
    await tick();
    expect(root.textContent).toContain('Always allow Bash(bun test)');
    expect(root.textContent).toContain('In this project');
    expect(find(root, 'Approve once')).toBeUndefined();
    const alwaysBtn = nodes(root).find(n => n.tag === 'button' && n.textContent.includes('Always allow Bash(bun test)'))!;
    await alwaysBtn.fire('click');
    expect(calls).toEqual([{ id: item.id, body: { choice: 'approve', operationDigest: item.operationDigest, optionId: 'suggestion:0' } }]);
  });
});

describe('jobs detail and retained view state', () => {
  test('quiet jobs remain open, context is source-labeled, and tabs support keyboard selection', async () => {
    const cp = { id: 'cp_1', savedBy: 'Example agent', savedAt: request.updatedAt, revision: 1, lineage: 'main', record: { objective: job.objective, next: job.next, decisions: [{ text: 'Do not equate delivery with execution.' }] } };
    const view = jobsBoardView({ api: { jobs: async () => ({ jobs: [job], more: false }), job: async () => ({ job, current: cp, history: [cp], actions: [], requests: [] }) }, jobId: job.id, now: () => now, pollMs: 0 }); mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    expect(root.textContent).toContain('Updates quiet'); expect(root.textContent).toContain('Open');
    const context = find(root, 'Context'); context.fire('click');
    expect(root.textContent).toContain('Do not equate delivery with execution.');
    expect(root.textContent).toContain('Agent-reported context saved by Example agent');
    const tablist = nodes(root).find(node => node.attrs.role === 'tablist')!; tablist.fire('keydown', { key: 'Home' });
    expect(view.snapshot().tab).toBe('overview');
    expect((globalThis.document as any).activeElement.textContent).toBe('Overview');
    expect(view.snapshot().selectedId).toBe(job.id);
  });
});

describe('live fleet quick-steer strip and pending badge callback', () => {
  test('renders online reviewable runtimes and reports live pending count', async () => {
    const counts: number[] = [];
    const runtime = { id: 'ert_1', product: 'codex', host: 'MacBook Pro', profile: 'Default', status: 'online', canReview: true };
    const api = {
      attention: async () => ({ ...listResult(), runtimes: [runtime] }),
      attentionRequest: async () => payload(),
      steerExecutionRuntime: async () => ({ ok: true }),
    };
    const view = executionAttentionView({ api, onPendingCountChange: count => counts.push(count), now: () => now, pollMs: 0 });
    mounted.push(view);
    const root = view.element as unknown as Element;
    await tick();
    expect(counts.at(-1)).toBe(1);
    expect(root.textContent).toContain('Live agents');
    expect(root.textContent).toContain('Codex');
    expect(root.textContent).toContain('MacBook Pro');
  });

  test('omits empty Exact operation section for non-permission blockers while keeping it for permissions', async () => {
    const blocker = { ...request, id: 'blk_1', kind: 'blocker', title: 'Work is blocked', summary: 'ffmpeg decision pending', operation: {} };
    const blockerView = executionAttentionView({
      api: { attention: async () => ({ requests: [blocker], runtimes: [], coverage: { paired: 1, online: 1 } }), attentionRequest: async () => payload(blocker as any) },
      requestId: blocker.id, now: () => now, pollMs: 0,
    });
    mounted.push(blockerView);
    const bRoot = blockerView.element as unknown as Element; await tick();
    expect(bRoot.textContent).not.toContain('No operation details were supplied');
    expect(bRoot.textContent).not.toContain('Exact operation');

    const emptyPerm = { ...request, id: 'prm_1', kind: 'permission', title: 'Permission needed', operation: {} };
    const permView = executionAttentionView({
      api: { attention: async () => ({ requests: [emptyPerm], runtimes: [], coverage: { paired: 1, online: 1 } }), attentionRequest: async () => payload(emptyPerm as any) },
      requestId: emptyPerm.id, now: () => now, pollMs: 0,
    });
    mounted.push(permView);
    const pRoot = permView.element as unknown as Element; await tick();
    expect(pRoot.textContent).toContain('No operation details were supplied');
  });

  test('suppresses single transient quiet poll failure on jobs board', async () => {
    let failJobs = false;
    const view = jobsBoardView({
      api: { jobs: async () => { if (failJobs) throw new Error('Request timed out. Please try again.'); return { jobs: [job], more: false }; } },
      now: () => now, pollMs: 0,
    });
    mounted.push(view);
    const root = view.element as unknown as Element; await tick();
    expect(root.textContent).not.toContain('Could not refresh');
    failJobs = true;
    view.refreshQuietly(); await tick();
    expect(root.textContent).not.toContain('Could not refresh');
    view.refreshQuietly(); await tick();
    expect(root.textContent).toContain('Could not refresh');
  });

  test('separates native, agent-reported, and unverified evidence labels and keeps waiting rows static', async () => {
    const reported = { ...request, id: 'ear_rep', source: 'reported', canDecide: false };
    const unknown = { ...request, id: 'ear_unk', source: 'unknown', canDecide: false };
    const view = executionAttentionView({
      api: {
        attention: async () => listResult([request, reported, unknown]),
        attentionRequest: async (id: string) => payload([request, reported, unknown].find(r => r.id === id) as any),
      },
      requestId: request.id,
      now: () => now,
      pollMs: 0,
    });
    mounted.push(view);
    const root = view.element as unknown as Element;
    await tick();
    expect(root.textContent).toContain('Native adapter context');
    expect(root.textContent).not.toContain('Agent-reported context · Read-only');
    // Waiting rows must not use pulsing live dots or working presence.
    const pulsing = nodes(root).filter(el => (el.attrs.class || '').includes('ds-pulse-dot') || el.attrs['data-presence'] === 'working');
    expect(pulsing).toHaveLength(0);

    const repBtn = nodes(root).find(n => n.tag === 'button' && n.attrs['data-work-focus'] === 'request-ear_rep')!;
    await repBtn.fire('click'); await tick();
    expect(root.textContent).toContain('Agent-reported context · Read-only');

    const unkBtn = nodes(root).find(n => n.tag === 'button' && n.attrs['data-work-focus'] === 'request-ear_unk')!;
    await unkBtn.fire('click'); await tick();
    expect(root.textContent).toContain('Unverified context · Read-only');
  });

  test('reports rejected memory capture separately when decision succeeds and preserves question drafts across refresh', async () => {
    const question = { ...request, id: 'ear_q', kind: 'question', title: 'Which rollout mode?', operation: {} };
    const view = executionAttentionView({
      api: {
        attention: async () => ({ ...listResult([request, question]), runtimes: [{ id: 'ert_1', product: 'claude-code', host: 'Example Lenovo', profile: 'Default', status: 'online', canReview: true }] }),
        attentionRequest: async (id: string) => ({ ...payload(id === question.id ? question : request), runtime: { id: 'ert_1', status: 'online', canReview: true, lastSeenAt: request.updatedAt } }),
        decideAttention: async (_id: string, body: any) => payload({ ...request, status: 'decision_queued', canDecide: false, decision: body.choice, steeringNote: body.steeringNote, rememberRule: body.rememberRule } as any),
        steerExecutionRuntime: async () => ({ ok: true }),
        capture: async () => { throw new Error('disk full'); },
      },
      requestId: request.id,
      now: () => now,
      pollMs: 0,
    });
    mounted.push(view);
    const root = view.element as unknown as Element;
    await tick();
    const note = nodes(root).find(n => n.tag === 'input' && n.attrs.type === 'text')!;
    note.value = 'Always run bun test first';
    note.fire('input');
    const saveToggle = nodes(root).find(n => n.tag === 'input' && n.attrs.type === 'checkbox')! as Element & { checked?: boolean };
    saveToggle.checked = true;
    saveToggle.fire('change');
    const approve = find(root, 'Approve once');
    await approve.fire('click'); await tick();
    expect(root.textContent).toContain('Memory save failed.');

    const qBtn = nodes(root).find(n => n.tag === 'button' && n.attrs['data-work-focus'] === 'request-ear_q')!;
    await qBtn.fire('click'); await tick();
    const answer = nodes(root).find(n => n.tag === 'input' && n.attrs.type === 'text')!;
    answer.value = 'Canary 10% first';
    answer.fire('input');
    view.refreshQuietly(); await tick();
    const answerAfter = nodes(root).find(n => n.tag === 'input' && n.attrs.type === 'text')!;
    expect(answerAfter.value).toBe('Canary 10% first');
  });

  test('keeps "Where to reply" disclosure node stable across refreshes and renders decision before slow memory capture', async () => {
    let paired = 1;
    let resolveCapture: (value: any) => void = () => {};
    const view = executionAttentionView({
      api: {
        attention: async () => ({ ...listResult([request]), coverage: { paired, online: paired } }),
        attentionRequest: async () => payload(request),
        decideAttention: async (_id: string, body: any) => payload({ ...request, status: 'decision_queued', canDecide: false, decision: body.choice, steeringNote: body.steeringNote, rememberRule: Boolean(body.rememberRule) } as any),
        capture: () => new Promise(resolve => { resolveCapture = resolve; }),
      },
      requestId: request.id,
      now: () => now,
      pollMs: 0,
    });
    mounted.push(view);
    const root = view.element as unknown as Element;
    await tick();

    // W-5: same <details> instance survives refresh and only count text changes
    const whereDetails = nodes(root).find(n => n.tag === 'details' && n.textContent.includes('Where to reply'))!;
    expect(whereDetails).toBeDefined();
    whereDetails.open = true;
    paired = 3;
    view.refreshQuietly();
    await tick();
    const whereAfter = nodes(root).find(n => n.tag === 'details' && n.textContent.includes('Where to reply'))!;
    expect(whereAfter).toBe(whereDetails);
    expect(whereAfter.open).toBe(true);
    expect(root.textContent).toContain('3 paired sessions');

    // W-8: confirmed decision renders before api.capture resolves
    const steerField = root.querySelector('input[aria-label="Optional steering note"]')!;
    const rememberBox = root.querySelector('input[aria-label="Save steering note to memory"]')! as any;
    steerField.value = 'Keep edits focused';
    rememberBox.checked = true;
    const decidePromise = find(root, 'Approve once').fire('click');
    await tick();
    expect(root.textContent).toContain('Decision saved · waiting for agent');
    expect(find(root, 'Approve once')).toBeUndefined();
    resolveCapture({ ok: true });
    await decidePromise;
    await tick();
    expect(root.textContent).toContain('Recorded in workspace memory.');
  });

  test('keeps quick-steer sheet open and announces failure when memory save fails', async () => {
    const bodyChildren: Element[] = [];
    const doc = globalThis.document as any;
    const origBody = doc.body;
    const origAdd = doc.addEventListener;
    const origRemove = doc.removeEventListener;
    doc.body = { append: (el: Element) => { bodyChildren.push(el); el.parent = null; } };
    doc.addEventListener = () => {};
    doc.removeEventListener = () => {};
    const runtime = { id: 'ert_1', product: 'codex', host: 'MacBook Pro', profile: 'Default', status: 'online', canReview: true };
    let view: { element: unknown; dispose(): void } | null = null;
    try {
      view = executionAttentionView({
        api: {
          attention: async () => ({ ...listResult([]), runtimes: [runtime] }),
          steerExecutionRuntime: async () => ({ ok: true }),
          capture: async () => { throw new Error('storage down'); },
        },
        now: () => now,
        pollMs: 0,
      });
      const root = view.element as unknown as Element;
      await tick();

      const liveChip = nodes(root).find(n => n.tag === 'button' && (n.attrs.class || '').includes('work-board-live-chip'))!;
      liveChip.fire('click');
      const backdrop = bodyChildren[0];
      expect(backdrop).toBeDefined();
      expect(backdrop.hidden).toBe(false);

      const input = nodes(backdrop).find(n => n.tag === 'input' && n.attrs.type === 'text')!;
      const remember = nodes(backdrop).find(n => n.tag === 'input' && n.attrs.type === 'checkbox')! as any;
      input.value = 'Run focused tests';
      remember.checked = true;
      await find(backdrop, 'Send steering note').fire('click');
      await new Promise(resolve => setTimeout(resolve, 750));

      expect(backdrop.hidden).toBe(false);
      expect(backdrop.textContent).toContain('Memory save failed.');
      const liveRegion = nodes(root).find(n => n.attrs['aria-live'] === 'polite')!;
      expect(liveRegion.textContent).toContain('Memory save failed.');
    } finally {
      view?.dispose();
      doc.body = origBody;
      doc.addEventListener = origAdd;
      doc.removeEventListener = origRemove;
    }
  });
});

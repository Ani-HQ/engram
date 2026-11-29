import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const bridge = require('../shim/approvals.js');
const { writePrivate } = require('../shim/memory.js').internals;
let root: string, priorState: string | undefined;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-codex-payloads-')));
  priorState = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = path.join(root, 'state');
});
afterEach(() => {
  if (priorState === undefined) delete process.env.XDG_STATE_HOME;
  else process.env.XDG_STATE_HOME = priorState;
  rmSync(root, { force: true, recursive: true });
});

function config(product = 'codex') {
  return { runtimeId: 'runtime_codex_payloads', hostUrl: 'https://engram.example', product,
    secret: 'dedicated-runtime-fixture-not-mcp-1234' };
}
// Native fixture shape, pinned to the installed Codex rust-v0.155.1 contract:
// PermissionRequest maps ExecCommand hook_command + justification to Bash:
// https://github.com/openai/codex/blob/rust-v0.155.1/codex-rs/core/src/tools/approvals.rs#L160-L166
// Its Bash payload includes description only when a justification is present:
// https://github.com/openai/codex/blob/rust-v0.155.1/codex-rs/core/src/tools/sandboxing.rs#L118-L135
// ExecCommand PostToolUse intentionally emits command without description:
// https://github.com/openai/codex/blob/rust-v0.155.1/codex-rs/core/src/tools/context.rs#L380-L383
// Both events bind the same session_id, turn_id and cwd:
// https://github.com/openai/codex/blob/rust-v0.155.1/codex-rs/core/src/hook_runtime.rs#L234-L294
const command = 'bun test test/actions.test.ts';
function permission(extra: any = {}) {
  return { hook_event_name: 'PermissionRequest', session_id: 'session-1', turn_id: 'turn-1',
    cwd: '/work/engram', tool_name: 'Bash', tool_input: { command, description: 'Run the focused unit tests' }, ...extra };
}
function post(extra: any = {}) {
  return { ...permission(), hook_event_name: 'PostToolUse', tool_input: { command },
    tool_use_id: 'call-1', tool_response: { output: 'private output is not forwarded' }, ...extra };
}
function store(input = permission(), overrides: any = {}, product = 'codex') {
  const operation = bridge.internals.rawHookOperation(input);
  const entry = { nativeRequestId: 'native-1', sessionId: input.session_id, turnId: input.turn_id,
    runtime: product === 'codex' ? 'codex' : 'claude', operation, operationDigest: bridge.operationDigest(operation),
    status: 'returned', choice: 'approve', decisionId: 'decision-1', ...overrides };
  writePrivate(bridge.entryFile(config(product), entry.nativeRequestId), entry);
  return entry;
}
async function observe(input = post(), product = 'codex') {
  const calls: any[] = [];
  await bridge.evidenceHook(product === 'codex' ? 'codex' : 'claude', input, input.hook_event_name, config(product), {
    fetchImpl: async (url: string, init: any) => { calls.push({ url, data: JSON.parse(init.body) }); return Response.json({ ok: true }); },
  });
  return calls;
}

describe('Codex native PermissionRequest and PostToolUse payload correlation', () => {
  test('matches native Bash evidence while retaining the complete approval digest and operation', async () => {
    const entry = store(); const original = structuredClone(entry.operation);
    const evidenceDigest = bridge.operationDigest(bridge.internals.rawHookOperation(post()));
    expect(evidenceDigest).not.toBe(entry.operationDigest);
    const calls = await observe();
    expect(calls).toEqual([{ url: 'https://engram.example/api/execution-runtime/requests/native-1/ack', data: {
      sessionId: 'session-1', operationDigest: entry.operationDigest, decisionId: 'decision-1', status: 'started',
    } }]);
    expect(bridge.entries(config())[0]).toMatchObject({ operation: original, operationDigest: entry.operationDigest, status: 'started' });
    expect(JSON.stringify(calls)).not.toContain('private output');
    expect(bridge.decisionMatches(entry, { id: 'decision-1', choice: 'approve', nativeRequestId: entry.nativeRequestId,
      sessionId: entry.sessionId, operationDigest: evidenceDigest })).toBe(false);
    expect(bridge.decisionMatches(entry, { id: 'decision-1', choice: 'approve', nativeRequestId: entry.nativeRequestId,
      sessionId: entry.sessionId, operationDigest: entry.operationDigest })).toBe(true);
  });

  test.each([
    ['another command', { tool_input: { command: 'bun test another.test.ts' } }],
    ['another cwd', { cwd: '/work/another-project' }],
    ['another session', { session_id: 'session-2' }],
    ['another turn', { turn_id: 'turn-2' }],
    ['missing turn', { turn_id: undefined }],
    ['another tool', { tool_name: 'mcp__shell__Bash' }],
    ['additional input metadata', { tool_input: { command, env: { MODE: 'changed' } } }],
    ['changed description', { tool_input: { command, description: 'A different justification' } }],
  ])('does not attach evidence for %s', async (_name, change) => {
    store(); expect(await observe(post(change))).toEqual([]);
    expect(bridge.entries(config())[0].status).toBe('returned');
  });

  test('does not discard unrecognized approval metadata while normalizing description', async () => {
    store(permission({ tool_input: { command, description: 'Run focused tests', env: { MODE: 'approved' } } }));
    expect(await observe()).toEqual([]);
    expect(await observe(post({ tool_input: { command, env: { MODE: 'changed' } } }))).toEqual([]);
  });

  test.each(['claude-code', 'codex'])('does not normalize unrelated tool payloads for %s', async product => {
    const toolName = product === 'codex' ? 'mcp__example__run' : 'Bash';
    store(permission({ tool_name: toolName }), {}, product);
    expect(await observe(post({ tool_name: toolName }), product)).toEqual([]);
  });

  test('refuses ambiguous exact and normalized candidates in the same native turn', async () => {
    store();
    store(permission({ tool_input: { command } }), { nativeRequestId: 'native-2' });
    expect(await observe()).toEqual([]);
    expect(bridge.entries(config()).map((entry: any) => entry.status)).toEqual(['returned', 'returned']);
  });

  test('refuses ambiguous native justifications for the same command', async () => {
    store();
    store(permission({ tool_input: { command, description: 'A second request for this command' } }), { nativeRequestId: 'native-2' });
    expect(await observe()).toEqual([]);
  });

  test('does not normalize an operation whose stored digest has a different security binding', async () => {
    const changedOperation = bridge.internals.rawHookOperation(permission({ cwd: '/work/private-project' }));
    store(permission(), { operationDigest: bridge.operationDigest(changedOperation) });
    expect(await observe()).toEqual([]);
  });

  test.each([{ status: 'waiting' }, { choice: 'deny' }])('does not infer execution from an unreturned approval or denial: %j', async change => {
    store(permission(), change); expect(await observe()).toEqual([]);
  });

  test('keeps exact matching when native Bash input has no justification', async () => {
    const entry = store(permission({ tool_input: { command } }));
    expect((await observe())[0].data.operationDigest).toBe(entry.operationDigest);
  });
});

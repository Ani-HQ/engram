import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, readFileSync, writeFileSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { parseNativeRequest, operationDigest as gatewayDigest } from '../gateway/src/execution-attention-model';
const bridge = require('../shim/approvals.js');
const openclaw = require('../shim/approvals-openclaw.js');
let root: string, prior: Record<string, string | undefined>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-approvals-')));
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'DEVIN_PROJECT_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = root; process.env.XDG_CONFIG_HOME = path.join(root, 'config'); process.env.XDG_STATE_HOME = path.join(root, 'state'); delete process.env.DEVIN_PROJECT_DIR;
  delete process.env.CLAUDE_CONFIG_DIR; delete process.env.CODEX_HOME;
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { force: true, recursive: true }); });
function config(product = 'claude-code') { return { version: 1, hostUrl: 'https://engram.example', runtimeId: 'runtime_fixture', secret: 'dedicated-runtime-fixture-not-mcp-1234', workspaceId: 1, product, mode: bridge.MODES[product], waitMs: 1000, ...(product === 'codex' ? { localCodex: true } : {}) }; }
function hook(extra: any = {}) { return { hook_event_name: 'PermissionRequest', session_id: 'session-1', cwd: '/work/engram', tool_name: 'Bash', tool_input: { command: 'bun test test/actions.test.ts' }, ...extra }; }
function relay(choice = 'approve', change: any = {}) {
  const calls: any[] = []; let entry: any;
  return { calls, fetchImpl: async (input: string, init: any) => {
    const url = new URL(input); const data = init.body ? JSON.parse(init.body) : null; calls.push({ path: url.pathname, query: url.searchParams, data, headers: init.headers });
    if (url.pathname.endsWith('/requests')) { entry = data; return Response.json({ requestId: 'request-1', status: 'waiting' }); }
    if (url.pathname.endsWith('/decision')) return Response.json({ requestId: 'request-1', status: 'decided', decision: { id: 'decision-1', choice, operationDigest: entry.operationDigest, sessionId: entry.sessionId, nativeRequestId: entry.nativeRequestId, ...change } });
    return Response.json({ ok: true });
  } };
}
function output() { let text = ''; const stream = new Writable({ write(chunk, _, callback) { text += chunk.toString(); callback(); } }); return { stream, text: () => text }; }
describe('native execution approval bridge', () => {
  test('pairing exchanges a one-time code and saves a separate private credential without printing it', async () => {
    const out = output(); const value = config(); const calls: any[] = [];
    await bridge.runApprovalsCli(['pair', '--host', value.hostUrl, '--code-stdin'], { input: Readable.from(['{"pairingCode":"fixture-code"}']), output: out.stream,
      fetchImpl: async (_: string, init: any) => { calls.push(init); return Response.json(value); } });
    const file = bridge.internals.configFile(value.runtimeId);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).secret).toBe(value.secret);
    expect(calls[0].headers.Authorization).toBeUndefined();
    expect(calls[0].body).toBe('{"pairingCode":"fixture-code"}');
    expect(out.text()).toContain(value.runtimeId); expect(out.text()).not.toContain(value.secret); expect(out.text()).not.toContain('fixture-code');
    chmodSync(file, 0o644); expect(() => bridge.readCredential(value.runtimeId)).toThrow('private approval credential');
  });
  test.each(['approve', 'deny'])('returns only the exact one-operation %s response, then records delivery rather than acceptance', async choice => {
    const fake = relay(choice); const returned: any[] = [];
    const result = await bridge.permissionHook('claude', hook(), config(), { ...fake, deliver: async (value: any) => { returned.push(value); expect(fake.calls.some(call => call.data?.status === 'returned')).toBe(false); } });
    expect(result.hookSpecificOutput).toEqual({ hookEventName: 'PermissionRequest', decision: choice === 'approve' ? { behavior: 'allow' } : { behavior: 'deny', message: 'This operation was denied by your Engram reviewer.' } });
    expect(returned).toEqual([result]);
    expect(fake.calls.map(call => call.data?.status).filter(Boolean)).toEqual(['returned']);
    const payload = fake.calls.find(call => call.path.endsWith('/requests')).data;
    expect(payload.expiresAt).toBeUndefined(); expect(payload.operationDigest).toBe(bridge.operationDigest(payload.operation));
    expect(fake.calls.every(call => call.headers.Authorization === `Bearer ${config().secret}`)).toBe(true);
    expect(JSON.stringify(result)).not.toContain('updatedPermissions'); expect(JSON.stringify(result)).not.toContain('updatedInput');
  });
  test('denial with steeringNote forwards redacted steering guidance to the native agent', async () => {
    const fake = relay('deny', { steeringNote: 'Use bun test instead of npm test (token sk-abcdefghijklmnopqrstuvwxyz12345)' });
    const result = await bridge.permissionHook('claude', hook(), config(), fake);
    expect(result.hookSpecificOutput.decision.behavior).toBe('deny');
    expect(result.hookSpecificOutput.decision.message).toContain('Steering instruction: Use bun test instead of npm test');
    expect(result.hookSpecificOutput.decision.message).not.toContain('sk-abcdefghijklmnopqrstuvwxyz12345');
  });
  test('a mismatched decision never authorizes a changed command or another native session', async () => {
    const fake = relay('approve', { sessionId: 'another-session' });
    expect(await bridge.permissionHook('claude', hook(), config(), fake)).toEqual({});
    expect(fake.calls.some(call => call.data?.status === 'returned')).toBe(false);
    expect(fake.calls.at(-1).data.status).toBe('response_window_ended');
  });
  test('relay failure ends the local response window and leaves the native prompt undecided', async () => {
    const calls: any[] = [];
    const result = await bridge.permissionHook('claude', hook(), config(), { fetchImpl: async (input: string, init: any) => {
      calls.push(init.body && JSON.parse(init.body)); if (input.endsWith('/requests')) throw new Error('secret exception must not print'); return Response.json({ ok: true });
    } });
    expect(result).toEqual({}); expect(calls.at(-1).status).toBe('response_window_ended'); expect(calls.some(item => item?.status === 'expired')).toBe(false);
  });
  test('Codex is verified only by the actual local PermissionRequest contract; unsupported modes and Devin stay native', async () => {
    const fake = relay();
    expect(await bridge.permissionHook('codex', hook({ turn_id: 'turn-1' }), { ...config('codex'), localCodex: false }, fake)).toEqual({}); expect(fake.calls).toEqual([]);
    expect(await bridge.permissionHook('codex', hook(), config('codex'), fake)).toEqual({}); expect(fake.calls).toEqual([]);
    expect(await bridge.permissionHook('cursor', hook(), config(), fake)).toEqual({});
    await bridge.permissionHook('codex', hook({ turn_id: 'turn-1' }), config('codex'), fake);
    expect(fake.calls[0].data).toMatchObject({ capable: true, mode: 'codex-permission-hook', protocolVersion: 1 });
    process.env.DEVIN_PROJECT_DIR = '/work/engram'; const other = relay();
    expect(await bridge.permissionHook('claude', hook(), config(), other)).toEqual({}); expect(other.calls).toEqual([]);
  });
  test('known secrets and special native dialogs publish only non-actionable native handoff metadata', async () => {
    const fake = relay();
    for (const value of [hook({ tool_input: { command: 'curl -H "Authorization: Bearer fixture-secret-token-12345" https://example.com' } }),
      hook({ tool_input: { token: 'a plain private token' } }), hook({ tool_input: { session_token: 'a plain private token' } }),
      hook({ tool_input: { command: 'TOKEN=private-value program' } }), hook({ tool_input: { command: 'tool --password private-value' } }),
      hook({ tool_name: 'AskUserQuestion' }), hook({ tool_name: 'ExitPlanMode' })]) {
      expect(await bridge.permissionHook('claude', value, config(), fake)).toEqual({});
    }
    const requests = fake.calls.filter(call => call.path.endsWith('/requests'));
    expect(requests.length).toBe(7);
    expect(requests.every(call => ['blocked', 'question'].includes(call.data.kind))).toBe(true);
    expect(JSON.stringify(fake.calls)).not.toContain('private-value'); expect(JSON.stringify(fake.calls)).not.toContain('a plain private token');
    expect(JSON.stringify(fake.calls)).not.toContain('fixture-secret-token-12345');
    expect(requests.every(call => !call.data.operation.arguments && !call.data.operation.command)).toBe(true);
    expect(bridge.entries(config()).every((entry: any) => !entry.operation.command && !entry.operation.arguments)).toBe(true);
    fake.calls.length = 0;
    await bridge.evidenceHook('claude', hook({ hook_event_name: 'PostToolUse', tool_input: { command: 'TOKEN=private-value program' } }), 'PostToolUse', config(), fake);
    expect(fake.calls.at(-1).data.status).toBe('answered_elsewhere');
  });
  test('execution evidence is bound to session and exact operation and never derives completion from a permission response', async () => {
    const fake = relay(); await bridge.permissionHook('claude', hook(), config(), { ...fake, deliver: async () => {} }); fake.calls.length = 0;
    await bridge.evidenceHook('claude', hook({ hook_event_name: 'PostToolUse', session_id: 'other' }), 'PostToolUse', config(), fake);
    await bridge.evidenceHook('claude', hook({ hook_event_name: 'PostToolUse', tool_input: { command: 'different' } }), 'PostToolUse', config(), fake);
    expect(fake.calls).toEqual([]);
    await bridge.evidenceHook('claude', hook({ hook_event_name: 'PostToolUse', tool_response: 'this secret tool output must not be forwarded' }), 'PostToolUse', config(), fake);
    expect(fake.calls.map(call => call.data.status)).toEqual(['started']);
    expect(JSON.stringify(fake.calls)).not.toContain('secret tool output');
  });
  test('resolving a prompt in the terminal after response_window_ended updates Engram to answered_elsewhere', async () => {
    const fake = relay('approve', { sessionId: 'another-session' });
    expect(await bridge.permissionHook('claude', hook(), config(), fake)).toEqual({});
    expect(fake.calls.at(-1).data.status).toBe('response_window_ended');
    fake.calls.length = 0;
    await bridge.evidenceHook('claude', hook({ hook_event_name: 'PostToolUseFailure' }), 'PostToolUseFailure', config(), fake);
    expect(fake.calls.map(call => call.data.status)).toEqual(['answered_elsewhere']);
  });
  test('installation preserves other hooks and uninstall removes only this exact runtime command', () => {
    const file = path.join(root, '.claude/settings.json'); mkdirSync(path.dirname(file));
    const original = { model: 'keep', hooks: { PermissionRequest: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'owner-policy' }] }] } };
    writeFileSync(file, JSON.stringify(original));
    const value = config(); const plan = bridge.planHookInstall(value);
    expect(plan.value.model).toBe('keep'); expect(plan.value.hooks.PermissionRequest[0]).toEqual(original.hooks.PermissionRequest[0]);
    const managed = plan.value.hooks.PermissionRequest[1].hooks[0]; expect(managed.command).toContain('approvals hook claude PermissionRequest'); expect(managed.command).not.toContain(value.secret);
    writeFileSync(file, JSON.stringify(plan.value));
    expect(bridge.planHookInstall(value, true).value).toEqual({ ...original, hooks: original.hooks });
    writeFileSync(file, JSON.stringify({ disableAllHooks: true })); expect(() => bridge.planHookInstall(value)).toThrow('disabled');
  });
  test('host validation prevents credential-bearing URLs, nonlocal HTTP and redirects', async () => {
    for (const value of ['http://engram.example', 'https://secret@example.com', 'https://engram.example/?token=secret', 'https://engram.example/mcp']) expect(() => bridge.hostUrl(value)).toThrow();
    expect(bridge.hostUrl('http://127.0.0.1:8099')).toBe('http://127.0.0.1:8099');
    const fake = relay(); await bridge.request(config(), '/api/execution-runtime/heartbeat', {}, fake); expect(fake.calls[0].headers.Authorization).toBe(`Bearer ${config().secret}`);
  });
  test('native and gateway canonical digests match the same exact bounded operation', async () => {
    const fake = relay(); await bridge.permissionHook('claude', hook(), config(), fake);
    const payload = fake.calls.find(call => call.path.endsWith('/requests')).data;
    expect(payload.operationDigest).toBe(gatewayDigest(payload.operation));
    expect(parseNativeRequest(payload).operation).toEqual(payload.operation);
    expect(bridge.canonical({ z: [1, null, 'value'], a: { b: true } })).toBe('{"a":{"b":true},"z":[1,null,"value"]}');
  });
});

function pending(overrides: any = {}) { return { id: 'native-1', expiresAtMs: Date.now() + 60_000, request: { command: 'bun test', cwd: '/work/engram', host: 'gateway', sessionKey: 'agent:main:fixture', allowedDecisions: ['allow-once', 'allow-always', 'deny'], ...overrides } }; }
describe('OpenClaw native reviewer', () => {
  test('requires a private explicit credential and asks the SDK for only operator.approvals without ambient auth fallback', async () => {
    const identity = { deviceId: 'fixture-device', privateKeyPem: 'fixture-private-key', publicKeyPem: 'fixture-public-key' };
    const native = path.join(root, 'native-reviewer.json'); writeFileSync(native, JSON.stringify({ url: 'ws://127.0.0.1:18789', deviceToken: 'fixture-native-reviewer-1234', deviceIdentity: identity, scopes: ['operator.approvals'] }), { mode: 0o600 });
    expect(openclaw.nativeCredential(native).url).toBe('ws://127.0.0.1:18789/');
    let selected: any;
    class Client { constructor(value: any) { selected = value; } start() { selected.onHelloOk({ auth: { scopes: ['operator.approvals'] } }); } request() { return []; } stop() {} }
    const connection = await openclaw.gatewayConnection({ sdk: '/installed/openclaw/gateway-runtime.js', credentialFile: native }, { sdk: { GatewayClient: Client } });
    expect(selected.scopes).toEqual(['operator.approvals']); expect(selected.deviceIdentity).toEqual(identity); expect(selected.sharedStateMode).toBe('read-only'); expect(selected.hostDeps.loadDeviceAuthToken()).toBeNull();
    expect(selected.token).toBeUndefined(); expect(selected.preparedDeviceAuth.token).toBe('fixture-native-reviewer-1234');
    await expect(connection.call('exec.approvals.set', {})).rejects.toThrow(); connection.close();
    chmodSync(native, 0o644); expect(() => openclaw.nativeCredential(native)).toThrow('private');
  });
  test('explicit local approval-runtime authority comes only from its separate private derived-token file', async () => {
    const tokenFile = path.join(root, 'approval-runtime-token.json'); const native = path.join(root, 'native-reviewer.json');
    const derived = 'r'.repeat(43);
    writeFileSync(tokenFile, JSON.stringify({ approvalRuntimeToken: derived }), { mode: 0o600 });
    const identity = { deviceId: 'fixture-device', privateKeyPem: 'fixture-private-key', publicKeyPem: 'fixture-public-key' };
    const credential = { url: 'ws://127.0.0.1:18789', deviceToken: 'fixture-native-reviewer-1234', deviceIdentity: identity, scopes: ['operator.approvals'], approvalRuntimeTokenFile: tokenFile };
    writeFileSync(native, JSON.stringify(credential), { mode: 0o600 });
    let selected: any; const calls: any[] = [];
    class Client { constructor(value: any) { selected = value; } start() { selected.onHelloOk({ auth: { scopes: ['operator.approvals'] } }); } request(method: string, params: any) { calls.push({ method, params }); return { applied: true, approval: { id: params.id, status: 'allowed', decision: 'allow-once' } }; } stop() {} }
    const connection = await openclaw.gatewayConnection({ sdk: '/installed/openclaw/gateway-runtime.js', credentialFile: native }, { sdk: { GatewayClient: Client } });
    expect(connection.resolveMethod).toBe('approval.resolve'); expect(selected.approvalRuntimeToken).toBe(derived); expect(selected.caps).toEqual(['approvals']);
    expect(selected.token).toBeUndefined(); expect(selected.password).toBeUndefined(); expect(selected.scopes).toEqual(['operator.approvals']);
    await connection.call('approval.resolve', { id: 'native-1', kind: 'exec', decision: 'allow-once' });
    for (const params of [{ id: 'native-1', kind: 'exec', decision: 'allow-always' }, { id: 'native-1', kind: 'plugin', decision: 'allow-once' }, { id: 'native-1', kind: 'exec', decision: 'deny', grantExpiresInDays: 1 }]) await expect(connection.call('approval.resolve', params)).rejects.toThrow();
    await expect(connection.call('config.set', {})).rejects.toThrow(); expect(calls.length).toBe(1); connection.close();
    chmodSync(tokenFile, 0o644); expect(() => openclaw.nativeCredential(native)).toThrow('private'); chmodSync(tokenFile, 0o600);
    writeFileSync(native, JSON.stringify({ ...credential, approvalRuntimeToken: derived })); expect(() => openclaw.nativeCredential(native)).toThrow('inline');
    writeFileSync(native, JSON.stringify({ ...credential, approvalRuntimeTokenFile: 'relative-secret.json' })); expect(() => openclaw.nativeCredential(native)).toThrow('absolute');
  });
  test('local approval-runtime connection rejects a broader granted scope and cannot silently fall back to admin', async () => {
    let selected: any, stopped = false;
    class Client { constructor(value: any) { selected = value; } start() { selected.onHelloOk({ auth: { scopes: ['operator.approvals', 'operator.admin'] } }); } request() { throw new Error('must not dispatch'); } stop() { stopped = true; } }
    await expect(openclaw.gatewayConnection({ sdk: '/installed/openclaw/gateway-runtime.js' }, { credential: { url: 'ws://127.0.0.1:18789', deviceToken: 'fixture-native-reviewer-1234', deviceIdentity: {}, approvalRuntimeToken: 'r'.repeat(43) }, sdk: { GatewayClient: Client } })).rejects.toThrow('scope');
    expect(stopped).toBe(true);
  });
  test('rechecks exact native operation before single-use resolution and records only an actual native verdict', async () => {
    const fake = relay(); const native: any[] = [];
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string, params: any) => { native.push({ method, params }); return method === 'exec.approval.list' ? [pending()] : { applied: true, approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } }; } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(native.map(item => item.method)).toEqual(['exec.approval.list', 'exec.approval.list', 'approval.resolve']);
    expect(native.at(-1).params).toEqual({ id: 'native-1', kind: 'exec', decision: 'allow-once' });
    expect(fake.calls.at(-1).data.status).toBe('accepted');
    expect(fake.calls.find(call => call.path.endsWith('/requests')).data.expiresAt).toBeTruthy();
  });
  test('an uncertain resolver call is journaled and reconciled without repeating it on the next poll or restart', async () => {
    const fake = relay(); let resolves = 0;
    const gateway = { call: async (method: string) => {
      if (method === 'exec.approval.list') return [pending()];
      if (method === 'exec.approval.resolve') { resolves++; throw new Error('network lost after send'); }
      throw new Error('outcome still unknown');
    } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(resolves).toBe(1);
    expect(bridge.entries(config('openclaw'))[0].status).toBe('attempted');
    expect(fake.calls.some(call => call.data?.status === 'accepted')).toBe(false);
  });
  test('legacy {ok:true} response plus matching terminal readback remains unattributed', async () => {
    const fake = relay();
    const gateway = { call: async (method: string) => method === 'exec.approval.list' ? [pending()] : method === 'exec.approval.resolve' ? { ok: true } : { approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(fake.calls.filter(call => call.path.endsWith('/ack')).map(call => call.data.status)).toEqual(['returned']);
    expect(bridge.entries(config('openclaw'))[0].status).toBe('attempted');
    expect(openclaw.nativeVerdict({ approval: { id: 'different-native', decision: 'allow-once' } }, 'native-1')).toBeNull();
  });
  test('local cross-agent reviewer uses native durable exec-only resolution and records its winning verdict without inferring execution', async () => {
    const fake = relay(); const native: any[] = [];
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string, params: any) => { native.push({ method, params }); return method === 'exec.approval.list' ? [pending()] : { applied: true, approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } }; } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(native.map(call => call.method)).toEqual(['exec.approval.list', 'exec.approval.list', 'approval.resolve']);
    expect(native.at(-1).params).toEqual({ id: 'native-1', kind: 'exec', decision: 'allow-once' });
    expect(fake.calls.at(-1).data.status).toBe('accepted');
    expect(fake.calls.some(call => ['started', 'completed'].includes(call.data?.status))).toBe(false);
  });
  test('an already decided durable native request stays answered elsewhere even when its verdict matches the queued decision', async () => {
    const fake = relay(); const gateway = { resolveMethod: 'approval.resolve', call: async (method: string) => method === 'exec.approval.list' ? [pending()] : { applied: false, approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(fake.calls.at(-1).data.status).toBe('answered_elsewhere');
  });
  test('a lost cloud acknowledgement cannot reclassify applied:false as our approval after a retry or restart', async () => {
    const fake = relay(); let failed = false, resolves = 0, lookups = 0;
    const fetchImpl = async (url: string, init: any) => { if (url.endsWith('/ack') && !failed) { failed = true; throw new Error('ack lost'); } return fake.fetchImpl(url, init); };
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string) => {
      if (method === 'exec.approval.list') return [pending()];
      if (method === 'approval.resolve') { resolves++; return { applied: false, approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } }; }
      lookups++; return { approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } };
    } };
    await openclaw.openClawCycle(config('openclaw'), gateway, { fetchImpl });
    expect(bridge.entries(config('openclaw'))[0]).toMatchObject({ status: 'answered_elsewhere', ackPending: true });
    await openclaw.openClawCycle(config('openclaw'), gateway, { fetchImpl });
    expect(fake.calls.at(-1).data.status).toBe('answered_elsewhere'); expect(resolves).toBe(1); expect(lookups).toBe(0);
    expect(bridge.entries(config('openclaw'))[0].ackPending).toBe(false);
  });
  test('a durable resolver response without a boolean applied is reconciled instead of presumed applied', async () => {
    const fake = relay(); let lookups = 0;
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string) => {
      if (method === 'exec.approval.list') return [pending()];
      if (method === 'approval.resolve') return { approval: { id: 'native-1', status: 'allowed', decision: 'allow-once' } };
      lookups++; throw new Error('terminal projection unavailable');
    } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(lookups).toBeGreaterThan(0); expect(fake.calls.some(call => call.data?.status === 'accepted')).toBe(false);
    expect(bridge.entries(config('openclaw'))[0].status).toBe('attempted');
  });
  test('an uncertain durable resolver is never retried or inferred from events when terminal readback is unavailable', async () => {
    const fake = relay(); let calls = 0;
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string) => { if (method === 'exec.approval.list') return [pending()]; if (method === 'approval.resolve') calls++; throw new Error('uncertain native response'); } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake); await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(calls).toBe(1); expect(fake.calls.some(call => ['accepted', 'started', 'completed'].includes(call.data?.status))).toBe(false);
  });
  test('timeout or restart followed by another reviewer’s same-choice terminal verdict never becomes our acknowledgement', async () => {
    const fake = relay(); let resolves = 0;
    const gateway = { resolveMethod: 'approval.resolve', call: async (method: string) => {
      if (method === 'exec.approval.list') return [pending()];
      if (method === 'approval.resolve') { resolves++; throw new Error('response lost; another reviewer may have won'); }
      return { approval: { id: 'native-1', status: 'allowed', decision: 'allow-once', resolver: { kind: 'device', id: 'another-reviewer' } } };
    } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake); await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(resolves).toBe(1); expect(bridge.entries(config('openclaw'))[0].status).toBe('attempted');
    expect(fake.calls.some(call => ['accepted', 'denied', 'started', 'completed'].includes(call.data?.status))).toBe(false);
  });
  test('a changed native command is never approved from an older card', async () => {
    const fake = relay(); let lists = 0, resolves = 0;
    const gateway = { call: async (method: string) => { if (method === 'exec.approval.list') return [pending({ command: lists++ ? 'changed command' : 'bun test' })]; resolves++; throw new Error('must not resolve'); } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(resolves).toBe(0); expect(fake.calls.at(-1).data.status).toBe('response_window_ended');
  });
  test('first-answer-wins readback retains a different native decision as answered elsewhere', async () => {
    const fake = relay(); const gateway = { call: async (method: string) => method === 'exec.approval.list' ? [pending()] : { decision: 'deny' } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(fake.calls.at(-1).data.status).toBe('answered_elsewhere');
  });
  test('incomplete native scope, missing session and unsupported native choices stay native', () => {
    expect(openclaw.nativeEntry(pending({ sessionKey: null }))).toBeNull();
    expect(openclaw.nativeEntry(pending({ allowedDecisions: ['allow-always'] })).nativeOnly).toBe(true);
    const secret = openclaw.nativeEntry(pending({ command: 'curl -H "Authorization: Bearer fixture-native-secret-123"' }));
    expect(secret.nativeOnly).toBe(true); expect(JSON.stringify(secret)).not.toContain('fixture-native-secret-123');
  });
  test('OpenClaw sensitive scopes remain visible as native handoffs with no remote polling or resolution', async () => {
    const fake = relay(); const methods: string[] = [];
    const gateway = { call: async (method: string) => { methods.push(method); return [pending({ command: 'tool --password private-native-secret' })]; } };
    await openclaw.openClawCycle(config('openclaw'), gateway, fake);
    expect(methods).toEqual(['exec.approval.list']);
    const payload = fake.calls.find(call => call.path.endsWith('/requests')).data;
    expect(payload.kind).toBe('blocked'); expect(payload.operation).toEqual({ tool: 'gateway.exec' });
    expect(JSON.stringify(fake.calls)).not.toContain('private-native-secret');
    expect(fake.calls.some(call => call.path.endsWith('/decision'))).toBe(false);
  });
});

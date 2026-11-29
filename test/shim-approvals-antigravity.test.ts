import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
const bridge = require('../shim/approvals.js');
const agy = require('../shim/approvals-antigravity.js');
let root: string, prior: Record<string, string | undefined>;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-antigravity-gate-')));
  prior = Object.fromEntries(['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME'].map(key => [key, process.env[key]]));
  process.env.HOME = root; process.env.XDG_CONFIG_HOME = path.join(root, 'config'); process.env.XDG_STATE_HOME = path.join(root, 'state');
});
afterEach(() => { for (const [key, value] of Object.entries(prior)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } rmSync(root, { recursive: true, force: true }); });
const config = (extra: any = {}) => ({ version: 1, runtimeId: 'runtime_antigravity_fixture', product: 'antigravity', mode: 'antigravity-command-gate',
  secret: 'fixture-dedicated-runtime-not-an-mcp-key', hostUrl: 'https://engram.example', waitMs: 1000, antigravityCommandGate: true, ...extra });
// Official native fixture fields/decisions/timeout unit, checked 2026-11-29:
// https://antigravity.google/docs/hooks/#pretooluse
// https://antigravity.google/docs/hooks/#posttooluse
// https://antigravity.google/docs/hooks/#hook-handler-configuration
// This is a contract fixture, not a claim of installed-app certification.
const input = (extra: any = {}) => ({ conversationId: 'ec33ebf9-0cba-4100-8142-c61503f6c587', workspacePaths: ['/work/example'], stepIdx: 19,
  toolCall: { name: 'run_command', args: { CommandLine: '/bin/echo ENGRAM_ANTIGRAVITY_FIXTURE', Cwd: '/work/example', WaitMsBeforeAsync: 5000 } }, ...extra });
function relay(choice = 'approve', change: any = {}, options: any = {}) {
  const calls: any[] = [], delivered: any[] = []; let entry: any;
  return { calls, delivered, deliver: async (value: any) => { delivered.push(value); }, fetchImpl: async (url: string, init: any) => {
    const route = new URL(url).pathname, data = init.body ? JSON.parse(init.body) : null; calls.push({ route, data });
    if (options.fail === route.split('/').at(-1)) throw new Error('Fixture relay failure');
    if (route.endsWith('/requests')) { entry = data; return Response.json({ status: 'waiting' }); }
    if (route.endsWith('/decision')) return Response.json({ status: options.status || 'decided', decision: options.pending ? null : { id: 'decision-fixture', choice, nativeRequestId: entry.nativeRequestId, sessionId: entry.sessionId, operationDigest: entry.operationDigest, ...change } });
    return Response.json({ ok: true });
  } };
}
function output() { let text = ''; return { stream: new Writable({ write(chunk, _, next) { text += chunk; next(); } }), text: () => text }; }
describe('Antigravity explicit selected-command gate', () => {
  test.each(['approve', 'deny'])('returns one exact native %s decision without rewriting args or permission policy', async choice => {
    const fake = relay(choice); const value = await agy.permissionHook(input(), config(), fake);
    expect(value.decision).toBe(choice === 'approve' ? 'auto_approve' : 'deny'); expect(fake.delivered).toEqual([value]);
    expect(Object.keys(value).sort()).toEqual(['decision', 'reason']);
    const payload = fake.calls.find(call => call.route.endsWith('/requests')).data;
    expect(payload.operationDigest).toBe(bridge.operationDigest(payload.operation));
    expect(payload.operation).toEqual({ tool: 'run_command', command: input().toolCall.args.CommandLine, cwd: '/work/example', arguments: {
      command: input().toolCall.args.CommandLine, native: { conversationId: input().conversationId, stepIdx: 19, workspacePaths: ['/work/example'] }, toolArguments: input().toolCall.args } });
    expect(payload.expiresAt).toBeUndefined(); expect(payload.summary).toContain('not an existing');
    expect(fake.calls[0].data).toMatchObject({ capable: true, mode: 'antigravity-command-gate' });
    expect(fake.calls.map(call => call.data?.status).filter(Boolean)).toEqual(['returned']);
  });
  test('complete tool args, native step, tool identity and working directory remain security bound', () => {
    const source = input({ toolCall: { ...input().toolCall, id: 'native-tool-1', args: { ...input().toolCall.args, RunPersistent: false, RequestedTerminalID: 'terminal-1', extra: { nested: 'retained' } } } });
    const operation = agy.nativeScope(source).operation, digest = bridge.operationDigest(operation);
    expect(operation.arguments.toolArguments).toEqual(source.toolCall.args);
    for (const changed of [input({ stepIdx: 20 }), input({ conversationId: 'ec33ebf9-0cba-4100-8142-c61503f6c588' }), input({ toolCall: { ...source.toolCall, id: 'different' } }), input({ toolCall: { ...source.toolCall, args: { ...source.toolCall.args, Cwd: '/work/different' } } }), input({ toolCall: { ...source.toolCall, args: { ...source.toolCall.args, RunPersistent: true } } })]) expect(bridge.operationDigest(agy.nativeScope(changed).operation)).not.toBe(digest);
    source.toolCall.args.extra.nested = 'changed'; expect(operation.arguments.toolArguments.extra.nested).toBe('retained');
  });
  test.each([{ sessionId: 'other-session' }, { operationDigest: 'b'.repeat(64) }, { nativeRequestId: 'old-request' }, { choice: 'allow-always' }, { id: '' }])('mismatched decision stays native: %j', async change => {
    const fake = relay('approve', change); expect(await agy.permissionHook(input(), config(), fake)).toEqual(agy.fallback()); expect(fake.delivered).toEqual([]);
    expect(fake.calls.at(-1).data.status).toBe('response_window_ended');
  });
  test.each(['expired', 'cancelled', 'answered_elsewhere', 'response_window_ended'])('terminal %s response never uses even a matching decision', async status => {
    const fake = relay('approve', {}, { status }); expect(await agy.permissionHook(input(), config(), fake)).toEqual(agy.fallback()); expect(fake.delivered).toEqual([]);
  });
  test('missing opt-in, unsupported tool, invalid native fields and sensitive scopes never advertise capability', async () => {
    const fake = relay(); expect(await agy.permissionHook(input(), config({ antigravityCommandGate: false }), fake)).toEqual(agy.fallback());
    expect(await agy.permissionHook(input({ toolCall: { name: 'ask_permission', args: { Action: 'command', Target: '*' } } }), config(), fake)).toEqual({});
    for (const invalid of [input({ conversationId: 'invalid' }), input({ stepIdx: -1 }), input({ stepIdx: 1.5 }), input({ workspacePaths: null }), input({ hook_event_name: 'PostToolUse' }), input({ toolCall: { name: 'run_command', args: { CommandLine: 'echo ok' } } }), input({ toolCall: { name: 'run_command', args: { ...input().toolCall.args, token: 'private' } } }), input({ toolCall: { name: 'run_command', args: { ...input().toolCall.args, CommandLine: 'command --password private' } } }), input({ toolCall: { name: 'run_command', args: { ...input().toolCall.args, CommandLine: 'x'.repeat(21000) } } })]) expect(await agy.permissionHook(invalid, config(), fake)).toEqual(agy.fallback());
    expect(fake.calls).toEqual([]);
    expect(await agy.permissionHook(input({ toolCall: { ...input().toolCall, permissionScope: 'unknown-native-metadata' } }), config(), fake)).toEqual(agy.fallback());
    expect(fake.calls).toEqual([]);
  });
  test('duplicate and changed same-step hooks cannot replay an approval across restart', async () => {
    const fake = relay(); await agy.permissionHook(input(), config(), fake); const count = fake.calls.length;
    expect(await agy.permissionHook(input(), config(), fake)).toEqual(agy.fallback());
    expect(await agy.permissionHook(input({ toolCall: { ...input().toolCall, args: { ...input().toolCall.args, CommandLine: '/bin/echo DIFFERENT' } } }), config(), fake)).toEqual(agy.fallback());
    expect(fake.calls.length).toBe(count); expect(fake.delivered.length).toBe(1);
    await agy.permissionHook(input({ stepIdx: 20 }), config(), fake);
    const ids = fake.calls.filter(call => call.route.endsWith('/requests')).map(call => call.data.nativeRequestId); expect(new Set(ids).size).toBe(2);
  });
  test('simultaneous duplicate invocations admit one cloud request only', async () => {
    const fake = relay(); const results = await Promise.all([agy.permissionHook(input(), config(), fake), agy.permissionHook(input(), config(), fake)]);
    expect(results.map(result => result.decision).sort()).toEqual(['auto_approve', 'force_ask']); expect(fake.delivered.length).toBe(1);
    expect(fake.calls.filter(call => call.route.endsWith('/requests')).length).toBe(1);
  });
  test.each(['heartbeat', 'requests', 'decision'])('relay %s failure returns force_ask without an approval', async fail => {
    const fake = relay('approve', {}, { fail }); expect(await agy.permissionHook(input(), config(), fake)).toEqual(agy.fallback()); expect(fake.delivered).toEqual([]);
  });
  test('late decision and exhausted local deadline cannot authorize', async () => {
    const fake = relay(); expect(await agy.permissionHook(input(), config(), { ...fake, deadlineAt: Date.now() - 1 })).toEqual(agy.fallback()); expect(fake.delivered).toEqual([]);
    expect(fake.calls).toEqual([]);
    const late = relay(), fetchImpl = late.fetchImpl;
    late.fetchImpl = async (url, init) => { if (new URL(url).pathname.endsWith('/decision')) await new Promise(resolve => setTimeout(resolve, 180)); return fetchImpl(url, init); };
    expect(await agy.permissionHook(input({ stepIdx: 20 }), config(), { ...late, deadlineAt: Date.now() + 250 })).toEqual(agy.fallback()); expect(late.delivered).toEqual([]);
  });
  test('ambiguous stdout delivery is never followed by another native verdict or replay', async () => {
    const fake = relay(); expect(await agy.permissionHook(input(), config(), { ...fake, deliver: async () => { throw new Error('partial stdout'); } })).toEqual({});
    expect(bridge.entries(config())[0].status).toBe('attempted'); expect(await agy.permissionHook(input(), config(), fake)).toEqual(agy.fallback()); expect(fake.delivered).toEqual([]);
  });
  test('post-tool evidence requires the exact returned approved scope, never completes background commands or jobs', async () => {
    const fake = relay(); await agy.permissionHook(input(), config(), fake); const before = fake.calls.length;
    for (const wrong of [input({ stepIdx: 20 }), input({ error: 'permission denied' }), input({ toolCall: { ...input().toolCall, args: { ...input().toolCall.args, WaitMsBeforeAsync: 1 } } })]) await agy.evidenceHook(wrong, 'PostToolUse', config(), fake);
    expect(fake.calls.length).toBe(before);
    await agy.evidenceHook(input(), 'PostToolUse', config(), fake); expect(fake.calls.at(-1).data.status).toBe('started');
    await agy.evidenceHook(input(), 'PostToolUse', config(), fake); expect(fake.calls.filter(call => call.data?.status === 'started').length).toBe(1);
    expect(fake.calls.some(call => call.data?.status === 'completed')).toBe(false);
    expect(fake.calls.filter(call => call.data?.capable).length).toBe(1);
  });
  test('native receipts and Stop cannot independently advertise capability or execute a decision', async () => {
    const fake = relay(); await agy.evidenceHook(input(), 'PostToolUse', config(), fake); await agy.evidenceHook(input(), 'Stop', config(), fake); expect(fake.calls).toEqual([]);
  });
});

describe('Antigravity explicit installation and CLI', () => {
  function credential(extra: any = {}) { const value = config(extra), file = bridge.internals.configFile(value.runtimeId); mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(value), { mode: 0o600 }); return value; }
  test('requires explicit installer acknowledgement even for an already paired runtime', async () => {
    const value = credential({ antigravityCommandGate: false }), out = output();
    await expect(bridge.runApprovalsCli(['install', '--runtime', value.runtimeId, '--dry-run'], { output: out.stream, home: root })).rejects.toThrow('--antigravity-command-gate');
    await bridge.runApprovalsCli(['install', '--runtime', value.runtimeId, '--dry-run', '--antigravity-command-gate'], { output: out.stream, home: root });
    expect(out.text()).toContain('PreToolUse'); expect(JSON.parse(readFileSync(bridge.internals.configFile(value.runtimeId), 'utf8')).antigravityCommandGate).toBe(false);
  });
  test('named group preserves memory and unrelated hooks, uses exact tool matcher and seconds timeout', () => {
    const file = path.join(root, '.gemini', 'config', 'hooks.json'); mkdirSync(path.dirname(file), { recursive: true });
    const prior = { 'engram-memory': { PreInvocation: [{ command: 'memory command' }] }, unrelated: { enabled: false } }; writeFileSync(file, JSON.stringify(prior));
    const plan = bridge.planHookInstall(config({ waitMs: 90000 }), false, { home: root, nodePath: '/node', entrypoint: '/engram/index.js' });
    expect(plan.value['engram-memory']).toEqual(prior['engram-memory']); expect(plan.value.unrelated).toEqual(prior.unrelated);
    expect(plan.value['engram-approvals'].PreToolUse[0].matcher).toBe('run_command'); expect(plan.managed[0].timeout).toBe(100);
    expect(plan.value['engram-approvals'].PostToolUse[0].matcher).toBe('run_command'); expect(plan.managed[1].timeout).toBe(5);
    expect(Object.keys(plan.value['engram-approvals'])).toEqual(['PreToolUse', 'PostToolUse']);
    writeFileSync(file, JSON.stringify(plan.value)); expect(bridge.planHookInstall(config(), true, { home: root }).value).toEqual(prior);
  });
  test('disabled, unrelated or another runtime named group is never overwritten', () => {
    const file = path.join(root, '.gemini', 'config', 'hooks.json'); mkdirSync(path.dirname(file), { recursive: true });
    for (const prior of [{ enabled: false }, { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: 'unrelated' }] }] }, { PreToolUse: [{ matcher: 'run_command', hooks: [{ type: 'command', command: "'/node' '/engram/index.js' approvals hook antigravity PreToolUse --runtime 'another-runtime'" }] }] }]) {
      writeFileSync(file, JSON.stringify({ 'engram-approvals': prior })); expect(() => bridge.planHookInstall(config(), false, { home: root })).toThrow(); expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'engram-approvals': prior });
    }
  });
  test('CLI emits a single verdict and falls back force_ask on unavailable credentials or malformed stdin', async () => {
    const value = credential(), fake = relay(), out = output();
    await bridge.runApprovalsCli(['hook', 'antigravity', 'PreToolUse', '--runtime', value.runtimeId], { ...fake, input: Readable.from([JSON.stringify(input())]), output: out.stream });
    expect(out.text().trim().split('\n').length).toBe(1); expect(JSON.parse(out.text()).decision).toBe('auto_approve');
    for (const body of ['not json', '{}']) { const out = output(); await bridge.runApprovalsCli(['hook', 'antigravity', 'PreToolUse', '--runtime', value.runtimeId], { ...fake, input: Readable.from([body]), output: out.stream }); expect(JSON.parse(out.text()).decision).toBe('force_ask'); }
    const missing = output(); await bridge.runApprovalsCli(['hook', 'antigravity', 'PreToolUse', '--runtime', 'missing'], { input: Readable.from(['{}']), output: missing.stream }); expect(JSON.parse(missing.text()).decision).toBe('force_ask');
  });
});

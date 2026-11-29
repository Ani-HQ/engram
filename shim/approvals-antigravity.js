'use strict';

// Explicit selected-command gate, not a mirror of existing permission cards.
// Native contract: https://antigravity.google/docs/hooks/#pretooluse and
// #posttooluse (checked 2026-11-29). stdout is JSON, timeout is in seconds.
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const approvals = require('./approvals');
const { noLinks, readPrivate, writePrivate, privateDirectory, shellQuote } = require('./memory').internals;
const MODE = 'antigravity-command-gate';
const GROUP = 'engram-approvals';
const fallback = () => ({ decision: 'force_ask', reason: 'Review this command in Antigravity. Engram did not return a confirmed decision.' });
const hash = value => createHash('sha256').update(value).digest('hex');
const optedIn = config => config.product === 'antigravity' && config.mode === MODE && config.antigravityCommandGate === true;

function nativeScope(input) {
  if (!input || typeof input !== 'object' || typeof input.conversationId !== 'string'
    || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.conversationId)
    || !Number.isSafeInteger(input.stepIdx) || input.stepIdx < 0
    || !Array.isArray(input.workspacePaths) || input.workspacePaths.length > 16
    || input.workspacePaths.some(value => typeof value !== 'string' || !path.isAbsolute(value) || value.length > 2000 || /[\u0000-\u001f\u007f]/.test(value))
    || input.toolCall?.name !== 'run_command' || Object.keys(input.toolCall).some(key => !['name', 'args', 'id'].includes(key))
    || !input.toolCall.args || typeof input.toolCall.args !== 'object' || Array.isArray(input.toolCall.args)) throw new Error('Unsupported native command scope.');
  if (input.toolCall.id !== undefined && (typeof input.toolCall.id !== 'string' || !input.toolCall.id || input.toolCall.id.length > 200 || /[\u0000-\u001f\u007f]/.test(input.toolCall.id))) throw new Error('Unsupported native tool identity.');
  const args = input.toolCall.args;
  if (typeof args.CommandLine !== 'string' || !args.CommandLine.trim() || typeof args.Cwd !== 'string' || !path.isAbsolute(args.Cwd)
    || args.Cwd.length > 2000 || /[\u0000-\u001f\u007f]/.test(args.Cwd)) throw new Error('Complete command and working directory required.');
  // Keep the complete args object in a separate envelope. A caller's argument
  // cannot overwrite our session/step binding, and no unknown field is dropped.
  const native = { conversationId: input.conversationId, stepIdx: input.stepIdx, workspacePaths: input.workspacePaths,
    ...(input.toolCall.id === undefined ? {} : { toolCallId: input.toolCall.id }) };
  const operation = JSON.parse(approvals.canonical(approvals.hookOperation({ tool_name: 'run_command', cwd: args.Cwd,
    tool_input: { command: args.CommandLine, native, toolArguments: args } })));
  return { operation, sessionId: input.conversationId, stepIdx: input.stepIdx };
}

function claimInvocation(config, scope, nativeRequestId) {
  const dir = path.dirname(approvals.entryFile(config, nativeRequestId));
  privateDirectory(dir); noLinks(dir);
  // A conversation step is admitted once, even across processes/restarts and
  // changed tool arguments. Duplicate hooks fall back to the native client;
  // no previously approved decision is ever replayed.
  const file = path.join(dir, `admission-${hash(JSON.stringify([scope.sessionId, scope.stepIdx]))}.json`);
  noLinks(file);
  let fd;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    fs.writeFileSync(fd, JSON.stringify({ nativeRequestId, sessionId: scope.sessionId, stepIdx: scope.stepIdx, operationDigest: approvals.operationDigest(scope.operation) }));
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

async function permissionHook(input, config, deps = {}) {
  if (input?.toolCall?.name !== 'run_command') return input?.toolCall?.name ? {} : fallback();
  if (input.hook_event_name && input.hook_event_name !== 'PreToolUse') return fallback();
  if (!optedIn(config)) return fallback();
  let scope;
  try { scope = nativeScope(input); } catch { return fallback(); }
  const nativeRequestId = `agy_${randomUUID()}`;
  try { claimInvocation(config, scope, nativeRequestId); } catch { return fallback(); }
  const waitMs = Math.max(1000, Math.min(90000, Number.isFinite(config.waitMs) ? config.waitMs : 90000));
  const deadlineAt = Math.min(Date.now() + waitMs, deps.deadlineAt || Infinity), network = { ...deps, deadlineAt };
  if (Date.now() >= deadlineAt - 150) return fallback();
  const entry = { nativeRequestId, sessionId: scope.sessionId, stepIdx: scope.stepIdx, runtime: 'antigravity', operation: scope.operation,
    operationDigest: approvals.operationDigest(scope.operation), createdAt: new Date().toISOString(), status: 'waiting' };
  const file = approvals.entryFile(config, nativeRequestId);
  try {
    writePrivate(file, entry);
    // Pairing, installation and post-tool receipts do not advertise capability.
    await approvals.request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: true, version: approvals.VERSION, mode: MODE }, network);
    await approvals.request(config, '/api/execution-runtime/requests', { nativeRequestId, sessionId: scope.sessionId, kind: 'permission',
      title: 'Run an Antigravity command', summary: 'Selected-command gate. This is a future tool call, not an existing Antigravity permission card.',
      project: path.basename(scope.operation.cwd), ...approvals.lifecycleLink(config, 'antigravity', { cwd: scope.operation.cwd, session_id: scope.sessionId }),
      operation: entry.operation, operationDigest: entry.operationDigest }, network);
    while (Date.now() < deadlineAt - 150) {
      const receipt = await approvals.pollDecision(config, entry, network);
      if (['expired', 'cancelled', 'answered_elsewhere', 'response_window_ended'].includes(receipt.status)) break;
      if (approvals.decisionMatches(entry, receipt.decision) && receipt.decision.id.length > 0 && receipt.decision.id.length <= 200) {
        if (Date.now() >= deadlineAt - 150) break;
        entry.decisionId = receipt.decision.id; entry.choice = receipt.decision.choice; entry.status = 'ready';
        writePrivate(file, entry);
        // auto_approve applies to this tool call's default policy only; native
        // explicit Ask/Deny/admin rules remain authoritative. No grants,
        // argument overwrites, or permission overrides are returned.
        const output = { decision: entry.choice === 'approve' ? 'auto_approve' : 'deny',
          reason: entry.choice === 'approve' ? 'Your Engram reviewer approved this exact command once.' : 'Your Engram reviewer denied this exact command.' };
        if (deps.deliver) {
          entry.status = 'attempted'; writePrivate(file, entry);
          await deps.deliver(output);
          entry.status = 'returned'; writePrivate(file, entry);
          try { await approvals.ack(config, entry, 'returned', { ...deps, deadlineAt: Date.now() + 750 }); } catch { /* Never emit a second verdict. */ }
        }
        return output;
      }
      if (receipt.decision) break;
      await (deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))))(Math.min(900, Math.max(0, deadlineAt - Date.now() - 100)));
    }
  } catch { /* Preserve native handling on every unconfirmed path. */ }
  // attempted means stdout may have been written. Never follow an uncertain
  // delivery with another decision, nor retry it on another hook invocation.
  if (entry.status === 'attempted' || entry.status === 'returned') return {};
  entry.status = 'response_window_ended';
  try { writePrivate(file, entry); await approvals.ack(config, entry, 'response_window_ended', { ...deps, deadlineAt: Date.now() + 750 }); } catch {}
  return fallback();
}

async function evidenceHook(input, event, config, deps = {}) {
  if (!optedIn(config)) return {};
  if (event !== 'PostToolUse') return {};
  if ((input?.hook_event_name && input.hook_event_name !== event) || (input?.error !== undefined && input.error !== '')) return {};
  let scope;
  try { scope = nativeScope(input); } catch { return {}; }
  const digest = approvals.operationDigest(scope.operation);
  const matching = approvals.entries(config).filter(entry => entry.runtime === 'antigravity' && entry.sessionId === scope.sessionId && entry.stepIdx === scope.stepIdx
    && entry.operationDigest === digest && entry.status === 'returned' && entry.choice === 'approve');
  if (matching.length !== 1) return {};
  const entry = matching[0];
  try {
    // A returned run_command may only have launched a background process. The
    // hook contains no verified process completion/result, so report started
    // only. No transcript inspection or inferred job outcome is permitted.
    await approvals.ack(config, entry, 'started', deps);
    entry.status = 'started'; writePrivate(approvals.entryFile(config, entry.nativeRequestId), entry);
  } catch {}
  return {};
}

function planHookInstall(config, remove, opts = {}) {
  if (!remove && !optedIn(config)) throw new Error('Antigravity requires explicit --antigravity-command-gate opt-in for selected run_command calls.');
  const file = config.hookSettings || path.join(opts.home || process.env.HOME, '.gemini', 'config', 'hooks.json');
  if (!path.isAbsolute(file)) throw new Error('Choose an absolute Antigravity hook settings path.');
  const value = readPrivate(file, {});
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Unsupported Antigravity hooks; existing settings were preserved.');
  const prior = value[GROUP];
  const events = ['PreToolUse', 'PostToolUse'];
  const suffix = event => ` approvals hook antigravity ${event} --runtime ${shellQuote(config.runtimeId)}`;
  const command = event => `${shellQuote(opts.nodePath || process.execPath)} ${shellQuote(opts.entrypoint || path.join(__dirname, 'index.js'))}${suffix(event)}`;
  if (prior !== undefined) {
    if (!prior || typeof prior !== 'object' || Array.isArray(prior) || Object.entries(prior).some(([event, rows]) => {
      if (event === 'enabled') return typeof rows !== 'boolean';
      return !events.includes(event) || !Array.isArray(rows) || rows.some(row => !row || Object.keys(row).some(key => !['matcher', 'hooks'].includes(key))
        || row.matcher !== 'run_command' || !Array.isArray(row.hooks) || !row.hooks.length || row.hooks.some(handler => !handler || Object.keys(handler).some(key => !['type', 'command', 'timeout'].includes(key))
          || handler.type !== 'command' || typeof handler.command !== 'string' || !handler.command.endsWith(suffix(event))));
    })) throw new Error('Another or unrelated hook uses engram-approvals. Existing settings were preserved.');
    if (!remove && prior.enabled === false) throw new Error('Engram approval hooks are disabled in Antigravity. Review native settings before enabling them.');
  }
  if (remove) delete value[GROUP];
  else value[GROUP] = Object.fromEntries(events.map(event => [event, [{ matcher: 'run_command', hooks: [{ type: 'command', command: command(event),
    timeout: event === 'PreToolUse' ? Math.ceil(Math.max(1000, Math.min(90000, config.waitMs || 90000)) / 1000) + 10 : 5 }] }]]));
  return { file, value, managed: remove ? [] : events.map(event => ({ event, ...value[GROUP][event][0].hooks[0] })) };
}

module.exports = { MODE, GROUP, fallback, nativeScope, permissionHook, evidenceHook, planHookInstall };

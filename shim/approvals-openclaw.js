'use strict';

// A foreground, owner-configured Gateway reviewer. Nothing here installs a
// service, reads OpenClaw's ambient admin token or changes approval policy.
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const approvals = require('./approvals');
const { noLinks, readPrivate, writePrivate } = require('./memory').internals;

function nativeCredential(file) {
  if (!file || !path.isAbsolute(file)) throw new Error('Choose an absolute private native reviewer credential file.');
  const value = readPrivate(file, null);
  if (!value || typeof value.deviceToken !== 'string' || value.deviceToken.length < 16 || /[\r\n]/.test(value.deviceToken)
    || !value.deviceIdentity || typeof value.deviceIdentity !== 'object'
    || ['deviceId', 'publicKeyPem', 'privateKeyPem'].some(key => typeof value.deviceIdentity[key] !== 'string' || !value.deviceIdentity[key])
    || (fs.statSync(file).mode & 0o077) || !Array.isArray(value.scopes) || value.scopes.length !== 1 || value.scopes[0] !== 'operator.approvals') throw new Error('A private paired operator.approvals device credential is required. Ambient gateway credentials are never used.');
  if (Object.hasOwn(value, 'approvalRuntimeToken')) throw new Error('Use a private derived approval-runtime token file, not an inline token.');
  const url = new URL(value.url || 'ws://127.0.0.1:18789');
  // V1 runs beside the Gateway. Remote routing and implicit SSH/device auth are
  // intentionally outside this adapter's credential boundary.
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)) throw new Error('The native approval adapter requires the local loopback Gateway.');
  let approvalRuntimeToken;
  if (value.approvalRuntimeTokenFile !== undefined) {
    if (typeof value.approvalRuntimeTokenFile !== 'string' || !path.isAbsolute(value.approvalRuntimeTokenFile)) throw new Error('Choose an absolute private approval-runtime token file.');
    const tokenFile = readPrivate(value.approvalRuntimeTokenFile, null);
    if (!tokenFile || (fs.statSync(value.approvalRuntimeTokenFile).mode & 0o077)
      || typeof tokenFile.approvalRuntimeToken !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(tokenFile.approvalRuntimeToken)) throw new Error('The private derived approval-runtime token is unavailable.');
    approvalRuntimeToken = tokenFile.approvalRuntimeToken;
  }
  return { url: url.href, deviceToken: value.deviceToken, deviceIdentity: value.deviceIdentity, scopes: ['operator.approvals'], ...(approvalRuntimeToken ? { approvalRuntimeToken } : {}) };
}
function bounded(promise, milliseconds = 5000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Native gateway response was not confirmed.')), milliseconds); })]).finally(() => clearTimeout(timer));
}
async function gatewayConnection(opts, deps = {}) {
  const credential = deps.credential || nativeCredential(opts.credentialFile);
  if (!opts.sdk || !path.isAbsolute(opts.sdk)) throw new Error('Select the installed OpenClaw public gateway-runtime SDK by absolute path.');
  noLinks(opts.sdk);
  const sdk = deps.sdk || await import(pathToFileURL(opts.sdk).href);
  if (typeof sdk.GatewayClient !== 'function') throw new Error('This installed OpenClaw SDK has no verified GatewayClient contract.');
  let settle, reject, live = false;
  const ready = new Promise((resolve, fail) => { settle = resolve; reject = fail; });
  const client = new sdk.GatewayClient({
    url: credential.url, deviceToken: credential.deviceToken, scopes: ['operator.approvals'], role: 'operator',
    clientName: 'gateway-client', clientDisplayName: 'Engram execution approvals', mode: 'backend',
    ...(credential.approvalRuntimeToken ? { approvalRuntimeToken: credential.approvalRuntimeToken, caps: ['approvals'] } : {}),
    deviceIdentity: credential.deviceIdentity, sharedStateMode: 'read-only',
    deviceAuthScope: credential.url,
    preparedDeviceAuth: { token: credential.deviceToken, role: 'operator', scopes: ['operator.approvals'], updatedAtMs: 0 },
    // Never fall back to an ambient admin/device token, or mutate native auth.
    hostDeps: { loadDeviceAuthToken: () => null, storeDeviceAuthToken: () => {}, clearDeviceAuthToken: () => {},
      logDebug: () => {}, logError: () => {},
      loadOrCreateDeviceIdentity: () => { throw new Error('An explicit native identity is required.'); } },
    onHelloOk: hello => {
      const scopes = hello?.auth?.scopes;
      if (!Array.isArray(scopes) || scopes.length !== 1 || scopes[0] !== 'operator.approvals') { reject(new Error('Native reviewer scope was not confirmed.')); client.stop(); return; }
      live = true; settle();
    },
    onConnectError: () => { live = false; reject(new Error('Native reviewer connection was not confirmed.')); },
    onClose: () => { live = false; },
  });
  try { client.start(); await bounded(ready); }
  catch (error) { client.stop(); throw error; }
  return { resolveMethod: credential.approvalRuntimeToken ? 'approval.resolve' : 'exec.approval.resolve', async call(method, params) {
    if (!live || !['exec.approval.list', 'exec.approval.get', 'exec.approval.resolve', 'approval.get', ...(credential.approvalRuntimeToken ? ['approval.resolve'] : [])].includes(method)) throw new Error('Native reviewer operation is unavailable.');
    if (['exec.approval.resolve', 'approval.resolve'].includes(method)
      && (!params || !['allow-once', 'deny'].includes(params.decision) || (method === 'approval.resolve' && params.kind !== 'exec')
        || Object.keys(params).some(key => !(method === 'approval.resolve' ? ['id', 'kind', 'decision'] : ['id', 'decision']).includes(key)))) throw new Error('Only a single exec approval decision is supported.');
    return bounded(Promise.resolve().then(() => client.request(method, params)), 5000);
  }, close() { live = false; client.stop(); } };
}
function pendingRows(value) {
  const rows = Array.isArray(value) ? value : value?.approvals;
  if (!Array.isArray(rows) || rows.length > 256) throw new Error('Unsupported native pending approval response.');
  return rows;
}
function nativeEntry(row) {
  if (!row || typeof row.id !== 'string' || !row.id || row.id.length > 200 || !row.request || typeof row.request !== 'object') return null;
  const value = row.request;
  const sessionId = value.sessionKey || value.sessionId;
  const allowed = row.allowedDecisions || value.allowedDecisions;
  if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) return null;
  const args = Object.fromEntries(['host', 'nodeId', 'agentId', 'commandArgv', 'envKeys', 'systemRunBinding', 'security', 'ask'].filter(key => value[key] !== undefined).map(key => [key, value[key]]));
  let operation, nativeOnly = false, nativeDigest;
  try {
    if (typeof value.command !== 'string' || !value.command || !Array.isArray(allowed) || !allowed.includes('allow-once') || !allowed.includes('deny')) throw new Error('Native interface required.');
    operation = approvals.hookOperation({ tool_name: 'gateway.exec', tool_input: { command: value.command, ...args }, cwd: value.cwd });
  } catch {
    operation = { tool: 'gateway.exec' }; nativeOnly = true;
    nativeDigest = approvals.operationDigest({ command: value.command ?? null, cwd: value.cwd ?? null, ...args });
  }
  const expiresAt = Number.isFinite(row.expiresAtMs) ? new Date(row.expiresAtMs).toISOString() : null;
  return { nativeRequestId: row.id, sessionId, operation, operationDigest: approvals.operationDigest(operation),
    ...(nativeOnly ? { nativeOnly, nativeDigest } : {}), ...(expiresAt ? { expiresAt } : {}), status: 'waiting' };
}
function nativeVerdict(value, expectedId) {
  if (!value || typeof value !== 'object') return null;
  if (value.approval) {
    if (value.approval.id !== expectedId) return null;
    value = value.approval;
    if (!['allowed', 'denied', 'expired', 'cancelled'].includes(value.status)) return null;
  }
  if (value.id !== undefined && value.id !== expectedId) return null;
  if (['allow-once', 'allow-always', 'deny'].includes(value.decision)) return { kind: 'decision', choice: value.decision };
  if (['expired', 'cancelled'].includes(value.status)) return { kind: value.status };
  return null;
}
async function reconcile(config, entry, gateway, deps) {
  let value;
  try { value = await gateway.call('approval.get', { id: entry.nativeRequestId }); }
  catch { try { value = await gateway.call('exec.approval.get', { id: entry.nativeRequestId }); } catch { return false; } }
  const verdict = nativeVerdict(value, entry.nativeRequestId);
  if (!verdict) return false;
  // A matching terminal decision does not identify whose concurrent response
  // won. Only the resolver's saved applied:true receipt proves ours. Retained
  // ackPending receipts are flushed separately without another readback.
  if (verdict.kind === 'decision' && entry.choice && verdict.choice === (entry.choice === 'approve' ? 'allow-once' : 'deny')) return false;
  const status = verdict.kind === 'decision'
    ? 'answered_elsewhere' : verdict.kind;
  await recordNativeOutcome(config, entry, status, deps);
  return true;
}
async function recordNativeOutcome(config, entry, status, deps) {
  // Preserve the authoritative winning outcome before a fallible cloud write.
  // In particular, an applied:false receipt must never become our approval
  // merely because a later readback has the same decision value.
  entry.status = status; entry.ackPending = true;
  writePrivate(approvals.entryFile(config, entry.nativeRequestId), entry);
  await flushNativeAck(config, entry, deps);
}
async function flushNativeAck(config, entry, deps) {
  await approvals.ack(config, entry, entry.status, deps);
  entry.ackPending = false;
  writePrivate(approvals.entryFile(config, entry.nativeRequestId), entry);
}
async function openClawCycle(config, gateway, deps = {}) {
  if (config.product !== 'openclaw' || config.mode !== 'gateway-approval') throw new Error('Pair a separate OpenClaw runtime.');
  // Actual native discovery is the capability check; pairing alone is not one.
  const fresh = pendingRows(await gateway.call('exec.approval.list', {})).map(nativeEntry).filter(Boolean);
  await approvals.request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: true, mode: config.mode, version: approvals.VERSION }, deps);
  const seen = new Set();
  for (const next of fresh.slice(0, 64)) {
    try {
    seen.add(next.nativeRequestId);
    const file = approvals.entryFile(config, next.nativeRequestId);
    let entry = readPrivate(file, null);
    if (entry && (entry.sessionId !== next.sessionId || entry.operationDigest !== next.operationDigest || entry.nativeDigest !== next.nativeDigest)) {
      // A native ID may never be rebound to a changed operation/session.
      try { await approvals.ack(config, entry, 'response_window_ended', deps); } catch {}
      continue;
    }
    if (!entry) { entry = { ...next, ...(next.operation.cwd ? approvals.lifecycleLink(config, 'openclaw', { cwd: next.operation.cwd, session_id: next.sessionId }) : {}) }; writePrivate(file, entry); }
    if (entry.ackPending) { await flushNativeAck(config, entry, deps); continue; }
    if (entry.status !== 'waiting') { if (entry.status === 'attempted') await reconcile(config, entry, gateway, deps); continue; }
    await approvals.request(config, '/api/execution-runtime/requests', { nativeRequestId: entry.nativeRequestId, sessionId: entry.sessionId, kind: entry.nativeOnly ? 'blocked' : 'permission',
      title: entry.nativeOnly ? 'Review permission in OpenClaw' : 'Run a command', summary: entry.nativeOnly ? 'This request needs the native interface. Its operation details were not sent to Engram.' : 'OpenClaw requested one-time command execution.', project: entry.operation.cwd ? path.basename(entry.operation.cwd) || 'OpenClaw' : 'OpenClaw',
      operation: entry.operation, operationDigest: entry.operationDigest, ...(entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
      ...(entry.taskId && entry.runId ? { taskId: entry.taskId, runId: entry.runId } : {}),
    }, deps);
    if (entry.nativeOnly) continue;
    const receipt = await approvals.pollDecision(config, entry, deps);
    if (!approvals.decisionMatches(entry, receipt.decision)) continue;
    // Reread the native queue adjacent to resolution, rather than trusting the
    // earlier card or a client-controlled display field.
    const current = pendingRows(await gateway.call('exec.approval.list', {})).map(nativeEntry).find(item => item?.nativeRequestId === entry.nativeRequestId);
    if (!current) { await reconcile(config, entry, gateway, deps); continue; }
    if (current.sessionId !== entry.sessionId || current.operationDigest !== entry.operationDigest) { await approvals.ack(config, entry, 'response_window_ended', deps); continue; }
    entry.decisionId = receipt.decision.id; entry.choice = receipt.decision.choice;
    entry.status = 'attempted'; writePrivate(file, entry);
    // Write-ahead journal prevents a crash/timeout from replaying a resolver call.
    // A repeated cycle only reads back native state for this decision.
    let result;
    const method = gateway.resolveMethod || 'exec.approval.resolve';
    try { result = await gateway.call(method, { id: entry.nativeRequestId, ...(method === 'approval.resolve' ? { kind: 'exec' } : {}), decision: entry.choice === 'approve' ? 'allow-once' : 'deny' }); }
    catch { await reconcile(config, entry, gateway, deps); continue; }
    const verdict = method === 'approval.resolve' && typeof result?.applied === 'boolean' ? nativeVerdict(result, entry.nativeRequestId) : null;
    if (verdict) {
      const same = verdict.kind === 'decision' && verdict.choice === (entry.choice === 'approve' ? 'allow-once' : 'deny');
      const status = verdict.kind !== 'decision' ? verdict.kind : same && result.applied !== false ? entry.choice === 'approve' ? 'accepted' : 'denied' : 'answered_elsewhere';
      await recordNativeOutcome(config, entry, status, deps);
    } else {
      // Some Gateway versions return {ok:true}, not the winning verdict.
      // That is only a returned response until authoritative read-back succeeds.
      await approvals.ack(config, entry, 'returned', deps);
      await reconcile(config, entry, gateway, deps);
    }
    } catch { /* One unavailable request must not stop other native approvals. */ }
  }
  for (const entry of approvals.entries(config).filter(item => !seen.has(item.nativeRequestId) && (item.ackPending || ['waiting', 'attempted'].includes(item.status)))) {
    if (entry.ackPending) await flushNativeAck(config, entry, deps); else await reconcile(config, entry, gateway, deps);
  }
  return { pending: fresh.length };
}
async function runOpenClaw(opts, deps = {}) {
  const config = approvals.readCredential(opts.runtimeId);
  const gateway = deps.gateway || await gatewayConnection(opts, deps);
  const output = deps.output || process.stdout;
  const controller = deps.controller || new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  output.write('OpenClaw approval relay running in the foreground. Stop with Ctrl-C. No policy or service was installed.\n');
  try {
    while (!controller.signal.aborted) {
      try { await openClawCycle(config, gateway, deps); }
      catch {
        // A failed native connection is not a usable approval channel. Avoid
        // logging native errors, commands or credentials while clearing it.
        try { await approvals.request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: false, mode: config.mode, version: approvals.VERSION }, deps); } catch {}
      }
      if (deps.once) break;
      await new Promise(resolve => { const timer = setTimeout(finish, 2000); function finish() { clearTimeout(timer); controller.signal.removeEventListener('abort', finish); resolve(); } controller.signal.addEventListener('abort', finish, { once: true }); });
    }
  } finally {
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); gateway.close();
    try { await approvals.request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: false, mode: config.mode, version: approvals.VERSION }, deps); } catch {}
  }
  return 0;
}
module.exports = { nativeCredential, gatewayConnection, pendingRows, nativeEntry, nativeVerdict, openClawCycle, runOpenClaw };

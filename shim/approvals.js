'use strict';

// Explicit opt-in execution approvals. This credential is not an MCP key.
// Normal lifecycle hooks never call this module or forward tool arguments.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const memory = require('./memory');
const { redactSecrets } = require('./capture');
const { noLinks, readPrivate, writePrivate, shellQuote } = memory.internals;
const VERSION = require('./package.json').version;
const MAX_JSON = 128 * 1024;
const API_TIMEOUT = 4000;
const DEFAULT_WAIT = 90_000;
const MODES = { 'claude-code': 'permission-hook', codex: 'codex-permission-hook', openclaw: 'gateway-approval', antigravity: 'antigravity-command-gate' };
const productFor = runtime => runtime === 'claude' ? 'claude-code' : runtime;
const validId = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,199}$/.test(value);
const configRoot = () => path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || os.homedir(), '.config'), 'engram', 'approvals');
const stateRoot = () => path.join(process.env.XDG_STATE_HOME || path.join(process.env.HOME || os.homedir(), '.local', 'state'), 'engram-mcp', 'approvals');
const configFile = id => { if (!validId(id)) throw new Error('Choose the runtime ID returned by approvals pair.'); return path.join(configRoot(), `${id}.json`); };
const hash = value => createHash('sha256').update(value).digest('hex');
function canonical(value) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (!value || typeof value !== 'object') throw new Error('Unsupported approval operation.');
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
}
const operationDigest = operation => hash(canonical(operation));
function hostUrl(value) {
  const url = new URL(value);
  if (url.username || url.password || url.search || url.hash || !['', '/'].includes(url.pathname)
    || (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))) throw new Error('Use an HTTPS Engram host, or HTTP on loopback for local development.');
  return url.origin;
}
function readCredential(id) {
  const file = configFile(id);
  const value = readPrivate(file, null);
  if (!value || value.version !== 1 || value.runtimeId !== id || !MODES[value.product] || value.mode !== MODES[value.product]
    || typeof value.secret !== 'string' || value.secret.length < 24 || value.secret.length > 1024 || /[\r\n]/.test(value.secret)
    || (fs.statSync(file).mode & 0o077)) throw new Error('Pair this runtime again; its private approval credential is unavailable.');
  return { ...value, hostUrl: hostUrl(value.hostUrl) };
}
async function jsonInput(input = process.stdin, limit = MAX_JSON) {
  let text = '';
  for await (const chunk of input) { text += chunk.toString('utf8'); if (Buffer.byteLength(text) > limit) throw new Error('Approval input is too large.'); }
  return JSON.parse(text || '{}');
}
async function request(config, route, data, deps = {}) {
  const controller = new AbortController();
  const timeout = Math.max(1, Math.min(API_TIMEOUT, (deps.deadlineAt || Infinity) - Date.now()));
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await (deps.fetchImpl || fetch)(`${hostUrl(config.hostUrl)}${route}`, {
      method: data === undefined ? 'GET' : 'POST', redirect: 'error', signal: controller.signal,
      headers: { ...(config.secret ? { Authorization: `Bearer ${config.secret}` } : {}), ...(data === undefined ? {} : { 'Content-Type': 'application/json' }) },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    });
    if (!response.ok) throw new Error('Approval relay did not accept the request.');
    const reader = response.body?.getReader(); let raw = '', total = 0;
    if (!reader) throw new Error('Approval relay response is empty.');
    const decoder = new TextDecoder();
    try {
      for (;;) { const part = await reader.read(); if (part.done) break; total += part.value.byteLength;
        if (total > MAX_JSON) { await reader.cancel(); throw new Error('Approval relay response is too large.'); }
        raw += decoder.decode(part.value, { stream: true }); }
    } finally { reader.releaseLock(); }
    return JSON.parse(raw + decoder.decode());
  } finally { clearTimeout(timer); }
}
function nativeRoute(nativeRequestId, suffix) { return `/api/execution-runtime/requests/${encodeURIComponent(nativeRequestId)}/${suffix}`; }
function ack(config, entry, status, deps = {}) {
  return request(config, nativeRoute(entry.nativeRequestId, 'ack'), {
    sessionId: entry.sessionId, operationDigest: entry.operationDigest,
    ...(entry.decisionId ? { decisionId: entry.decisionId } : {}), status,
  }, deps);
}
function decisionMatches(entry, decision) {
  return decision && typeof decision.id === 'string' && ['approve', 'deny'].includes(decision.choice)
    && decision.operationDigest === entry.operationDigest && decision.sessionId === entry.sessionId && decision.nativeRequestId === entry.nativeRequestId;
}
async function pollDecision(config, entry, deps = {}) {
  const query = new URLSearchParams({ sessionId: entry.sessionId, operationDigest: entry.operationDigest });
  return request(config, `${nativeRoute(entry.nativeRequestId, 'decision')}?${query}`, undefined, deps);
}
function entryFile(config, nativeRequestId) { return path.join(stateRoot(), config.runtimeId, `${hash(nativeRequestId)}.json`); }
function entries(config) {
  const dir = path.join(stateRoot(), config.runtimeId); noLinks(dir);
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(name => /^[a-f0-9]{64}\.json$/.test(name)).slice(-128).map(name => readPrivate(path.join(dir, name), null)).filter(Boolean) : [];
}
function lifecycleLink(config, runtime, input) {
  try {
    const binding = memory.bindingFor(input.cwd, runtime);
    if (binding.host !== config.hostUrl) return {};
    const active = readPrivate(memory.internals.sessionFile(binding, input.session_id, runtime === 'claude' ? 'claude-code' : runtime), {});
    if (!/^em_[a-f0-9]{64}$/.test(active.runId)) return {};
    const state = readPrivate(path.join(memory.stateRoot(), binding.scope, `${active.runId}.json`), {});
    return /^task_[a-f0-9]{32}$/.test(state.checkpoints?.taskId) ? { runId: active.runId, taskId: state.checkpoints.taskId } : {};
  } catch { return {}; }
}
function rawHookOperation(input) {
  if (typeof input.tool_name !== 'string' || !input.tool_name || input.tool_name.length > 160
    || typeof input.cwd !== 'string' || !path.isAbsolute(input.cwd) || input.cwd.length > 2000
    || !input.tool_input || typeof input.tool_input !== 'object' || Array.isArray(input.tool_input)) throw new Error('Native permission payload is unavailable.');
  const operation = { tool: input.tool_name, arguments: input.tool_input, cwd: input.cwd };
  if (typeof input.tool_input.command === 'string') operation.command = input.tool_input.command;
  return operation;
}
function matchesExecutionEvidence(runtime, entry, digest) {
  if (entry.operationDigest === digest) return true;
  // Codex's native Bash approval includes its human justification as
  // description, but PostToolUse emits only command. Normalize that one known
  // payload difference for evidence, never for approval or decision authority.
  const args = entry.operation?.arguments;
  if (runtime !== 'codex' || entry.operation?.tool !== 'Bash' || !args
    || Object.keys(args).sort().join(',') !== 'command,description'
    || typeof args.command !== 'string' || typeof args.description !== 'string') return false;
  try {
    if (operationDigest(entry.operation) !== entry.operationDigest) return false;
    return operationDigest({ ...entry.operation, arguments: { command: args.command } }) === digest;
  } catch { return false; }
}
function hookOperation(input) {
  const operation = rawHookOperation(input);
  // These tools need richer native UI input or session-wide permission changes.
  if (['AskUserQuestion', 'ExitPlanMode', 'EnterPlanMode'].includes(input.tool_name)) throw new Error('Answer this request in the native client.');
  const serialized = canonical(operation);
  if (Buffer.byteLength(serialized) > 20_000 || redactSecrets(serialized) !== serialized
    || /"(?:[^"\s]*[_-])?(?:password|passwd|secret|token|authorization|cookie|api[_-]?key|credential)(?:[_-][^"\s]*)?"\s*:/i.test(serialized)
    || /(?:--?(?:password|passwd|token|secret|api[_-]?key)|\b(?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY))\s*[=: ]/i.test(serialized)) throw new Error('Review this request in the native client.');
  return operation;
}
function validHook(runtime, input, event) {
  return ['claude', 'codex'].includes(runtime) && input && input.hook_event_name === event
    && typeof input.session_id === 'string' && input.session_id.length > 0 && input.session_id.length <= 200
    && (runtime !== 'codex' || (typeof input.turn_id === 'string' && input.turn_id.length > 0 && input.turn_id.length <= 200))
    && !(runtime === 'claude' && process.env.DEVIN_PROJECT_DIR);
}
async function permissionHook(runtime, input, config, deps = {}) {
  if (!validHook(runtime, input, 'PermissionRequest') || config.product !== productFor(runtime) || config.mode !== MODES[config.product]) return {};
  if (runtime === 'codex' && config.localCodex !== true) return {};
  let operation;
  try { operation = hookOperation(input); }
  catch { return nativeHandoff(runtime, input, config, deps); }
  const waitMs = Math.max(1000, Math.min(DEFAULT_WAIT, config.waitMs || DEFAULT_WAIT));
  const deadlineAt = Math.min(Date.now() + waitMs, deps.deadlineAt || Infinity);
  const network = { ...deps, deadlineAt };
  // The actual hook invocation verifies local-mode support. A config file or
  // version string alone never advertises remote approval capability.
  await request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: true, version: VERSION, mode: config.mode }, network);
  const entry = { nativeRequestId: `hook_${randomUUID()}`, sessionId: input.session_id, operationDigest: operationDigest(operation), operation, runtime,
    turnId: input.turn_id || null, createdAt: new Date().toISOString(), status: 'waiting' };
  const file = entryFile(config, entry.nativeRequestId);
  writePrivate(file, entry);
  try {
    const summary = typeof input.tool_input.description === 'string' && input.tool_input.description.trim()
      ? input.tool_input.description.trim().slice(0, 1000) : operation.command ? `Request to run: ${operation.command}`.slice(0, 1000) : `Permission to use ${input.tool_name}.`;
    await request(config, '/api/execution-runtime/requests', { nativeRequestId: entry.nativeRequestId, sessionId: entry.sessionId, kind: 'permission',
      title: operation.command ? 'Run a command' : `Use ${input.tool_name}`, summary,
      project: path.basename(input.cwd), ...lifecycleLink(config, runtime, input), operation, operationDigest: entry.operationDigest,
      // A command-hook timeout is a relay response window, not native expiry.
    }, network);
    while (Date.now() < deadlineAt - 150) {
      const receipt = await pollDecision(config, entry, network);
      if (decisionMatches(entry, receipt.decision)) {
        entry.decisionId = receipt.decision.id; entry.choice = receipt.decision.choice; entry.status = 'ready';
        writePrivate(file, entry);
        // Return a single-operation response only. No updated input, rules,
        // interrupt flag or session-wide permission grants are emitted.
        const output = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: entry.choice === 'approve' ? 'allow' : 'deny',
          ...(entry.choice === 'deny' ? { message: 'This operation was denied by your Engram reviewer.' } : {}) } } };
        if (deps.deliver) {
          // The command owner flushes stdout before recording that a response
          // was returned. This is still not a native acceptance claim.
          await deps.deliver(output);
          entry.status = 'returned'; writePrivate(file, entry);
          try { await ack(config, entry, 'returned', { ...deps, deadlineAt: Date.now() + 750 }); } catch { /* Response was delivered; never emit a second verdict. */ }
        }
        return output;
      }
      if (receipt.decision || ['expired', 'cancelled', 'answered_elsewhere', 'response_window_ended'].includes(receipt.status)) break;
      await (deps.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms))))(Math.min(900, Math.max(0, deadlineAt - Date.now() - 100)));
    }
  } catch { /* Native prompt remains authoritative on every unconfirmed path. */ }
  entry.status = 'response_window_ended'; writePrivate(file, entry);
  try { await ack(config, entry, 'response_window_ended', { ...deps, deadlineAt: Date.now() + 750 }); } catch { /* Never turn relay failure into a decision. */ }
  return {};
}
async function nativeHandoff(runtime, input, config, deps = {}) {
  const safe = value => typeof value === 'string' && redactSecrets(value) === value && !/[\u0000-\u001f\u007f]/.test(value);
  const operation = { tool: safe(input.tool_name) && input.tool_name.length <= 160 ? input.tool_name : 'Native client' };
  if (safe(input.cwd) && input.cwd.length <= 2000 && path.isAbsolute(input.cwd)) operation.cwd = input.cwd;
  let nativeDigest; try { nativeDigest = operationDigest(rawHookOperation(input)); } catch {}
  const entry = { nativeRequestId: `hook_${randomUUID()}`, sessionId: input.session_id, runtime, nativeOnly: true, nativeDigest,
    operation, operationDigest: operationDigest(operation), status: 'waiting', createdAt: new Date().toISOString(), turnId: input.turn_id || null };
  try {
    writePrivate(entryFile(config, entry.nativeRequestId), entry);
    await request(config, '/api/execution-runtime/heartbeat', { protocolVersion: 1, capable: true, version: VERSION, mode: config.mode }, deps);
    await request(config, '/api/execution-runtime/requests', { nativeRequestId: entry.nativeRequestId, sessionId: entry.sessionId,
      kind: input.tool_name === 'AskUserQuestion' ? 'question' : 'blocked', title: input.tool_name === 'AskUserQuestion' ? 'Answer in the native agent' : 'Review permission in the native agent',
      summary: 'This request needs the native interface. Its operation details were not sent to Engram.', operation, operationDigest: entry.operationDigest,
      ...lifecycleLink(config, runtime, input), ...(operation.cwd ? { project: path.basename(operation.cwd) } : {}),
    }, deps);
  } catch { /* An unavailable handoff never changes the native permission flow. */ }
  return {};
}
async function evidenceHook(runtime, input, event, config, deps = {}) {
  // SessionEnd does not consistently include turn_id on Codex.
  if (!['claude', 'codex'].includes(runtime) || config.product !== productFor(runtime) || input.hook_event_name !== event || typeof input.session_id !== 'string') return {};
  const matching = entries(config).filter(entry => entry.sessionId === input.session_id && entry.runtime === runtime && ['waiting', 'returned'].includes(entry.status));
  if (event === 'SessionEnd') {
    for (const entry of matching) { try { await ack(config, entry, 'cancelled', deps); entry.status = 'cancelled'; writePrivate(entryFile(config, entry.nativeRequestId), entry); } catch {} }
    return {};
  }
  if (!['PostToolUse', 'PostToolUseFailure'].includes(event)) return {};
  let localDigest; try { localDigest = operationDigest(rawHookOperation(input)); } catch {}
  const nativeOnly = matching.filter(entry => entry.nativeOnly && localDigest && entry.nativeDigest === localDigest && (!entry.turnId || entry.turnId === input.turn_id));
  if (nativeOnly.length === 1) {
    const entry = nativeOnly[0];
    try { await ack(config, entry, 'answered_elsewhere', deps); entry.status = 'answered_elsewhere'; writePrivate(entryFile(config, entry.nativeRequestId), entry); } catch {}
    return {};
  }
  let digest; try { digest = operationDigest(hookOperation(input)); } catch { return {}; }
  const candidates = matching.filter(entry => entry.status === 'returned' && matchesExecutionEvidence(runtime, entry, digest) && entry.choice === 'approve'
    && (!entry.turnId || entry.turnId === input.turn_id));
  // No tool_use_id exists on PermissionRequest. Concurrent identical operations
  // are ambiguous, so do not assign execution evidence to either request.
  if (candidates.length !== 1) return {};
  const entry = candidates[0];
  try { await ack(config, entry, 'started', deps); entry.status = 'started'; writePrivate(entryFile(config, entry.nativeRequestId), entry); }
  catch { /* A native result is not replayed as a new decision. */ }
  return {};
}

function options(args) {
  const result = {};
  const names = { '--runtime': 'runtimeId', '--host': 'hostUrl', '--url': 'hostUrl', '--sdk': 'sdk', '--credential-file': 'credentialFile', '--wait-seconds': 'waitSeconds' };
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--code-stdin') { result.codeStdin = true; continue; }
    if (args[i] === '--dry-run') { result.dryRun = true; continue; }
    if (args[i] === '--local-codex') { result.localCodex = true; continue; }
    if (args[i] === '--antigravity-command-gate') { result.antigravityCommandGate = true; continue; }
    if (!names[args[i]] || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error('Use documented approvals options; never put credentials in command arguments.');
    result[names[args[i]]] = args[++i];
  }
  return result;
}
async function pairingCode(input, output, piped) {
  if (piped) {
    let text = ''; for await (const chunk of input) { text += chunk.toString('utf8'); if (text.length > 2048) throw new Error('Pairing input is too large.'); }
    const raw = text.trim(); return raw.startsWith('{') ? JSON.parse(raw).pairingCode : raw;
  }
  if (!input.isTTY || typeof input.setRawMode !== 'function') throw new Error('Use a terminal for the hidden code prompt, or --code-stdin.');
  return new Promise((resolve, reject) => {
    let value = '', done = false; const raw = input.isRaw;
    const finish = error => { if (done) return; done = true; input.removeListener('data', data); input.removeListener('end', end); input.setRawMode(raw); input.pause(); output.write('\n'); error ? reject(error) : resolve(value); };
    const end = () => finish(new Error('Pairing was cancelled.'));
    const data = chunk => { for (const char of chunk.toString('utf8')) {
      if (char === '\u0003' || char === '\u0004') return finish(new Error('Pairing was cancelled.'));
      if (char === '\r' || char === '\n') return finish();
      if (char === '\u007f' || char === '\b') value = value.slice(0, -1);
      else if (char >= ' ' && char <= '~') value += char;
      else return finish(new Error('Paste the pairing code only.'));
      if (value.length > 1024) return finish(new Error('Pairing code is too long.'));
    } };
    input.setRawMode(true); input.on('data', data); input.once('end', end); output.write('Pairing code (hidden; paste, then press Enter): '); input.resume();
  });
}
async function pair(opts, deps = {}) {
  const host = hostUrl(opts.hostUrl);
  const code = await pairingCode(deps.input || process.stdin, deps.output || process.stdout, opts.codeStdin);
  if (typeof code !== 'string' || !code.trim() || code.length > 1024) throw new Error('Paste the current one-time pairing code from Attention.');
  const value = await request({ hostUrl: host }, '/api/execution-runtime/pair', { pairingCode: code.trim() }, deps);
  if (!validId(value.runtimeId) || !MODES[value.product] || value.mode !== MODES[value.product] || typeof value.secret !== 'string' || value.secret.length < 24 || /[\r\n]/.test(value.secret)) throw new Error('Pairing was not confirmed. Create a new pairing code in Attention.');
  const file = configFile(value.runtimeId);
  if (fs.existsSync(file)) throw new Error('This runtime is already paired locally. Preserve its configuration and create a new runtime pairing.');
  writePrivate(file, { version: 1, runtimeId: value.runtimeId, secret: value.secret, hostUrl: host, workspaceId: value.workspaceId, product: value.product, mode: value.mode, host: value.host, profile: value.profile, waitMs: DEFAULT_WAIT });
  return { runtimeId: value.runtimeId, product: value.product, mode: value.mode };
}
function planHookInstall(config, remove = false, opts = {}) {
  if (config.product === 'antigravity') return require('./approvals-antigravity').planHookInstall(config, remove, opts);
  const runtime = config.product === 'claude-code' ? 'claude' : config.product;
  if (!['claude', 'codex'].includes(runtime)) throw new Error('OpenClaw uses the approvals openclaw foreground adapter, not command hooks.');
  const home = opts.home || process.env.HOME || os.homedir();
  const nativeRoot = runtime === 'claude' ? (process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude')) : (process.env.CODEX_HOME || path.join(home, '.codex'));
  if (!path.isAbsolute(nativeRoot)) throw new Error('The native configuration directory must be absolute.');
  const file = config.hookSettings || path.join(nativeRoot, runtime === 'claude' ? 'settings.json' : 'hooks.json');
  const value = readPrivate(file, {});
  if (!value || typeof value !== 'object' || Array.isArray(value) || (value.hooks && (typeof value.hooks !== 'object' || Array.isArray(value.hooks)))) throw new Error('Unsupported hook configuration; existing settings were preserved.');
  if (!remove && value.disableAllHooks === true) throw new Error('Hooks are disabled. Review native policy before opting in.');
  const command = event => `${shellQuote(opts.nodePath || process.execPath)} ${shellQuote(opts.entrypoint || path.join(__dirname, 'index.js'))} approvals hook ${runtime} ${event} --runtime ${shellQuote(config.runtimeId)}`;
  const timeout = event => event === 'PermissionRequest' ? Math.ceil(config.waitMs / 1000) + 10 : runtime === 'codex' && event === 'SessionEnd' ? 3 : 5;
  value.hooks ||= {};
  const events = ['PermissionRequest', 'PostToolUse', ...(runtime === 'claude' ? ['PostToolUseFailure'] : []), 'SessionEnd'];
  for (const event of events) {
    const rows = value.hooks[event] || [];
    if (!Array.isArray(rows)) throw new Error('Unsupported native event hooks; existing settings were preserved.');
    if (!remove && rows.some(row => Array.isArray(row?.hooks) && row.hooks.some(hook => typeof hook.command === 'string'
      && hook.command.includes(` approvals hook ${runtime} ${event} --runtime `)
      && !hook.command.endsWith(` approvals hook ${runtime} ${event} --runtime ${shellQuote(config.runtimeId)}`)))) throw new Error('Another Engram approval runtime already uses this native configuration. Uninstall it before pairing a replacement.');
    const retained = rows.map(row => {
      if (!row || !Array.isArray(row.hooks)) return row;
      const suffix = ` approvals hook ${runtime} ${event} --runtime ${shellQuote(config.runtimeId)}`;
      const hooks = row.hooks.filter(hook => typeof hook.command !== 'string' || !hook.command.endsWith(suffix));
      return hooks.length ? { ...row, hooks } : null;
    }).filter(Boolean);
    if (!remove) retained.push({ matcher: '*', hooks: [{ type: 'command', command: command(event), timeout: timeout(event),
      ...(runtime === 'codex' ? { statusMessage: event === 'PermissionRequest' ? 'Engram: waiting for your approval' : 'Engram: confirming approval activity' } : {}) }] });
    if (retained.length) value.hooks[event] = retained; else delete value.hooks[event];
  }
  return { file, value, managed: events.map(event => ({ event, command: command(event), timeout: timeout(event) })) };
}
async function runApprovalsCli(args, deps = {}) {
  const [action, ...rest] = args; const output = deps.output || process.stdout;
  if (!action || action === '--help') { output.write('Usage: engram-mcp approvals pair --host <https-host> [--code-stdin]\n       engram-mcp approvals install|uninstall --runtime <paired-runtime-id> [--dry-run] [--wait-seconds 5..90] [--local-codex] [--antigravity-command-gate]\n       engram-mcp approvals openclaw --runtime <paired-runtime-id> --sdk <absolute-gateway-runtime.js> --credential-file <private-native-reviewer.json>\nPairing creates no native permissions. Installation is explicit; decisions apply once, never to a session or policy. Antigravity gates selected future run_command calls; existing permission cards remain native. Unsupported requests stay in the native client.\n'); return 0; }
  if (action === 'hook') {
    let emitted = false;
    const [runtime, event, ...flags] = rest;
    try { const opts = options(flags); const config = readCredential(opts.runtimeId); const input = await jsonInput(deps.input || process.stdin);
      // A failed write may have partially flushed stdout. Never append another
      // native decision after attempting delivery.
      const deliver = async result => { emitted = true; await new Promise((resolve, reject) => output.write(`${JSON.stringify(result)}\n`, error => error ? reject(error) : resolve())); };
      const result = runtime === 'antigravity'
        ? event === 'PreToolUse' ? await require('./approvals-antigravity').permissionHook(input, config, { ...deps, deliver }) : await require('./approvals-antigravity').evidenceHook(input, event, config, deps)
        : event === 'PermissionRequest' ? await permissionHook(runtime, input, config, { ...deps, deliver }) : await evidenceHook(runtime, input, event, config, deps);
      if (!emitted) output.write(`${JSON.stringify(result)}\n`);
    } catch { if (!emitted) output.write(`${JSON.stringify(runtime === 'antigravity' && event === 'PreToolUse' ? require('./approvals-antigravity').fallback() : {})}\n`); }
    return 0;
  }
  const opts = options(rest);
  if (action === 'pair') { const value = await pair(opts, deps); output.write(`Paired ${value.product}: ${value.runtimeId}\nRemote approvals are not active until the native adapter receives a supported request.\n`); return 0; }
  if (['install', 'uninstall'].includes(action)) {
    const config = readCredential(opts.runtimeId);
    if (action === 'install' && config.product === 'codex') {
      if (!opts.localCodex) throw new Error('Codex approval hooks require explicit --local-codex acknowledgement and native /hooks review. Work Cloud is unsupported.');
      config.localCodex = true;
    }
    if (action === 'install' && config.product === 'antigravity') {
      if (!opts.antigravityCommandGate) throw new Error('Antigravity requires explicit --antigravity-command-gate. This gates selected future run_command calls, not existing permission cards.');
      config.antigravityCommandGate = true;
    }
    if (opts.waitSeconds !== undefined) { const seconds = Number(opts.waitSeconds); if (!Number.isInteger(seconds) || seconds < 5 || seconds > 90) throw new Error('Use a response window between 5 and 90 seconds.'); config.waitMs = seconds * 1000; }
    const plan = planHookInstall(config, action === 'uninstall', deps);
    if (opts.dryRun) { output.write(`${JSON.stringify({ action, file: plan.file, managed: plan.managed, changed: false }, null, 2)}\n`); return 0; }
    config.hookSettings = plan.file;
    writePrivate(plan.file, plan.value, true); writePrivate(configFile(config.runtimeId), config);
    output.write(`${action === 'install' ? 'Installed' : 'Removed'} only this runtime’s Engram approval hooks: ${plan.file}\n${config.product === 'codex' ? 'Review and trust the exact definitions through /hooks. Only a real local PermissionRequest can verify compatibility; Work Cloud and disabled or managed-only hooks remain unsupported.\n' : config.product === 'antigravity' ? 'Review the named engram-approvals hook in Antigravity Customizations. Start a fresh conversation after loading it. This gates future run_command calls only; native explicit Ask/Deny/admin rules and existing permission cards stay authoritative.\n' : 'Reload Claude Code on this host to load the updated hooks. Sandbox network and operating-system prompts remain native.\n'}`); return 0;
  }
  if (action === 'openclaw') return require('./approvals-openclaw').runOpenClaw(opts, deps);
  throw new Error('Unknown approvals command. Run engram-mcp approvals --help.');
}
module.exports = { VERSION, MODES, canonical, operationDigest, hostUrl, readCredential, request, ack, pollDecision, decisionMatches, entryFile, entries, hookOperation,
  permissionHook, evidenceHook, pair, planHookInstall, runApprovalsCli, lifecycleLink, internals: { configFile, stateRoot, pairingCode, options, jsonInput, rawHookOperation } };

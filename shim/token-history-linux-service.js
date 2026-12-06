'use strict';

// User-systemd scheduling only. Native hooks, bindings and other jobs are never
// rewritten. Timer/oneshot semantics: systemd.timer(5), systemd.service(5).
// https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html
// https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const files = require('./setup-files');
const helpers = require('./memory').internals;
const LABEL = 'com.ani.engram.token-usage', SERVICE = LABEL + '.service', TIMER = LABEL + '.timer', INTERVAL = 60;
const ENV_KEYS = ['HOME', 'PATH', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'HERMES_HOME', 'OPENCLAW_STATE_DIR'];
const RUN_FIELDS = ['version', 'phase', 'result', 'startedAtMs', 'updatedAtMs', 'finishedAtMs', 'durationMs', 'files', 'bytes', 'partial', 'skipped', 'skippedUnbound', 'skippedRouteChanged', 'skippedIdentityUnavailable', 'batchesSent', 'batchesFailed', 'deferred'];
const PROPERTIES = ['Id', 'LoadState', 'ActiveState', 'SubState', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'Transient', 'UnitFileState', 'Result', 'ExecMainStatus'];
const hash = value => createHash('sha256').update(value).digest('hex');
const fail = () => { throw new Error('Token collector could not verify its owned private files or user-systemd service. Existing settings were preserved.'); };
const clean = value => typeof value === 'string' && value.length > 0 && value.length <= 8192 && !/[\x00-\x1f\x7f]/.test(value);
const absolute = value => clean(value) && path.isAbsolute(value) && path.resolve(value) === value;
const valueQuote = value => '"' + value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%') + '"';
const quote = value => valueQuote(value.replace(/\$/g, '$$$$'));

function privateSnapshot(file) {
  helpers.noLinks(file); let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size > 2 * 1024 * 1024 || st.mode & 0o077 || (process.getuid && st.uid !== process.getuid())) fail();
    return { content: fs.readFileSync(fd), mode: st.mode & 0o777, ino: st.ino, dev: st.dev };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function ownedPath(value, home, mustExist = false) {
  if (!absolute(value) || (value !== home && !value.startsWith(home + path.sep))) fail();
  helpers.noLinks(value);
  let current = value;
  while (true) {
    try {
      const st = fs.lstatSync(current);
      if (!st.isDirectory() || (process.getuid && st.uid !== process.getuid()) || st.mode & 0o022) fail();
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || mustExist || current === home) throw error;
      current = path.dirname(current);
    }
  }
  return value;
}
function executable(file) {
  if (!absolute(file)) fail();
  const resolved = fs.realpathSync(file), st = fs.statSync(resolved);
  if (!st.isFile() || st.mode & 0o022 || (process.getuid && st.uid !== 0 && st.uid !== process.getuid())) fail();
  fs.accessSync(resolved, fs.constants.X_OK); return resolved;
}
function pathEnvironment(value, node) {
  const selected = value || `${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin`;
  if (!clean(selected)) fail();
  const entries = [];
  for (const dir of selected.split(':')) {
    if (!absolute(dir)) fail();
    try {
      const canonical = fs.realpathSync(dir), st = fs.statSync(canonical);
      if (!st.isDirectory() || st.mode & 0o022 || (process.getuid && st.uid !== 0 && st.uid !== process.getuid())) fail();
      if (!entries.includes(dir)) entries.push(dir);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  if (!entries.length) fail();
  return entries.join(':');
}
function environmentOf(selected, home, node, strict = false) {
  if (!selected || typeof selected !== 'object' || Array.isArray(selected)) fail();
  if (strict && Object.keys(selected).some(key => !ENV_KEYS.includes(key))) fail();
  if (strict && selected.HOME !== home) fail();
  const environment = { HOME: home, PATH: pathEnvironment(selected.PATH, node) };
  for (const key of ENV_KEYS.filter(key => !['HOME', 'PATH'].includes(key))) if (selected[key]) environment[key] = ownedPath(selected[key], home, ['HERMES_HOME', 'OPENCLAW_STATE_DIR'].includes(key));
  return environment;
}
function context(dependencies = {}) {
  if ((dependencies.platform || process.platform) !== 'linux') throw new Error('The user-systemd token collector requires Linux.');
  const input = dependencies.home || process.env.HOME || os.homedir();
  if (!absolute(input)) fail(); helpers.noLinks(input);
  const home = fs.realpathSync(input); ownedPath(home, home, true);
  const uid = process.getuid?.();
  if (!Number.isSafeInteger(uid) || uid < 0) fail();
  const node = executable(dependencies.nodePath || process.execPath), envBinary = executable(dependencies.envPath || '/usr/bin/env');
  const selected = { ...(dependencies.environment || process.env) };
  if (dependencies.dataHome) selected.XDG_DATA_HOME = dependencies.dataHome;
  const environment = environmentOf(selected, home, node);
  const dataHome = environment.XDG_DATA_HOME || path.join(home, '.local', 'share');
  const configHome = environment.XDG_CONFIG_HOME || path.join(home, '.config');
  const root = path.join(dataHome, 'engram-mcp'), unitRoot = path.join(configHome, 'systemd', 'user');
  const service = path.join(unitRoot, SERVICE), timer = path.join(unitRoot, TIMER), manifest = path.join(root, 'token-history-linux-service.json');
  for (const file of [service, timer, manifest]) helpers.noLinks(file);
  const call = dependencies.systemctl || (args => spawnSync('/usr/bin/systemctl', ['--user', '--no-pager', ...args], { encoding: 'utf8', timeout: 10000, maxBuffer: 65536 }));
  const systemctl = args => { const result = call(args); if (!result || result.error || !Number.isInteger(result.status)) fail(); return result; };
  return { home, uid, node, envBinary, root, dataHome, unitRoot, service, timer, manifest, environment, systemctl, dependencies };
}
// WorkingDirectory accepts the native unquoted ~ token for the user manager.
// Unlike ExecStart argv, its path parser does not remove surrounding quotes.
// https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#WorkingDirectory=
function serviceText(value) {
  const argv = [value.envBinary, '-i', ...Object.entries(value.environment).sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `${key}=${v}`), value.node, value.entrypoint];
  return `[Unit]\nDescription=Engram token usage collector\n\n[Service]\nType=oneshot\nExecStart=${argv.map(quote).join(' ')}\nWorkingDirectory=~\nUnsetEnvironment=LD_PRELOAD LD_LIBRARY_PATH NODE_OPTIONS NODE_PATH BUN_OPTIONS PYTHONPATH PYTHONHOME\nStandardOutput=null\nStandardError=null\nTimeoutStartSec=50\nKillMode=control-group\nUMask=0077\nSuccessExitStatus=75\n`;
}
function timerText() {
  return `[Unit]\nDescription=Collect Engram token usage every minute\n\n[Timer]\nOnActiveSec=15s\nOnUnitActiveSec=60s\nAccuracySec=1s\nRandomizedDelaySec=0\nUnit=${SERVICE}\n\n[Install]\nWantedBy=timers.target\n`;
}
function checkEnableLink(ctx) {
  const file = path.join(ctx.unitRoot, 'timers.target.wants', TIMER);
  helpers.noLinks(path.dirname(file));
  try {
    const st = fs.lstatSync(file);
    if (!st.isSymbolicLink() || (process.getuid && st.uid !== process.getuid())) fail();
    if (path.resolve(path.dirname(file), fs.readlinkSync(file)) !== ctx.timer) fail();
    return true;
  } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}
function owned(ctx) {
  const service = privateSnapshot(ctx.service), timer = privateSnapshot(ctx.timer), manifest = privateSnapshot(ctx.manifest);
  if (!service && !timer && !manifest) { if (checkEnableLink(ctx)) fail(); return null; }
  if (!service || !timer || !manifest) fail();
  let value; try { value = JSON.parse(manifest.content.toString('utf8')); } catch { fail(); }
  const keys = ['version', 'platform', 'label', 'node', 'envBinary', 'entrypoint', 'environment', 'serviceHash', 'timerHash'];
  if (!value || value.version !== 1 || value.platform !== 'linux' || value.label !== LABEL || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key)) || !absolute(value.node) || !absolute(value.envBinary)) fail();
  const environment = environmentOf(value.environment, ctx.home, value.node, true);
  if (JSON.stringify(environment) !== JSON.stringify(value.environment)) fail();
  const runtimeRoot = path.join(ctx.root, 'runtimes');
  if (!absolute(value.entrypoint) || path.dirname(path.dirname(value.entrypoint)) !== runtimeRoot || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?-[a-f0-9]{20}$/.test(path.basename(path.dirname(value.entrypoint))) || path.basename(value.entrypoint) !== 'token-history-worker.js') fail();
  // Recompute the immutable package identity even on update to a newer source.
  // A changed old worker never becomes ownership proof for stopping a job.
  const runtime = files.runtimePayload({ source: path.dirname(value.entrypoint), home: ctx.home, dataHome: ctx.dataHome }, helpers);
  if (runtime.root !== path.dirname(value.entrypoint)) fail();
  for (const item of runtime.writes) if (!privateSnapshot(item.file)?.content.equals(Buffer.from(item.value))) fail();
  if (!service.content.equals(Buffer.from(serviceText(value))) || !timer.content.equals(Buffer.from(timerText())) || value.serviceHash !== hash(service.content) || value.timerHash !== hash(timer.content)) fail();
  checkEnableLink(ctx);
  return { value, service, timer, manifest };
}
function properties(ctx, unit) {
  const result = ctx.systemctl(['show', unit, '--property=' + PROPERTIES.join(',')]);
  if (![0, 4].includes(result.status) || typeof result.stdout !== 'string' || result.stdout.length > 65536) fail();
  const value = {};
  for (const line of result.stdout.split('\n').filter(Boolean)) {
    const at = line.indexOf('='); if (at < 1) fail();
    const key = line.slice(0, at); if (!PROPERTIES.includes(key) || Object.hasOwn(value, key)) fail();
    value[key] = line.slice(at + 1);
  }
  if (['Id', 'LoadState', 'ActiveState', 'FragmentPath', 'DropInPaths', 'NeedDaemonReload', 'Transient', 'UnitFileState'].some(key => !Object.hasOwn(value, key)) || value.Id !== unit || !['loaded', 'not-found', 'masked'].includes(value.LoadState) || !['yes', 'no'].includes(value.NeedDaemonReload) || !['yes', 'no'].includes(value.Transient)) fail();
  return value;
}
function loadState(ctx, expected) {
  const service = properties(ctx, SERVICE), timer = properties(ctx, TIMER);
  const conflict = (item, file) => {
    if (item.LoadState === 'not-found') return false;
    if (!expected || item.DropInPaths || item.Transient !== 'no' || item.NeedDaemonReload !== 'no') return true;
    return item.LoadState === 'masked' ? item.FragmentPath !== '/dev/null' : item.FragmentPath !== file;
  };
  const disabled = ['disabled', 'masked', 'masked-runtime'].includes(timer.UnitFileState) || timer.LoadState === 'masked' || service.LoadState === 'masked';
  const enabled = ['enabled', 'enabled-runtime'].includes(timer.UnitFileState);
  return { loaded: ['active', 'activating'].includes(timer.ActiveState), enabled, disabled, conflict: conflict(service, ctx.service) || conflict(timer, ctx.timer), running: ['active', 'activating'].includes(service.ActiveState), lastExitStatus: /^\d+$/.test(service.ExecMainStatus || '') && Number.isSafeInteger(Number(service.ExecMainStatus)) ? Number(service.ExecMainStatus) : null };
}
function linger(ctx) {
  try {
    const call = ctx.dependencies.loginctl || (args => spawnSync('/usr/bin/loginctl', args, { encoding: 'utf8', timeout: 5000, maxBuffer: 4096 }));
    const result = call(['show-user', String(ctx.uid), '--property=Linger', '--value']);
    return !result?.error && result?.status === 0 && ['yes', 'no'].includes(result.stdout?.trim()) ? result.stdout.trim() === 'yes' : null;
  } catch { return null; }
}
function lastRun(ctx) {
  try {
    const value = (ctx.dependencies.readRunReceipt || require('./token-history-worker').readRunReceipt)({ home: ctx.home, environment: ctx.environment });
    if (!value || Object.keys(value).length !== RUN_FIELDS.length || RUN_FIELDS.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0) || Object.keys(value).some(key => !RUN_FIELDS.includes(key)) || value.version !== 1 || value.phase < 1 || value.phase > 8 || value.result > 5 || value.deferred > 1 || value.updatedAtMs < value.startedAtMs || (value.finishedAtMs && value.finishedAtMs < value.startedAtMs)) return null;
    return Object.fromEntries(RUN_FIELDS.map(key => [key, value[key]]));
  } catch { return null; }
}
function statusResult(ctx, existing, state) {
  const receipt = existing ? lastRun(ctx) : null;
  return { installed: Boolean(existing), ...state, intervalSeconds: INTERVAL, userLinger: linger(ctx), ...(receipt ? { lastRun: receipt } : {}) };
}
function serviceStatus(dependencies = {}) { const ctx = context(dependencies), existing = owned(ctx); return statusResult(ctx, existing, loadState(ctx, existing?.value)); }
function atomic(file, content, mode = 0o600) {
  helpers.noLinks(file); const temporary = `${file}.engram-${randomUUID()}.tmp`;
  try { fs.writeFileSync(temporary, content, { flag: 'wx', mode }); fs.renameSync(temporary, file); }
  finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
function restore(plan, changed, backups, runtimeRoot) {
  let complete = true;
  for (const item of [...plan].reverse()) if (changed.includes(item.file)) {
    try {
      if (!privateSnapshot(item.file)?.content.equals(item.content)) { complete = false; continue; }
      if (item.before) atomic(item.file, item.before.content, item.before.mode); else fs.unlinkSync(item.file);
    } catch { complete = false; }
  }
  for (const file of backups) { try { fs.unlinkSync(file); } catch { complete = false; } }
  for (const dir of [...new Set(plan.filter(item => item.file.startsWith(runtimeRoot + path.sep)).map(item => path.dirname(item.file)))].sort((a, b) => b.length - a.length)) {
    let current = dir; while (current === runtimeRoot || current.startsWith(runtimeRoot + path.sep)) { try { fs.rmdirSync(current); } catch { break; } current = path.dirname(current); }
  }
  return complete;
}
function command(ctx, args) { if (ctx.systemctl(args).status !== 0) fail(); }
function installService(dependencies = {}) {
  const ctx = context(dependencies), existing = owned(ctx), prior = loadState(ctx, existing?.value);
  if (prior.conflict) fail();
  const payload = files.runtimePayload({ source: dependencies.source || __dirname, home: ctx.home, dataHome: ctx.dataHome }, helpers);
  for (const write of payload.writes) { const before = privateSnapshot(write.file); if (before && !before.content.equals(Buffer.from(write.value))) fail(); }
  const entrypoint = path.join(payload.root, 'token-history-worker.js');
  if (!payload.writes.some(item => item.file === entrypoint)) fail();
  const value = { version: 1, platform: 'linux', label: LABEL, node: ctx.node, envBinary: ctx.envBinary, entrypoint, environment: ctx.environment };
  const service = serviceText(value), timer = timerText(); value.serviceHash = hash(service); value.timerHash = hash(timer);
  if (existing?.service.content.equals(Buffer.from(service)) && existing.timer.content.equals(Buffer.from(timer))) return statusResult(ctx, existing, prior);
  const plan = files.planWrites([...payload.writes, { file: ctx.service, kind: 'text', value: service }, { file: ctx.timer, kind: 'text', value: timer }, { file: ctx.manifest, kind: 'json', value }], helpers);
  for (const [file, expected] of [[ctx.service, existing?.service], [ctx.timer, existing?.timer], [ctx.manifest, existing?.manifest]]) {
    const before = plan.find(item => item.file === file).before;
    if (expected ? !before?.content.equals(expected.content) || before.ino !== expected.ino || before.dev !== expected.dev : before !== null) fail();
  }
  const committed = files.commitWrites(plan, helpers, dependencies); let activationAttempted = false, stopped = false;
  try {
    if (prior.loaded) { command(ctx, ['stop', TIMER]); stopped = true; }
    command(ctx, ['daemon-reload']);
    if (loadState(ctx, value).conflict) fail();
    if (!existing) { activationAttempted = true; command(ctx, ['enable', '--now', TIMER]); }
    else if (prior.loaded && !prior.disabled) { activationAttempted = true; command(ctx, ['start', TIMER]); }
    const next = loadState(ctx, value);
    if (next.conflict || ((!existing || (prior.loaded && !prior.disabled)) && !next.loaded) || (!existing && !next.enabled)) fail();
    return statusResult(ctx, { value }, next);
  } catch {
    // An uncertain enable/start may have launched our worker. Stop only after
    // verifying these exact units; otherwise retain its immutable runtime.
    try {
      const next = loadState(ctx, value); if (next.conflict) fail();
      if (activationAttempted) { command(ctx, ['stop', TIMER, SERVICE]); if (!existing) command(ctx, ['disable', TIMER]); }
    } catch { throw new Error('Token collector cleanup could not be verified. Its owned files were preserved; review status before retrying.'); }
    const restored = restore(plan, committed.changed, committed.backups, payload.root); let restarted = true;
    try { command(ctx, ['daemon-reload']); if (stopped && restored) command(ctx, ['start', TIMER]); } catch { restarted = false; }
    throw new Error(restored && restarted ? 'Token collector setup did not finish. Its files and previous user service were restored.' : 'Token collector setup did not finish. A concurrent change or service error prevented complete restoration.');
  }
}
function uninstallService(dependencies = {}) {
  const ctx = context(dependencies), existing = owned(ctx), prior = loadState(ctx, existing?.value);
  if (prior.conflict) fail();
  if (!existing) return statusResult(ctx, null, prior);
  const snapshots = [[ctx.service, existing.service], [ctx.timer, existing.timer], [ctx.manifest, existing.manifest]], removed = [];
  try {
    command(ctx, ['stop', TIMER, SERVICE]);
    if (prior.enabled) command(ctx, ['disable', TIMER]);
    for (const [file, expected] of snapshots) {
      const current = privateSnapshot(file);
      if (!current?.content.equals(expected.content) || current.ino !== expected.ino || current.dev !== expected.dev) fail();
      fs.unlinkSync(file); removed.push([file, expected]);
    }
    command(ctx, ['daemon-reload']);
  } catch {
    let complete = true;
    for (const [file, expected] of removed) { try { if (privateSnapshot(file)) { complete = false; continue; } atomic(file, expected.content, expected.mode); } catch { complete = false; } }
    try {
      if (snapshots.some(([file, expected]) => !privateSnapshot(file)?.content.equals(expected.content))) complete = false;
      if (complete) {
        command(ctx, ['daemon-reload']);
        if (loadState(ctx, existing.value).conflict) fail();
        if (prior.enabled) command(ctx, ['enable', TIMER]);
        if (prior.loaded) command(ctx, ['start', TIMER]);
      }
    } catch { complete = false; }
    throw new Error(complete ? 'Token collector removal did not finish. Its owned files and previous timer were restored.' : 'Token collector removal could not restore a concurrent change; review status before retrying.');
  }
  return { installed: false, loaded: false, enabled: false, disabled: prior.disabled, conflict: false, running: false, lastExitStatus: null, intervalSeconds: INTERVAL, userLinger: linger(ctx) };
}
async function runServiceCli(args, dependencies = {}) {
  const out = dependencies.stdout || (value => console.log(value)), error = dependencies.stderr || (value => console.error(value));
  if (!args.length || ['help', '--help', '-h'].includes(args[0])) { out('Usage: engram-mcp token-usage collector install|status|uninstall\nOpt-in user-systemd background token collection every 60 seconds. Requires an active user manager; logout persistence depends on existing user lingering. Native hooks and bindings are preserved.'); return 0; }
  if (args.length !== 1 || !['install', 'status', 'uninstall'].includes(args[0])) { error('Invalid token collector command. Use token-usage collector --help.'); return 1; }
  try { out(JSON.stringify(({ install: installService, status: serviceStatus, uninstall: uninstallService })[args[0]](dependencies))); return 0; }
  catch { error('Token collector command did not finish. Check user-systemd availability, owned private files and collector status. Native hooks and bindings were preserved.'); return 1; }
}
module.exports = { LABEL, SERVICE, TIMER, INTERVAL, installService, serviceStatus, uninstallService, runServiceCli, internals: { context, privateSnapshot, serviceText, timerText, owned, loadState, quote, checkEnableLink } };

'use strict';

// Explicitly installed, count-only local collector. No native hooks, trust,
// lifecycle reporting, credentials in argv, shell, or persistent child process.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const files = require('./setup-files');
const helpers = require('./memory').internals;

const HEADER_FIELDS = ['version', 'phase', 'result', 'startedAtMs', 'updatedAtMs', 'finishedAtMs', 'durationMs'];
const DEFINITIONS = Object.freeze({
  coding: Object.freeze({ label: 'com.ani.engram.coding-activity', worker: 'coding-activity-worker.js', manifest: 'coding-activity-service.json', receipt: 'coding-activity-worker-last-run.json', command: 'coding-activity', title: 'Coding', lower: 'coding', counts: 'coding-operation counts',
    receiptFields: Object.freeze([...HEADER_FIELDS, 'files', 'bytes', 'newCalls', 'duplicateCalls', 'skippedRecords', 'skippedUnbound', 'skippedOutsideProject', 'skippedRouteChanged', 'skippedIdentityUnavailable', 'batchesSent', 'batchesFailed', 'deferred']) }),
  token: Object.freeze({ label: 'com.ani.engram.token-usage', worker: 'token-history-worker.js', manifest: 'token-history-service.json', receipt: 'token-history-worker-last-run.json', command: 'token-usage', title: 'Token usage', lower: 'token usage', counts: 'token usage counts',
    receiptFields: Object.freeze([...HEADER_FIELDS, 'files', 'bytes', 'partial', 'skipped', 'skippedUnbound', 'skippedRouteChanged', 'skippedIdentityUnavailable', 'batchesSent', 'batchesFailed', 'deferred']) }),
});

/** Closed trusted definitions only; CLI/config data cannot select a program. */
function createCountService(definition = 'coding') {
  const serviceDefinition = typeof definition === 'string' && Object.hasOwn(DEFINITIONS, definition) ? DEFINITIONS[definition] : Object.values(DEFINITIONS).find(value => value === definition);
  if (!serviceDefinition) throw new Error('Unknown local count collector definition.');
  const LABEL = serviceDefinition.label;
  const INTERVAL = 60;
  const RUN_RECEIPT_FIELDS = serviceDefinition.receiptFields;
  const hash = value => createHash('sha256').update(value).digest('hex');
  const fail = () => { throw new Error(`${serviceDefinition.title} collector setup could not verify its owned files or macOS service. Existing settings were preserved.`); };
  const xml = value => String(value).replace(/[&<>"']/g, value => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[value]));

  function context(dependencies = {}) {
    if ((dependencies.platform || process.platform) !== 'darwin') throw new Error(`The background ${serviceDefinition.lower} collector currently supports macOS only. Use ${serviceDefinition.command} backfill on this computer.`);
    const home = fs.realpathSync(dependencies.home || process.env.HOME || os.homedir());
    if (/[\r\n\0]/.test(home)) fail();
    helpers.noLinks(home);
    // The logical GUI user is injectable alongside the platform and launchctl
    // adapters. Private file ownership always uses the real process UID below.
    const currentUid = dependencies.getuid ? dependencies.getuid() : process.getuid?.();
    const uid = dependencies.uid ?? currentUid;
    if (!Number.isSafeInteger(uid) || uid < 1 || (currentUid !== undefined && uid !== currentUid)) fail();
    const environment = { HOME: home };
    const selected = dependencies.environment || process.env;
    for (const key of ['XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME']) {
      const value = key === 'XDG_DATA_HOME' ? dependencies.dataHome || selected[key] : selected[key];
      if (!value) continue;
      if (!path.isAbsolute(value) || value.includes('\0') || /[\r\n]/.test(value)) fail();
      helpers.noLinks(value); environment[key] = value;
    }
    const dataHome = environment.XDG_DATA_HOME || path.join(home, '.local', 'share');
    const root = path.join(dataHome, 'engram-mcp');
    const plist = path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const manifest = path.join(root, serviceDefinition.manifest);
    helpers.noLinks(plist); helpers.noLinks(manifest);
    const call = dependencies.launchctl || (args => spawnSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 15000, maxBuffer: 65536 }));
    const launchctl = args => {
      const result = call(args);
      if (!result || result.error || !Number.isInteger(result.status)) fail();
      return result;
    };
    return { home, uid, root, dataHome, plist, manifest, environment, launchctl, domain: `gui/${uid}`, target: `gui/${uid}/${LABEL}`, dependencies };
  }

  function privateSnapshot(file) {
    helpers.noLinks(file);
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024 || stat.mode & 0o077 || (process.getuid && stat.uid !== process.getuid())) fail();
      return { content: fs.readFileSync(fd), mode: stat.mode & 0o777 };
    } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }

  function plistText(node, entrypoint, environment) {
    const strings = [node, entrypoint].map(value => `<string>${xml(value)}</string>`).join('');
    const env = Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join('');
    return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${LABEL}</string><key>ProgramArguments</key><array>${strings}</array><key>EnvironmentVariables</key><dict>${env}</dict><key>RunAtLoad</key><true/><key>StartInterval</key><integer>${INTERVAL}</integer><key>StandardOutPath</key><string>/dev/null</string><key>StandardErrorPath</key><string>/dev/null</string></dict></plist>\n`;
  }

  function owned(ctx) {
    const plist = privateSnapshot(ctx.plist), manifest = privateSnapshot(ctx.manifest);
    if (!plist && !manifest) return null;
    if (!plist || !manifest) fail();
    let value;
    try { value = JSON.parse(manifest.content.toString('utf8')); } catch { fail(); }
    if (value?.version !== 2 || Object.keys(value).some(key => !['version', 'label', 'node', 'entrypoint', 'environment', 'plistHash'].includes(key)) || value.label !== LABEL || typeof value.node !== 'string' || !path.isAbsolute(value.node) || /[\r\n\0]/.test(value.node) || !value.environment || typeof value.environment !== 'object' || Array.isArray(value.environment)) fail();
    if (Object.keys(value.environment).some(key => !['HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME', 'XDG_DATA_HOME'].includes(key)) || value.environment.HOME !== ctx.home || Object.values(value.environment).some(value => typeof value !== 'string' || !path.isAbsolute(value))) fail();
    const runtimeRoot = path.join(ctx.root, 'runtimes');
    if (typeof value.entrypoint !== 'string' || path.dirname(path.dirname(value.entrypoint)) !== runtimeRoot || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?-[a-f0-9]{20}$/.test(path.basename(path.dirname(value.entrypoint))) || path.basename(value.entrypoint) !== serviceDefinition.worker) fail();
    if (!plist.content.equals(Buffer.from(plistText(value.node, value.entrypoint, value.environment))) || value.plistHash !== hash(plist.content)) fail();
    return { value, plist, manifest };
  }

  function loadedPayload(text, ctx, expected) {
    if (!expected || typeof text !== 'string') return false;
    const field = name => new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(text)?.[1];
    const block = /^\s*arguments\s*=\s*\{\s*\n([\s\S]*?)^\s*\}/m.exec(text)?.[1];
    const args = block?.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    return field('path') === ctx.plist && field('program') === expected.node && JSON.stringify(args) === JSON.stringify([expected.node, expected.entrypoint]);
  }

  function health(text, loaded) {
    const field = name => loaded && new RegExp(`^\\s*${name}\\s*=\\s*(.+?)\\s*$`, 'm').exec(text || '')?.[1];
    const integer = (value, nonnegative = false) => {
      if (typeof value !== 'string' || !/^-?\d+$/.test(value)) return null;
      const number = Number(value);
      return Number.isSafeInteger(number) && (!nonnegative || number >= 0) ? number : null;
    };
    return { running: field('state') === 'running', runs: integer(field('runs'), true), lastExitStatus: integer(field('last exit code')) };
  }

  function loadState(ctx, expected) {
    const result = ctx.launchctl(['print', ctx.target]);
    if (![0, 3, 113].includes(result.status)) fail();
    const disabled = ctx.launchctl(['print-disabled', ctx.domain]);
    if (disabled.status !== 0) fail();
    const escaped = LABEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return { loaded: result.status === 0, disabled: new RegExp(`"${escaped}"\\s*=>\\s*true(?:\\s|$)`).test(disabled.stdout || ''), conflict: result.status === 0 && !loadedPayload(result.stdout, ctx, expected), ...health(result.stdout, result.status === 0) };
  }

  function atomic(file, content, mode = 0o600) {
    helpers.noLinks(file);
    const temporary = `${file}.engram-${randomUUID()}.tmp`;
    try { fs.writeFileSync(temporary, content, { mode, flag: 'wx' }); fs.renameSync(temporary, file); }
    finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }

  function restore(plan, changed, backups, runtimeRoot) {
    let complete = true;
    for (const item of [...plan].reverse()) {
      if (!changed.includes(item.file)) continue;
      try {
        const actual = privateSnapshot(item.file);
        if (!actual?.content.equals(item.content)) { complete = false; continue; }
        if (item.before) atomic(item.file, item.before.content, item.before.mode);
        else fs.unlinkSync(item.file);
      } catch { complete = false; }
    }
    for (const file of backups) { try { fs.unlinkSync(file); } catch { complete = false; } }
    const directories = [...new Set(plan.filter(item => item.file.startsWith(runtimeRoot + path.sep)).map(item => path.dirname(item.file)))].sort((a, b) => b.length - a.length);
    for (const dir of directories) {
      let current = dir;
      while (current === runtimeRoot || current.startsWith(runtimeRoot + path.sep)) {
        try { fs.rmdirSync(current); } catch { break; }
        current = path.dirname(current);
      }
    }
    return complete;
  }

  function lastRun(ctx) {
    try {
      const read = ctx.dependencies.readRunReceipt || require('./' + serviceDefinition.worker).readRunReceipt;
      if (typeof read !== 'function') return null;
      const value = read({ home: ctx.home, environment: ctx.environment });
      if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== RUN_RECEIPT_FIELDS.length ||
        Object.keys(value).some(key => !RUN_RECEIPT_FIELDS.includes(key)) || RUN_RECEIPT_FIELDS.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0)) return null;
      if (value.version !== 1 || value.phase < 1 || value.phase > 8 || value.result > 5 || value.deferred > 1 ||
        value.updatedAtMs < value.startedAtMs || (value.finishedAtMs !== 0 && value.finishedAtMs < value.startedAtMs)) return null;
      return Object.fromEntries(RUN_RECEIPT_FIELDS.map(key => [key, value[key]]));
    } catch { return null; }
  }

  function serviceStatus(dependencies = {}) {
    const ctx = context(dependencies), existing = owned(ctx), state = loadState(ctx, existing?.value);
    const receipt = existing ? lastRun(ctx) : null;
    return { installed: Boolean(existing), ...state, intervalSeconds: INTERVAL, ...(receipt ? { lastRun: receipt } : {}) };
  }

  function installService(dependencies = {}) {
    const ctx = context(dependencies), existing = owned(ctx), prior = loadState(ctx, existing?.value);
    if (prior.conflict) fail();
    const node = fs.realpathSync(dependencies.nodePath || process.execPath);
    if (/[\r\n\0]/.test(node)) fail();
    const stat = fs.statSync(node);
    if (!stat.isFile() || stat.mode & 0o022) fail();
    fs.accessSync(node, fs.constants.X_OK);
    const payload = files.runtimePayload({ source: dependencies.source || __dirname, home: ctx.home, dataHome: ctx.dataHome }, helpers);
    for (const write of payload.writes) {
      const before = privateSnapshot(write.file);
      if (before && !before.content.equals(Buffer.from(write.value))) fail();
    }
    const entrypoint = path.join(payload.root, serviceDefinition.worker);
    if (!payload.writes.some(item => item.file === entrypoint)) fail();
    const text = plistText(node, entrypoint, ctx.environment);
    const manifest = { version: 2, label: LABEL, node, entrypoint, environment: ctx.environment, plistHash: hash(text) };
    if (existing?.plist.content.equals(Buffer.from(text)) && prior.loaded) return { installed: true, ...prior, intervalSeconds: INTERVAL };
    const plan = files.planWrites([...payload.writes, { file: ctx.manifest, kind: 'json', value: manifest }, { file: ctx.plist, kind: 'text', value: text }], helpers);
    for (const [file, expected] of [[ctx.manifest, existing?.manifest], [ctx.plist, existing?.plist]]) {
      const before = plan.find(item => item.file === file).before;
      if (expected ? !before?.content.equals(expected.content) : before !== null) fail();
    }
    for (const item of plan.filter(item => item.file.startsWith(payload.root + path.sep))) if (item.before && !item.before.content.equals(item.content)) fail();
    const committed = files.commitWrites(plan, helpers, dependencies);
    let stopped = false, bootstrapAttempted = false;
    try {
      if (prior.loaded) {
        if (ctx.launchctl(['bootout', ctx.target]).status !== 0) fail();
        stopped = true;
      }
      if (!prior.disabled) {
        bootstrapAttempted = true;
        if (ctx.launchctl(['bootstrap', ctx.domain, ctx.plist]).status !== 0) fail();
      }
      const next = loadState(ctx, manifest);
      if (next.conflict || (!prior.disabled && !next.loaded)) fail();
      return { installed: true, ...next, intervalSeconds: INTERVAL };
    } catch {
      // A failed/unknown bootstrap may nevertheless have registered this job.
      // Keep its verified files if it cannot be stopped before rollback.
      if (bootstrapAttempted) {
        try { const next = loadState(ctx, manifest); if (next.conflict || (next.loaded && ctx.launchctl(['bootout', ctx.target]).status !== 0)) fail(); }
        catch { throw new Error(`${serviceDefinition.title} collector setup could not confirm service cleanup. Its owned files were preserved; review collector status before retrying.`); }
      }
      const restored = restore(plan, committed.changed, committed.backups, payload.root);
      let restarted = true;
      if (stopped && restored) { try { restarted = ctx.launchctl(['bootstrap', ctx.domain, ctx.plist]).status === 0; } catch { restarted = false; } }
      throw new Error(restored && restarted ? `${serviceDefinition.title} collector setup did not finish. Its files and previous service were restored.` : `${serviceDefinition.title} collector setup did not finish. A concurrent change or service error prevented complete restoration; review collector status before retrying.`);
    }
  }

  function uninstallService(dependencies = {}) {
    const ctx = context(dependencies), existing = owned(ctx), state = loadState(ctx, existing?.value);
    if (state.conflict) fail();
    if (!existing) { if (state.loaded) fail(); return { installed: false, ...state, intervalSeconds: INTERVAL }; }
    if (state.loaded && ctx.launchctl(['bootout', ctx.target]).status !== 0) fail();
    if (!privateSnapshot(ctx.plist)?.content.equals(existing.plist.content) || !privateSnapshot(ctx.manifest)?.content.equals(existing.manifest.content)) fail();
    try { fs.unlinkSync(ctx.plist); fs.unlinkSync(ctx.manifest); }
    catch {
      if (!privateSnapshot(ctx.plist)) atomic(ctx.plist, existing.plist.content);
      if (!privateSnapshot(ctx.manifest)) atomic(ctx.manifest, existing.manifest.content);
      if (state.loaded) ctx.launchctl(['bootstrap', ctx.domain, ctx.plist]);
      throw new Error(`${serviceDefinition.title} collector removal did not finish. Its owned files were restored.`);
    }
    return { installed: false, loaded: false, disabled: state.disabled, intervalSeconds: INTERVAL };
  }

  async function runServiceCli(args, dependencies = {}) {
    const out = dependencies.stdout || (value => console.log(value));
    const error = dependencies.stderr || (value => console.error(value));
    if (!args.length || ['help', '--help', '-h'].includes(args[0])) {
      out(`Usage: engram-mcp ${serviceDefinition.command} collector install|status|uninstall\nOpt-in macOS background collection of local ${serviceDefinition.counts} every 60 seconds. Uses existing Engram bindings; no native hooks or lifecycle reports.`); return 0;
    }
    if (args.length !== 1 || !['install', 'status', 'uninstall'].includes(args[0])) { error(`Invalid ${serviceDefinition.lower} collector command. Use ${serviceDefinition.command} collector --help.`); return 1; }
    try {
      const result = ({ install: installService, status: serviceStatus, uninstall: uninstallService })[args[0]](dependencies);
      out(JSON.stringify(result)); return 0;
    } catch { error(`${serviceDefinition.title} collector command did not finish. Check macOS support, owned private files, and collector status. Existing native hooks and bindings were preserved.`); return 1; }
  }
  return { LABEL, INTERVAL, installService, serviceStatus, uninstallService, runServiceCli, internals: { context, plistText, privateSnapshot, owned, health, lastRun } };
}

module.exports = { ...createCountService(), createCountService };

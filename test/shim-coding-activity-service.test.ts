import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const service = require('../shim/coding-activity-service.js');
let root: string, home: string, source: string, node: string, commands: string[][], loaded: boolean, disabled: boolean, bootstrapFailure: boolean;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-collector-service-')));
  home = path.join(root, 'home & <safe>'); source = path.join(root, 'source'); node = path.join(root, 'node');
  mkdirSync(home); mkdirSync(source); writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version: '0.0.1', files: ['index.js', 'coding-activity-service.js'] }));
  writeFileSync(path.join(source, 'index.js'), 'reviewed entrypoint'); writeFileSync(path.join(source, 'coding-activity-service.js'), 'reviewed collector');
  commands = []; loaded = false; disabled = false; bootstrapFailure = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
function dependencies(extra: any = {}) {
  return { platform: 'darwin', home, source, nodePath: node, environment: {}, launchctl(args: string[]) {
    commands.push(args);
    if (args[0] === 'print') {
      let record: any;
      try { record = JSON.parse(readFileSync(path.join(extra.dataHome || extra.environment?.XDG_DATA_HOME || path.join(home, '.local/share'), 'engram-mcp/coding-activity-service.json'), 'utf8')); } catch { /* foreign or absent */ }
      return { status: loaded ? 0 : 113, stdout: record ? `gui = {\n path = ${plist()}\n program = ${record.node}\n arguments = {\n  ${record.node}\n  ${record.entrypoint}\n  coding-activity\n  backfill\n }\n state = waiting\n runs = 2\n last exit code = 0\n private = PRIVATE\n}` : 'PRIVATE foreign payload' };
    }
    if (args[0] === 'print-disabled') return { status: 0, stdout: `{\n "${service.LABEL}" => ${disabled}\n}` };
    if (args[0] === 'bootstrap') { if (bootstrapFailure) return { status: 1 }; loaded = true; return { status: 0 }; }
    if (args[0] === 'bootout') { loaded = false; return { status: 0 }; }
    throw new Error('unexpected launchctl command');
  }, ...extra };
}
const plist = () => path.join(home, 'Library', 'LaunchAgents', service.LABEL + '.plist');
const manifest = () => path.join(home, '.local', 'share', 'engram-mcp', 'coding-activity-service.json');
const installed = () => JSON.parse(readFileSync(manifest(), 'utf8'));

describe('opt-in macOS count collector', () => {
  test('installs an immutable private runtime and count-only LaunchAgent without shell or token arguments', () => {
    const result = service.installService(dependencies({ environment: { ENGRAM_TOKEN: 'SECRET', ENGRAM_HOST: 'https://private.invalid' } }));
    expect(result).toEqual({ installed: true, loaded: true, disabled: false, conflict: false, intervalSeconds: 60, running: false, runs: 2, lastExitStatus: 0 });
    const record = installed(), text = readFileSync(plist(), 'utf8');
    expect(record.entrypoint).toMatch(/runtimes\/0[.]0[.]1-[a-f0-9]{20}\/index[.]js$/);
    expect(text).toContain(`<string>${node}</string>`); expect(text).toContain('<string>coding-activity</string><string>backfill</string>');
    expect(text).toContain('home &amp; &lt;safe&gt;'); expect(text).toContain('<key>RunAtLoad</key><true/>'); expect(text).toContain('<key>StartInterval</key><integer>60</integer>');
    expect(text).toContain('<key>ProcessType</key><string>Background</string>'); expect(text).toContain('<key>LowPriorityIO</key><true/>');
    expect(text.match(/<string>\/dev\/null<\/string>/g)).toHaveLength(2);
    for (const forbidden of ['KeepAlive', 'SECRET', 'ENGRAM_TOKEN', 'ENGRAM_HOST', '<string>/bin/sh</string>', 'memory', 'hook']) expect(text).not.toContain(forbidden);
    for (const file of [plist(), manifest(), record.entrypoint]) expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(commands.filter(args => args[0] === 'bootstrap')).toEqual([['bootstrap', `gui/${process.getuid!()}`, plist()]]);
  });

  test('keeps existing unrelated LaunchAgents, bindings, and native hooks unchanged', () => {
    const dir = path.dirname(plist()); mkdirSync(dir, { recursive: true });
    const unrelated = path.join(dir, 'unrelated.plist'); writeFileSync(unrelated, 'foreign job', { mode: 0o644 });
    const hooks = path.join(home, '.claude', 'settings.json'); mkdirSync(path.dirname(hooks)); writeFileSync(hooks, 'private native hooks');
    service.installService(dependencies()); service.uninstallService(dependencies());
    expect(readFileSync(unrelated, 'utf8')).toBe('foreign job'); expect(statSync(unrelated).mode & 0o777).toBe(0o644); expect(readFileSync(hooks, 'utf8')).toBe('private native hooks');
  });

  test('same installed service is idempotent and unchanged runtime files retain their inode', () => {
    service.installService(dependencies()); const file = installed().entrypoint, ino = statSync(file).ino;
    commands.length = 0; service.installService(dependencies());
    expect(commands.some(args => ['bootstrap', 'bootout'].includes(args[0]))).toBe(false); expect(statSync(file).ino).toBe(ino);
  });

  test('respects a user-disabled service without changing launchctl preferences', () => {
    disabled = true; const result = service.installService(dependencies());
    expect(result.disabled).toBe(true); expect(result.loaded).toBe(false); expect(result.installed).toBe(true);
    expect(commands.every(args => ['print', 'print-disabled'].includes(args[0]))).toBe(true);
    expect(service.serviceStatus(dependencies()).disabled).toBe(true);
  });

  test('captures only HOME and explicit XDG paths required for the existing bindings and state', () => {
    const config = path.join(home, 'config'), state = path.join(home, 'state'), data = path.join(home, 'data');
    service.installService(dependencies({ environment: { XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_DATA_HOME: data, NODE_OPTIONS: 'unsafe', ENGRAM_TOKEN: 'SECRET' } }));
    const saved = JSON.parse(readFileSync(path.join(data, 'engram-mcp', 'coding-activity-service.json'), 'utf8'));
    expect(saved.environment).toEqual({ HOME: home, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_DATA_HOME: data });
    expect(readFileSync(plist(), 'utf8')).not.toContain('unsafe');
  });

  test('refuses a foreign target file and a loaded same-label foreign job', () => {
    mkdirSync(path.dirname(plist()), { recursive: true }); writeFileSync(plist(), 'foreign plist', { mode: 0o600 });
    expect(() => service.installService(dependencies())).toThrow(); expect(readFileSync(plist(), 'utf8')).toBe('foreign plist');
    rmSync(plist()); loaded = true; expect(() => service.installService(dependencies())).toThrow();
    expect(service.serviceStatus(dependencies())).toMatchObject({ installed: false, loaded: true, conflict: true });
  });

  test('refuses edited owned payload, public manifest, hard-linked or symlink targets', () => {
    service.installService(dependencies()); const original = readFileSync(plist(), 'utf8');
    writeFileSync(plist(), original.replace('Background', 'Interactive')); expect(() => service.uninstallService(dependencies())).toThrow();
    writeFileSync(plist(), original); chmodSync(manifest(), 0o644); expect(() => service.serviceStatus(dependencies())).toThrow();
    chmodSync(manifest(), 0o600); linkSync(manifest(), path.join(root, 'hard-linked-manifest')); expect(() => service.serviceStatus(dependencies())).toThrow(); rmSync(path.join(root, 'hard-linked-manifest'));
    rmSync(plist()); symlinkSync(node, plist()); expect(() => service.installService(dependencies())).toThrow();
  });

  test('rejects a modified content-hashed runtime rather than overwriting it', () => {
    service.installService(dependencies()); const file = installed().entrypoint; writeFileSync(file, 'concurrent foreign code');
    expect(() => service.installService(dependencies())).toThrow(); expect(readFileSync(file, 'utf8')).toBe('concurrent foreign code');
  });

  test('bootstrap failure removes only its new files and restores a prior owned service on update', () => {
    bootstrapFailure = true; expect(() => service.installService(dependencies())).toThrow('restored');
    expect(existsSync(plist())).toBe(false); expect(existsSync(manifest())).toBe(false);
    bootstrapFailure = false; service.installService(dependencies()); const before = readFileSync(plist(), 'utf8'), previousRuntime = installed().entrypoint;
    writeFileSync(path.join(source, 'index.js'), 'new reviewed entrypoint');
    let attempts = 0;
    const normal = dependencies();
    expect(() => service.installService(dependencies({ launchctl(args: string[]) { if (args[0] === 'bootstrap' && ++attempts === 1) return { status: 1 }; return normal.launchctl(args); } }))).toThrow('restored');
    expect(readFileSync(plist(), 'utf8')).toBe(before); expect(installed().entrypoint).toBe(previousRuntime); expect(loaded).toBe(true);
  });

  test('an uncertain bootstrap is stopped before its new runtime is rolled back', () => {
    const normal = dependencies();
    expect(() => service.installService(dependencies({ launchctl(args: string[]) { if (args[0] === 'bootstrap') { loaded = true; return { status: 1 }; } return normal.launchctl(args); } }))).toThrow('restored');
    expect(loaded).toBe(false); expect(commands.some(args => args[0] === 'bootout')).toBe(true); expect(existsSync(plist())).toBe(false);
  });

  test('a foreign launchd payload reusing an owned on-disk label is never stopped', () => {
    service.installService(dependencies()); commands.length = 0;
    const normal = dependencies(), foreign = dependencies({ launchctl(args: string[]) { if (args[0] === 'print') { commands.push(args); return { status: 0, stdout: 'path = /foreign.plist\nprogram = /bin/foreign\n' }; } return normal.launchctl(args); } });
    expect(service.serviceStatus(foreign).conflict).toBe(true);
    expect(() => service.installService(foreign)).toThrow(); expect(() => service.uninstallService(foreign)).toThrow();
    expect(commands.some(args => ['bootstrap', 'bootout'].includes(args[0]))).toBe(false); expect(existsSync(plist())).toBe(true);
  });

  test('uninstall stops only this label and preserves its shared runtime snapshot', () => {
    service.installService(dependencies()); const runtime = installed().entrypoint; commands.length = 0;
    expect(service.uninstallService(dependencies())).toMatchObject({ installed: false, loaded: false });
    expect(existsSync(plist())).toBe(false); expect(existsSync(manifest())).toBe(false); expect(existsSync(runtime)).toBe(true);
    expect(commands.filter(args => args[0] === 'bootout')).toEqual([['bootout', `gui/${process.getuid!()}/${service.LABEL}`]]);
    expect(service.uninstallService(dependencies()).installed).toBe(false);
  });

  test('CLI reports only safe booleans and never returns launchctl output', async () => {
    const output: string[] = [], errors: string[] = [], d = dependencies({ stdout: (value: string) => output.push(value), stderr: (value: string) => errors.push(value) });
    expect(await service.runServiceCli(['status'], d)).toBe(0); expect(JSON.stringify(output)).not.toContain('PRIVATE');
    expect(JSON.parse(output[0])).toEqual({ installed: false, loaded: false, disabled: false, conflict: false, intervalSeconds: 60, running: false, runs: null, lastExitStatus: null });
    expect(await service.runServiceCli(['install', '--token', 'SECRET'], d)).toBe(1); expect(errors.join()).not.toContain('SECRET');
    expect(await service.runServiceCli(['install'], { ...d, platform: 'linux' })).toBe(1); expect(existsSync(plist())).toBe(false);
  });

  test('reports bounded launchd health without treating registration as a successful run', () => {
    expect(service.internals.health('state = running\nruns = 12\nlast exit code = 1\n', true)).toEqual({ running: true, runs: 12, lastExitStatus: 1 });
    expect(service.internals.health('state = waiting\nruns = -1\nlast exit code = (never exited)\n', true)).toEqual({ running: false, runs: null, lastExitStatus: null });
    expect(service.internals.health('state = running\nruns = 999999999999999999999\nlast exit code = 0\n', false)).toEqual({ running: false, runs: null, lastExitStatus: null });
  });
});

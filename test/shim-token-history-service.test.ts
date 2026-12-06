import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const coding = require('../shim/coding-activity-service.js');
const token = require('../shim/token-history-service.js');
const worker = require('../shim/token-history-worker.js');
const GUI_UID = 501;
let root: string, home: string, source: string, node: string, commands: string[][], loaded: Set<string>, disabled: Set<string>;
const manifestNames: Record<string, string> = { [coding.LABEL]: 'coding-activity-service.json', [token.LABEL]: 'token-history-service.json' };
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-service-'))); home = path.join(root, 'home'); source = path.join(root, 'source'); node = path.join(root, 'node');
  mkdirSync(home); mkdirSync(source); writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const files = ['index.js', 'coding-activity-worker.js', 'coding-activity-service.js', 'token-history-worker.js', 'token-history-service.js'];
  writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version: '0.0.1', files }));
  for (const name of files) writeFileSync(path.join(source, name), `reviewed ${name}`);
  commands = []; loaded = new Set(); disabled = new Set();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const plist = (label: string) => path.join(home, 'Library', 'LaunchAgents', label + '.plist');
const manifest = (label: string) => path.join(home, '.local', 'share', 'engram-mcp', manifestNames[label]);
const installed = (label: string) => JSON.parse(readFileSync(manifest(label), 'utf8'));
function dependencies(extra: any = {}) {
  return { platform: 'darwin', home, source, nodePath: node, getuid: () => GUI_UID, environment: {}, launchctl(args: string[]) {
    commands.push(args);
    if (args[0] === 'print-disabled') return { status: 0, stdout: `{\n${[coding.LABEL, token.LABEL].map(label => `"${label}" => ${disabled.has(label)}`).join('\n')}\n}` };
    const label = args[0] === 'bootstrap' ? path.basename(args[2], '.plist') : args[1].split('/').at(-1)!;
    if (args[0] === 'print') {
      let value: any; try { value = installed(label); } catch {}
      return { status: loaded.has(label) ? 0 : 113, stdout: value ? `path = ${plist(label)}\nprogram = ${value.node}\narguments = {\n ${value.node}\n ${value.entrypoint}\n}\nstate = waiting\nruns = 1\nlast exit code = 0\nsecret = PRIVATE\n` : 'PRIVATE foreign payload' };
    }
    if (args[0] === 'bootstrap') { loaded.add(label); return { status: 0 }; }
    if (args[0] === 'bootout') { loaded.delete(label); return { status: 0 }; }
    throw new Error('unexpected launchctl fixture command');
  }, ...extra };
}

describe('separate opt-in token usage collector', () => {
  test('uses a closed service definition and an exact immutable token-worker payload', () => {
    expect(coding.createCountService().LABEL).toBe(coding.LABEL); expect(coding.createCountService('token').LABEL).toBe(token.LABEL);
    for (const invalid of ['constructor', 'unknown', { label: token.LABEL, worker: '/private/SECRET' }]) expect(() => coding.createCountService(invalid)).toThrow();
    expect(token.installService(dependencies({ environment: { ENGRAM_TOKEN: 'SECRET', NODE_OPTIONS: 'unsafe' } }))).toMatchObject({ installed: true, loaded: true });
    const record = installed(token.LABEL), text = readFileSync(plist(token.LABEL), 'utf8');
    expect(record.label).toBe('com.ani.engram.token-usage'); expect(record.entrypoint).toMatch(/runtimes\/0\.0\.1-[a-f0-9]{20}\/token-history-worker\.js$/);
    expect(text).toContain(`<array><string>${node}</string><string>${record.entrypoint}</string></array>`); expect(text).toContain('<integer>60</integer>'); expect(text).toContain('<key>RunAtLoad</key><true/>');
    for (const value of ['SECRET', 'NODE_OPTIONS', 'unsafe', 'KeepAlive', 'ProcessType', 'LowPriorityIO', '/bin/sh', '<string>backfill</string>']) expect(text).not.toContain(value);
    for (const file of [plist(token.LABEL), manifest(token.LABEL), record.entrypoint]) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  test('install, update and removal preserve an existing coding job, hooks and bindings', () => {
    coding.installService(dependencies());
    const codingFiles = [plist(coding.LABEL), manifest(coding.LABEL)], before = codingFiles.map(file => ({ data: readFileSync(file, 'utf8'), ino: statSync(file).ino }));
    const native = path.join(home, 'native-settings.json'); writeFileSync(native, 'PRIVATE native hooks and bindings');
    token.installService(dependencies()); const tokenRuntime = installed(token.LABEL).entrypoint;
    commands.length = 0; token.installService(dependencies()); expect(commands.some(args => ['bootout', 'bootstrap'].includes(args[0]))).toBe(false);
    token.uninstallService(dependencies());
    expect(loaded.has(coding.LABEL)).toBe(true); expect(loaded.has(token.LABEL)).toBe(false); expect(existsSync(tokenRuntime)).toBe(true);
    for (const [index, file] of codingFiles.entries()) { expect(readFileSync(file, 'utf8')).toBe(before[index].data); expect(statSync(file).ino).toBe(before[index].ino); }
    expect(readFileSync(native, 'utf8')).toBe('PRIVATE native hooks and bindings');
    expect(commands.filter(args => args[0] === 'bootout')).toEqual([['bootout', `gui/${GUI_UID}/${token.LABEL}`]]);
  });

  test('respects a disabled token job without changing the enabled coding job', () => {
    coding.installService(dependencies()); disabled.add(token.LABEL); commands.length = 0;
    expect(token.installService(dependencies())).toMatchObject({ installed: true, disabled: true, loaded: false });
    expect(commands.every(args => ['print', 'print-disabled'].includes(args[0]))).toBe(true); expect(loaded.has(coding.LABEL)).toBe(true);
  });

  test('rollback cleans only the token job and preserves a concurrently running coding job', () => {
    coding.installService(dependencies()); const before = readFileSync(plist(coding.LABEL), 'utf8'); const normal = dependencies();
    expect(() => token.installService(dependencies({ launchctl(args: string[]) { if (args[0] === 'bootstrap') { loaded.add(token.LABEL); return { status: 1 }; } return normal.launchctl(args); } }))).toThrow('restored');
    expect(loaded.has(token.LABEL)).toBe(false); expect(loaded.has(coding.LABEL)).toBe(true); expect(existsSync(plist(token.LABEL))).toBe(false); expect(existsSync(manifest(token.LABEL))).toBe(false); expect(readFileSync(plist(coding.LABEL), 'utf8')).toBe(before);
  });

  test('edited ownership or extra launchd arguments never authorize stopping another payload', () => {
    token.installService(dependencies()); commands.length = 0; const normal = dependencies();
    const foreign = dependencies({ launchctl(args: string[]) { const value = normal.launchctl(args); if (args[0] === 'print') value.stdout = value.stdout.replace('\n}\nstate', '\n PRIVATE-extra-argument\n}\nstate'); return value; } });
    expect(token.serviceStatus(foreign).conflict).toBe(true); expect(() => token.uninstallService(foreign)).toThrow(); expect(commands.some(args => args[0] === 'bootout')).toBe(false);
    const record = installed(token.LABEL); record.entrypoint = record.entrypoint.replace('token-history-worker.js', 'coding-activity-worker.js'); writeFileSync(manifest(token.LABEL), JSON.stringify(record));
    expect(() => token.installService(dependencies())).toThrow(); expect(loaded.has(token.LABEL)).toBe(true);
  });

  test('status includes only the17 known token-run fields and omits coding/global/private metadata', () => {
    token.installService(dependencies());
    const receipt = { version: 1, phase: 6, result: 1, startedAtMs: 1000, updatedAtMs: 1100, finishedAtMs: 1100, durationMs: 100, ...worker.metadata({ files: 2, partial: 1 }) };
    expect(Object.keys(receipt)).toHaveLength(17); expect(token.serviceStatus(dependencies({ readRunReceipt: () => receipt })).lastRun).toEqual(receipt);
    for (const invalid of [{ ...receipt, token: 'SECRET' }, { ...receipt, sessions: 0 }, { ...receipt, newCalls: 0 }, { ...receipt, deferred: true }, { ...receipt, files: -1 }]) {
      const state = token.serviceStatus(dependencies({ readRunReceipt: () => invalid })); expect(state.lastRun).toBeUndefined(); expect(JSON.stringify(state)).not.toContain('SECRET');
    }
  });

  test('CLI help and invalid options use static safe token-specific messages', async () => {
    const output: string[] = [], errors: string[] = []; const deps = dependencies({ stdout: (s: string) => output.push(s), stderr: (s: string) => errors.push(s) });
    expect(await token.runServiceCli(['--help'], deps)).toBe(0); expect(output[0]).toContain('token-usage collector');
    expect(await token.runServiceCli(['install', '--token', 'SECRET'], deps)).toBe(1); expect(errors.join()).not.toContain('SECRET'); expect(commands).toEqual([]);
    const entrypoint = path.resolve(import.meta.dir, '../shim/index.js');
    const help = spawnSync('node', [entrypoint, 'token-usage', '--help'], { encoding: 'utf8', timeout: 5000 });
    expect(help.status).toBe(0); expect(help.stdout).toContain('token-usage backfill');
    const invalid = spawnSync('node', [entrypoint, 'token-usage', 'unknown', 'SECRET'], { encoding: 'utf8', timeout: 5000 });
    expect(invalid.status).toBe(1); expect(invalid.stderr).not.toContain('SECRET');
  });

  test('the real immutable runtime package includes every new token-history module', () => {
    const sourceRoot = path.resolve(import.meta.dir, '../shim'); const list = require('../shim/package.json').files;
    for (const name of ['token-history.js', 'token-history-readers.js', 'token-history-antigravity.js', 'token-history-cursor-hook.js', 'token-history-remote.js', 'token-history-sources.js', 'token-history-worker.js', 'token-history-service.js', 'token-history-linux-service.js']) expect(list).toContain(name);
    const memory = require('../shim/memory.js'); const payload = require('../shim/setup-files.js').runtimePayload({ source: sourceRoot, home }, memory.internals);
    for (const name of ['token-history.js', 'token-history-readers.js', 'token-history-antigravity.js', 'token-history-cursor-hook.js', 'token-history-remote.js', 'token-history-sources.js', 'token-history-worker.js', 'token-history-service.js', 'token-history-linux-service.js']) expect(payload.writes.some((item: any) => item.file === path.join(payload.root, name))).toBe(true);
    expect(existsSync(payload.root)).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const service = require('../shim/token-history-linux-service.js');
const wrapper = require('../shim/token-history-service.js');
let root: string, home: string, source: string, node: string, envBinary: string, commands: string[][], enabled: boolean, active: boolean, running: boolean, loaded: boolean, foreign: boolean, dropIn: boolean, masked: boolean;
beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-systemd-token-')));
  home = path.join(root, 'home with $ and % safe'); source = path.join(root, 'source'); node = path.join(root, 'node'); envBinary = path.join(root, 'env');
  mkdirSync(home); mkdirSync(source); writeFileSync(node, '#!/bin/sh\nexit 0\n', { mode: 0o700 }); writeFileSync(envBinary, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  const list = ['index.js', 'token-history-worker.js', 'token-history-service.js', 'token-history-linux-service.js'];
  writeFileSync(path.join(source, 'package.json'), JSON.stringify({ version: '0.0.1', files: list }));
  for (const name of list) writeFileSync(path.join(source, name), `reviewed ${name}`);
  commands = []; enabled = false; active = false; running = false; loaded = false; foreign = false; dropIn = false; masked = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));
const unitRoot = () => path.join(home, '.config', 'systemd', 'user');
const timer = () => path.join(unitRoot(), service.TIMER);
const svc = () => path.join(unitRoot(), service.SERVICE);
const manifest = () => path.join(home, '.local', 'share', 'engram-mcp', 'token-history-linux-service.json');
const record = () => JSON.parse(readFileSync(manifest(), 'utf8'));
const wants = () => path.join(unitRoot(), 'timers.target.wants', service.TIMER);
function dependencies(extra: any = {}) {
  const config = extra.environment?.XDG_CONFIG_HOME || path.join(home, '.config');
  const ltimer = () => path.join(config, 'systemd/user', service.TIMER), lsvc = () => path.join(config, 'systemd/user', service.SERVICE), lwants = () => path.join(config, 'systemd/user/timers.target.wants', service.TIMER);
  return { platform: 'linux', home, source, nodePath: node, envPath: envBinary, environment: { PATH: root }, loginctl: () => ({ status: 0, stdout: 'no\n' }), systemctl(args: string[]) {
    commands.push(args);
    if (args[0] === 'show') {
      const isTimer = args[1] === service.TIMER, file = isTimer ? ltimer() : lsvc();
      const hasUnit = loaded || foreign;
      const values = {
        Id: args[1], LoadState: hasUnit ? (masked ? 'masked' : 'loaded') : 'not-found', ActiveState: (isTimer ? active : running) ? 'active' : 'inactive', SubState: isTimer ? 'waiting' : 'dead',
        FragmentPath: hasUnit ? masked ? '/dev/null' : foreign ? '/foreign/' + args[1] : file : '', DropInPaths: dropIn ? '/private/foreign-drop-in.conf' : '', NeedDaemonReload: 'no', Transient: 'no',
        UnitFileState: hasUnit ? masked ? 'masked' : isTimer ? enabled ? 'enabled' : 'disabled' : 'static' : '', Result: 'success', ExecMainStatus: '0',
      };
      return { status: hasUnit ? 0 : 4, stdout: Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n') + '\n' };
    }
    if (args[0] === 'daemon-reload') { loaded = existsSync(ltimer()) && existsSync(lsvc()); return { status: 0 }; }
    if (args[0] === 'enable') {
      enabled = true; mkdirSync(path.dirname(lwants()), { recursive: true }); if (!existsSync(lwants())) symlinkSync(ltimer(), lwants());
      if (args.includes('--now')) active = true;
      return { status: 0 };
    }
    if (args[0] === 'disable') { enabled = false; if (existsSync(lwants())) rmSync(lwants()); return { status: 0 }; }
    if (args[0] === 'start') { active = true; return { status: 0 }; }
    if (args[0] === 'stop') { active = false; if (args.includes(service.SERVICE)) running = false; return { status: 0 }; }
    throw new Error('unexpected fixture systemctl command');
  }, ...extra };
}

describe('private Linux user-systemd token collector', () => {
  test('installs immutable private worker and a 15s/60s oneshot timer with a cleared whitelisted environment', () => {
    const result = service.installService(dependencies({ environment: { PATH: root, ENGRAM_TOKEN: 'SECRET', NODE_OPTIONS: '--require PRIVATE', LD_PRELOAD: 'PRIVATE' } }));
    expect(result).toMatchObject({ installed: true, loaded: true, enabled: true, disabled: false, conflict: false, running: false, intervalSeconds: 60, userLinger: false });
    const saved = record(), text = readFileSync(svc(), 'utf8'), timerText = readFileSync(timer(), 'utf8');
    expect(saved.environment).toEqual({ HOME: home, PATH: root });
    expect(saved.entrypoint).toMatch(/runtimes\/0\.0\.1-[a-f0-9]{20}\/token-history-worker\.js$/);
    expect(text.match(/^WorkingDirectory=.*$/gm)).toEqual(['WorkingDirectory=~']);
    expect(text).not.toContain('WorkingDirectory="');
    expect(text).toContain('Type=oneshot'); expect(text).toContain('SuccessExitStatus=75'); expect(text).toContain('TimeoutStartSec=50'); expect(text).toContain('StandardOutput=null'); expect(text).toContain('StandardError=null');
    expect(text).toContain(`ExecStart="${envBinary}" "-i"`); expect(text).toContain('home with $$ and %% safe');
    expect(timerText).toContain('OnActiveSec=15s'); expect(timerText).toContain('OnUnitActiveSec=60s'); expect(timerText).toContain('WantedBy=timers.target');
    for (const forbidden of ['SECRET', '--require PRIVATE', 'ENGRAM_TOKEN', '/bin/sh', 'enable-linger']) expect(text).not.toContain(forbidden);
    for (const file of [svc(), timer(), manifest(), saved.entrypoint]) { expect(statSync(file).mode & 0o777).toBe(0o600); expect(statSync(file).uid).toBe(process.getuid!()); }
    expect(commands.filter(args => args[0] === 'enable')).toEqual([['enable', '--now', service.TIMER]]);
  });

  test.skipIf(process.platform !== 'linux' || spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' }).status !== 0)('native systemd parser accepts generated service and rejects the former quoted WorkingDirectory grammar', () => {
    const value = { envBinary, node, entrypoint: path.join(source, 'token-history-worker.js'), environment: { HOME: home, PATH: root } };
    const good = path.join(root, 'collector-good.service'), bad = path.join(root, 'collector-bad.service');
    writeFileSync(good, service.internals.serviceText(value), { mode: 0o600 });
    writeFileSync(bad, service.internals.serviceText(value).replace('WorkingDirectory=~', `WorkingDirectory="${home}"`), { mode: 0o600 });
    const runtime = path.join(root, 'runtime'); mkdirSync(runtime, { mode: 0o700 });
    const env = { ...process.env, HOME: home, XDG_RUNTIME_DIR: runtime };
    const goodResult = spawnSync('systemd-analyze', ['--user', 'verify', '--man=no', good], { encoding: 'utf8', env, timeout: 10000, maxBuffer: 65536 });
    expect(goodResult.status).toBe(0);
    const badResult = spawnSync('systemd-analyze', ['--user', 'verify', '--man=no', bad], { encoding: 'utf8', env, timeout: 10000, maxBuffer: 65536 });
    expect(badResult.status).not.toBe(0);
    expect(badResult.stderr).toMatch(/WorkingDirectory.*absolute|absolute.*WorkingDirectory/s);
  });

  test('idempotent install keeps runtime inode and never restarts an existing timer', () => {
    service.installService(dependencies()); const inode = statSync(record().entrypoint).ino;
    commands.length = 0; service.installService(dependencies());
    expect(commands.every(args => args[0] === 'show')).toBe(true);
    expect(statSync(record().entrypoint).ino).toBe(inode);
  });

  test('updates only its owned timer while leaving a running old worker and unrelated jobs intact', () => {
    const unrelated = path.join(home, 'native-hooks-and-bindings'); writeFileSync(unrelated, 'PRIVATE unchanged');
    service.installService(dependencies()); const old = record().entrypoint; running = true; commands.length = 0;
    writeFileSync(path.join(source, 'index.js'), 'new reviewed index');
    expect(service.installService(dependencies())).toMatchObject({ loaded: true, enabled: true, running: true });
    expect(record().entrypoint).not.toBe(old); expect(existsSync(old)).toBe(true);
    expect(commands.filter(args => args[0] === 'stop')).toEqual([['stop', service.TIMER]]);
    expect(commands.some(args => args[0] === 'enable')).toBe(false);
    expect(readFileSync(unrelated, 'utf8')).toBe('PRIVATE unchanged');
  });

  test('respects disabled, stopped and masked existing user preferences without enabling lingering', () => {
    service.installService(dependencies()); enabled = false; active = false; rmSync(wants()); commands.length = 0;
    writeFileSync(path.join(source, 'index.js'), 'new reviewed index');
    expect(service.installService(dependencies())).toMatchObject({ installed: true, disabled: true, enabled: false, loaded: false });
    expect(commands.some(args => ['enable', 'start'].includes(args[0]))).toBe(false);
    masked = true; commands.length = 0;
    expect(service.serviceStatus(dependencies())).toMatchObject({ disabled: true, loaded: false });
    expect(commands.every(args => args[0] === 'show')).toBe(true);
    expect(service.serviceStatus(dependencies({ loginctl: () => ({ status: 0, stdout: 'yes\n' }) })).userLinger).toBe(true);
    expect(service.serviceStatus(dependencies({ loginctl: () => ({ status: 1, stdout: 'PRIVATE' }) })).userLinger).toBeNull();
  });

  test('preserves explicit owned profile selectors and XDG directories, omitting all other process environment', () => {
    const hermes = path.join(home, 'hermes-profile'), claw = path.join(home, 'claw-profile'); mkdirSync(hermes); mkdirSync(claw);
    const config = path.join(home, 'xdg-config'), state = path.join(home, 'xdg-state'), data = path.join(home, 'xdg-data');
    service.installService(dependencies({ environment: { PATH: root, HERMES_HOME: hermes, OPENCLAW_STATE_DIR: claw, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_DATA_HOME: data, NODE_ENV: 'PRIVATE', ENGRAM_HOST: 'PRIVATE' } }));
    const saved = JSON.parse(readFileSync(path.join(data, 'engram-mcp/token-history-linux-service.json'), 'utf8'));
    expect(saved.environment).toEqual({ HOME: home, PATH: root, XDG_CONFIG_HOME: config, XDG_STATE_HOME: state, XDG_DATA_HOME: data, HERMES_HOME: hermes, OPENCLAW_STATE_DIR: claw });
    expect(readFileSync(path.join(config, 'systemd/user', service.SERVICE), 'utf8')).not.toContain('PRIVATE');
  });

  test('rejects unsafe selectors, writable binaries, public/hard-linked files and symlink ownership', () => {
    expect(() => service.installService(dependencies({ environment: { PATH: '.:/usr/bin' } }))).toThrow();
    expect(() => service.installService(dependencies({ environment: { PATH: root, HERMES_HOME: '/etc' } }))).toThrow();
    const link = path.join(home, 'linked'); symlinkSync(source, link);
    expect(() => service.installService(dependencies({ environment: { PATH: root, OPENCLAW_STATE_DIR: link } }))).toThrow();
    chmodSync(node, 0o777); expect(() => service.installService(dependencies())).toThrow(); chmodSync(node, 0o700);
    service.installService(dependencies()); chmodSync(manifest(), 0o644); expect(() => service.serviceStatus(dependencies())).toThrow(); chmodSync(manifest(), 0o600);
    linkSync(manifest(), path.join(root, 'linked-manifest')); expect(() => service.serviceStatus(dependencies())).toThrow(); rmSync(path.join(root, 'linked-manifest'));
    rmSync(timer()); symlinkSync(node, timer()); expect(() => service.uninstallService(dependencies())).toThrow();
  });

  test('refuses foreign loaded units, drop-ins, edited manifests and modified immutable runtime', () => {
    foreign = true; expect(() => service.installService(dependencies())).toThrow(); expect(commands.every(args => args[0] === 'show')).toBe(true);
    foreign = false; service.installService(dependencies()); dropIn = true; commands.length = 0;
    expect(service.serviceStatus(dependencies()).conflict).toBe(true); expect(() => service.installService(dependencies())).toThrow(); expect(() => service.uninstallService(dependencies())).toThrow(); expect(commands.every(args => args[0] === 'show')).toBe(true);
    dropIn = false; const saved = record(); saved.environment.ENGRAM_TOKEN = 'SECRET'; writeFileSync(manifest(), JSON.stringify(saved));
    expect(() => service.serviceStatus(dependencies())).toThrow();
    delete saved.environment.ENGRAM_TOKEN; writeFileSync(manifest(), JSON.stringify(saved));
    writeFileSync(saved.entrypoint, 'foreign modified runtime'); writeFileSync(path.join(source, 'index.js'), 'new source cannot adopt changed old runtime'); expect(() => service.installService(dependencies())).toThrow(); expect(readFileSync(saved.entrypoint, 'utf8')).toBe('foreign modified runtime');
  });

  test('a foreign enable symlink and a failed filesystem plan never change a running owned timer', () => {
    mkdirSync(path.dirname(wants()), { recursive: true }); symlinkSync(node, wants());
    expect(() => service.installService(dependencies())).toThrow(); expect(commands).toEqual([]); rmSync(wants());
    service.installService(dependencies()); const before = readFileSync(svc(), 'utf8'), worker = record().entrypoint; commands.length = 0;
    writeFileSync(path.join(source, 'index.js'), 'new reviewed');
    expect(() => service.installService(dependencies({ beforeWrite(item: any) { if (item.file === svc()) throw new Error('simulated write failure'); } }))).toThrow('restored');
    expect(readFileSync(svc(), 'utf8')).toBe(before); expect(record().entrypoint).toBe(worker); expect(active).toBe(true);
    expect(commands.every(args => args[0] === 'show')).toBe(true);
  });

  test('rolls back a partially successful new activation and restores a previous timer after failed update', () => {
    const normal = dependencies();
    expect(() => service.installService(dependencies({ systemctl(args: string[]) { const result = normal.systemctl(args); return args[0] === 'enable' ? { status: 1, stdout: 'PRIVATE error' } : result; } }))).toThrow('restored');
    expect(existsSync(manifest())).toBe(false); expect(existsSync(svc())).toBe(false); expect(existsSync(timer())).toBe(false); expect(active).toBe(false); expect(enabled).toBe(false);
    service.installService(dependencies()); const before = readFileSync(svc(), 'utf8'), previous = record().entrypoint;
    writeFileSync(path.join(source, 'index.js'), 'new reviewed'); let starts = 0;
    const normalUpdate = dependencies();
    expect(() => service.installService(dependencies({ systemctl(args: string[]) { if (args[0] === 'start' && ++starts === 1) return { status: 1 }; return normalUpdate.systemctl(args); } }))).toThrow('restored');
    expect(readFileSync(svc(), 'utf8')).toBe(before); expect(record().entrypoint).toBe(previous); expect(active).toBe(true); expect(enabled).toBe(true);
  });

  test('retains files if activation cleanup becomes a foreign payload and never stops that payload', () => {
    const normal = dependencies();
    expect(() => service.installService(dependencies({ systemctl(args: string[]) {
      const result = normal.systemctl(args);
      if (args[0] === 'enable') { foreign = true; return { status: 1 }; }
      return result;
    } }))).toThrow('preserved');
    expect(existsSync(manifest())).toBe(true); expect(existsSync(record().entrypoint)).toBe(true);
    expect(commands.some(args => args[0] === 'stop')).toBe(false);
  });

  test('uninstall removes only this timer/service, preserves runtime, and restores state if disable fails', () => {
    service.installService(dependencies()); const worker = record().entrypoint, normal = dependencies();
    expect(() => service.uninstallService(dependencies({ systemctl(args: string[]) { if (args[0] === 'disable') return { status: 1 }; return normal.systemctl(args); } }))).toThrow('restored');
    expect(existsSync(manifest())).toBe(true); expect(active).toBe(true); expect(enabled).toBe(true);
    commands.length = 0; expect(service.uninstallService(dependencies())).toMatchObject({ installed: false, loaded: false, enabled: false, running: false });
    expect(existsSync(timer())).toBe(false); expect(existsSync(svc())).toBe(false); expect(existsSync(manifest())).toBe(false); expect(existsSync(worker)).toBe(true);
    expect(commands.filter(args => args[0] === 'stop')).toEqual([['stop', service.TIMER, service.SERVICE]]);
    expect(service.uninstallService(dependencies()).installed).toBe(false);
  });

  test('status exposes only safe state, numeric receipts and explicit lingering truth', () => {
    service.installService(dependencies());
    const worker = require('../shim/token-history-worker.js');
    const receipt = { version: 1, phase: 6, result: 1, startedAtMs: 100, updatedAtMs: 200, finishedAtMs: 200, durationMs: 100, ...worker.metadata({ files: 2 }) };
    expect(service.serviceStatus(dependencies({ readRunReceipt: () => receipt })).lastRun).toEqual(receipt);
    expect(service.serviceStatus(dependencies({ readRunReceipt: () => ({ ...receipt, error: 'SECRET PRIVATE' }) })).lastRun).toBeUndefined();
    expect(JSON.stringify(service.serviceStatus(dependencies()))).not.toContain(home);
    expect(JSON.stringify(service.serviceStatus(dependencies()))).not.toContain('PRIVATE');
  });

  test('dispatches token service on Linux while CLI errors remain static and never print private command output', async () => {
    const output: string[] = [], errors: string[] = [];
    const d = dependencies({ stdout: (s: string) => output.push(s), stderr: (s: string) => errors.push(s) });
    expect(await wrapper.runServiceCli(['install'], d)).toBe(0); expect(JSON.parse(output[0])).toMatchObject({ installed: true, enabled: true });
    expect(await wrapper.runServiceCli(['status'], d)).toBe(0);
    expect(await service.runServiceCli(['install', '--token', 'SECRET'], d)).toBe(1);
    expect(errors.join()).not.toContain('SECRET');
    expect(await service.runServiceCli(['status'], dependencies({ stdout: (s: string) => output.push(s), stderr: (s: string) => errors.push(s), systemctl: () => ({ status: 1, stdout: 'PRIVATE error' }) }))).toBe(1);
    expect(errors.join()).not.toContain('PRIVATE');
    expect(await service.runServiceCli(['--help'], d)).toBe(0); expect(output.at(-1)).toContain('lingering');
  });
});

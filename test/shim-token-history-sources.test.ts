import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
const sources = require('../shim/token-history-sources.js');
let home: string, root: string;
beforeEach(() => { home = realpathSync(mkdtempSync(path.join(tmpdir(), 'engram-token-sources-'))); root = path.join(home, 'registry'); });
afterEach(() => rmSync(home, { recursive: true, force: true }));
const options = () => ({ home, root });
const file = () => path.join(root, 'sources.json');
function profile(name: string, harness = 'hermes') {
 const folder = path.join(home, name); mkdirSync(folder, { recursive: true });
 writeFileSync(path.join(folder, harness === 'hermes' ? 'state.db' : 'openclaw.json'), 'fixture owned native source');
 return folder;
}

describe('explicit automatic token source registry', () => {
 test('additively registers real custom profiles in a private closed registry with path-free receipts', () => {
  const midi = profile('.hermes-midi'), carolyn = profile('.hermes-carolyn'), claw = profile('.claw-agent', 'openclaw');
  expect(sources.register('hermes', midi, options())).toEqual({ status: 'registered', sourceCount: 1 });
  expect(sources.register('hermes', carolyn, options())).toEqual({ status: 'registered', sourceCount: 2 });
  expect(sources.register('openclaw', claw, options())).toEqual({ status: 'registered', sourceCount: 1 });
  expect(sources.readRoots('hermes', options())).toEqual([carolyn, midi].sort());
  expect(sources.readRoots('openclaw', options())).toEqual([claw]);
  const saved = JSON.parse(readFileSync(file(), 'utf8'));
  expect(Object.keys(saved).sort()).toEqual(['roots', 'version']); expect(Object.keys(saved.roots).sort()).toEqual(['hermes', 'openclaw']);
  expect(statSync(file()).mode & 0o777).toBe(0o600); expect(statSync(root).mode & 0o777).toBe(0o700);
  const inode = statSync(file()).ino;
  expect(sources.register('hermes', midi, options())).toEqual({ status: 'unchanged', sourceCount: 2 });
  expect(statSync(file()).ino).toBe(inode);
 });
 test('reads and dry-runs without creating registry files, and does not expose mutable internal roots', () => {
  const p = profile('.custom-hermes');
  expect(sources.readRoots('hermes', options())).toEqual([]); expect(existsSync(root)).toBe(false);
  expect(sources.register('hermes', p, { ...options(), dryRun: true })).toEqual({ status: 'dry-run', sourceCount: 1 });
  expect(existsSync(root)).toBe(false);
  sources.register('hermes', p, options()); const roots = sources.readRoots('hermes', options()); roots.push('/private/never-store');
  expect(sources.readRoots('hermes', options())).toEqual([p]);
  rmSync(path.join(p, 'state.db')); expect(sources.readRoots('hermes', options())).toEqual([p]);
  rmSync(p, { recursive: true }); expect(sources.readRoots('hermes', options())).toEqual([p]);
 });
 test('refuses unsupported runtimes, absent native sources, wrong formats and paths outside the owned home', () => {
  const empty = path.join(home, 'empty'); mkdirSync(empty);
  const hermes = profile('hermes');
  for (const [runtime, directory] of [['cursor', hermes], ['hermes', empty], ['openclaw', hermes], ['hermes', '/etc'], ['hermes', home], ['hermes', hermes + '/../hermes'], ['hermes', './hermes']]) {
   expect(() => sources.register(runtime, directory, options())).toThrow();
  }
  expect(() => sources.readRoots('cursor', options())).toThrow(); expect(existsSync(root)).toBe(false);
 });
 test('refuses symlinked directories, native files and registry files, and hard-linked native or registry files', () => {
  const p = profile('.hermes-real'), link = path.join(home, 'linked'); symlinkSync(p, link);
  expect(() => sources.register('hermes', link, options())).toThrow();
  const native = path.join(p, 'state.db'), copy = path.join(home, 'copy.db'); linkSync(native, copy);
  expect(() => sources.register('hermes', p, options())).toThrow(); rmSync(copy);
  rmSync(native); writeFileSync(copy, 'fixture'); symlinkSync(copy, native);
  expect(() => sources.register('hermes', p, options())).toThrow(); rmSync(native); writeFileSync(native, 'fixture');
  sources.register('hermes', p, options()); linkSync(file(), path.join(home, 'hard-registry'));
  expect(() => sources.readRoots('hermes', options())).toThrow(); expect(() => sources.register('hermes', p, options())).toThrow();
  rmSync(path.join(home, 'hard-registry')); const actual = readFileSync(file()); rmSync(file()); const foreign = path.join(home, 'foreign.json'); writeFileSync(foreign, actual, { mode: 0o600 }); symlinkSync(foreign, file());
  expect(() => sources.readRoots('hermes', options())).toThrow(); expect(() => sources.register('hermes', p, options())).toThrow();
 });
 test('never repairs corrupt, public or schema-incompatible registries', () => {
  const p = profile('.hermes'); sources.register('hermes', p, options()); const original = readFileSync(file(), 'utf8');
  const invalid = ['bad json', JSON.stringify({ version: 2, roots: { hermes: [p], openclaw: [] } }), JSON.stringify({ version: 1, roots: { hermes: [p], openclaw: [] }, token: 'PRIVATE' }),
   JSON.stringify({ version: 1, roots: { hermes: [p, p], openclaw: [] } }), JSON.stringify({ version: 1, roots: { hermes: ['/etc'], openclaw: [] } }), JSON.stringify({ version: 1, roots: { hermes: [p], cursor: [] } })];
  for (const value of invalid) {
   writeFileSync(file(), value); expect(() => sources.readRoots('hermes', options())).toThrow(); expect(() => sources.register('hermes', p, options())).toThrow(); expect(readFileSync(file(), 'utf8')).toBe(value);
  }
  writeFileSync(file(), original); chmodSync(file(), 0o644);
  expect(() => sources.readRoots('hermes', options())).toThrow(); expect(() => sources.register('hermes', p, options())).toThrow(); expect(statSync(file()).mode & 0o777).toBe(0o644);
  chmodSync(file(), 0o600); chmodSync(root, 0o755); expect(() => sources.readRoots('hermes', options())).toThrow();
 });
 test('enforces the combined 128-source cap and retains the existing registry when full', () => {
  const p = profile('.next-profile'); mkdirSync(root, { mode: 0o700 });
  const roots = Array.from({ length: 128 }, (_, i) => path.join(home, 'retained-' + String(i).padStart(3, '0')));
  const value = JSON.stringify({ version: 1, roots: { hermes: roots, openclaw: [] } }); writeFileSync(file(), value, { mode: 0o600 });
  expect(sources.readRoots('hermes', options())).toHaveLength(128); expect(() => sources.register('hermes', p, options())).toThrow(); expect(readFileSync(file(), 'utf8')).toBe(value);
 });
});

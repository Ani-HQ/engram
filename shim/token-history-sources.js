'use strict';

// Explicit local profile locations only. This registry never contains keys,
// native session IDs or transcript content, and its CLI receipt has no paths.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HARNESSES = ['hermes', 'openclaw'];
const MAX_SOURCES = 128, MAX_BYTES = 1024 * 1024;
const memory = () => require('./memory');
const fail = () => { throw new Error('Token usage sources must be owned local agent directories with a valid private registry.'); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const absolute = value => typeof value === 'string' && value.length > 0 && value.length <= 4096 && path.isAbsolute(value) && path.resolve(value) === value && !/[\x00-\x1f\x7f]/.test(value);
function ownedDirectory(directory, home, mustExist = false) {
  if (!absolute(directory) || directory === home || !directory.startsWith(home + path.sep)) fail();
  memory().internals.noLinks(directory);
  try {
    const stat = fs.lstatSync(directory);
    if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) fail();
  } catch (error) { if (error.code !== 'ENOENT' || mustExist) throw error; }
  return directory;
}
function context(options = {}) {
  const selected = options.home || fs.realpathSync(process.env.HOME || os.homedir());
  if (!absolute(selected)) fail();
  memory().internals.noLinks(selected);
  const home = fs.realpathSync(selected), stat = fs.lstatSync(home);
  if (!stat.isDirectory() || (process.getuid && stat.uid !== process.getuid())) fail();
  const root = options.root || path.join(memory().stateRoot(), 'token-usage-sources-v1');
  ownedDirectory(root, home);
  try { if (fs.lstatSync(root).mode & 0o077) fail(); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { home, root, file: path.join(root, 'sources.json') };
}
function empty() { return { version: 1, roots: { hermes: [], openclaw: [] } }; }
function validate(value, home) {
  if (!object(value) || Object.keys(value).sort().join(',') !== 'roots,version' || value.version !== 1 ||
      !object(value.roots) || Object.keys(value.roots).sort().join(',') !== 'hermes,openclaw') fail();
  let total = 0;
  for (const harness of HARNESSES) {
    const roots = value.roots[harness];
    if (!Array.isArray(roots) || (total += roots.length) > MAX_SOURCES || roots.some((dir, i) => ownedDirectory(dir, home) !== dir || (i > 0 && roots[i - 1] >= dir))) fail();
  }
  return value;
}
function read(ctx) {
  let descriptor;
  try {
    memory().internals.noLinks(ctx.file);
    const before = fs.lstatSync(ctx.file);
    if (!before.isFile()) fail();
    descriptor = fs.openSync(ctx.file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o7777) !== 0o600 || stat.size > MAX_BYTES || (process.getuid && stat.uid !== process.getuid())) fail();
    const data = fs.readFileSync(descriptor, 'utf8'), after = fs.fstatSync(descriptor);
    if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs || after.nlink !== 1) fail();
    return validate(JSON.parse(data), ctx.home);
  } catch (error) { if (error.code === 'ENOENT') return empty(); throw new Error('Token usage source registry is invalid or unavailable.'); }
  finally { if (descriptor !== undefined) fs.closeSync(descriptor); }
}
function runtime(harness) { if (!HARNESSES.includes(harness)) fail(); }
function readRoots(harness, options = {}) {
  runtime(harness);
  return [...read(context(options)).roots[harness]];
}
function register(harness, directory, options = {}) {
  runtime(harness);
  const ctx = context(options);
  ownedDirectory(directory, ctx.home, true);
  const found = require('./token-history-remote').discoverSources(harness, { home: ctx.home, environment: {}, roots: [directory] });
  const filename = harness === 'hermes' ? 'state.db' : 'openclaw.json';
  if (found.deferred || found.sources.length !== 1 || found.sources[0].file !== path.join(directory, filename)) fail();
  const native = fs.lstatSync(found.sources[0].file);
  if (!native.isFile() || native.nlink !== 1 || (process.getuid && native.uid !== process.getuid())) fail();
  // Preflight corrupt existing state before any lock/directory mutation.
  read(ctx);
  const release = options.dryRun ? () => {} : require('./coding-activity').internals.lockDirectory(ctx.root);
  if (!release) throw new Error('Token usage source registry is busy. Retry the source command.');
  try {
    const value = read(ctx), roots = value.roots[harness];
    if (roots.includes(directory)) return { status: 'unchanged', sourceCount: roots.length };
    if (HARNESSES.reduce((sum, key) => sum + value.roots[key].length, 0) >= MAX_SOURCES) fail();
    roots.push(directory); roots.sort();
    validate(value, ctx.home);
    if (!options.dryRun) memory().internals.writePrivate(ctx.file, value);
    return { status: options.dryRun ? 'dry-run' : 'registered', sourceCount: roots.length };
  } finally { release(); }
}
module.exports = { register, readRoots };

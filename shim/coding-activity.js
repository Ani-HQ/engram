'use strict';

// A local metadata reader, not transcript capture. Only allowlisted operation
// counts, UTC days, a harness and a one-way stream hash leave this machine.
// Parsed prompts, arguments, outputs, file names and command text are dropped.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { openLog } = require('./token-usage');

const COUNTERS = ['edits', 'commands', 'reads', 'searches'];
const THROTTLE_MS = 20000;
const READ_BYTES = { tool: 2 * 1024 * 1024, stop: 8 * 1024 * 1024, backfill: 32 * 1024 * 1024 };
const MAX_DAYS = 128;
const MAX_BODY = 32768;
const HASH = /^[a-f0-9]{64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const SIGNATURE_FIELDS = ['size', 'ino', 'dev', 'mtimeNs', 'ctimeNs', 'birthtimeNs'];
const sha = value => createHash('sha256').update(value).digest('hex');
const zero = () => ({ edits: 0, commands: 0, reads: 0, searches: 0 });
const add = (target, counts) => { for (const key of COUNTERS) target[key] += counts[key] || 0; return target; };
const runtimeName = harness => harness === 'codex' ? 'codex' : 'claude-code';
const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= 512;
const safeCwd = value => typeof value === 'string' && value.length <= 4096 && path.isAbsolute(value) && !value.includes('\0') ? path.resolve(value) : null;
const streamHash = (harness, session, agent = '') => sha(`${harness}\n${session}\n${agent}`);
// Memory scopes include the repo root for lifecycle isolation. Coding counts
// instead merge one original stream across cwds using the same actual receiver.
const destinationOf = binding => sha(`${new URL(binding.endpoint).origin}\n${binding.token}`);
function dayOf(value) {
  if (typeof value !== 'string' || value.length > 40) return null;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || at < Date.UTC(2000, 0, 1)) return null;
  const day = new Date(at).toISOString().slice(0, 10);
  return day <= new Date().toISOString().slice(0, 10) ? day : null;
}
function toolCategory(name) {
  if (typeof name !== 'string') return null;
  const normalized = name.toLowerCase().replace(/^(?:functions|tools)[.:/]/, '');
  if (['edit', 'multiedit', 'multi_edit', 'write', 'notebookedit', 'apply_patch'].includes(normalized)) return 'edits';
  if (['bash', 'shell', 'exec_command', 'shell_command', 'run_shell_command', 'run_terminal_cmd'].includes(normalized)) return 'commands';
  if (['read', 'read_file', 'read_text_file', 'list_dir', 'list_directory'].includes(normalized)) return 'reads';
  if (['grep', 'glob', 'search_files', 'find_files'].includes(normalized)) return 'searches';
  // exec, wait, write_stdin, js and agent coordination are orchestration. Their
  // arguments are never inspected to guess whether coding work happened.
  return null;
}
function nativeCategory(item) {
  if (item.type === 'FileChange') return 'edits';
  if (item.type !== 'CommandExecution') return null;
  const types = Array.isArray(item.parsed_cmd) ? item.parsed_cmd.map(value => value?.type) : [];
  if (types.length && types.every(value => value === 'read' || value === 'list_files')) return 'reads';
  if (types.length && types.every(value => value === 'search')) return 'searches';
  return 'commands';
}

/** Return closed metadata only; no input/output/content is retained. */
function recordMetadata(harness, entry, context) {
  const events = [];
  const payload = entry?.payload;
  if (harness === 'codex') {
    if (entry?.type === 'session_meta' && payload && typeof payload === 'object') {
      context.session = safeId(payload.id) ? sha(payload.id) : null;
      context.cwd = safeCwd(payload.cwd);
      return events;
    }
    if (entry?.type === 'turn_context' && safeCwd(payload?.cwd)) context.cwd = safeCwd(payload.cwd);
    if (!context.session) return events;
    const day = dayOf(entry?.timestamp);
    if (!day) return events;
    if (entry.type === 'event_msg' && payload?.type === 'item_completed') {
      const item = payload.item;
      if (!item || typeof item !== 'object' || !['completed', 'failed'].includes(item.status)) return events;
      const category = nativeCategory(item);
      if (category && safeId(item.id)) events.push({ session: streamHash(harness, context.session), cwd: context.cwd, day, category, format: 'native-items', id: sha(`native-items\n${item.id}`) });
    } else if (entry.type === 'response_item' && ['function_call', 'custom_tool_call', 'local_shell_call'].includes(payload?.type)) {
      const category = payload.type === 'local_shell_call' ? 'commands' : toolCategory(payload.name);
      const id = payload.call_id || payload.id;
      if (category && safeId(id)) events.push({ session: streamHash(harness, context.session), cwd: context.cwd, day, category, format: 'tool-calls', id: sha(`tool-calls\n${id}`) });
    }
    return events;
  }
  if (safeId(entry?.sessionId)) context.session = sha(entry.sessionId);
  if (safeCwd(entry?.cwd)) context.cwd = safeCwd(entry.cwd);
  if (entry?.type !== 'assistant' || !context.session) return events;
  const day = dayOf(entry.timestamp);
  const content = entry.message?.content;
  if (!day || !Array.isArray(content)) return events;
  const agent = safeId(entry.agentId) ? sha(entry.agentId) : '';
  for (const item of content) {
    if (!item || item.type !== 'tool_use' || !safeId(item.id)) continue;
    const category = toolCategory(item.name);
    if (category) events.push({ session: streamHash(harness, context.session, agent), cwd: context.cwd, day, category, format: 'tool-calls', id: sha(`tool-calls\n${item.id}`) });
  }
  return events;
}

function fingerprint(descriptor, position, length = 128) {
  const start = Math.max(0, position - length), size = position - start;
  if (!size) return null;
  const bytes = Buffer.alloc(size);
  return fs.readSync(descriptor, bytes, 0, size, start) === size ? sha(bytes) : null;
}
function signatureOf(stat, harness) {
  return { harness, ...Object.fromEntries(SIGNATURE_FIELDS.map(key => [key, String(stat[key])])) };
}
function sameSignature(left, right) {
  return !!left && !!right && left.harness === right.harness && SIGNATURE_FIELDS.every(key => left[key] === right[key]);
}
// This is only an EOF shortcut, not permission to follow a new path. Match the
// log reader's path/owner guards before comparing the exact filesystem identity.
function logSignature(file, harness, home) {
  if (typeof file !== 'string' || file.length > 4096 || !path.isAbsolute(file) || !file.endsWith('.jsonl') || path.resolve(file) !== file || !file.startsWith(`${home}${path.sep}`)) return null;
  let current = path.parse(file).root;
  try {
    const parts = file.slice(current.length).split(path.sep).filter(Boolean);
    let stat;
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]);
      stat = fs.lstatSync(current, { bigint: true });
      if (stat.isSymbolicLink()) return null;
    }
    if (!stat?.isFile() || (process.getuid && stat.uid !== BigInt(process.getuid()))) return null;
    return signatureOf(stat, harness);
  } catch { return null; }
}
function validScanIndex(value) {
  if (!value || value.version !== 1 || Object.keys(value).length !== 3 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files) || !value.resume || typeof value.resume !== 'object' || Array.isArray(value.resume) || Object.keys(value.resume).length !== 2 || !['scan', 'flush'].every(key => value.resume[key] === null || typeof value.resume[key] === 'string' && HASH.test(value.resume[key]))) return false;
  return Object.entries(value.files).every(([key, signature]) => HASH.test(key) && signature && Object.keys(signature).length === SIGNATURE_FIELDS.length + 1 && ['claude-code', 'codex'].includes(signature.harness) && SIGNATURE_FIELDS.every(name => typeof signature[name] === 'string' && /^-?\d{1,40}$/.test(signature[name])));
}
function rotateAfter(values, previous, keyOf = value => value) {
  const offset = previous ? values.findIndex(value => keyOf(value) === previous) + 1 : 0;
  return offset > 0 ? [...values.slice(offset), ...values.slice(0, offset)] : values;
}
/** Bounded, resumable scanning. A cursor is safe to save only after onEvent's counts are durable. */
function readLogChunk(harness, file, prior, onEvent, options = {}) {
  const opened = openLog(file, options.home);
  if (!opened) return { cursor: prior || null, bytes: 0, complete: true, skipped: 1 };
  const { descriptor, stat } = opened;
  const maxBytes = Math.max(1024, options.maxBytes || READ_BYTES.backfill);
  try {
    const signatureVerified = !!options.signature && sameSignature(options.signature, signatureOf(fs.fstatSync(descriptor, { bigint: true }), harness));
    let cursor = prior && prior.harness === harness && !(prior.liveGap && maxBytes >= READ_BYTES.backfill) ? { ...prior, context: { ...prior.context } } : null;
    const head = fingerprint(descriptor, Math.min(128, stat.size));
    if (!cursor || cursor.ino !== stat.ino || stat.size < cursor.offset || (cursor.head && stat.size >= 128 && cursor.head !== head) || (cursor.tail && cursor.tail !== fingerprint(descriptor, cursor.offset))) {
      cursor = { version: 1, harness, ino: stat.ino, offset: 0, head: null, tail: null, skip: false, context: { session: null, cwd: null } };
    }
    // A short file can still be growing through its first 128 bytes.
    if (stat.size >= 128) cursor.head = head;
    const length = Math.min(maxBytes, Math.max(0, stat.size - cursor.offset));
    if (!length) return { cursor, bytes: 0, complete: true, skipped: 0, signatureVerified };
    const buffer = Buffer.alloc(length);
    const read = fs.readSync(descriptor, buffer, 0, length, cursor.offset);
    const chunk = buffer.subarray(0, read);
    let start = 0, skipped = 0;
    if (cursor.skip) {
      const newline = chunk.indexOf(10);
      if (newline < 0) { cursor.offset += read; cursor.tail = fingerprint(descriptor, cursor.offset); return { cursor, bytes: read, complete: cursor.offset >= stat.size, skipped: 0, signatureVerified }; }
      start = newline + 1; cursor.skip = false;
    }
    const last = chunk.lastIndexOf(10);
    if (last >= start) {
      for (const line of chunk.subarray(start, last + 1).toString('utf8').split('\n')) {
        if (!line) continue;
        let entry;
        try { entry = JSON.parse(line); } catch { skipped++; continue; }
        for (const event of recordMetadata(harness, entry, cursor.context)) onEvent(event);
      }
      cursor.offset += last + 1;
    } else if (start > 0) cursor.offset += start;
    else if (read === maxBytes) {
      // Live hooks must reach later records without retaining transcript text.
      // A future full backfill rescans live gaps with its larger record budget;
      // exact-ID shards make that rescan safe even after later calls were sent.
      cursor.offset += read; cursor.skip = true; skipped++;
      cursor.recordGap = true;
      if (maxBytes < READ_BYTES.backfill) cursor.liveGap = true;
    }
    cursor.tail = fingerprint(descriptor, cursor.offset);
    return { cursor, bytes: read, complete: cursor.offset >= stat.size, deferred: cursor.offset === (prior?.offset || 0) && cursor.offset < stat.size, skipped, signatureVerified };
  } finally { fs.closeSync(descriptor); }
}

function stateRoot() { return path.join(require('./memory').stateRoot(), 'coding-activity-v1'); }
/** Deleted historical worktrees still honor their saved explicit binding. */
function historicalBinding(cwd, harness) {
  const memory = require('./memory');
  try { fs.realpathSync(cwd); return memory.bindingFor(cwd, runtimeName(harness)); }
  catch (error) { if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error; }
  memory.internals.noLinks(cwd);
  const canonical = require('./runtime-contracts').runtimeId;
  const runtime = canonical(runtimeName(harness));
  const config = memory.internals.readPrivate(memory.configFile(), { version: 1, bindings: [] });
  const eligible = (config.bindings || []).filter(item => {
    if (typeof item.project !== 'string' || (item.project !== '*' && (!path.isAbsolute(item.project) || (cwd !== item.project && !cwd.startsWith(`${item.project}${path.sep}`))))) return false;
    return item.runtime ? ['generic', runtime].includes(canonical(item.runtime)) : runtime === canonical('claude');
  }).sort((a, b) => (b.project === '*' ? -1 : b.project.length) - (a.project === '*' ? -1 : a.project.length));
  const rank = value => value.project === '*' ? -1 : value.project.length;
  const closest = eligible.filter(item => rank(item) === rank(eligible[0] || { project: '*' }));
  const exact = closest.filter(item => item.runtime && canonical(item.runtime) === runtime);
  const selected = exact.length ? exact : closest;
  if (selected.length !== 1) throw new Error('Historical binding is missing or ambiguous.');
  const binding = selected[0];
  if (typeof binding.token !== 'string' || !binding.token || binding.token.length > 4096 || /[^\x21-\x7e]/.test(binding.token)) throw new Error('Historical binding has no usable credential.');
  const target = require('./onboarding').endpointForHost(binding.host);
  return { ...binding, ...target, scope: sha(`${target.endpoint}\n${binding.token}\n${binding.project}`) };
}

async function readWorkspaceIdentity(binding, deadlineAt, dependencies) {
  if (dependencies.workspaceIdentity) return dependencies.workspaceIdentity(binding);
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw new Error('Identity check deferred.');
  const response = await (dependencies.fetchImpl || fetch)(`${new URL(binding.endpoint).origin}/api/coding-activity`, {
    method: 'GET', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(5000, remaining))),
    headers: { Authorization: `Bearer ${binding.token}`, 'User-Agent': 'engram-coding-activity/1' },
  });
  if (!response.ok) { await response.body?.cancel().catch(() => {}); throw new Error('Workspace identity unavailable.'); }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('Workspace identity unavailable.');
  let encoded = '', size = 0;
  const decoder = new TextDecoder();
  try {
    while (true) {
      const part = await reader.read(); if (part.done) break;
      size += part.value.byteLength;
      if (size > 2048) { await reader.cancel(); throw new Error('Workspace identity exceeded its metadata budget.'); }
      encoded += decoder.decode(part.value, { stream: true });
    }
  } finally { reader.releaseLock(); }
  const result = JSON.parse(encoded + decoder.decode());
  if (!result || result.source !== 'local-session-logs' || !Number.isSafeInteger(result.workspaceId) || result.workspaceId < 1 || Object.keys(result).some(key => !['workspaceId', 'source'].includes(key))) throw new Error('Workspace identity invalid.');
  return result.workspaceId;
}
function lockDirectory(root) {
  const memory = require('./memory');
  memory.internals.privateDirectory(root);
  const file = path.join(root, 'collector.lock');
  const recovery = file + '.recovery';
  function acquire() {
    try { fs.writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }); return () => { try { fs.unlinkSync(file); } catch {} }; }
    catch { return null; }
  }
  function holderState() {
    try {
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) return 'blocked';
      const holder = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!Number.isSafeInteger(holder.pid) || holder.pid <= 0) return 'blocked';
      try { process.kill(holder.pid, 0); return 'alive'; }
      catch (error) { return error.code === 'ESRCH' ? 'dead' : 'blocked'; }
    } catch (error) { return error.code === 'ENOENT' ? 'missing' : 'blocked'; }
  }
  const release = acquire();
  if (release) return release;
  if (holderState() !== 'dead') return null;
  try { fs.writeFileSync(recovery, JSON.stringify({ pid: process.pid }), { flag: 'wx', mode: 0o600 }); }
  catch {
    // Never recursively reclaim this gate. Even a stale recovery gate fails
    // closed until it is separately reviewed while collectors are quiescent.
    return null;
  }
  try {
    // Another contender may have replaced the dead holder before this gate
    // was acquired. Re-read under the exclusive gate before removing anything.
    const current = holderState();
    if (current === 'dead') fs.unlinkSync(file);
    else if (current !== 'missing') return null;
    // A normal contender may win the empty primary path; O_EXCL picks exactly
    // one owner, and the recovery gate prevents a second stale unlink.
    return acquire();
  } catch { return null; }
  finally {
    try { fs.unlinkSync(recovery); } catch {}
  }
}

function createCollector(options = {}, dependencies = {}) {
  const memory = require('./memory');
  const dryRun = options.dryRun === true;
  const root = options.stateRoot || stateRoot();
  const cache = new Map(), dirty = new Set();
  const bindings = new Map(), identities = new Map();
  const touched = new Set();
  const volatileCursors = new Set();
  const pendingFiles = new Set();
  let scanIndex, indexOriginal, indexDirty = false;
  const summary = { files: 0, bytes: 0, newCalls: 0, duplicateCalls: 0, skippedRecords: 0, skippedUnbound: 0, skippedOutsideProject: 0, skippedRouteChanged: 0, skippedIdentityUnavailable: 0, batchesSent: 0, batchesFailed: 0, deferred: false };
  const resolveBinding = dependencies.resolveBinding || historicalBinding;
  const project = options.project ? fs.realpathSync(options.project) : null;
  function read(relative, fallback) {
    if (!cache.has(relative)) cache.set(relative, dryRun ? fallback : memory.internals.readPrivate(path.join(root, relative), fallback));
    return cache.get(relative);
  }
  function set(relative, value) { cache.set(relative, value); dirty.add(relative); }
  function commit() {
    if (!dryRun) for (const relative of dirty) memory.internals.writePrivate(path.join(root, relative), cache.get(relative));
    dirty.clear();
  }
  function index() {
    if (!scanIndex) {
      let saved;
      try { saved = dryRun ? null : memory.internals.readPrivate(path.join(root, 'scan-index.json'), null); } catch {}
      scanIndex = validScanIndex(saved) ? saved : { version: 1, files: {}, resume: { scan: null, flush: null } };
      indexOriginal = JSON.stringify(scanIndex);
    }
    return scanIndex.files;
  }
  function commitIndex() {
    const encoded = indexDirty ? JSON.stringify(scanIndex) : indexOriginal;
    if (!dryRun && indexDirty && encoded !== indexOriginal) memory.internals.writePrivate(path.join(root, 'scan-index.json'), scanIndex);
    indexOriginal = encoded;
    indexDirty = false;
  }
  function resume(phase, value) {
    index();
    if (scanIndex.resume[phase] !== value) { scanIndex.resume[phase] = value; indexDirty = true; }
  }
  function scanOrder(files) {
    index();
    return dryRun ? files : rotateAfter(files, scanIndex.resume.scan, item => sha(item.file));
  }
  function bindingFor(cwd, harness) {
    if (!cwd) { summary.skippedUnbound++; return null; }
    if (project && cwd !== project && !cwd.startsWith(`${project}${path.sep}`)) { summary.skippedOutsideProject++; return null; }
    let binding;
    const identity = `${harness}\n${cwd}`;
    if (bindings.has(identity)) binding = bindings.get(identity);
    else { try { binding = resolveBinding(cwd, harness); } catch {} bindings.set(identity, binding || null); }
    if (!binding?.scope || !binding.endpoint || !binding.token || binding.reportAvailable === false) { summary.skippedUnbound++; return null; }
    return binding;
  }
  async function identityFor(binding, deadlineAt = Infinity) {
    const credential = destinationOf(binding);
    if (dryRun) return credential;
    if (identities.has(credential)) return identities.get(credential);
    const key = `identities/${credential}.json`, cached = read(key, null);
    if (cached?.version === 1 && HASH.test(cached.scope)) { identities.set(credential, cached.scope); return cached.scope; }
    try {
      const workspaceId = await readWorkspaceIdentity(binding, deadlineAt, dependencies);
      if (!Number.isSafeInteger(workspaceId) || workspaceId < 1) throw new Error('Workspace identity invalid.');
      const scope = sha(`${new URL(binding.endpoint).origin}\nworkspace:${workspaceId}`);
      set(key, { version: 1, scope }); identities.set(credential, scope); return scope;
    } catch { identities.set(credential, null); return null; }
  }
  function record(harness, event, binding, destination) {
    const routeKey = `routes/${sha(`${harness}\n${event.session}\n${event.cwd}`)}.json`;
    const pinned = read(routeKey, null);
    if (pinned && pinned.scope !== destination) { summary.skippedRouteChanged++; return; }
    if (!pinned) set(routeKey, { version: 1, scope: destination });
    const key = sha(`${destination}\n${harness}\n${event.session}\n${event.format}`);
    const manifestPath = `streams/${key}/manifest.json`;
    const manifest = read(manifestPath, { version: 1, harness, session: event.session, format: event.format, scope: destination, cwds: [], sent: {} });
    if (!manifest.cwds.includes(event.cwd)) { manifest.cwds.push(event.cwd); set(manifestPath, manifest); }
    const bucket = `streams/${key}/${event.id.slice(0, 2)}.json`;
    const shard = read(bucket, { version: 1, seen: {}, days: {} });
    // Re-dirty even a duplicate: a crash may have made a shard durable before
    // its pending marker or cursor. Replaying the old cursor must repair that
    // marker so an unsent cumulative count cannot remain hidden forever.
    manifest.pending = true;
    set(manifestPath, manifest);
    if (Object.hasOwn(shard.seen, event.id)) { summary.duplicateCalls++; touched.add(key); return; }
    shard.seen[event.id] = true;
    if (!shard.days[event.day]) shard.days[event.day] = zero();
    shard.days[event.day][event.category]++;
    set(bucket, shard); touched.add(key); summary.newCalls++;
    // The manifest is written before the cursor, even when only counts changed.
    set(manifestPath, manifest);
  }
  function cursorPath(file) { return `files/${sha(file)}.json`; }
  async function scan(file, harness, maxBytes = READ_BYTES.backfill, deadlineAt = Infinity) {
    // Live hooks deliberately bypass the shortcut: their smaller record budget
    // can leave a gap that only a full backfill is allowed to repair.
    const indexed = !dryRun && maxBytes === READ_BYTES.backfill;
    const fileHash = sha(file);
    const signature = indexed ? logSignature(file, harness, options.home || fs.realpathSync(process.env.HOME || os.homedir())) : null;
    const previousSignature = indexed ? index()[fileHash] : null;
    if (indexed && sameSignature(previousSignature, signature)) return { bytes: 0, complete: true, skipped: 0 };
    const appended = signature && previousSignature?.harness === harness && ['ino', 'dev', 'birthtimeNs'].every(name => previousSignature[name] === signature[name]) && BigInt(signature.size) > BigInt(previousSignature.size);
    if (indexed && Object.hasOwn(index(), fileHash)) { delete index()[fileHash]; indexDirty = true; }
    const key = cursorPath(file), saved = read(key, null);
    // A same-size middle rewrite can preserve both head/tail fingerprints.
    // Exact IDs make a full replay safe when metadata changed without append.
    const prior = previousSignature && !appended ? null : saved;
    // Capture before parsing: a reader may update a cursor's context in place.
    const previousCursor = JSON.stringify(saved);
    const unrouted = summary.skippedUnbound + summary.skippedOutsideProject + summary.skippedRouteChanged + summary.skippedIdentityUnavailable;
    const events = [];
    const result = readLogChunk(harness, file, prior, event => events.push(event), { home: options.home, maxBytes, signature });
    for (const event of events) {
      const binding = bindingFor(event.cwd, harness);
      if (!binding) continue;
      const destination = await identityFor(binding, deadlineAt);
      if (!destination) { summary.skippedIdentityUnavailable++; continue; }
      record(harness, event, binding, destination);
    }
    summary.bytes += result.bytes; summary.skippedRecords += result.skipped;
    if (result.deferred || !result.complete) pendingFiles.add(key); else pendingFiles.delete(key);
    summary.deferred = pendingFiles.size > 0;
    // Persist the exact-ID shards before advancing the durable file cursor.
    commit();
    if (summary.skippedUnbound + summary.skippedOutsideProject + summary.skippedRouteChanged + summary.skippedIdentityUnavailable > unrouted) volatileCursors.add(key);
    if (result.cursor) {
      // An unbound/filtered part must remain available to a later explicitly
      // configured backfill. Continue in memory, without consuming its history.
      if (volatileCursors.has(key)) cache.set(key, result.cursor);
      // An unchanged EOF cursor needs no atomic replacement on every scheduled
      // scan. Count/identity state above is still committed before this check.
      else if (JSON.stringify(result.cursor) !== previousCursor) { set(key, result.cursor); commit(); }
    }
    const cursor = result.cursor;
    if (indexed && signature && result.signatureVerified && result.complete && !result.deferred && !volatileCursors.has(key) && cursor && !cursor.skip && !cursor.liveGap && !cursor.recordGap && Number.isSafeInteger(cursor.offset) && String(cursor.offset) === signature.size && HASH.test(cursor.context?.session) && safeCwd(cursor.context?.cwd)) {
      // Old durable EOF cursors may predate this index. Verify their destination
      // too; an unbound or unavailable history must remain readable on retry.
      const binding = bindingFor(cursor.context.cwd, harness);
      if (binding && await identityFor(binding, deadlineAt)) {
        commit();
        index()[fileHash] = signature; indexDirty = true;
      }
    }
    return result;
  }
  function keys() {
    const found = new Set(touched);
    if (!dryRun) {
      const folder = path.join(root, 'streams');
      memory.internals.noLinks(folder);
      if (fs.existsSync(folder)) for (const name of fs.readdirSync(folder)) if (HASH.test(name) && !fs.lstatSync(path.join(folder, name)).isSymbolicLink()) found.add(name);
    }
    return [...found];
  }
  function totals(key) {
    const folder = `streams/${key}`, days = {};
    const buckets = new Set([...cache.keys()].filter(name => name.startsWith(`${folder}/`) && /\/[a-f0-9]{2}\.json$/.test(name)).map(name => path.basename(name)));
    if (!dryRun && fs.existsSync(path.join(root, folder))) for (const name of fs.readdirSync(path.join(root, folder))) if (/^[a-f0-9]{2}\.json$/.test(name)) buckets.add(name);
    for (const bucket of buckets) {
      const shard = read(`${folder}/${bucket}`, { days: {} });
      for (const [date, values] of Object.entries(shard.days)) {
        if (!DATE.test(date) || dayOf(`${date}T00:00:00Z`) !== date || !values || !COUNTERS.every(name => Number.isSafeInteger(values[name]) && values[name] >= 0)) continue;
        if (!days[date]) days[date] = zero(); add(days[date], values);
      }
    }
    return Object.entries(days).sort(([a], [b]) => a.localeCompare(b)).map(([date, values]) => ({ date, ...values }));
  }
  function eligible(manifest) {
    if (!manifest || !['claude-code', 'codex'].includes(manifest.harness) || !HASH.test(manifest.session) || !['native-items', 'tool-calls'].includes(manifest.format) || !Array.isArray(manifest.cwds)) return false;
    if (options.runtime === 'codex' && manifest.harness !== 'codex') return false;
    if (['claude', 'claude-code'].includes(options.runtime) && manifest.harness !== 'claude-code') return false;
    // A mixed stream's existing cumulative counter cannot be safely uploaded
    // as a project-only subset. Leave it for an unfiltered backfill.
    if (project && (!manifest.cwds.length || manifest.cwds.some(cwd => cwd !== project && !cwd.startsWith(`${project}${path.sep}`)))) return false;
    return true;
  }
  function snapshot() {
    const preferred = new Map(), harnesses = {};
    for (const key of keys()) {
      const manifest = read(`streams/${key}/manifest.json`, null);
      if (!eligible(manifest)) continue;
      for (const day of totals(key)) {
        const identity = `${manifest.scope}:${manifest.harness}:${manifest.session}:${day.date}`;
        const previous = preferred.get(identity);
        if (!previous || manifest.format === 'native-items') preferred.set(identity, { ...day, harness: manifest.harness, format: manifest.format });
      }
    }
    const counts = zero(), dates = [];
    for (const day of preferred.values()) { add(counts, day); if (!harnesses[day.harness]) harnesses[day.harness] = zero(); add(harnesses[day.harness], day); dates.push(day.date); }
    dates.sort();
    return { ...summary, dryRun, identityMode: dryRun ? 'local-bindings' : 'verified-workspaces', streams: new Set([...preferred.keys()].map(key => key.slice(0, -11))).size, calls: COUNTERS.reduce((sum, key) => sum + counts[key], 0), counts, harnesses, firstDay: dates[0] || null, lastDay: dates.at(-1) || null };
  }
  async function flush(deadlineAt = Infinity, streamKeys) {
    commit();
    const rejectedScopes = new Set();
    let ordered = streamKeys;
    if (!ordered) { index(); ordered = rotateAfter(keys().sort(), scanIndex.resume.flush); }
    try { for (const key of ordered) {
      if (deadlineAt <= Date.now()) { summary.deferred = true; return; }
      if (!streamKeys && !dryRun) resume('flush', key);
      const manifestPath = `streams/${key}/manifest.json`, manifest = read(manifestPath, null);
      if (!eligible(manifest) || rejectedScopes.has(manifest.scope)) continue;
      // Only an explicit durable acknowledgement can bypass shard reads.
      // Older manifests without the marker still compute their pending days.
      if (manifest.pending === false) continue;
      const pending = totals(key).filter(day => manifest.sent[day.date] !== sha(JSON.stringify(day)));
      if (!pending.length) {
        manifest.pending = false; set(manifestPath, manifest); commit();
        continue;
      }
      if (dryRun) continue;
      let binding = null, changed = false;
      for (const cwd of manifest.cwds) {
        if (project && cwd !== project && !cwd.startsWith(`${project}${path.sep}`)) continue;
        let candidate;
        try { candidate = resolveBinding(cwd, manifest.harness); } catch { continue; }
        if (!candidate?.endpoint || !candidate?.token) continue;
        const destination = await identityFor(candidate, deadlineAt);
        if (!destination) { summary.skippedIdentityUnavailable++; continue; }
        if (destination !== manifest.scope) changed = true; else binding = candidate;
      }
      if (changed) { summary.skippedRouteChanged++; continue; }
      if (!binding || binding.reportAvailable === false) continue;
      for (let offset = 0; offset < pending.length; offset += MAX_DAYS) {
        const remaining = deadlineAt - Date.now();
        if (remaining <= 0) { summary.deferred = true; return; }
        const days = pending.slice(offset, offset + MAX_DAYS);
        const body = { harness: manifest.harness, session: manifest.session, format: manifest.format, days };
        const encoded = JSON.stringify(body);
        if (Buffer.byteLength(encoded) > MAX_BODY) throw new Error('Coding activity batch exceeded its closed count budget.');
        let response;
        try {
          response = await (dependencies.fetchImpl || fetch)(`${new URL(binding.endpoint).origin}/api/coding-activity`, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(Math.max(1, Math.min(5000, remaining))),
            headers: { Authorization: `Bearer ${binding.token}`, 'Content-Type': 'application/json', 'User-Agent': 'engram-coding-activity/1' }, body: encoded,
          });
          await response.body?.cancel().catch(() => {});
        } catch { summary.batchesFailed++; rejectedScopes.add(manifest.scope); break; }
        if (!response.ok) { summary.batchesFailed++; rejectedScopes.add(manifest.scope); break; }
        for (const day of days) manifest.sent[day.date] = sha(JSON.stringify(day));
        set(manifestPath, manifest); commit(); summary.batchesSent++;
        if (dependencies.onProgress) dependencies.onProgress({ phase: 'flush', ...summary });
      }
      if (pending.every(day => manifest.sent[day.date] === sha(JSON.stringify(day)))) {
        manifest.pending = false; set(manifestPath, manifest); commit();
      }
    } } finally {
      // Publish once, after durable counts/cursors/acknowledgements. Bounded
      // returns retain where both phases stopped, so suffixes get their turn.
      commitIndex();
    }
  }
  return { scan, scanOrder, visitedScan: file => { if (!dryRun) resume('scan', sha(file)); }, flush, snapshot, commit, summary, read, set, root, touchedKeys: () => [...touched] };
}

function discoverLogs(harness, options = {}) {
  const home = options.home || fs.realpathSync(process.env.HOME || os.homedir());
  const roots = options.roots || (harness === 'codex' ? [path.join(home, '.codex', 'sessions'), path.join(home, '.codex', 'archived_sessions')] : [path.join(home, '.claude', 'projects')]);
  const files = [];
  for (const root of roots) {
    if (!root.startsWith(`${home}${path.sep}`)) continue;
    try { require('./memory').internals.noLinks(root); } catch { continue; }
    const walk = folder => {
      let entries;
      try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(file);
      }
    };
    walk(root);
  }
  return [...new Set(files)].sort();
}

async function backfill(options = {}, dependencies = {}) {
  const collector = createCollector(options, dependencies);
  const result = status => ({ status, ...(options.summaryOnly ? collector.summary : collector.snapshot()) });
  const deadlineAt = Number.isFinite(dependencies.deadlineAt) ? dependencies.deadlineAt : Infinity;
  const scanDeadlineAt = Number.isFinite(dependencies.scanDeadlineAt) ? Math.min(dependencies.scanDeadlineAt, deadlineAt) : deadlineAt;
  const progress = phase => { if (dependencies.onProgress) dependencies.onProgress({ phase, ...collector.summary }); };
  const withinBudget = () => {
    if (Date.now() < scanDeadlineAt) return true;
    collector.summary.deferred = true; return false;
  };
  const release = options.dryRun ? () => {} : lockDirectory(collector.root);
  if (!release) return result('busy');
  try {
    const harnesses = options.runtime === 'claude' || options.runtime === 'claude-code' ? ['claude-code'] : options.runtime === 'codex' ? ['codex'] : ['claude-code', 'codex'];
    const files = [];
    for (const harness of harnesses) {
      if (!withinBudget()) break;
      progress('discover');
      for (const file of discoverLogs(harness, { home: options.home, roots: options.roots?.[harness] })) files.push({ file, harness });
    }
    scan: for (const { file, harness } of collector.scanOrder(files)) {
        if (!withinBudget()) break scan;
        collector.visitedScan(file);
        collector.summary.files++;
        progress('scan');
        while (true) {
          if (!withinBudget()) break scan;
          const scanned = await collector.scan(file, harness, READ_BYTES.backfill, scanDeadlineAt);
          progress('scan');
          if (scanned.complete || scanned.deferred || !scanned.bytes) break;
          await new Promise(resolve => setImmediate(resolve));
        }
        // EOF-only scans otherwise form an uninterrupted chain of microtasks.
        // Let the scheduled worker watchdog run between files too.
        await new Promise(resolve => setImmediate(resolve));
    }
    progress('flush');
    await collector.flush(deadlineAt);
    if (!options.summaryOnly) progress('snapshot');
    return result(options.dryRun ? 'dry-run' : collector.summary.batchesFailed || collector.summary.skippedRouteChanged || collector.summary.skippedIdentityUnavailable || collector.summary.deferred ? 'pending' : 'completed');
  } finally { release(); }
}

/** Natural hook reporting only. No timer, subprocess or background file sweep. */
async function reportActivity(options, dependencies = {}) {
  if (!['claude-code', 'codex'].includes(options.harness) || typeof options.transcriptPath !== 'string') return { status: 'skipped' };
  if (Number.isFinite(dependencies.deadlineAt) && dependencies.deadlineAt <= Date.now()) return { status: 'deferred' };
  const collector = createCollector({ home: dependencies.home, stateRoot: dependencies.stateRoot }, dependencies);
  const release = lockDirectory(collector.root);
  if (!release) return { status: 'busy' };
  try {
    const now = dependencies.now ? dependencies.now() : Date.now();
    const controlKey = `checks/${sha(options.transcriptPath)}.json`;
    const previous = collector.read(controlKey, {});
    if (options.trigger === 'tool' && now - (previous.at || 0) < THROTTLE_MS) return { status: 'throttled' };
    const deadlineAt = Math.min(Number.isFinite(dependencies.deadlineAt) ? dependencies.deadlineAt : Infinity, Date.now() + 4000);
    await collector.scan(options.transcriptPath, options.harness, options.trigger === 'tool' ? READ_BYTES.tool : READ_BYTES.stop, deadlineAt);
    const pending = [...new Set([...(Array.isArray(previous.pending) ? previous.pending.filter(value => HASH.test(value)) : []), ...collector.touchedKeys()])];
    collector.set(controlKey, { at: now, pending }); collector.commit();
    await collector.flush(deadlineAt, pending);
    return { status: collector.summary.batchesFailed || collector.summary.skippedIdentityUnavailable || collector.summary.skippedRouteChanged ? 'pending' : collector.summary.deferred ? 'deferred' : 'checked' };
  } catch { return { status: 'error' }; }
  finally { release(); }
}

async function runCodingActivityCli(args, dependencies = {}) {
  const [action, ...rest] = args;
  if (action === 'collector') return require('./coding-activity-service').runServiceCli(rest, dependencies);
  if (!action || ['--help', '-h', 'help'].includes(action)) {
    console.log('Usage: engram-mcp coding-activity backfill [--runtime claude|codex|all] [--project <directory>] [--dry-run]\n       engram-mcp coding-activity status\n       engram-mcp coding-activity collector install|status|uninstall\nReads local coding-operation metadata and sends counts only to each history\'s existing Engram binding. Dry-run reads logs without uploading or writing state. The optional macOS collector scans local logs independently of native agent hooks. Missing or unsupported history remains unknown.');
    return 0;
  }
  if (action === 'status' && !rest.length) { console.log(JSON.stringify({ status: 'local-state', ...createCollector({}, dependencies).snapshot() })); return 0; }
  if (action !== 'backfill') throw new Error('Unknown coding activity command. Use coding-activity --help.');
  const options = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--dry-run') options.dryRun = true;
    else if (rest[i] === '--project' && rest[i + 1]) options.project = rest[++i];
    else if (rest[i] === '--runtime' && ['claude', 'claude-code', 'codex', 'all'].includes(rest[i + 1])) options.runtime = rest[++i];
    else throw new Error('Invalid coding activity option. Use coding-activity --help.');
  }
  const result = await backfill(options, dependencies);
  console.log(JSON.stringify(result));
  return ['busy', 'pending'].includes(result.status) ? 1 : 0;
}

module.exports = { createCollector, readLogChunk, recordMetadata, toolCategory, nativeCategory, discoverLogs, historicalBinding, backfill, reportActivity, runCodingActivityCli, streamHash, dayOf, COUNTERS, READ_BYTES, THROTTLE_MS, internals: { lockDirectory } };

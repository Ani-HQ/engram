// Private work views. Labels describe supplied evidence, never inferred execution.
const supportedProducts = new Set(['claude-code', 'openclaw', 'codex', 'antigravity']);
const waitingStates = new Set(['pending', 'decision_queued', 'decision_returned', 'acknowledged']);
export const attentionKinds = { permission: 'Permission needed', question: 'Question', blocked: 'Blocked', failed: 'Failed' };

export function isWaitingAttention(item) { return waitingStates.has(item?.status); }

export function attentionStatus(item = {}) {
  const labels = {
    pending: attentionKinds[item.kind] || 'Needs attention',
    decision_queued: 'Decision saved · waiting for agent',
    decision_returned: 'Response returned · awaiting native confirmation',
    acknowledged: item.decision === 'deny' ? 'Agent accepted denial' : 'Agent accepted approval · awaiting work update',
    started: 'Action started', completed: 'Action completed', denied: 'Request denied',
    expired: 'Request expired', cancelled: 'Request cancelled', answered_elsewhere: 'Answered elsewhere',
    response_window_ended: 'Engram response window ended',
    superseded: 'Superseded by newer job context',
  };
  return labels[item.status] || 'Status unconfirmed';
}

export function attentionAvailability(item, { now = Date.now(), stale = false } = {}) {
  if (stale) return { available: false, reason: 'Refresh this request before making a decision.' };
  if (!item || item.status !== 'pending') return { available: false, reason: attentionStatus(item) };
  if (item.kind !== 'permission') return { available: false, reason: 'Respond in the agent’s native session.' };
  if (item.scopeRedacted) return { available: false, reason: 'Some action details are withheld. Review this request in the native agent.' };
  if (!supportedProducts.has(item.product) || item.source !== 'native' || item.canDecide !== true || !item.operationDigest) {
    return { available: false, reason: item.decisionUnavailableReason || 'Remote decisions are not available for this session. Use the native agent.' };
  }
  const expiry = Date.parse(item.expiresAt);
  if (Number.isFinite(expiry) && expiry <= now) return { available: false, reason: 'The native deadline has passed. Check status in the native agent.' };
  const responseWindow = Date.parse(item.responseWindowEndsAt);
  if (Number.isFinite(responseWindow) && responseWindow <= now) return { available: false, reason: 'The Engram response window has ended. Check status in the native agent.' };
  if (item.product === 'antigravity' && item.operation?.tool !== 'run_command') return { available: false, reason: 'This connection reviews selected commands only. Use Antigravity for other tools.' };
  return { available: true, reason: item.product === 'antigravity' ? 'Reviews this selected command once. Antigravity’s explicit permission rules still apply.' : 'Applies to this exact operation once.' };
}

export function workTime(value) {
  const date = new Date(value);
  return value && Number.isFinite(date.valueOf()) ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'long' }).format(date) : 'Time unavailable';
}

export function workAgo(value, now = Date.now()) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return 'Time unavailable';
  const seconds = Math.max(0, Math.floor((now - parsed) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function workFreshness(value, now = Date.now()) {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return 'No signal recorded';
  return `${now - parsed > 15 * 60_000 ? 'Updates quiet · last signal' : 'Latest signal'} ${workAgo(value, now)}`;
}

export function workDeadline(value, now = Date.now()) {
  const expiry = Date.parse(value);
  if (!Number.isFinite(expiry)) return 'Deadline not supplied';
  const seconds = Math.ceil((expiry - now) / 1000);
  if (seconds <= 0) return 'Deadline passed';
  return seconds < 60 ? `Deadline in ${seconds}s` : seconds < 3600 ? `Deadline in ${Math.ceil(seconds / 60)}m` : `Deadline in ${Math.ceil(seconds / 3600)}h`;
}

// Keep rows still during polling. New rows appear after the already visible rows.
export function stableWorkOrder(previous = [], incoming = []) {
  const remaining = new Map(incoming.map(item => [item.id, item]));
  const rows = [];
  for (const item of previous) if (remaining.has(item.id)) { rows.push(remaining.get(item.id)); remaining.delete(item.id); }
  return rows.concat([...remaining.values()].sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''))));
}

export function filterAttention(items = [], filters = {}) {
  const query = String(filters.query || '').trim().toLowerCase();
  return items.filter(item => (filters.status === 'history' ? !isWaitingAttention(item) : filters.status === 'all' || isWaitingAttention(item)) &&
    (!filters.kind || item.kind === filters.kind) && (!filters.project || item.project === filters.project) &&
    (!filters.agent || item.runtimeId === filters.agent || item.agent === filters.agent || item.product === filters.agent) &&
    (!query || [item.title, item.summary, item.reason, item.project, item.product, item.host, item.profile].filter(Boolean).join(' ').toLowerCase().includes(query)));
}

export function filterJobs(items = [], filters = {}) {
  const query = String(filters.query || '').trim().toLowerCase();
  return items.filter(item => (!filters.status || filters.status === 'all' || (filters.status === 'attention' ? item.attentionCount > 0 : filters.status === 'open' ? item.state === 'open' : ['completed', 'closed'].includes(item.state))) &&
    (!filters.project || item.project === filters.project) && (!filters.agent || item.contributors?.some(person => person.product === filters.agent || person.agent === filters.agent)) &&
    (!query || [item.title, item.objective, item.currentStep, item.project, item.next].filter(Boolean).join(' ').toLowerCase().includes(query)));
}

export function jobState(item = {}) { return item.state === 'completed' ? 'Completed · agent-reported' : item.state === 'closed' ? 'Closed · completion not confirmed' : 'Open'; }

export function operationFields(operation = {}) {
  const rows = [];
  if (operation.tool) rows.push({ label: 'Tool', value: operation.tool });
  if (operation.cwd) rows.push({ label: 'Working directory', value: operation.cwd });
  if (Array.isArray(operation.resources) && operation.resources.length) rows.push({ label: 'Affected resources', value: operation.resources.join('\n') });
  return rows;
}

export function groupJobs(items = []) {
  const groups = new Map();
  for (const job of items) { const project = job.project || 'No project supplied'; if (!groups.has(project)) groups.set(project, []); groups.get(project).push(job); }
  return [...groups].map(([project, jobs]) => ({ project, jobs }));
}

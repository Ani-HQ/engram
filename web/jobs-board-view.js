import { h } from './profile.js';
import { evidenceList, taskRecord, observeLoadingMotion, pixelLoader, slidingIndicator, statusPill } from './design-system.js';
import { continuePrompt } from './handoffs-view.js';
import { attentionStatus, filterJobs, groupJobs, jobState, stableWorkOrder, workFreshness, workTime } from './work-board-model.js';
import { workButton as button, workNotice, workEmpty, workSection, workIdentity, workSelect, updateOptions, preserveWorkFocus, keyedWorkRows, productName, refreshWorkTimes } from './work-board-dom.js';

let sequence = 0;

export function jobsBoardView({ api, isCurrent = () => true, fail = () => {}, jobId = null, initialState = {}, onSelectJob = () => {}, onCloseJob = () => {}, onOpenRequest = null, allowCopy = true, pollMs = 5000, now = () => Date.now() }) {
  const prefix = `jobs-board-${++sequence}`;
  let disposed = false, loading = false, listVersion = 0, detailVersion = 0, data = null, rows = [], error = '', detailError = '', detailData = null, detailBusy = false;
  let quietFailures = 0, detailQuietFailures = 0;
  let selectedId = jobId || initialState.selectedId || null, tab = ['overview', 'activity', 'context'].includes(initialState.tab) ? initialState.tab : 'overview', copyFeedback = '', pageCount = Math.max(1, Math.min(20, Number(initialState.pageCount) || 1)), renderedDetail = '';
  const state = { status: ['all', 'open', 'finished', 'attention'].includes(initialState.status) ? initialState.status : 'open', query: initialState.query || '', project: initialState.project || '', agent: initialState.agent || '' };
  const current = () => !disposed && isCurrent();
  const groups = new Map();
  const announce = h('p', { class: 'ds-sr-only', role: 'status', 'aria-live': 'polite' });
  const messages = h('div', { class: 'work-board-messages' });
  const list = h('div', { class: 'work-board-groups' });
  const results = h('div', { class: 'ds-results' }, messages, list);
  const detail = h('section', { class: 'ds-panel work-board-detail', 'aria-label': 'Job details', hidden: !selectedId });
  const listSide = h('div', { class: 'work-board-list-side' });
  const layout = h('div', { class: 'work-board-layout', 'data-detail-open': String(Boolean(selectedId)) }, listSide, detail);
  const refresh = button('Refresh', () => load(), { class: 'small', 'data-work-focus': 'refresh-jobs' });
  const more = button('Load more jobs', () => load({ append: true }), { class: 'small', hidden: true });
  const count = h('p', { class: 'field-hint' });
  const search = h('input', { type: 'search', placeholder: 'Search jobs…', 'aria-label': 'Search jobs', value: state.query, oninput: event => { state.query = event.target.value; renderList(); } });
  const tabs = [['attention', 'Needs attention'], ['open', 'Open'], ['finished', 'Finished'], ['all', 'All']].map(([value, label]) => button(label, () => { state.status = value; renderList(); }, { class: 'small', 'data-status': value, 'aria-pressed': String(state.status === value) }));
  const project = workSelect('Project', value => { state.project = value; renderList(); });
  const agent = workSelect('Agent', value => { state.agent = value; renderList(); });
  const statusGroup = h('div', { class: 'ds-segmented work-board-switcher', role: 'group', 'aria-label': 'Job status' }, tabs);
  slidingIndicator(statusGroup, { key: 'jobs-status' });
  listSide.append(h('div', { class: 'ds-toolbar' }, statusGroup, refresh),
    h('div', { class: 'work-board-filters' }, h('label', { class: 'field work-board-search' }, h('span', {}, 'Search'), search), project.field, agent.field), count, results,
    h('div', { class: 'work-board-actions' }, more));
  const element = h('div', { class: 'work-board jobs-board-view' }, layout, h('p', { class: 'field-hint work-board-coverage' }, 'Jobs come from saved task records. Activity without an explicit job link stays in Activity. Quiet updates do not establish that work stopped.'), announce);
  const motion = observeLoadingMotion(element);

  function syncControls() {
    for (const node of tabs) node.setAttribute('aria-pressed', String(node.dataset.status === state.status));
    updateOptions(project.select, 'All projects', [...new Set(rows.map(item => item.project).filter(Boolean))].sort().map(name => [name, name]), state.project);
    const products = new Map();
    for (const item of rows) for (const contributor of item.contributors || []) if (!products.has(contributor.product || contributor.agent)) products.set(contributor.product || contributor.agent, productName(contributor));
    updateOptions(agent.select, 'All agents', [...products], state.agent);
    refresh.setAttribute('aria-disabled', String(loading)); refresh.textContent = loading ? 'Refreshing…' : 'Refresh';
    more.hidden = !data?.more; more.setAttribute('aria-disabled', String(loading)); more.textContent = loading ? 'Loading jobs…' : 'Load more jobs';
  }
  function clearFilters() { state.query = ''; state.project = ''; state.agent = ''; search.value = ''; renderList(); search.focus(); }
  function renderList() {
    if (!current()) return;
    syncControls(); messages.replaceChildren();
    const filtered = filterJobs(rows, state), grouped = groupJobs(filtered), hasFilters = Boolean(state.query || state.project || state.agent);
    count.textContent = data ? `${filtered.length} ${filtered.length === 1 ? 'job' : 'jobs'}${data.more ? ' loaded' : ''}${hasFilters ? filtered.length === 1 ? ' matches your filters' : ' match your filters' : ''}` : '';
    if (error) messages.append(workNotice(data ? `Could not refresh. Showing the last received jobs. ${error}` : error, { tone: 'danger', action: button('Try again', () => load(), { class: 'small' }) }));
    if (!data && !error) messages.append(pixelLoader({ variant: 'drive', label: 'Loading jobs…' }));
    if (data && !filtered.length) messages.append(workEmpty(hasFilters ? 'No matching jobs' : state.status === 'attention' ? 'No jobs with received attention requests' : state.status === 'finished' ? 'No finished jobs received' : 'No open jobs received', hasFilters ? 'Try other words or clear your filters.' : 'Saved tasks and explicitly linked work appear here. Reporting coverage may vary between agents.', hasFilters ? button('Clear filters', clearFilters, { class: 'small' }) : h('a', { class: 'ds-button small', href: '#activity' }, 'View activity'), 'layers'));
    const wanted = new Set(grouped.map(group => group.project));
    for (const [name, group] of groups) if (!wanted.has(name)) { group.node.remove(); groups.delete(name); }
    for (const group of grouped) {
      let entry = groups.get(group.project);
      if (!entry) {
        const body = h('div', { class: 'work-board-list', role: 'list', 'aria-label': `${group.project} jobs` });
        const node = h('section', { class: 'work-board-project' }, h('h2', {}, group.project), body);
        entry = { node, body, cache: new Map() }; groups.set(group.project, entry); list.append(node);
      }
      keyedWorkRows(entry.body, group.jobs, jobCard, entry.cache);
    }
    refreshWorkTimes(list, now());
  }
  function isContributorLive(jobItem, person) {
    if (jobItem?.state === 'completed' || !person?.lastSignalAt) return false;
    const ts = Date.parse(person.lastSignalAt);
    return Number.isFinite(ts) && now() - ts <= 300_000;
  }
  function jobCard(item) {
    return h('article', { class: 'ds-focus-row work-board-item ds-row-hover', role: 'listitem', 'data-job-id': item.id, 'data-selected': String(item.id === selectedId) },
      h('div', { class: 'ds-focus-content' },
        h('h3', { class: 'ds-focus-title' }, item.title),
        (item.currentStep || item.objective) && h('p', { class: 'ds-focus-description' }, item.currentStep || item.objective),
        h('div', { class: 'ds-focus-meta' }, statusPill(jobState(item), { tone: item.state === 'completed' ? 'success' : item.attentionCount > 0 ? 'warning' : 'accent', live: (item.contributors || []).some(person => isContributorLive(item, person)), dot: true }), item.attentionCount > 0 && statusPill(`${item.attentionCount} ${item.attentionCount === 1 ? 'request needs' : 'requests need'} attention`, { tone: 'warning', live: true, dot: true })),
        h('div', { class: 'ds-focus-meta' }, (item.contributors || []).map(person => workIdentity(person, { compact: true, presence: isContributorLive(item, person) ? 'working' : '' }))),
        h('p', { class: 'ds-focus-meta', title: workTime(item.lastSignalAt), 'data-work-freshness': item.lastSignalAt || '' }, workFreshness(item.lastSignalAt, now())),
        h('div', { class: 'work-board-actions' }, item.attentionRequestId ? requestLink({ id: item.attentionRequestId, kind: 'permission' }) : null, button('View job', () => openJob(item.id), { class: 'small', 'data-work-focus': `job-${item.id}` }))));
  }
  function requestLink(item) { return h('a', { class: 'ds-button small', href: `#inbox?request=${encodeURIComponent(item.id)}`, onclick: onOpenRequest ? event => { event.preventDefault(); onOpenRequest(item.id); } : undefined }, item.kind === 'permission' ? 'Review request' : 'View request'); }

  function detailTabs() {
    const options = [['overview', 'Overview'], ['activity', 'Activity'], ['context', 'Context']];
    const controls = options.map(([value, label]) => button(label, () => { tab = value; renderDetail(); }, { class: 'ds-tab', role: 'tab', id: `${prefix}-tab-${value}`, 'aria-selected': String(tab === value), 'aria-controls': `${prefix}-tab-panel`, tabindex: tab === value ? '0' : '-1', 'data-work-focus': `job-tab-${value}`, 'data-job-tab': value }));
    return h('div', { class: 'ds-tabs', role: 'tablist', 'aria-label': 'Job details', onkeydown: event => {
      const index = options.findIndex(([value]) => value === tab);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? options.length - 1 : event.key === 'ArrowRight' ? (index + 1) % options.length : event.key === 'ArrowLeft' ? (index + options.length - 1) % options.length : null;
      if (next === null) return; event.preventDefault(); tab = options[next][0]; renderDetail(); detail.querySelector(`[data-job-tab="${tab}"]`)?.focus({ preventScroll: true });
    } }, controls);
  }
  function renderDetail() {
    if (!current() || !selectedId) { detail.hidden = true; layout.dataset.detailOpen = 'false'; return; }
    detail.hidden = false; layout.dataset.detailOpen = 'true';
    const close = button('Back to jobs', () => closeDetail(), { class: 'small text', 'data-work-focus': 'close-job' });
    if (!detailData) { preserveWorkFocus(detail, () => detail.replaceChildren(h('div', { class: 'ds-heading-label' }, close), detailError ? workNotice(detailError, { tone: 'danger', action: button('Try again', () => loadDetail(), { class: 'small' }) }) : pixelLoader({ variant: 'orbit', label: 'Loading job details…' }))); return; }
    const job = detailData.job, requests = detailData.requests || [], pending = requests.filter(item => item.status === 'pending'), awaiting = requests.filter(item => ['decision_queued', 'decision_returned'].includes(item.status));
    const signature = JSON.stringify({ detailData, detailError, detailBusy, tab, copyFeedback, freshness: [job.lastSignalAt, ...(job.contributors || []).map(person => person.lastSignalAt)].map(value => workFreshness(value, now())) });
    if (signature === renderedDetail) return;
    renderedDetail = signature;
    const content = tab === 'overview' ? overviewContent() : tab === 'activity' ? activityContent() : contextContent();
    preserveWorkFocus(detail, () => detail.replaceChildren(...[
      h('div', { class: 'ds-heading-group work-board-detail-head' }, h('div', { class: 'ds-heading-label' }, close, h('span', { class: 'field-hint' }, job.project || 'General')), h('h2', { tabindex: '-1', 'data-work-heading': '' }, job.title),
        h('div', { class: 'ds-focus-meta' }, statusPill(jobState(job), { tone: job.state === 'completed' ? 'success' : pending.length > 0 ? 'warning' : 'accent', live: (job.contributors || []).some(person => isContributorLive(job, person)), dot: true }), h('span', { title: workTime(job.lastSignalAt) }, workFreshness(job.lastSignalAt, now())))),
      detailError ? workNotice(`Could not refresh this job. Showing the last received context. ${detailError}`, { tone: 'danger', action: button('Try again', () => loadDetail(), { class: 'small' }) }) : null,
      pending.length ? workNotice(`${pending.length} ${pending.length === 1 ? 'request needs' : 'requests need'} attention. Other contributors may still be working.`, { tone: 'warning', action: requestLink(pending[0]) }) : null,
      awaiting.length ? workNotice(`${awaiting.length} ${awaiting.length === 1 ? 'decision is' : 'decisions are'} waiting for native confirmation.`, { action: requestLink(awaiting[0]) }) : null,
      detailTabs(), h('div', { class: 'work-board-tab-panel', role: 'tabpanel', id: `${prefix}-tab-panel`, 'aria-labelledby': `${prefix}-tab-${tab}`, tabindex: '0' }, content),
      h('div', { class: 'work-board-actions' }, allowCopy ? button('Copy continue prompt', copyContinue, { class: 'small', 'data-work-focus': 'copy-continue' }) : null, button(detailBusy ? 'Refreshing…' : 'Refresh job', () => loadDetail(), { class: 'small text', 'aria-disabled': String(detailBusy), 'data-work-focus': 'refresh-job' })),
      h('p', { class: 'field-hint', role: 'status' }, copyFeedback),
    ].filter(Boolean)));
  }
  function overviewContent() {
    const { job, current } = detailData;
    const finished = (detailData.actions || []).filter(action => ['completed', 'failed'].includes(action.status)).sort((a, b) => String(b.recordedAt).localeCompare(String(a.recordedAt)))[0];
    return h('div', { class: 'work-board-sections' },
      workSection('Objective', h('p', {}, job.objective || current?.record?.objective || 'No objective supplied.')),
      workSection('Current step', h('p', {}, job.currentStep || 'No current step reported.')),
      finished ? workSection('Latest reported result', h('p', {}, finished.outcome || finished.detail || finished.summary || 'Result details unavailable.'), h('p', { class: 'field-hint' }, [finished.agent, workTime(finished.recordedAt)].filter(Boolean).join(' · '))) : null,
      workSection('Next step', h('p', {}, job.next || current?.record?.next || 'No next step supplied.')),
      workSection('Contributors', (job.contributors || []).length ? h('ul', { class: 'work-board-contributors', role: 'list' }, job.contributors.map(person => { const active = isContributorLive(job, person); return h('li', {}, workIdentity(person, { presence: active ? 'working' : '', liveLabel: active ? 'Live' : '' }), h('span', { class: 'field-hint' }, workFreshness(person.lastSignalAt, now()))); })) : h('p', { class: 'field-hint' }, 'No explicitly linked contributor received.')),
      current ? workSection('Latest checkpoint', evidenceList([{ label: 'Saved by', value: current.savedBy || 'Agent not supplied' }, { label: 'Saved', value: workTime(current.savedAt) }, { label: 'Lineage', value: current.lineage || 'Not supplied', note: `${current.revision || 'Unknown'} revision` }], { label: 'Latest saved context' })) : null);
  }
  function activityContent() {
    const requests = detailData.requests || [], history = detailData.history || [], actions = detailData.actions || [];
    const entries = [
      ...history.map(checkpoint => ({ type: 'checkpoint', at: checkpoint.savedAt, key: `checkpoint-${checkpoint.id || checkpoint.lineage + checkpoint.revision}`, label: checkpoint.trigger === 'completed' ? 'Completion reported' : 'Checkpoint saved', description: checkpoint.record?.next || checkpoint.summary || '', actor: checkpoint.savedBy, checkpoint })),
      ...actions.map(action => ({ type: 'action', at: action.recordedAt || action.occurredAt, key: `action-${action.id}`, label: action.summary || action.currentStep || 'Activity received', description: action.detail || action.outcome || '', actor: action.agent, action })),
      ...requests.map(request => ({ type: 'request', at: request.updatedAt || request.createdAt, key: `request-${request.id}`, label: request.title, description: attentionStatus(request), actor: [productName(request), request.host].filter(Boolean).join(' · '), request })),
    ].sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return entries.length ? h('div', { class: 'work-board-sections' }, h('p', { class: 'field-hint' }, 'Only explicitly linked activity is shown. A completed action or agent run does not establish that this job completed.'),
      h('ol', { class: 'work-board-timeline', role: 'list', 'aria-label': 'Job activity history' }, entries.map(entry => h('li', {}, h('strong', {}, entry.label || 'Update'), entry.description && h('p', {}, entry.description), h('p', { class: 'field-hint' }, [entry.actor, workTime(entry.at), entry.action?.evidence === 'observed' ? 'Observed' : entry.type === 'request' && entry.request.source === 'native' ? 'Native request' : 'Agent-reported'].filter(Boolean).join(' · ')),
        entry.request ? requestLink(entry.request) : null,
        entry.action?.runId ? h('details', { 'data-work-disclosure': entry.key }, h('summary', {}, 'Run details'), evidenceList([{ label: 'Run', value: entry.action.runId }, { label: 'State', value: entry.action.status || 'Not supplied' }, { label: 'Tool', value: entry.action.tool || 'Not supplied' }], { label: 'Explicit run link' })) : null,
        entry.checkpoint?.record ? h('details', { 'data-work-disclosure': entry.key }, h('summary', {}, 'Saved context'), taskRecord(entry.checkpoint.record)) : null))), detailData.moreHistory ? h('p', { class: 'field-hint' }, 'Earlier checkpoints are available in Activity → Handoffs.') : null)
      : workEmpty('No linked activity received', 'The saved job remains available. New explicitly linked reports appear here.', null, 'history');
  }
  function contextContent() {
    const checkpoint = detailData.current;
    if (!checkpoint?.record) return workEmpty('No saved context received', 'Ask the agent to save a checkpoint for this job.', null, 'file-text');
    return h('div', { class: 'work-board-sections' },
      h('p', { class: 'field-hint' }, `Agent-reported context saved by ${checkpoint.savedBy || 'an agent'} · ${workTime(checkpoint.savedAt)}. Recheck the underlying files and results before relying on it.`),
      detailData.job.lineages > 1 ? workNotice(`${detailData.job.lineages} parallel lineages are saved. These snapshots are not automatically merged.`, { tone: 'warning' }) : null,
      taskRecord(checkpoint.record, { headingLevel: 3 }),
      workSection('Memory context', h('p', { class: 'field-hint' }, 'Memory references are shown only when explicitly saved in this record. A read or search receipt does not establish which memory informed the work.')));
  }

  async function copyContinue() {
    if (!current() || !detailData?.job) return;
    const id = selectedId;
    try { await navigator.clipboard.writeText(continuePrompt(detailData.job)); if (current() && id === selectedId) copyFeedback = 'Continue prompt copied. Paste it into the agent you want to continue this job.'; }
    catch { if (current() && id === selectedId) copyFeedback = 'Could not copy. Use the job ID in this page’s URL with your agent’s resume_task tool.'; }
    if (current() && id === selectedId) renderDetail();
  }
  async function load({ quiet = false, append = false } = {}) {
    if (!current() || loading) return;
    loading = true; const version = ++listVersion; syncControls(); if (!data) renderList();
    try {
      const requestedPages = append ? pageCount + 1 : pageCount;
      const pages = await Promise.all(Array.from({ length: requestedPages }, (_, page) => api.jobs({ status: 'all', limit: 50, offset: page * 50 })));
      if (!current() || version !== listVersion) return;
      if (pages.some(result => !Array.isArray(result?.jobs))) throw new Error('The job list was unavailable.');
      data = pages[pages.length - 1]; pageCount = requestedPages; rows = stableWorkOrder(rows, pages.flatMap(result => result.jobs)); error = ''; quietFailures = 0;
      if (!quiet) announce.textContent = `${rows.length} jobs received.`;
    } catch (err) {
      if (current() && version === listVersion) {
        fail(err);
        if (quiet && data) {
          quietFailures++;
          if (quietFailures >= 2) error = err.message || 'Jobs could not be loaded.';
        } else {
          error = err.message || 'Jobs could not be loaded.';
        }
      }
    }
    finally { if (current() && version === listVersion) { loading = false; renderList(); } }
  }
  async function loadDetail({ quiet = false } = {}) {
    if (!current() || !selectedId || detailBusy) return;
    const id = selectedId, version = ++detailVersion; detailBusy = true; if (!detailData) renderDetail();
    try {
      const result = await api.job(id);
      if (!current() || id !== selectedId || version !== detailVersion) return;
      if (!result?.job || result.job.id !== id) throw new Error('This job is unavailable.');
      detailData = result; detailError = ''; detailQuietFailures = 0;
      const index = rows.findIndex(item => item.id === id); if (index >= 0) rows[index] = result.job;
    } catch (err) {
      if (current() && id === selectedId && version === detailVersion) {
        fail(err);
        if (quiet && detailData) {
          detailQuietFailures++;
          if (detailQuietFailures >= 2) detailError = err.message || 'Job details could not be loaded.';
        } else {
          detailError = err.message || 'Job details could not be loaded.';
        }
      }
    }
    finally { if (current() && id === selectedId && version === detailVersion) { detailBusy = false; renderDetail(); renderList(); } }
  }
  function openJob(id, { notify = true } = {}) {
    if (!current() || !id || selectedId === id && detailData) return;
    selectedId = id; detailVersion++; detailBusy = false; detailData = null; detailError = ''; copyFeedback = ''; tab = 'overview'; renderedDetail = ''; renderDetail();
    if (notify) onSelectJob(id);
    loadDetail().then(() => { if (current() && selectedId === id) detail.querySelector('[data-work-heading]')?.focus({ preventScroll: true }); });
  }
  function closeDetail({ notify = true } = {}) {
    const previous = selectedId; selectedId = null; detailVersion++; detailBusy = false; detailData = null; renderDetail(); if (notify) onCloseJob();
    [...list.querySelectorAll('[data-work-focus]')].find(node => node.getAttribute('data-work-focus') === `job-${previous}`)?.focus({ preventScroll: true });
  }
  detail.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); closeDetail(); } });
  const timer = pollMs > 0 ? setInterval(() => { if (!current() || document.hidden) return; load({ quiet: true }); if (selectedId) loadDetail({ quiet: true }); }, Math.max(1000, pollMs)) : null;
  renderList(); load(); if (selectedId) loadDetail();
  return { element, openJob, closeDetail, refresh: () => { load(); if (selectedId) loadDetail(); }, refreshQuietly: () => { load({ quiet: true }); if (selectedId) loadDetail({ quiet: true }); }, snapshot: () => ({ ...state, selectedId, tab, pageCount }), dispose() { disposed = true; listVersion++; detailVersion++; if (timer) clearInterval(timer); motion(); } };
}

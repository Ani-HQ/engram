import { h } from './profile.js';
import { attachGlideHighlight, evidenceList, identityMark, liveSignal, mobileSheet, observeLoadingMotion, pixelLoader, slidingIndicator, statusPill, voiceSteerControl } from './design-system.js';
import { icon } from './icons.js';
import { agentVisual, visualIcon } from './tooling.js';
import { renderMarkdown } from './markdown.js';
import { attentionKinds, attentionStatus, attentionAvailability, filterAttention, isWaitingAttention, operationFields, stableWorkOrder, workTime, workAgo, workDeadline } from './work-board-model.js';
import { workButton as button, workNotice, workEmpty, workSection, workIdentity, workState, productName, codeScope, workSelect, updateOptions, preserveWorkFocus, keyedWorkRows, refreshWorkTimes } from './work-board-dom.js';

const EVENT_LABELS = { requested: 'Request received', request_received: 'Request received', reported: 'Agent report received', decision: 'Decision saved', decision_queued: 'Decision saved', decision_returned: 'Response returned', acknowledged: 'Native agent acknowledged', started: 'Action started', completed: 'Action completed', denied: 'Request denied', expired: 'Request expired', cancelled: 'Request cancelled', answered_elsewhere: 'Resolved in terminal or agent', response_window_ended: 'Edith response window ended' };

function balanceTruncatedMarkdown(raw) {
  return String(raw || '').replace(/\r\n/g, '\n').split('\n').map(line => {
    let out = line;
    if ((out.match(/`/g) || []).length % 2 === 1) {
      const idx = out.lastIndexOf('`');
      out = out.slice(0, idx) + out.slice(idx + 1);
    }
    if ((out.match(/\*\*/g) || []).length % 2 === 1) {
      if (out.endsWith('...')) out = `${out.slice(0, -3)}**...`;
      else if (out.endsWith('…')) out = `${out.slice(0, -1)}**…`;
      else {
        const idx = out.lastIndexOf('**');
        out = out.slice(0, idx) + out.slice(idx + 2);
      }
    }
    return out;
  }).join('\n').trim();
}

function stripLegacyReasonMeta(raw) {
  const lines = String(raw || '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim());
  return lines.filter(line => {
    if (!line) return false;
    if (line.startsWith('Branch ') && (line.includes('Recent tools:') || !line.includes('.'))) return false;
    if (line.startsWith('Recent tools:')) return false;
    if (line.startsWith('Asked via AskUserQuestion on branch ')) return false;
    if (line.startsWith('Plan review requested on branch ')) return false;
    return true;
  }).join('\n').trim();
}

function markdownBlock(raw, className) {
  const balanced = balanceTruncatedMarkdown(raw);
  if (!balanced) return null;
  if (typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function') {
    return h('div', { class: className }, renderMarkdown(balanced));
  }
  return h('p', { class: className }, balanced.replace(/\*\*/g, '').replace(/`/g, ''));
}

export function executionAttentionView({ api, isCurrent = () => true, fail = () => {}, requestId = null, voiceIntent = false, onPendingCountChange = () => {}, initialState = {}, onSelectRequest = () => {}, onCloseRequest = () => {}, onOpenJob = null, pollMs = 5000, now = () => Date.now() }) {
  let disposed = false, loading = false, listVersion = 0, detailVersion = 0, data = null, listError = '', detailError = '', rows = [];
  let selectedId = requestId || initialState.selectedId || null, detailData = null, linkedJob = null, selectedDigest = null, detailBusy = false, decisionBusy = false, uncertain = false, detailStale = false, offset = 0, renderedDetail = '';
  let filtersOpen = false, pendingVoicePulse = Boolean(voiceIntent), activeSteerSheet = null, activeQuestionVoice = null, activeLiveSignature = '';
  const state = { status: ['pending', 'history', 'all'].includes(initialState.status) ? initialState.status : 'pending', query: initialState.query || '', kind: initialState.kind || '', project: initialState.project || '', agent: initialState.agent || '' };
  // Kept by reference in the workspace's in-memory view snapshot. A transport
  // still settling after navigation must continue to lock that exact request.
  // Entries contain only delivery state, choice and receipt status, never scope.
  const decisionStates = initialState.decisionStates instanceof Map ? initialState.decisionStates : new Map();
  const current = () => !disposed && isCurrent();
  const clock = () => now() + offset;
  const cache = new Map();
  const captureResults = new Map();
  const questionDrafts = new Map();
  const scrollBehavior = () => {
    if (typeof document !== 'undefined') {
      const root = document.documentElement;
      if (root?.getAttribute?.('data-motion') === 'reduced' || root?.getAttribute?.('data-input') === 'keyboard') return 'auto';
    }
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches) return 'auto';
    return 'smooth';
  };
  let decisionControls = null;
  const announce = h('p', { class: 'ds-sr-only', role: 'status', 'aria-live': 'polite' });
  const liveStripHost = h('div', { class: 'work-board-live-host', hidden: true });
  const list = h('div', { class: 'work-board-list', role: 'list', 'aria-label': 'Attention requests' });
  const listMessage = h('div', { class: 'work-board-messages' });
  const results = h('div', { class: 'ds-results' }, listMessage, list);
  const detail = h('section', { class: 'ds-panel work-board-detail', 'aria-label': 'Request details', hidden: !selectedId });
  const listSide = h('div', { class: 'work-board-list-side', 'data-filters-open': 'false' });
  const layout = h('div', { class: 'work-board-layout', 'data-detail-open': String(Boolean(selectedId)) }, listSide, detail);
  const refresh = button('Refresh', () => load(), { class: 'small', 'data-work-focus': 'refresh-inbox' });
  const filterToggle = button('Filters', () => {
    filtersOpen = !filtersOpen;
    listSide.setAttribute('data-filters-open', String(filtersOpen));
    filterToggle.setAttribute('aria-expanded', String(filtersOpen));
  }, { class: 'small work-board-filters-toggle', 'aria-expanded': 'false', 'aria-controls': 'attention-filters' });
  const count = h('p', { class: 'field-hint' });
  const coverageSummary = h('span', {});
  const coverageDisclosure = h('details', { class: 'ds-disclosure-inline' },
    h('summary', {}, 'Where to reply'),
    h('p', { class: 'field-hint' }, 'Pair a supported session to reply here. Other prompts stay in the agent’s window.'));
  const coverage = h('div', { class: 'field-hint work-board-coverage', hidden: true }, coverageSummary, coverageDisclosure);
  const search = h('input', { type: 'search', placeholder: 'Search requests…', 'aria-label': 'Search attention requests', value: state.query, oninput: event => { state.query = event.target.value; renderList(); } });
  const tabs = [['pending', 'Pending'], ['history', 'History']].map(([value, label]) => button(label, () => { state.status = value; renderList(); }, { class: 'small', 'aria-pressed': String(state.status === value), 'data-status': value }));
  const kind = workSelect('Request type', value => { state.kind = value; renderList(); });
  const project = workSelect('Project', value => { state.project = value; renderList(); });
  const agent = workSelect('Agent', value => { state.agent = value; renderList(); });
  const filters = h('div', { class: 'work-board-filters', id: 'attention-filters' }, h('label', { class: 'field work-board-search' }, h('span', {}, 'Search'), search), kind.field, project.field, agent.field);
  const statusGroup = h('div', { class: 'ds-segmented work-board-switcher', role: 'group', 'aria-label': 'Attention history' }, tabs);
  slidingIndicator(statusGroup, { key: 'attention-status' });
  listSide.append(liveStripHost, h('div', { class: 'ds-toolbar work-board-toolbar' }, statusGroup, filterToggle, refresh), filters, count, results);
  const element = h('div', { class: 'work-board execution-attention-view' }, coverage, layout, announce);
  const motion = observeLoadingMotion(element);

  function openQuickSteerSheet(runtime) {
    if (!current() || !runtime || typeof api.steerExecutionRuntime !== 'function') return;
    activeSteerSheet?.dispose?.();
    const label = productName(runtime);
    const noteInput = h('input', { type: 'text', maxlength: 1000, autocomplete: 'off', placeholder: `Tell ${label} what to do next…`, 'aria-label': `Quick steering note for ${label}` });
    const voice = voiceSteerControl({ input: noteInput, label: `Speak steering note for ${label}` });
    const rememberBox = h('input', { type: 'checkbox', 'aria-label': 'Save steering note to memory' });
    const statusBox = h('div', {});
    const sendBtn = button('Send steering note', () => submit(), { class: 'primary' });
    const chips = ['Run tests first', 'Pause and summarize progress', 'Skip unrelated edits'].map(text =>
      h('button', { type: 'button', class: 'ds-quick-chip', onclick: () => { voice.stop(); noteInput.value = text; noteInput.focus?.({ preventScroll: true }); } }, text));
    const body = h('div', { class: 'ds-stack' },
      voice.element,
      h('div', { class: 'ds-quick-chips', role: 'group', 'aria-label': 'Quick steering suggestions' }, ...chips),
      h('label', { class: 'ds-option' }, rememberBox, h('span', {}, h('strong', {}, 'Save as workspace convention'), h('small', {}, 'Request a memory save for future sessions.'))),
      h('p', { class: 'field-hint' }, 'Queued for the next check-in. Voice uses browser speech recognition.'),
      statusBox);
    let busy = false;
    async function submit() {
      if (busy || !current()) return;
      if (voice.isListening()) voice.stop();
      const noteText = String(noteInput.value || '').trim();
      if (!noteText) {
        statusBox.replaceChildren(workNotice('Type or speak a steering instruction first.', { tone: 'warning' }));
        noteInput.focus?.({ preventScroll: true });
        return;
      }
      busy = true;
      sendBtn.setAttribute('aria-disabled', 'true');
      sendBtn.textContent = 'Sending…';
      statusBox.replaceChildren();
      try {
        const rememberRule = Boolean(rememberBox.checked);
        await api.steerExecutionRuntime(runtime.id, { note: noteText, ...(rememberRule ? { rememberRule: true } : {}) });
        let captureNote = '';
        let captureFailed = false;
        if (rememberRule && typeof api.capture === 'function') {
          try {
            await api.capture({ title: `${label} steering rule`, text: `Operator steering rule: ${noteText}` });
            captureNote = ' Memory saved.';
          } catch {
            captureFailed = true;
            captureNote = ' Memory save failed.';
          }
        } else if (rememberRule) {
          captureNote = ' Memory save unconfirmed.';
        }
        if (current()) {
          announce.textContent = `Steering note queued for ${label}.${captureNote}`;
          statusBox.replaceChildren(workNotice(`Queued for ${label}’s next check-in.${captureNote}`, captureFailed ? { tone: 'warning' } : undefined));
          noteInput.value = '';
          rememberBox.checked = false;
          if (!captureFailed) setTimeout(() => { if (activeSteerSheet === sheet) sheet.close(); }, 650);
        }
      } catch (err) {
        if (current()) { fail(err); statusBox.replaceChildren(workNotice(err.message || 'Could not queue steering note.', { tone: 'danger' })); }
      } finally {
        busy = false;
        sendBtn.removeAttribute('aria-disabled');
        sendBtn.textContent = 'Send steering note';
      }
    }
    const sheet = mobileSheet({
      title: `Steer ${label}`,
      subtitle: [runtime.host, runtime.profile, 'Online'].filter(Boolean).join(' · '),
      body,
      footer: sendBtn,
      onClose: () => { voice.dispose(); if (activeSteerSheet === sheet) activeSteerSheet = null; },
    });
    activeSteerSheet = sheet;
    sheet.open();
  }

  function renderLiveStrip() {
    const runtimes = Array.isArray(data?.runtimes) ? data.runtimes.filter(r => r.canReview && r.status === 'online') : [];
    const canSteer = typeof api.steerExecutionRuntime === 'function';
    if (!runtimes.length || !canSteer) {
      liveStripHost.hidden = true;
      if (activeLiveSignature) { liveStripHost.replaceChildren(); activeLiveSignature = ''; }
      return;
    }
    const sig = JSON.stringify(runtimes.map(r => [r.id, r.product, r.host, r.profile, r.status]));
    if (sig === activeLiveSignature) return;
    activeLiveSignature = sig;
    liveStripHost.hidden = false;
    liveStripHost.replaceChildren(
      h('div', { class: 'work-board-live-head' },
        liveSignal('Live agents', { active: true, compact: true }),
        h('span', { class: 'field-hint' }, 'Tap to send a voice or text note')),
      h('div', { class: 'work-board-live-strip', role: 'list', 'aria-label': 'Live agents available for quick steering' },
        ...runtimes.map(rt => {
          const visual = agentVisual(rt.product, { harness: rt.product });
          const label = productName(rt);
          return h('button', {
            type: 'button',
            class: 'work-board-live-chip',
            role: 'listitem',
            onclick: () => openQuickSteerSheet(rt),
          },
            identityMark(visualIcon(visual, { size: 16 }), { size: 'sm', presence: 'working' }),
            h('span', { class: 'work-board-live-meta' },
              h('strong', {}, label),
              h('small', {}, rt.host || rt.profile || 'Online')),
            h('span', { class: 'work-board-live-mic', 'aria-hidden': 'true' }, icon('mic', { size: 14 })));
        })));
  }

  function syncControls() {
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.status === state.status));
    updateOptions(kind.select, 'All types', Object.entries(attentionKinds), state.kind);
    updateOptions(project.select, 'All projects', [...new Set(rows.map(item => item.project).filter(Boolean))].sort().map(name => [name, name]), state.project);
    const agents = new Map();
    for (const item of rows) {
      const id = item.runtimeId || item.agent || item.product;
      if (id && !agents.has(id)) agents.set(id, [productName(item), item.agent && item.agent !== productName(item) ? item.agent : null, item.host, item.profile].filter(Boolean).join(' · '));
    }
    updateOptions(agent.select, 'All agents', [...agents], state.agent);
    const waiting = rows.filter(isWaitingAttention).length;
    tabs[0].textContent = `Pending ${waiting}`;
    tabs[1].textContent = `History ${rows.length - waiting}`;
    const activeFilters = [state.query, state.kind, state.project, state.agent].filter(Boolean).length;
    filterToggle.textContent = activeFilters > 0 ? `Filters ${activeFilters}` : 'Filters';
    listSide.setAttribute('data-filters-open', String(filtersOpen || activeFilters > 0));
    filterToggle.setAttribute('aria-expanded', String(filtersOpen || activeFilters > 0));
    try { onPendingCountChange(waiting); } catch {}
    refresh.setAttribute('aria-disabled', String(loading));
    refresh.textContent = loading ? 'Refreshing…' : 'Refresh';
  }
  function resetFilters() { state.query = ''; state.kind = ''; state.project = ''; state.agent = ''; search.value = ''; renderList(); search.focus(); }
  function renderList() {
    if (!current()) return;
    syncControls();
    renderLiveStrip();
    const filtered = filterAttention(rows, state), hasFilters = Boolean(state.query || state.kind || state.project || state.agent);
    count.textContent = data ? `${filtered.length} ${filtered.length === 1 ? 'request' : 'requests'}${hasFilters ? filtered.length === 1 ? ' matches your filters' : ' match your filters' : ''}` : '';
    const paired = data?.coverage?.paired;
    if (data) {
      const parts = [];
      if (Number.isFinite(paired)) parts.push(`${paired} paired ${paired === 1 ? 'session' : 'sessions'}`);
      if (data.moreReported || data.moreRequests) parts.push('Partial history · Check Jobs or native sessions for more');
      const nextText = parts.length ? `${parts.join(' · ')}. ` : '';
      if (coverageSummary.textContent !== nextText) coverageSummary.textContent = nextText;
      coverageSummary.hidden = !parts.length;
      if (coverage.hidden) {
        coverage.hidden = false;
        coverage.removeAttribute('hidden');
      }
      if (!coverage.contains?.(coverageDisclosure)) coverage.replaceChildren(coverageSummary, coverageDisclosure);
    } else {
      coverage.hidden = true;
      coverage.setAttribute('hidden', '');
      coverageSummary.textContent = '';
    }
    listMessage.replaceChildren();
    if (listError) listMessage.append(workNotice(data ? `Could not refresh · Last received requests. ${listError}` : listError, { tone: 'danger', action: button('Try again', () => load(), { class: 'small' }) }));
    if (!data && !listError) listMessage.append(pixelLoader({ variant: 'drive', label: 'Loading attention requests…' }));
    if (data && !filtered.length) listMessage.append(workEmpty(hasFilters ? 'No matching requests' : state.status === 'history' ? 'No past requests received' : 'No pending requests received', hasFilters ? 'Try a different filter.' : state.status === 'history' ? 'Review earlier decisions and ended requests here.' : 'Check unpaired agents in their own windows.', hasFilters ? button('Clear filters', resetFilters, { class: 'small' }) : null));
    keyedWorkRows(list, filtered, requestCard, cache, item => String(item.id === selectedId));
    refreshWorkTimes(list, clock());
  }
  function requestCard(item) {
    const open = () => openRequest(item.id);
    const provenanceLabel = item.source === 'native' ? 'Native request' : item.source === 'reported' ? 'Agent-reported' : 'Unverified';
    return h('article', {
      class: 'ds-focus-row work-board-item ds-row-hover',
      role: 'listitem',
      'data-request-id': item.id,
      'data-selected': String(item.id === selectedId),
      onclick: event => {
        if (event?.target?.closest?.('button, a, input, select, textarea')) return;
        open();
      },
    },
      h('div', { class: 'ds-focus-content' },
        h('div', { class: 'ds-focus-meta' }, statusPill(attentionKinds[item.kind] || 'Needs attention', { tone: item.kind === 'permission' ? 'warning' : item.kind === 'question' ? 'accent' : 'neutral', live: false, dot: true }), item.project && h('span', {}, item.project)),
        h('h3', { class: 'ds-focus-title' }, item.title || 'Request details unavailable'),
        item.summary && (markdownBlock(item.summary, 'ds-focus-description work-board-markdown work-board-markdown--compact')
          || h('p', { class: 'ds-focus-description' }, item.summary)),
        h('div', { class: 'ds-focus-meta' }, workIdentity(item, { presence: '', liveLabel: '' }), h('span', {}, provenanceLabel)),
        h('div', { class: 'ds-focus-meta' }, item.status !== 'pending' && h('span', {}, attentionStatus(item)), h('time', { datetime: item.createdAt, title: workTime(item.createdAt), 'data-work-relative': item.createdAt, 'data-work-prefix': item.status === 'pending' ? 'Waiting' : 'Received' }, item.status === 'pending' ? `Waiting ${workAgo(item.createdAt, clock()).replace(/ ago$/, '')}` : `Received ${workAgo(item.createdAt, clock())}`), item.source === 'native' && item.lastConfirmedAt && h('time', { datetime: item.lastConfirmedAt, title: workTime(item.lastConfirmedAt), 'data-work-relative': item.lastConfirmedAt, 'data-work-prefix': 'Confirmed' }, `Confirmed ${workAgo(item.lastConfirmedAt, clock())}`), item.kind === 'permission' && h('span', { title: item.expiresAt ? workTime(item.expiresAt) : undefined, 'data-work-deadline': item.expiresAt || '' }, workDeadline(item.expiresAt, clock()))),
        h('div', { class: 'work-board-actions' }, button(item.kind === 'permission' ? 'Review request' : 'View details', open, { class: 'small', 'data-work-focus': `request-${item.id}` }), item.taskId && jobLink(item.taskId))));
  }
  function jobLink(id) { return h('a', { class: 'ds-button small', href: `#jobs?job=${encodeURIComponent(id)}`, onclick: onOpenJob ? event => { event.preventDefault(); onOpenJob(id); } : undefined }, 'View job'); }

  function decisionActions(item, availability) {
    const nativeOpts = Array.isArray(item.nativeOptions) ? item.nativeOptions.filter(o => o && o.interactive === true) : [];
    const hasCustomOptions = nativeOpts.length > 0;
    const isInteractiveQuestion = item.kind === 'question' && hasCustomOptions;
    const canRespond = item.status === 'pending' && (item.kind === 'permission' || isInteractiveQuestion) && !uncertain;
    const canCheck = uncertain || detailStale || ['decision_queued', 'decision_returned', 'acknowledged'].includes(item.status);
    const showNative = !availability.available && !decisionBusy && item.status === 'pending';
    const key = JSON.stringify([item.id, item.operationDigest, item.operation, item.kind, item.status, canRespond, canCheck, showNative, nativeOpts]);
    if (decisionControls?.key !== key) {
      const note = h('p', { class: 'field-hint' });
      const buttons = h('div', { class: canRespond && hasCustomOptions ? 'ds-action-bar-actions work-board-native-options' : 'ds-action-bar-actions' });
      const reviewedId = item.id, reviewedDigest = item.operationDigest;
      const scopeFocus = `${reviewedId}:${reviewedDigest}`;
      const steerInput = canRespond && h('input', { type: 'text', maxlength: 1000, autocomplete: 'off', placeholder: isInteractiveQuestion ? 'Or type/speak a custom answer…' : 'Optional note or speak…', 'aria-label': isInteractiveQuestion ? 'Custom answer or steering note' : 'Optional steering note', 'data-work-focus': `steer-request-${scopeFocus}` });
      const steerVoice = canRespond ? voiceSteerControl({ input: steerInput, label: isInteractiveQuestion ? 'Speak custom answer' : 'Speak steering note' }) : null;
      const rememberInput = canRespond && h('input', { type: 'checkbox', 'aria-label': 'Save steering note to memory', 'data-work-focus': `remember-request-${scopeFocus}` });
      const steerBox = canRespond && h('div', { class: 'work-board-steer' },
        h('label', { class: 'ds-field' }, h('span', {}, isInteractiveQuestion ? 'Custom answer (optional)' : 'Optional steering note'), steerVoice.element),
        h('label', { class: 'ds-option' }, rememberInput, h('span', {}, h('strong', {}, 'Save steering note to memory'), h('small', {}, 'Request a memory save after this decision.'))));
      const element = h('div', { class: 'ds-action-bar work-board-decision' }, steerBox, note, buttons);
      const optionButtons = [];
      let deny = null, approve = null;
      if (canRespond && hasCustomOptions) {
        for (const opt of nativeOpts) {
          const variant = opt.tone === 'primary' ? 'primary' : opt.tone === 'danger' ? 'danger' : '';
          const labelContent = opt.description
            ? h('span', { class: 'work-board-native-option-copy' }, h('strong', {}, opt.label), h('small', {}, opt.description))
            : opt.label;
          const btn = h('button', {
            type: 'button',
            class: ['ds-button', 'small', 'work-board-native-option', variant].filter(Boolean).join(' '),
            'data-work-focus': `option-${opt.id}-${scopeFocus}`,
            onclick: () => decide(opt.decision, reviewedId, reviewedDigest, opt.id),
          }, labelContent);
          optionButtons.push({ btn, opt });
          buttons.append(btn);
        }
        if (isInteractiveQuestion) {
          const customBtn = button('Send custom answer', () => decide('approve', reviewedId, reviewedDigest, 'custom'), { class: 'small work-board-native-option', 'data-work-focus': `custom-answer-${scopeFocus}` });
          optionButtons.push({ btn: customBtn, opt: { id: 'custom', label: 'Send custom answer' } });
          buttons.append(customBtn);
        }
        attachGlideHighlight(buttons, '.work-board-native-option');
      } else if (canRespond) {
        deny = button('Deny', () => decide('deny', reviewedId, reviewedDigest), { class: 'small', 'data-work-focus': `deny-request-${scopeFocus}` });
        approve = button('Approve once', () => decide('approve', reviewedId, reviewedDigest), { class: 'primary small', 'data-work-focus': `approve-request-${scopeFocus}` });
        buttons.append(deny, approve);
      }
      const check = canCheck && button('Check status', () => loadDetail({ reconcile: true }), { class: 'small', 'data-work-focus': 'check-request' });
      if (canCheck) buttons.append(check);
      if (showNative) buttons.append(button('Show native session', () => { detail.querySelector('[data-native-session]')?.focus({ preventScroll: true }); }, { class: 'small text', 'data-work-focus': 'show-session' }));
      decisionControls?.steerVoice?.dispose?.();
      decisionControls = { key, element, note, deny, approve, optionButtons, check, steerInput, steerVoice, rememberInput };
    }
    const { element, note, deny, approve, optionButtons, check, steerInput, steerVoice, rememberInput } = decisionControls;
    const updateText = (node, text) => { if (node && node.textContent !== text) node.textContent = text; };
    if (decisionBusy) {
      if (note && note.dataset?.busy !== 'true') {
        if (note.dataset) note.dataset.busy = 'true';
        note.replaceChildren(pixelLoader({ variant: 'dots', size: 'sm', label: 'Sending decision for this operation…' }));
      }
    } else {
      if (note?.dataset) delete note.dataset.busy;
      updateText(note, availability.reason);
    }
    if (canRespond) {
      const disabled = String(decisionBusy || !availability.available);
      for (const control of [deny, approve, steerInput, rememberInput, ...(optionButtons || []).map(x => x.btn)].filter(Boolean)) control.setAttribute('aria-disabled', disabled);
      steerVoice?.setDisabled(decisionBusy || !availability.available);
      if (approve) updateText(approve, decisionBusy ? 'Sending decision…' : 'Approve once');
    }
    if (canCheck) { check.setAttribute('aria-disabled', String(detailBusy)); updateText(check, detailBusy ? 'Checking status…' : 'Check status'); }
    return element;
  }

  function renderDetail() {
    if (!current() || !selectedId) { detail.hidden = true; layout.dataset.detailOpen = 'false'; return; }
    detail.hidden = false; layout.dataset.detailOpen = 'true';
    const close = button('Back to requests', () => closeDetail(), { class: 'small text', 'data-work-focus': 'close-request' });
    if (!detailData) { preserveWorkFocus(detail, () => detail.replaceChildren(h('div', { class: 'ds-heading-label' }, close), detailError ? workNotice(detailError, { tone: 'danger', action: button('Try again', () => loadDetail(), { class: 'small' }) }) : pixelLoader({ variant: 'orbit', label: 'Loading request details…' }))); return; }
    const pendingDecision = decisionStates.get(selectedId);
    decisionBusy = pendingDecision?.state === 'sending'; uncertain = pendingDecision?.state === 'uncertain';
    const item = pendingDecision?.state === 'confirmed' && detailData.request.status === 'pending' ? { ...detailData.request, status: pendingDecision.status || 'decision_queued', decision: pendingDecision.choice, canDecide: false } : detailData.request;
    const availability = attentionAvailability(item, { now: clock(), stale: detailStale || uncertain });
    const signature = JSON.stringify({ item: detailData, pendingDecision, capture: captureResults.get(selectedId) || null, linkedJob, availability, detailError, detailBusy, decisionBusy, uncertain });
    if (signature === renderedDetail) return;
    renderedDetail = signature;
    const stateLine = decisionBusy ? 'Sending decision…' : uncertain ? 'Decision delivery not confirmed' : attentionStatus(item);
    const status = workState(stateLine, { glyph: decisionBusy ? 'loader-circle' : item.status === 'pending' ? (item.kind === 'question' ? 'message-square' : 'key-round') : ['completed', 'acknowledged'].includes(item.status) ? 'circle-check' : 'clock' });
    const actions = decisionActions(item, availability);
    const operation = item.operation || {};
    const opArgs = operation.arguments && typeof operation.arguments === 'object' && !Array.isArray(operation.arguments) ? operation.arguments : null;
    const isQuestionItem = item.kind === 'question';
    let argumentText = '';
    if (!isQuestionItem && operation.arguments !== undefined && operation.arguments !== null) { try { argumentText = typeof operation.arguments === 'string' ? operation.arguments : JSON.stringify(operation.arguments, null, 2); } catch { argumentText = 'Arguments unavailable'; } }
    const questionText = isQuestionItem
      ? (typeof opArgs?.question === 'string' && opArgs.question.trim() ? opArgs.question.trim() : (item.summary || item.title || ''))
      : '';
    const questionOptions = isQuestionItem && Array.isArray(opArgs?.options)
      ? opArgs.options.filter(opt => typeof opt === 'string' && opt.trim()).slice(0, 6)
      : [];
    const questionMeta = [];
    if (isQuestionItem) {
      if (typeof opArgs?.branch === 'string' && opArgs.branch.trim()) questionMeta.push({ label: 'Git branch', value: opArgs.branch.trim() });
      if (Array.isArray(opArgs?.recentTools) && opArgs.recentTools.length) questionMeta.push({ label: 'Recent agent activity', value: opArgs.recentTools.filter(Boolean).join(', ') });
      if (operation.cwd) questionMeta.push({ label: 'Working directory', value: operation.cwd });
      if (operation.tool) questionMeta.push({ label: 'Source hook', value: operation.tool });
    }
    const hasInteractiveOpts = Array.isArray(item.nativeOptions) && item.nativeOptions.some(o => o && o.interactive === true);
    const canSteerQuestion = isQuestionItem
      && !hasInteractiveOpts
      && item.status === 'pending'
      && detailData.runtime?.canReview === true
      && detailData.runtime?.status === 'online'
      && typeof api.steerExecutionRuntime === 'function';
    let questionSteerSection = null;
    let questionSteerInput = null;
    activeQuestionVoice?.dispose?.();
    activeQuestionVoice = null;
    if (canSteerQuestion) {
      const draftKey = `${item.id}:${item.operationDigest || ''}`;
      const savedDraft = questionDrafts.get(draftKey) || { note: '', remember: false };
      const qSteerStatus = h('div', {});
      questionSteerInput = h('input', {
        type: 'text',
        maxlength: 1000,
        autocomplete: 'off',
        placeholder: 'Reply or speak a note…',
        'aria-label': 'Steering note for this agent session',
        value: savedDraft.note,
        oninput: event => {
          const prev = questionDrafts.get(draftKey) || { note: '', remember: false };
          questionDrafts.set(draftKey, { ...prev, note: event.target.value });
        },
      });
      questionSteerInput.value = savedDraft.note;
      const qVoice = voiceSteerControl({ input: questionSteerInput, label: 'Speak reply or steering note' });
      activeQuestionVoice = qVoice;
      const qRemember = h('input', {
        type: 'checkbox',
        'aria-label': 'Save steering note to memory',
        onchange: event => {
          const prev = questionDrafts.get(draftKey) || { note: '', remember: false };
          questionDrafts.set(draftKey, { ...prev, remember: Boolean(event.target.checked) });
        },
      });
      qRemember.checked = Boolean(savedDraft.remember);
      const qSubmit = h('button', { type: 'submit', class: 'primary small' }, 'Queue steering note');
      const qForm = h('form', {
        class: 'ds-action-bar work-board-decision',
        onsubmit: async event => {
          event.preventDefault();
          if (qVoice.isListening()) qVoice.stop();
          const noteText = String(questionSteerInput.value || '').trim();
          if (!noteText || qSubmit.getAttribute('aria-disabled') === 'true') return;
          const rememberRule = Boolean(qRemember.checked);
          qSubmit.setAttribute('aria-disabled', 'true'); qSubmit.textContent = 'Queueing…'; qSteerStatus.replaceChildren();
          try {
            await api.steerExecutionRuntime(detailData.runtime.id, {
              note: noteText,
              ...(item.sessionId ? { sessionId: item.sessionId } : {}),
              ...(item.project ? { project: item.project } : {}),
              ...(rememberRule ? { rememberRule: true } : {}),
            });
            let captureNote = '';
            if (rememberRule && typeof api.capture === 'function') {
              try {
                await api.capture({ title: item.project ? `${item.project} steering rule` : 'Agent steering rule', text: `Operator steering rule: ${noteText}` });
                captureNote = ' Memory saved.';
              } catch {
                captureNote = ' Memory save failed.';
              }
            } else if (rememberRule) {
              captureNote = ' Memory save unconfirmed.';
            }
            if (current()) {
              questionSteerInput.value = ''; qRemember.checked = false;
              questionDrafts.delete(draftKey);
              qSteerStatus.replaceChildren(workNotice(`Queued for the next hook or tool turn. Answer terminal prompts in the terminal.${captureNote}`));
            }
          } catch (err) {
            if (current()) { fail(err); qSteerStatus.replaceChildren(workNotice(err.message || 'Could not queue the steering note.', { tone: 'danger' })); }
          } finally {
            if (current()) { qSubmit.removeAttribute('aria-disabled'); qSubmit.textContent = 'Queue steering note'; }
          }
        },
      },
      h('div', { class: 'work-board-steer' },
        h('label', { class: 'ds-field' }, h('span', {}, 'Queue steering note for this session'), qVoice.element),
        h('label', { class: 'ds-option' }, qRemember, h('span', {}, h('strong', {}, 'Save as workspace convention'), h('small', {}, 'Request a memory save for future sessions.')))),
      h('p', { class: 'field-hint' }, 'Queue guidance for the next check-in. Voice uses browser speech recognition.'),
      h('div', { class: 'ds-action-bar-actions' }, qSubmit),
      qSteerStatus);
      questionSteerSection = qForm;
    }
    const optionChips = questionOptions.length
      ? h('div', { class: 'work-board-question-options' }, questionOptions.map(opt =>
          questionSteerInput
            ? button(opt, () => { questionSteerInput.value = opt; questionSteerInput.focus(); }, { class: 'small' })
            : h('span', { class: 'ds-pill' }, opt)))
      : null;
    const timeline = h('ol', { class: 'work-board-timeline', role: 'list', 'aria-label': 'Request history' }, (detailData.events || []).map(event => h('li', {}, h('strong', {}, EVENT_LABELS[event.type] || 'Request update'), event.detail && h('p', {}, event.detail), h('p', { class: 'field-hint' }, h('time', { datetime: event.at }, workTime(event.at)), event.actor ? ` · ${event.actor}` : ''))));
    const opFields = operationFields(operation);
    const hasOperation = Boolean(operation.tool || operation.command || argumentText || opFields.length);
    const primaryScopeSection = isQuestionItem
      ? workSection(
          'What the agent asked',
          questionText ? markdownBlock(questionText, 'work-board-question-body work-board-markdown') : h('p', { class: 'field-hint' }, 'Question unavailable. Reply in the native session.'),
          optionChips,
          questionMeta.length ? evidenceList(questionMeta, { label: 'Question context' }) : null,
        )
      : hasOperation || item.kind === 'permission'
        ? workSection('Exact operation', evidenceList(opFields, { label: 'Operation scope' }), operation.command && codeScope('Command', operation.command), argumentText && codeScope('Arguments', argumentText), !operation.tool && !operation.command && !argumentText ? h('p', { class: 'field-hint' }, 'No operation details were supplied. Use the native session.') : null)
        : null;
    const cleanedQuestionReason = isQuestionItem && item.reason ? stripLegacyReasonMeta(item.reason) : '';
    const captureState = captureResults.get(item.id);
    const steeringMetaNote = item.rememberRule
      ? (captureState === 'confirmed'
        ? 'Saved with decision · Recorded in workspace memory.'
        : captureState === 'failed'
          ? 'Saved with decision · Memory save failed.'
          : 'Saved with decision · Memory save unconfirmed.')
      : 'Saved with decision for the paired adapter.';
    const contextProvenance = item.source === 'native'
      ? 'Native adapter context'
      : item.source === 'reported'
        ? 'Agent-reported context · Read-only'
        : 'Unverified context · Read-only';
    const sessionSourceNote = item.source === 'native' ? 'Native request' : item.source === 'reported' ? 'Agent-reported' : 'Unverified';
    const content = [
      h('div', { class: 'ds-heading-group work-board-detail-head' }, h('div', { class: 'ds-heading-label' }, close, status), h('h2', { tabindex: '-1', 'data-work-heading': '', 'data-work-focus': `request-heading-${item.id}:${item.operationDigest}` }, item.title || 'Request'), !isQuestionItem && item.summary && (markdownBlock(item.summary, 'work-board-markdown work-board-markdown--compact') || h('p', {}, item.summary)), workIdentity(item, { presence: '', liveLabel: '' })),
      detailError ? workNotice(detailError, { tone: 'danger' }) : null,
      item.scopeRedacted ? workNotice('Review this request in the native agent.', { tone: 'warning' }) : null,
      primaryScopeSection,
      questionSteerSection || actions,
      item.steeringNote ? workSection('Steering instruction', h('p', {}, item.steeringNote), h('p', { class: 'field-hint' }, steeringMetaNote)) : (captureState === 'failed' ? workNotice('Decision saved, but memory save failed.', { tone: 'warning' }) : null),
      (isQuestionItem ? cleanedQuestionReason : item.reason) ? workSection(
        isQuestionItem ? 'Recent context' : 'Why it stopped',
        markdownBlock(isQuestionItem ? cleanedQuestionReason : item.reason, 'work-board-markdown work-board-reason-body')
          || h('p', {}, isQuestionItem ? cleanedQuestionReason : item.reason),
        h('p', { class: 'field-hint' }, contextProvenance),
      ) : null,
      item.taskId ? workSection('Linked job', linkedJob?.job ? h('div', { class: 'ds-heading-group' }, h('h4', {}, linkedJob.job.title), h('p', {}, linkedJob.job.objective || 'No objective supplied.'), linkedJob.job.currentStep && h('p', {}, `Current step: ${linkedJob.job.currentStep}`), linkedJob.job.next && h('p', {}, `Next: ${linkedJob.job.next}`)) : h('p', { class: 'field-hint' }, 'View saved context and contributors.'), jobLink(item.taskId)) : null,
      workSection('Native session', item.handoff?.instructions ? h('p', {}, item.handoff.instructions) : null, h('div', { tabindex: '-1', 'data-native-session': '' }, evidenceList([
        { label: 'Agent', value: productName(item), note: sessionSourceNote },
        { label: 'Machine', value: item.host || 'Not supplied' }, { label: 'Runtime profile', value: item.profile || 'Not supplied' },
        { label: 'Session', value: item.sessionId || 'Not supplied' }, { label: 'Connection', value: detailData.runtime?.status || 'Not confirmed', note: detailData.runtime?.lastSeenAt ? `Last contact ${workTime(detailData.runtime.lastSeenAt)}` : undefined },
        { label: 'Native deadline', value: item.expiresAt ? workTime(item.expiresAt) : 'Deadline not supplied' },
        ...(item.responseWindowEndsAt ? [{ label: 'Edith response window', value: workTime(item.responseWindowEndsAt) }] : []),
      ], { label: 'Where the agent is waiting' })), h('p', { class: 'field-hint' }, 'Use the named machine for native controls.')),
      h('details', { class: 'ds-disclosure-inline', 'data-work-disclosure': 'request-history' }, h('summary', {}, `History (${timeline.childElementCount})`), timeline.childElementCount ? timeline : h('p', { class: 'field-hint' }, 'No history received.')),
      h('details', { class: 'ds-disclosure-inline', 'data-work-disclosure': 'request-identity' }, h('summary', {}, 'Request identity'), evidenceList([{ label: 'Request', value: item.id }, { label: 'Native request', value: item.nativeRequestId || 'Not supplied' }, { label: 'Runtime', value: item.runtimeId || 'Not supplied' }, { label: 'Operation digest', value: item.operationDigest || 'Not supplied' }], { label: 'Exact request binding' })),
      h('p', { class: 'field-hint' }, 'Delivery alone confirms neither execution nor job completion.')].filter(Boolean);
    preserveWorkFocus(detail, () => {
      if (![...detail.children].includes(actions)) { detail.replaceChildren(...content); return; }
      // Contact/timeline polls must not detach a button between pointerdown and
      // pointerup. Keep the action bar connected while replacing its neighbors.
      for (const child of [...detail.children]) if (child !== actions) child.remove();
      const index = content.indexOf(actions);
      for (const child of content.slice(0, index)) detail.insertBefore(child, actions);
      detail.append(...content.slice(index + 1));
    });
    if (pendingVoicePulse) {
      pendingVoicePulse = false;
      const voiceCtrl = activeQuestionVoice || decisionControls?.steerVoice || null;
      if (voiceCtrl) {
        voiceCtrl.pulseAttention?.();
        voiceCtrl.button?.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
      }
    }
  }

  async function load({ quiet = false } = {}) {
    if (!current() || loading) return;
    const version = ++listVersion; loading = true; syncControls();
    if (!data) renderList();
    try {
      const result = await api.attention({ status: 'all' });
      if (!current() || version !== listVersion) return;
      if (!Array.isArray(result?.requests)) throw new Error('The request list was unavailable.');
      data = result; rows = stableWorkOrder(rows, result.requests); listError = '';
      if (result.serverNow && Number.isFinite(Date.parse(result.serverNow))) offset = Date.parse(result.serverNow) - now();
      if (!quiet) announce.textContent = `${rows.filter(isWaitingAttention).length} pending requests received.`;
      if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
        const settledTags = new Set(rows.filter(item => item.status !== 'pending').map(item => `engram-req-${item.id}`));
        if (settledTags.size) {
          navigator.serviceWorker.ready
            .then(reg => typeof reg?.getNotifications === 'function' ? reg.getNotifications() : [])
            .then(notes => notes.forEach(note => { if (settledTags.has(note?.tag)) note.close?.(); }))
            .catch(() => null);
        }
      }
    } catch (error) { if (current() && version === listVersion) { fail(error); listError = error.message || 'Requests could not be loaded.'; } }
    finally { if (current() && version === listVersion) { loading = false; renderList(); } }
  }
  async function loadDetail({ reconcile = false, quiet = false, force = false } = {}) {
    decisionBusy = decisionStates.get(selectedId)?.state === 'sending';
    if (!current() || !selectedId || detailBusy || decisionBusy && !force) return;
    const id = selectedId, version = ++detailVersion; detailBusy = true;
    if (!detailData || !quiet) renderDetail();
    try {
      const result = await api.attentionRequest(id);
      if (!current() || id !== selectedId || version !== detailVersion) return;
      if (!result?.request || result.request.id !== id) throw new Error('This request is unavailable.');
      const previousStatus = detailData?.request?.status;
      detailData = result; detailError = ''; detailStale = false; selectedDigest = result.request.operationDigest;
      const pendingDecision = decisionStates.get(id);
      if (result.request.status !== 'pending' || reconcile && pendingDecision?.state === 'uncertain') decisionStates.delete(id);
      decisionBusy = decisionStates.get(id)?.state === 'sending'; uncertain = decisionStates.get(id)?.state === 'uncertain';
      if (previousStatus && previousStatus !== result.request.status) announce.textContent = attentionStatus(result.request);
      const index = rows.findIndex(item => item.id === id); if (index >= 0) rows[index] = result.request;
      if (result.request.taskId && linkedJob?.job?.id !== result.request.taskId && typeof api.job === 'function') {
        const job = await api.job(result.request.taskId).catch(() => null);
        if (!current() || id !== selectedId || version !== detailVersion) return;
        linkedJob = job;
      }
    } catch (error) { if (current() && id === selectedId && version === detailVersion) { fail(error); detailError = error.message || 'Request status could not be checked.'; detailStale = true; } }
    finally { if (current() && id === selectedId && version === detailVersion) { detailBusy = false; renderDetail(); renderList(); } }
  }
  async function decide(choice, reviewedId, reviewedDigest, optionId = null) {
    if (!current() || decisionStates.has(selectedId) || decisionBusy || uncertain || !detailData?.request) return;
    if (reviewedId !== selectedId || reviewedDigest !== detailData.request.operationDigest || !attentionAvailability(detailData.request, { now: clock(), stale: detailStale }).available) { renderDetail(); return; }
    // A pending status read predates this decision. It must never restore the
    // earlier pending state after the mutation is accepted.
    const id = selectedId, digest = selectedDigest, version = ++detailVersion;
    if (decisionControls?.steerVoice?.isListening?.()) decisionControls.steerVoice.stop();
    const rawSteer = String(decisionControls?.steerInput?.value || '').trim();
    if (optionId === 'custom' && !rawSteer) { decisionControls?.steerInput?.focus?.(); return; }
    const rememberRule = Boolean(rawSteer && decisionControls?.rememberInput?.checked);
    const decisionBody = {
      choice,
      operationDigest: digest,
      ...(optionId ? { optionId } : {}),
      ...(rawSteer ? { steeringNote: rawSteer, ...(rememberRule ? { rememberRule: true } : {}) } : {}),
    };
    const projectHint = detailData.request.project || '';
    const pendingDecision = { state: 'sending', choice };
    decisionStates.set(id, pendingDecision);
    detailBusy = false; decisionBusy = true; detailError = ''; renderDetail();
    try {
      const result = await api.decideAttention(id, decisionBody);
      if (!result?.request || result.request.id !== id || result.request.operationDigest !== digest || result.request.status === 'pending' || attentionStatus(result.request) === 'Status unconfirmed') throw new Error('The decision result was not confirmed.');
      if (decisionStates.get(id) === pendingDecision) { pendingDecision.state = 'confirmed'; pendingDecision.status = result.request.status; }
      const index = rows.findIndex(item => item.id === id);
      if (current() && index >= 0) rows[index] = result.request;
      if (current() && id === selectedId && version === detailVersion) {
        detailData = result;
        decisionBusy = false;
        announce.textContent = attentionStatus(result.request);
        renderDetail();
        renderList();
      }
      if (rememberRule) {
        if (typeof api.capture === 'function') {
          try {
            await api.capture({ title: projectHint ? `${projectHint} steering rule` : 'Agent steering rule', text: `Operator steering rule: ${rawSteer}` });
            captureResults.set(id, 'confirmed');
          } catch {
            captureResults.set(id, 'failed');
            if (current() && id === selectedId && version === detailVersion) {
              announce.textContent = `${attentionStatus(result.request)} Memory save failed.`;
            }
          }
        } else {
          captureResults.set(id, 'unconfirmed');
        }
      }
      if (!current() || id !== selectedId || version !== detailVersion) return;
    } catch (error) {
      if (decisionStates.get(id) === pendingDecision) pendingDecision.state = 'uncertain';
      if (!current() || id !== selectedId || version !== detailVersion) return;
      fail(error); uncertain = true; detailError = 'Decision delivery not confirmed. Check status before trying another decision.';
    } finally { if (current() && id === selectedId && version === detailVersion) { decisionBusy = false; renderDetail(); renderList(); } }
  }
  function openRequest(id, { notify = true, voice = false } = {}) {
    if (!current() || !id) return;
    if (voice) pendingVoicePulse = true;
    if (selectedId === id && detailData) {
      if (voice) {
        const voiceCtrl = activeQuestionVoice || decisionControls?.steerVoice || null;
        voiceCtrl?.pulseAttention?.();
        voiceCtrl?.button?.scrollIntoView?.({ block: 'center', behavior: scrollBehavior() });
        pendingVoicePulse = false;
      }
      return;
    }
    selectedId = id; detailVersion++; detailBusy = false; decisionBusy = decisionStates.get(id)?.state === 'sending'; detailData = null; linkedJob = null; detailError = ''; uncertain = decisionStates.get(id)?.state === 'uncertain'; detailStale = true; selectedDigest = null; renderedDetail = '';
    renderDetail(); if (notify) onSelectRequest(id);
    if (typeof window !== 'undefined' && window.innerWidth <= 1000) detail.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() });
    loadDetail({ force: true }).then(() => { if (current() && selectedId === id) detail.querySelector('[data-work-heading]')?.focus({ preventScroll: true }); });
  }
  function closeDetail({ notify = true } = {}) {
    const previous = selectedId; selectedId = null; detailVersion++; detailBusy = false; detailData = null; linkedJob = null;
    renderDetail(); if (notify) onCloseRequest();
    [...list.querySelectorAll('[data-work-focus]')].find(node => node.getAttribute('data-work-focus') === `request-${previous}`)?.focus({ preventScroll: true });
  }
  detail.addEventListener('keydown', event => { if (event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); closeDetail(); } });
  const tick = () => { if (!current() || document.hidden) return; load({ quiet: true }); if (selectedId) loadDetail({ quiet: true }); };
  const timer = pollMs > 0 ? setInterval(tick, Math.max(1000, pollMs)) : null;
  renderList(); load(); if (selectedId) { decisionBusy = decisionStates.get(selectedId)?.state === 'sending'; loadDetail({ force: true }); }
  return { element, openRequest, closeDetail, refresh: () => { load(); if (selectedId) loadDetail({ reconcile: true }); }, refreshQuietly: () => { load({ quiet: true }); if (selectedId) loadDetail({ quiet: true }); }, snapshot: () => ({ ...state, selectedId, decisionStates }), dispose() { disposed = true; listVersion++; detailVersion++; if (timer) clearInterval(timer); decisionControls?.steerVoice?.dispose?.(); activeQuestionVoice?.dispose?.(); activeSteerSheet?.dispose?.(); motion(); } };
}

import {
  resourceChip, loadingState, progressBar, setProgress, observeLoadingMotion, observeSelects, statusBadge, statusText, profileAvatar, highlightArt, profileLayoutPreview, evidenceList, taskRecord, logoList, contributionBands, conflictChoiceCard, policyTogglePreview, voiceSteerControl, mobileSheet, diffView, terminalGrid, autonomySwitch, taintBanner, qrPairCard,
  uiButton, tokenChip, monogram, entityChip, progressRing, segmentedControl, shimmerText, statusPill, streamText, toggleSwitch, textRow, toolLogo, valuePill, busyButtonContent,
  glideMenu, pixelLoader, activityLoader, liveFeedStrip, superAgentBar, queuedSteerCard, thinkingTrace, streamingAnswer, rollingDigits, approvalCard, approvalLapsedCard, agentAskStack, toolChipRun, taskRows, taskPlanCard, chatPanel, promptBar, recommendationCard, contextCards, diffTable, recordsTable, filterTable, sidebarNav, searchList, workflowFlowchart, insightCards, codeBlock, fineTuneCard, agentScreenCard, agentMarbleAvatar, credentialSetupCard, automationSentence, renderRichText,
} from './design-system.js';
import { publicAgentCatalog } from './public-agent-catalog.js';
import { icon } from './icons.js';
import { agentVisual, toolVisual, visualIcon } from './tooling.js';
import { createJevSettingsPanel } from './jev-settings.js';
import { friendAccessCard } from './access-view.js';
import { mountWorkBoardGallery } from './work-board-gallery.js';
import { codingActivity, tokenSummary, profileSkeleton } from './profile.js';

const profileLoadingPreview = document.getElementById('profile-loading-preview');
const profileLoadingState = document.getElementById('profile-loading-state');
const profileLoadingReduced = document.getElementById('profile-loading-reduced');
function renderProfileLoadingPreview() {
  if (!profileLoadingPreview) return;
  profileLoadingPreview.setAttribute('data-motion', profileLoadingReduced.checked ? 'reduced' : 'full');
  const state = profileLoadingState.value;
  if (state === 'loading') profileLoadingPreview.replaceChildren(profileSkeleton());
  else {
    const panel = document.createElement('div'); panel.className = 'ds-loading-outcome ds-heading-group ds-reveal-content';
    const title = document.createElement('h3');
    title.textContent = state === 'ready' ? 'Activity is ready.' : state === 'empty' ? 'No activity yet.' : 'Couldn’t connect to activity.';
    const description = document.createElement('p'); description.className = 'ds-hint';
    description.textContent = state === 'ready' ? 'A real snapshot replaces the scaffold as soon as it arrives. This is a local success example.' : state === 'empty' ? 'An empty snapshot settles loading too. No example activity is added to a real profile.' : 'The request has ended. The loading animation stops and a retry is available.';
    panel.append(title, description);
    if (state === 'error') {
      const retry = document.createElement('button'); retry.type = 'button'; retry.className = 'ds-button'; retry.textContent = 'Try again';
      retry.addEventListener('click', () => { profileLoadingState.value = 'loading'; renderProfileLoadingPreview(); }); panel.append(retry);
    }
    profileLoadingPreview.replaceChildren(panel);
  }
  document.getElementById('profile-loading-feedback').textContent = `${state === 'loading' ? 'Loading' : state === 'ready' ? 'Loaded' : state === 'empty' ? 'Empty' : 'Unavailable'} preview${profileLoadingReduced.checked ? ' · reduced motion' : ''}. No public data is requested.`;
}
profileLoadingState?.addEventListener('change', renderProfileLoadingPreview);
profileLoadingReduced?.addEventListener('change', renderProfileLoadingPreview);
renderProfileLoadingPreview();

mountWorkBoardGallery();
const codingExample = { available: true, total: 1284, edits: 240, commands: 420, reads: 500, searches: 124, firstDay: '2026-09-12', lastDay: '2026-12-04', agents: [{ product: 'claude-code', count: 900 }, { product: 'codex', count: 384 }], updatedAt: '2026-12-04T05:00:00Z' };
document.getElementById('coding-example-ready')?.append(codingActivity(codingExample, 'h3'));
document.getElementById('coding-example-empty')?.append(codingActivity(null, 'h3'));
document.getElementById('coding-example-partial')?.append(codingActivity({ ...codingExample, partial: true }, 'h3'));

const tokenExample = {
  enabled: true, total: 5000, input: 2000, output: 1000, cacheRead: 1500, cacheWrite: 500,
  today: 5000, lastTwoHours: null, todayComplete: false,
  daily: [{ date: '2026-12-06', count: 5000 }], updatedAt: '2026-12-06T09:00:00Z',
  agents: [{ product: 'claude-code', tokens: 3000 }, { product: 'codex', tokens: 1800 }, { product: 'antigravity', tokens: 200 }],
  history: { available: true, daily: [{ date: '2026-12-04', count: 2000 }, { date: '2026-12-05', count: 1500 }, { date: '2026-12-06', count: 500 }], today: 500, datedTokens: 4000, undatedTokens: 1000, firstDay: '2026-12-04', lastDay: '2026-12-06', updatedAt: '2026-12-06T09:00:00Z', source: 'local-session-logs' },
};
const tokenConnections = ['claude-code', 'codex', 'cursor', 'openclaw', 'hermes', 'gemini-cli', 'windsurf'].map(product => ({ product }));
document.getElementById('token-history-ready')?.append(tokenSummary({ tokens: tokenExample, connectedProducts: tokenConnections }));
document.getElementById('token-history-legacy')?.append(tokenSummary({ tokens: { ...tokenExample, history: { available: false } }, connectedProducts: tokenConnections }));
document.getElementById('token-history-off')?.append(tokenSummary({ tokens: { ...tokenExample, enabled: false }, connectedProducts: tokenConnections }));

// Fixed, inert source counts. The gallery never reads logs or contacts an agent.
const activityExamples = [
  { date: '2026-12-01', coding: 12, engram: 4, tokens: 18000 },
  { date: '2026-12-02', coding: 0, engram: 8, tokens: 24000 },
  { date: '2026-12-03', coding: 20, engram: 2, tokens: 0 },
  { date: '2026-12-04', coding: 8, engram: 0, tokens: 9000 },
  { date: '2026-12-05', coding: 0, engram: 0, tokens: 0 },
];
const activityNames = { coding: 'coding calls', engram: 'Edith actions', tokens: 'tokens' };
const activityMaximums = Object.fromEntries(Object.keys(activityNames).map(key => [key, Math.max(1, ...activityExamples.map(day => day[key]))]));
function activityDayExample(day, series = ['coding', 'engram', 'tokens'], disabled = false) {
  const button = document.createElement('button');
  button.type = 'button'; button.className = 'ds-activity-cell'; button.disabled = disabled;
  const label = `${day.date} UTC: ${series.map(key => day[key] == null ? `${key} unavailable` : `${day[key].toLocaleString()} ${activityNames[key]}`).join(', ')}. Sample counts.`;
  button.title = label; button.setAttribute('aria-label', label);
  button.append(contributionBands(series.map(key => ({ series: key, level: day[key] == null ? null : day[key] > 0 ? Math.min(4, Math.ceil(Math.sqrt(day[key] / activityMaximums[key]) * 4)) : 0 }))));
  return button;
}
const activityReady = document.getElementById('activity-days-ready');
const activityButtons = activityExamples.map(day => activityDayExample(day));
activityButtons.forEach((button, index) => {
  button.tabIndex = index === activityButtons.length - 1 ? 0 : -1;
  const select = () => {
    activityButtons.forEach(other => { other.tabIndex = other === button ? 0 : -1; other.setAttribute('aria-pressed', String(other === button)); });
    document.getElementById('activity-days-feedback').textContent = button.getAttribute('aria-label');
  };
  button.addEventListener('focus', select); button.addEventListener('click', select);
  button.addEventListener('keydown', event => {
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? Math.min(activityButtons.length - 1, index + 1) : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? Math.max(0, index - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? activityButtons.length - 1 : null;
    if (next !== null) { event.preventDefault(); activityButtons[next].focus(); }
  });
  activityReady?.append(button);
});
document.getElementById('activity-days-unavailable')?.append(
  activityDayExample({ date: '2026-12-01', coding: null, engram: 4, tokens: null }),
  activityDayExample({ date: '2026-12-02', coding: 0, engram: 0, tokens: 0 }),
  activityDayExample(activityExamples[2], ['coding', 'engram', 'tokens'], true));
document.getElementById('activity-days-private')?.append(...activityExamples.map(day => activityDayExample(day, ['coding', 'engram'])));
for (const group of [
  { series: 'coding', label: 'Coding', source: 'Local session logs', total: '1,284', rows: [{ label: 'Edits', value: '240' }, { label: 'Commands', value: '420' }, { label: 'Reads', value: '500' }, { label: 'Searches', value: '124' }] },
  { series: 'engram', label: 'Edith', source: 'Edith calls and agent reports', total: '246', rows: [{ label: 'Memory', value: '182' }, { label: 'Tasks', value: '64' }] },
]) {
  const section = document.createElement('section'); section.className = 'ds-activity-group';
  const head = document.createElement('div'); head.className = 'ds-activity-group-head';
  const copy = document.createElement('div');
  const title = document.createElement('h4'); title.className = 'ds-activity-key'; title.setAttribute('data-series', group.series); title.textContent = group.label;
  const source = document.createElement('span'); source.className = 'ds-activity-group-source'; source.textContent = group.source;
  const total = document.createElement('strong'); total.className = 'ds-activity-group-count'; total.textContent = group.total; total.setAttribute('aria-label', `${group.total} sample ${group.label} calls`);
  copy.append(title, source); head.append(copy, total); section.append(head, evidenceList(group.rows, { label: `${group.label} sample counts` }));
  document.getElementById('activity-tool-groups')?.append(section);
}

// Local review utilities are deliberately absent from the published gallery.
if (document.querySelector('meta[name="engram-demo"]')) {
  const emailStudio = document.createElement('a');
  emailStudio.href = '/__mail-preview'; emailStudio.textContent = 'Email studio';
  document.querySelector('.ds-gallery-header nav')?.append(emailStudio);
}

document.getElementById('task-record-full')?.append(taskRecord({ objective: 'Illustrative: let another agent continue a coding task.', next: 'Write the storage migration and its retry tests.', plan: [{ id: 's1', step: 'Agree the record shape', status: 'done' }, { id: 's2', step: 'Storage and receipts', status: 'doing' }, { id: 's3', step: 'Console view', status: 'todo' }, { id: 's4', step: 'Timer-based saves', status: 'dropped' }], decisions: [{ text: 'Checkpoints are the authoritative snapshot.', why: 'Memory indexing is best effort.' }], blockers: ['Waiting on a design review.'], refs: [{ kind: 'path', path: 'docs/EXAMPLE.md' }, { kind: 'commit', sha: '0a1b2c3' }] }));
document.getElementById('task-record-minimal')?.append(taskRecord({ objective: 'Illustrative minimal record.', next: 'Ask the user which lineage to continue.' }));
document.getElementById('task-record-long')?.append(taskRecord({ objective: 'Illustrative long identifier: ' + 'a'.repeat(120), next: 'Keep long values wrapping inside the card.', questions: ['Does https://example.com/' + 'b'.repeat(80) + ' wrap?'] }));
document.getElementById('memory-evidence-ready').append(evidenceList([{ label: 'Recall', value: 'Received', note: 'Illustrative successful call' }, { label: 'Context returned', value: '3.2 KB', note: 'About 800 tokens · estimate' }, { label: 'Task budget', value: '4 KB', note: 'Requires a task-aware adapter' }]));
document.getElementById('memory-evidence-empty').append(evidenceList([{ label: 'Recall', value: 'No receipt yet' }, { label: 'Context returned', value: 'Not measured' }]));
document.getElementById('memory-evidence-error').append(evidenceList([{ label: 'Memory use', value: 'Unavailable', note: 'Refresh the connection to try again.' }, { label: 'Token usage', value: 'Unknown' }]));
document.getElementById('memory-evidence-workflow').append(evidenceList([{ label: 'Workflow check', value: 'Passed', note: 'Illustrative read and save receipts from one explicit check' }, { label: 'Automatic use', value: 'Not independently verified', note: 'A check does not prove memory is used on every task' }, { label: 'Runtime', value: 'Example adapter · 0.4', note: 'Client-declared, not an identity guarantee' }]));
document.getElementById('status-text-active').append(statusText('File activity', { active: true }));
document.getElementById('status-text-completed').append(statusText('File activity'));
document.getElementById('status-text-reduced').append(statusText('File activity', { active: true }));
for (const size of ['sm', 'md', 'lg']) document.getElementById('profile-avatar-sizes').append(profileAvatar({ size, label: `Default profile image, ${size} example` }));
// Locally generated geometric PNG fixture, not a photograph or a remote image.
const profileAvatarSample = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAYAAABzenr0AAAAiUlEQVR42u3Ouw2AMBAD0BuFjo6KNRiECZiKgZgGlAIJRRflvgIkFy5tPxqm8XwzBICltB07m3RA69gDoehzLYIyzjUIyjqXIr4N8J5LEABQ9nkPAQAAALCAeV3CAWWzRAyIRNx7AKgBEYjn1j8BHkS9YwZYENyGC6BBtPpuQA/S64UBPAGg/roAwAOSfPbIJ90AAAAASUVORK5CYII=';
document.getElementById('profile-avatar-uploaded').append(profileAvatar({ src: profileAvatarSample, size: 'lg', label: 'Uploaded profile image component example' }));
const loadingAvatar = profileAvatar({ label: 'Profile image while loading' }); loadingAvatar.setAttribute('data-state', 'loading');
document.getElementById('profile-avatar-loading').append(loadingAvatar);
document.getElementById('profile-avatar-unavailable').append(profileAvatar({ src: 'data:image/png;base64,invalid', label: 'Unavailable profile image fallback' }));
document.getElementById('profile-avatar-narrow').append(profileAvatar({ size: 'sm', label: 'Default profile image in a narrow layout' }));
// Product marks beside their names. One-color marks (tone "mono") are fill=currentColor
// files that render black as <img>, so data-tone="mono" lightens them on the dark canvas.
const monoMark = product => product.tone === 'mono';
function logoItem(product, tag) {
  const item = document.createElement(tag), logo = document.createElement('img'), name = document.createElement('span');
  logo.className = 'ds-product-logo'; logo.setAttribute('data-size', '28'); if (monoMark(product)) logo.setAttribute('data-tone', 'mono');
  logo.src = product.logo; logo.width = logo.height = 28; logo.alt = ''; name.textContent = product.label;
  item.append(logo, name); return item;
}
const productLogos = document.getElementById('product-logo-examples');
productLogos.setAttribute('role', 'list');
productLogos.replaceChildren(...publicAgentCatalog.slice(0, 6).map(product => { const item = logoItem(product, 'div'); item.setAttribute('role', 'listitem'); return item; }));
document.getElementById('gallery-logo-list').replaceChildren(...publicAgentCatalog.map(product => logoItem(product, 'li')));
document.getElementById('gallery-logo-marks').append(logoList(publicAgentCatalog.map(product => ({ key: product.id, label: product.label, mark: logoItem(product, 'li').children[0] })), { label: 'Compact product examples', variant: 'marks' }));
const resourceExamples = document.querySelector('#resource-chip-examples');
for (const [tool, label] of [['github.create_pull_request', 'example / shared-memory'], ['googledocs.get_document', 'Project notes'], ['linear.get_issue', 'ENG-42'], ['figma.get_file', 'Activity canvas']]) {
  resourceExamples.append(resourceChip(label, { visual: visualIcon(toolVisual(tool), { size: 16 }), onClick: () => { document.querySelector('#resource-chip-feedback').textContent = `Selected illustrative resource: ${label}. No resource was opened.`; } }));
}
document.querySelector('#redacted-chip-examples').append(resourceChip('GitHub · Repository', { visual: visualIcon(toolVisual('github'), { size: 16 }) }), resourceChip('Google Docs · Document', { visual: visualIcon(toolVisual('googledocs'), { size: 16 }) }), resourceChip('A deliberately long resource name that stays inside its available space', { visual: icon('file-text', { size: 16 }), onClick: () => {}, disabled: true }));
let consentExample;
const sampleJev = { enabled: false, available: false, canManage: true, configured: true, eligibility: 'operator-funded', unavailableReason: 'disabled', pricing: { currency: 'usd', inputPerMillionUsd: null, outputPerMillionUsd: null, markupBps: null, rateVersion: null }, budget: { monthlyUsd: '0' }, usage: { calls: 0, inputTokens: '0', outputTokens: '0', pendingCalls: 0, unknownCalls: 0 } };
function renderConsentExample(data) {
  consentExample?.dispose();
  consentExample = createJevSettingsPanel({ data, api: { saveJev: async input => ({ ...data, enabled: input.enabled, available: input.enabled, unavailableReason: input.enabled ? null : 'disabled', budget: { monthlyUsd: input.monthlyBudgetUsd } }) }, saved: next => { renderConsentExample(next); document.querySelector('#consent-feedback').textContent = 'Local example updated. No provider was called, no setting was saved, and no charge was made.'; } });
  document.querySelector('#jev-consent-example').replaceChildren(consentExample.element);
}
renderConsentExample(sampleJev);
const friendExample = { serverNow: '2026-10-25T09:00:00.000Z', canWrite: true, entitlementSource: 'complimentary', complimentary: { active: true, source: 'invite', durationDays: 60, grantedAt: '2026-10-12T09:00:00.000Z', expiresAt: '2026-12-11T09:00:00.000Z', revokedAt: null, unlimitedKnowledgeTransfers: true, extensionUrl: 'https://x.com/anirudh_twt' } };
document.querySelector('#friend-access-example').append(friendAccessCard(friendExample));
document.querySelector('#friend-expired-example').append(friendAccessCard({ ...friendExample, serverNow: '2026-12-12T09:00:00.000Z', canWrite: false, entitlementSource: 'none', complimentary: { ...friendExample.complimentary, active: false, unlimitedKnowledgeTransfers: false } }));
document.getElementById('compact-copy').prepend(icon('copy', { size: 14 }));
const commandCopy = document.getElementById('command-copy-example');
commandCopy.prepend(icon('copy', { size: 14 }));
commandCopy.addEventListener('click', () => {
  commandCopy.dataset.feedback = 'success';
  document.getElementById('command-copy-feedback').textContent = 'Preview only. In the product, Copy confirms with a check and returns after two seconds.';
});
for (const id of ['compact-close', 'compact-close-disabled']) document.getElementById(id).append(icon('x', { size: 16 }));
for (const id of ['compact-default', 'compact-small', 'compact-large', 'compact-copy', 'compact-close']) document.getElementById(id).addEventListener('click', () => { document.getElementById('compact-button-feedback').textContent = 'Compact control preview selected.'; });
for (const id of ['long-action-example', 'icon-action-example']) document.getElementById(id).addEventListener('click', () => { document.getElementById('fit-feedback').textContent = 'Preview received. The control keeps its full label and focus.'; });

document.addEventListener('pointerdown', () => { document.documentElement.dataset.input = 'pointer'; }, { passive: true });
document.addEventListener('keydown', () => { document.documentElement.dataset.input = 'keyboard'; });
const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const dialog = document.querySelector('#example-dialog');
document.querySelector('#dialog-open').addEventListener('click', () => dialog.showModal());
document.querySelector('#dialog-back').addEventListener('click', () => dialog.close());
dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });

for (const id of ['press-example', 'quiet-example']) document.querySelector(`#${id}`).addEventListener('click', () => {
  document.querySelector('#button-feedback').textContent = 'Heard you. That was local feedback; no request was sent.';
});
document.querySelector('#toast-show').addEventListener('click', () => {
  document.querySelector('.ds-toast')?.remove();
  const toast = document.createElement('div'); toast.className = 'ds-toast'; toast.setAttribute('role', 'status'); toast.textContent = 'Feedback example. Nothing was saved.';
  document.body.append(toast); setTimeout(() => toast.remove(), 4000);
});
document.querySelector('#sample-form').addEventListener('submit', async event => {
  event.preventDefault();
  const save = document.querySelector('#sample-save'), feedback = document.querySelector('#form-feedback');
  if (save.disabled) return;
  save.disabled = true;
  save.setAttribute('aria-busy', 'true');
  save.replaceChildren(busyButtonContent({ idleLabel: 'Try saving again', busyLabel: 'Saving example…', busy: true }));
  feedback.textContent = 'Showing the busy state. No server request is being made.';
  await new Promise(resolve => setTimeout(resolve, 700));
  save.disabled = false;
  save.removeAttribute('aria-busy');
  save.replaceChildren(busyButtonContent({ idleLabel: 'Try saving again', busyLabel: 'Saving example…', busy: false }));
  feedback.textContent = 'Saved state preview. Your text is still here; no memory was written.';
});
document.querySelector('#loading-replay').addEventListener('click', async () => {
  const button = document.querySelector('#loading-replay'), example = document.querySelector('#loading-example'), feedback = document.querySelector('#loading-feedback');
  if (button.disabled) return;
  button.disabled = true; example.setAttribute('aria-busy', 'true'); feedback.textContent = 'Loading component preview. No real data is being fetched.';
  await new Promise(resolve => setTimeout(resolve, 1200));
  example.setAttribute('aria-busy', 'false'); button.disabled = false; feedback.textContent = reduced() ? 'Preview finished. Loading stayed static because reduced motion is enabled.' : 'Preview finished. The skeleton is still again.';
});


// Native tab controls retain immediate keyboard feedback and never fetch data.
const previewTabs = [...document.querySelectorAll('.ds-gallery-workspace [role="tab"]')];
function selectPreviewTab(tab, focus = false) {
  for (const item of previewTabs) {
    const selected = item === tab;
    item.setAttribute('aria-selected', String(selected)); item.tabIndex = selected ? 0 : -1;
    document.getElementById(item.getAttribute('aria-controls')).hidden = !selected;
  }
  if (focus) tab.focus();
}
for (const [index, tab] of previewTabs.entries()) {
  tab.addEventListener('click', () => selectPreviewTab(tab));
  tab.addEventListener('keydown', event => {
    const next = event.key === 'ArrowRight' ? (index + 1) % previewTabs.length : event.key === 'ArrowLeft' ? (index + previewTabs.length - 1) % previewTabs.length : event.key === 'Home' ? 0 : event.key === 'End' ? previewTabs.length - 1 : null;
    if (next !== null) { event.preventDefault(); selectPreviewTab(previewTabs[next], true); }
  });
}
for (const id of ['preview-clear', 'preview-retry']) document.getElementById(id).addEventListener('click', () => {
  selectPreviewTab(previewTabs[0]);
  document.getElementById('workspace-preview-feedback').textContent = 'Preview restored. No network request was made.';
});


const previewStage = document.getElementById('pending-preview-stage');
const previewState = document.getElementById('pending-preview-state');
const previewStatus = document.getElementById('pending-preview-status');
function renderPendingPreview() {
  const state = previewState.value;
  previewStage.setAttribute('data-motion', document.getElementById('pending-preview-reduced').checked ? 'reduced' : 'normal');
  if (state === 'loading') previewStage.replaceChildren(loadingState({ label: 'Loading preview…', description: 'A controlled waiting-state preview. No request is sent.', lines: 3 }));
  else {
    const box = document.createElement('div'); box.className = 'ds-stack';
    const note = document.createElement('p'); note.className = 'ds-notice';
    const labels = { idle: 'Ready when you are. Start the example to see its pending state.', success: 'Example saved. The confirmed result stays visible.', error: 'The example could not load. Your entered text is preserved. Try again.', disabled: 'Choose a workspace before starting this example.' };
    note.textContent = labels[state];
    if (state === 'success' || state === 'error') { note.dataset.tone = state === 'error' ? 'danger' : 'success'; note.setAttribute('role', state === 'error' ? 'alert' : 'status'); }
    const action = document.createElement('button'); action.type = 'button'; action.className = 'ds-button'; action.disabled = state === 'disabled';
    action.textContent = state === 'error' ? 'Retry preview' : state === 'disabled' ? 'Unavailable' : 'Start preview';
    action.addEventListener('click', () => { previewState.value = 'loading'; renderPendingPreview(); });
    box.append(note, action); previewStage.replaceChildren(box);
  }
  previewStatus.textContent = `${state[0].toUpperCase() + state.slice(1)} preview. ${state === 'loading' ? 'Waiting-state motion only; no request is sent.' : 'No request in progress.'}`;
}
previewState.addEventListener('change', renderPendingPreview);
document.getElementById('pending-preview-reduced').addEventListener('change', renderPendingPreview);
renderPendingPreview();
const measuredBar = progressBar({ label: 'Sample setup checks observed', value: 0, max: 3, valueText: '0 of 3 sample checks observed.' });
document.getElementById('measured-progress-example').append(measuredBar);
document.getElementById('measured-preview-count').addEventListener('change', event => {
  const value = Number(event.target.value);
  setProgress(measuredBar, { label: 'Sample setup checks observed', value, max: 3, valueText: `${value} of 3 sample checks observed.` });
  document.getElementById('measured-preview-label').textContent = `${value} of 3 observed`;
});
document.getElementById('copy-feedback-preview').addEventListener('click', event => {
  const button = event.currentTarget; button.dataset.feedback = 'success';
  const check = icon('check', { size: 14 }); check.classList.add('ds-feedback-icon');
  button.replaceChildren(check, 'Copied state preview');
  document.getElementById('copy-preview-status').textContent = 'Copied-state preview. Your clipboard was not changed.';
});
const navigationToggle = document.getElementById('navigation-example-toggle');
const navigationPanel = document.getElementById('navigation-example-content');
document.getElementById('navigation-example-icon').append(icon('chevron-down', { size: 14 }));
function closeNavigationPreview() { navigationToggle.setAttribute('aria-expanded', 'false'); navigationPanel.hidden = true; }
navigationToggle.addEventListener('click', () => {
  const open = navigationToggle.getAttribute('aria-expanded') === 'true';
  navigationToggle.setAttribute('aria-expanded', String(!open)); navigationPanel.hidden = open;
});
for (const element of [navigationToggle, navigationPanel]) element.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !navigationPanel.hidden) { event.preventDefault(); closeNavigationPreview(); navigationToggle.focus(); }
});
navigationPanel.addEventListener('click', event => { if (event.target.closest('a')) closeNavigationPreview(); });
const stopLoadingMotion = observeLoadingMotion(document.body);
window.addEventListener('pagehide', event => { if (!event.persisted) stopLoadingMotion(); });


for (const [name, publicSafe] of [['Research helper', false], ['Build helper', false], ['Review helper', false], ['Public fallback', true]]) {
  const sample = document.createElement('div'); sample.className = 'ds-gallery-avatar-example';
  const label = document.createElement('span'); label.textContent = name;
  sample.append(visualIcon(agentVisual(publicSafe ? '' : name, { harness: 'custom', publicSafe }), { size: 36 }), label);
  document.getElementById('avatar-examples').append(sample);
}


// Local structural layout choices preserve native radio semantics.
document.getElementById('layout-preview-studio').append(profileLayoutPreview('studio'));
document.getElementById('layout-preview-notes').append(profileLayoutPreview('field-notes'));
const layoutChoices = document.getElementById('layout-choice-example');
layoutChoices.addEventListener('change', event => {
  if (event.target.type === 'radio') document.getElementById('layout-choice-feedback').textContent = `${event.target.value === 'studio' ? 'Living studio' : 'Field notes'} selected. Local preview only.`;
});
document.getElementById('layout-choice-disabled').addEventListener('change', event => {
  layoutChoices.disabled = event.target.checked;
  document.getElementById('layout-choice-feedback').textContent = event.target.checked ? 'Layout choice is disabled for this preview. Its selection is preserved.' : 'Layout choice is available. Use arrow keys to change the selected radio.';
});
document.getElementById('focus-row-icon').append(icon('file-text', { size: 18 }));
const highlightState = document.getElementById('highlight-preview-state');
function renderHighlightExample() {
  const slot = document.getElementById('highlight-card-example');
  if (highlightState.value === 'loading') { slot.replaceChildren(loadingState({ label: 'Loading highlight preview…', description: 'A local waiting-state example. No public content is fetched.', lines: 3 })); return; }
  if (highlightState.value === 'empty' || highlightState.value === 'error') {
    const box = document.createElement('div'); box.className = 'ds-card ds-stack';
    const note = document.createElement('p'); note.className = 'ds-notice';
    note.textContent = highlightState.value === 'error' ? 'This example could not load. Retry the local preview.' : 'This example has no approved highlights to show.';
    if (highlightState.value === 'error') { note.dataset.tone = 'danger'; note.setAttribute('role', 'alert'); }
    const reset = document.createElement('button'); reset.type = 'button'; reset.textContent = highlightState.value === 'error' ? 'Retry preview' : 'Show the example';
    reset.addEventListener('click', () => { highlightState.value = 'ready'; renderHighlightExample(); }); box.append(note, reset); slot.replaceChildren(box); return;
  }
  const card = document.createElement('article'); card.className = 'ds-card ds-highlight-card';
  const visual = document.createElement('div'); visual.className = 'ds-highlight-visual'; visual.setAttribute('aria-hidden', 'true'); visual.append(highlightArt({ variant: 'orbit' }));
  const content = document.createElement('div'); content.className = 'ds-highlight-content';
  const title = document.createElement('h3'); title.className = 'ds-highlight-title'; title.textContent = 'An illustrative highlight';
  const description = document.createElement('p'); description.className = 'ds-highlight-description'; description.textContent = 'A short, deliberately public note. The art is decorative and makes no claim about activity or results.';
  const details = document.createElement('details'); details.className = 'ds-highlight-disclosure';
  const summary = document.createElement('summary'); summary.append('Read the example note');
  const indicator = document.createElement('span'); indicator.className = 'ds-disclosure-indicator'; indicator.setAttribute('aria-hidden', 'true'); indicator.append(icon('chevron-down', { size: 14 })); summary.append(indicator);
  const note = document.createElement('p'); note.textContent = 'The expanded text stays in normal document flow. Native Enter and Space actions are immediate, and the optional public reference remains a separate link.'; details.append(summary, note);
  const actions = document.createElement('div'); actions.className = 'ds-highlight-actions';
  const link = document.createElement('a'); link.className = 'ds-touch-target'; link.href = '#profile-patterns'; link.textContent = 'Example reference'; actions.append(link);
  content.append(statusBadge('Component example', { tone: 'neutral' }), title, description, details, actions); card.append(visual, content); slot.replaceChildren(card);
}
highlightState.addEventListener('change', renderHighlightExample); renderHighlightExample();
const weekExample = document.getElementById('week-pulse-example');
const sampleCounts = [2, 0, 4, 3, 7, 1, 5];
const weekButtons = sampleCounts.map((count, index) => {
  const date = `2026-10-${19 + index}`;
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'][index];
  const item = document.createElement('li'); item.className = 'ds-week-day';
  const button = document.createElement('button'); button.type = 'button'; button.className = 'ds-week-button'; button.tabIndex = index === 6 ? 0 : -1;
  button.setAttribute('aria-label', `${count} sample actions on ${date} UTC`); button.setAttribute('aria-pressed', String(index === 6)); button.style.setProperty('--ds-pulse-ratio', String(count / 7));
  const bar = document.createElement('span'); bar.className = 'ds-week-bar'; bar.setAttribute('aria-hidden', 'true');
  const fill = document.createElement('span'); fill.className = 'ds-week-bar-fill'; bar.append(fill);
  const label = document.createElement('span'); label.className = 'ds-week-label'; label.textContent = day;
  const value = document.createElement('span'); value.className = 'ds-week-count'; value.textContent = String(count); button.append(bar, label, value);
  const select = focus => { for (const other of weekButtons) { other.tabIndex = other === button ? 0 : -1; other.setAttribute('aria-pressed', String(other === button)); } document.getElementById('week-pulse-feedback').textContent = `${date} UTC: ${count} sample actions. Component data only.`; if (focus) { button.focus(); button.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } };
  button.addEventListener('click', () => select(false));
  button.addEventListener('keydown', event => { const next = event.key === 'ArrowRight' ? Math.min(6, index + 1) : event.key === 'ArrowLeft' ? Math.max(0, index - 1) : event.key === 'Home' ? 0 : event.key === 'End' ? 6 : null; if (next !== null) { event.preventDefault(); weekButtons[next].click(); weekButtons[next].focus(); weekButtons[next].scrollIntoView({ block: 'nearest', inline: 'nearest' }); } });
  item.append(button); weekExample.append(item); return button;
});

const selectExample = document.getElementById('select-agent-example');
const selectFeedback = document.getElementById('select-example-feedback');
selectExample.addEventListener('change', () => { selectFeedback.textContent = `Selected: ${selectExample.selectedOptions[0]?.label || 'No choice'}. Local example only.`; });
document.getElementById('select-example-form').addEventListener('submit', event => { event.preventDefault(); selectFeedback.textContent = 'The example choice is valid. Nothing was submitted to a server.'; });
document.getElementById('select-example-form').addEventListener('reset', () => { selectFeedback.textContent = 'The example is reset to its original choice.'; });
document.getElementById('select-programmatic').addEventListener('click', () => { selectExample.value = 'custom'; selectFeedback.textContent = 'The native value was changed programmatically. The visible select stays in sync.'; });
document.getElementById('select-disabled-preview').addEventListener('change', event => { selectExample.disabled = event.target.checked; });
let gallerySelects = observeSelects(document.body);
window.addEventListener('pagehide', () => gallerySelects.dispose());
window.addEventListener('pageshow', event => { if (event.persisted) gallerySelects = observeSelects(document.body); });

// Identity, icons and motion: every vendored brand mark, presence, status, icons, empty state and live rows.
import { identityMark, liveSignal, markStack, emptyState, staggerIn, flashNew } from './design-system.js';
import { brandCatalog } from './brand-catalog.js';
import { brandIcon, detectedAgentVisual } from './tooling.js';
import { ICON_NAMES } from './icons.js';
{
  const wall = document.getElementById('identity-brand-wall');
  wall?.replaceChildren(...Object.entries(brandCatalog).map(([id, entry]) => {
    const item = document.createElement('li'), name = document.createElement('span');
    name.textContent = entry.label; item.title = `${entry.label} · ${entry.tone}`;
    item.append(identityMark(brandIcon(id, { size: 18 }), { size: 'md' }), name); return item;
  }));
  const presence = document.getElementById('identity-presence');
  presence?.replaceChildren(...[['recent', 'Seen recently', 'claude'], ['working', 'Running report', 'codex'], ['quiet', 'Quiet', 'cursor'], ['reconnect', 'Reconnect needed', 'openai']].map(([state, label, brand]) => {
    const item = document.createElement('div'), copy = document.createElement('span'); copy.textContent = label;
    item.className = 'ds-gallery-presence'; item.append(identityMark(brandIcon(brand, { size: 22 }), { size: 'lg', presence: state }), copy); return item;
  }));
  const liveSignals = document.getElementById('identity-live-signal');
  if (liveSignals) {
    const activeWrap = document.createElement('div'); activeWrap.className = 'ds-gallery-presence';
    activeWrap.append(identityMark(visualIcon(agentVisual('antigravity', { harness: 'antigravity' }), { size: 18 }), { size: 'md', presence: 'working', label: 'Antigravity (live example)' }), liveSignal('Live', { active: true, compact: true }));
    const quietWrap = document.createElement('div'); quietWrap.className = 'ds-gallery-presence';
    quietWrap.append(identityMark(brandIcon('claude', { size: 18 }), { size: 'md', presence: 'quiet', label: 'Claude Code (quiet example)' }), liveSignal('Quiet', { active: false, compact: true }));
    const reducedWrap = document.createElement('div'); reducedWrap.className = 'ds-gallery-presence'; reducedWrap.setAttribute('data-motion', 'reduced');
    reducedWrap.append(identityMark(brandIcon('codex', { size: 18 }), { size: 'md', presence: 'working', label: 'Codex (reduced motion example)' }), liveSignal('Live · reduced motion', { active: true, compact: true }));
    liveSignals.replaceChildren(activeWrap, quietWrap, reducedWrap);
  }
  // A custom agent's own logo (set_identity) fills the tile and carries a source pill.
  const custom = document.getElementById('identity-custom');
  if (custom) {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 64;
    const context = canvas.getContext('2d');
    if (context) { context.fillStyle = '#f2994a'; context.fillRect(0, 0, 64, 64); context.fillStyle = '#1c1c1c'; context.beginPath(); context.moveTo(14, 44); context.lineTo(32, 14); context.lineTo(50, 44); context.closePath(); context.fill(); }
    custom.replaceChildren(...[[visualIcon({ logo: canvas.toDataURL('image/png') }, { size: 22 }), 'Fleet VM', 'Self-described'], [visualIcon({ logo: canvas.toDataURL('image/png') }, { size: 22 }), 'Build box', 'Set by owner'], [visualIcon(detectedAgentVisual('fleet-vm'), { size: 22 }), 'fleet-vm', '']].map(([node, label, source]) => {
      const item = document.createElement('div'), copy = document.createElement('span'); copy.textContent = label;
      item.className = 'ds-gallery-presence'; item.append(identityMark(node, { size: 'lg' }), copy);
      if (source) item.append(pill(source)); return item;
    }));
  }
  document.getElementById('identity-stack')?.replaceChildren(markStack(['claude', 'codex', 'cursor', 'gemini', 'amp'].map(id => identityMark(brandIcon(id, { size: 14 }), { size: 'sm' })), { max: 3, label: 'Five contributors' }));
  const statuses = document.getElementById('identity-status');
  statuses?.replaceChildren(...[['running', 'loader-circle', 'In progress'], ['completed', 'circle-check', 'Completed'], ['failed', 'circle-alert', 'Needs attention'], ['stale', 'clock', 'Awaiting update']].map(([state, glyph, label]) => {
    const item = document.createElement('span'), text = document.createElement('span'); text.textContent = label;
    item.className = 'ds-status-icon'; item.setAttribute('data-state', state); item.append(icon(glyph, { size: 14 }), text); return item;
  }));
  const icons = document.getElementById('identity-icons');
  icons?.replaceChildren(...ICON_NAMES.map(name => { const item = document.createElement('li'), label = document.createElement('span'); label.textContent = name; item.title = name; item.append(icon(name, { size: 18 }), label); return item; }));
  document.getElementById('identity-empty')?.replaceChildren(emptyState({ glyph: icon('activity', { size: 22 }), title: 'No activity yet', description: 'Connect an agent and its memory calls appear here.' }));
  const rows = document.getElementById('identity-rows');
  const renderRows = () => {
    rows.replaceChildren(...['Saved a memory', 'Searched memory', 'Opened a pull request (reported)'].map(text => { const row = document.createElement('div'); row.className = 'ds-row-hover ds-gallery-row'; row.textContent = text; return row; }));
    staggerIn(rows);
  };
  if (rows) { renderRows(); document.getElementById('identity-replay')?.addEventListener('click', () => { rows.classList.remove('ds-stagger'); void rows.offsetWidth; renderRows(); }); }
  document.getElementById('identity-flash')?.addEventListener('click', () => { const row = document.createElement('div'); row.className = 'ds-row-hover ds-gallery-row'; row.textContent = 'New: recalled job retries'; rows.prepend(row); flashNew([row]); });
}

// App shell examples.
import { pill, showToast, toastPromise, banner, commandPalette, slidingIndicator, swapContent } from './design-system.js';
{
  const kbd = text => { const key = document.createElement('kbd'); key.textContent = text; return key; };
  document.getElementById('shell-pills')?.replaceChildren(pill('Team'), pill('Read only', { tone: 'accent' }), pill('Beta', { tone: 'warning' }), pill('Revoked', { tone: 'danger' }), kbd('⌘K'), kbd('Esc'));
  document.getElementById('shell-toast')?.addEventListener('click', () => showToast('Settings saved', { glyph: icon('circle-check', { size: 16 }) }));
  document.getElementById('shell-toast-error')?.addEventListener('click', () => showToast('Could not save settings. Try again.', { tone: 'danger', glyph: icon('circle-alert', { size: 16 }), action: { label: 'Retry', run: () => {} } }));
  document.getElementById('shell-toast-promise')?.addEventListener('click', () => {
    const wait = new Promise(resolve => setTimeout(resolve, 1600));
    toastPromise(wait, { pending: 'Saving example settings…', success: 'Example settings saved', glyphs: { pending: icon('loader-circle', { size: 16, class: 'ds-spin' }), success: icon('circle-check', { size: 16 }) } }).catch(() => {});
  });
  document.getElementById('shell-toast-stack')?.addEventListener('click', () => {
    ['Example: memory saved', 'Example: handoff created', 'Example: connection renamed'].forEach((message, index) => setTimeout(() => showToast(message, { glyph: icon('circle-check', { size: 16 }) }), index * 220));
  });
  for (const [id, variant, attr] of [['slide-segmented', 'pill', 'aria-pressed'], ['slide-tabs', 'underline', 'aria-selected']]) {
    const group = document.getElementById(id);
    if (!group) continue;
    slidingIndicator(group, { variant, offset: 0 });
    group.addEventListener('click', event => { const pick = event.target.closest('button'); if (!pick) return; for (const item of group.querySelectorAll('button')) item.setAttribute(attr, String(item === pick)); });
  }
  {
    const states = ['Saving…', 'Saved', 'Could not save'];
    let index = 1;
    document.getElementById('identity-swap')?.addEventListener('click', () => { index = (index + 1) % states.length; swapContent(document.getElementById('identity-swap-text'), states[index]); });
  }
  const demoPalette = commandPalette([{ label: 'Pages', items: [{ label: 'Activity', glyph: icon('activity', { size: 16 }), run: () => {} }, { label: 'Memory', glyph: icon('brain', { size: 16 }), run: () => {} }] }, { label: 'Actions', items: [{ label: 'Connect an agent', glyph: icon('plug-zap', { size: 16 }), run: () => {} }] }]);
  document.getElementById('shell-palette')?.addEventListener('click', () => demoPalette.open());
  const action = document.createElement('button'); action.type = 'button'; action.className = 'ds-button primary small'; action.textContent = 'Learn more';
  document.getElementById('shell-banner')?.replaceChildren(banner({ glyph: icon('sparkles', { size: 18 }), title: 'Search by intent', description: 'Find related work by meaning when model processing is on.', action, onDismiss: () => {} }));
}

import { columnChart, barList, dataTable } from './design-system.js';
{
  const metrics = document.getElementById('data-metrics-example');
  for (const [label, value, note] of [['Page views', '1,284', 'Sample'], ['Visitor-days', '412', 'Sample'], ['New people', '3', 'Sample']]) {
    const tile = document.createElement('div'); tile.className = 'ds-metric';
    const l = document.createElement('span'); l.className = 'ds-metric-label'; l.textContent = label;
    const v = document.createElement('span'); v.className = 'ds-metric-value'; v.textContent = value;
    const n = document.createElement('span'); n.className = 'ds-metric-note'; n.textContent = note;
    tile.append(l, v, n); metrics?.append(tile);
  }
  const sample = [3, 5, 2, 0, 8, 13, 9, 4, 6, 0, 0, 7, 11, 21, 15, 9, 6, 5, 8, 12, 10, 4, 3, 9, 14, 18, 7, 5, 2, 6];
  document.getElementById('data-columns-example')?.append(columnChart(sample.map((value, index) => ({ label: `Day ${index + 1}`, value, title: `Sample day ${index + 1}: ${value} views` })), { label: 'Sample page views per day', startLabel: 'Day 1', endLabel: 'Day 30' }));
  document.getElementById('data-bars-example')?.append(barList([{ label: '/', value: 640 }, { label: '/pricing', value: 210 }, { label: '/how-it-works', value: 188 }, { label: '/a-very-long-path/that-keeps-going/and-truncates', value: 12, note: 'Long labels truncate with a full title.' }], { label: 'Sample page views by path' }));
  document.getElementById('data-table-example')?.append(dataTable({ caption: 'Sample sources', columns: [{ key: 'source', label: 'Source' }, { key: 'visitors', label: 'Visitor-days', numeric: true }], rows: [{ source: '(direct)', visitors: 220 }, { source: 'x.com', visitors: 96 }, { source: 'news.ycombinator.com', visitors: 41 }] }));
  const usageHost = document.getElementById('data-usage-example');
  for (const row of [
    { label: '5-hour window (sample)', remaining: 76, tone: 'accent', meta: 'Resets in 3h 12m' },
    { label: 'Weekly limit (sample)', remaining: 22, tone: 'warning', meta: 'Resets in 2d 4h' },
    { label: 'Weekly limit (low sample)', remaining: 8, tone: 'danger', meta: 'Resets in 6h 15m' },
  ]) {
    const meter = document.createElement('div'); meter.className = 'ds-usage';
    const line = document.createElement('div'); line.className = 'ds-usage-line';
    const title = document.createElement('span'); title.textContent = row.label;
    const val = document.createElement('span'); val.className = 'ds-usage-value'; val.dataset.tone = row.tone; val.textContent = `${row.remaining}% left`;
    line.append(title, val);
    const bar = progressBar({ label: row.label, value: row.remaining, max: 100, valueText: `${row.remaining}% left` });
    bar.dataset.tone = row.tone;
    const meta = document.createElement('div'); meta.className = 'ds-usage-meta'; meta.textContent = row.meta;
    meter.append(line, bar, meta);
    usageHost?.append(meter);
  }
}

// Flex counters: fixed sample totals. Updates ease between real sample values only.
import { statHero, updateStatHero, formatCount } from './design-system.js';
{
  const heroSlot = document.getElementById('flex-hero-example');
  if (heroSlot) {
    let total = 1_284_113_908, recent = 48_200, live = true;
    const sub = () => { const strong = document.createElement('strong'); strong.textContent = `+${formatCount(recent, 'compact')}`; return [strong, document.createTextNode(' in the past 2 hours (sample)')]; };
    const marks = () => [markStack(['codex', 'claude-code'].map(product => { const visual = agentVisual('', { harness: product, publicSafe: true }); return identityMark(visualIcon(visual, { size: 16 }), { size: 'sm', label: visual.label }); }), { label: 'Sample active agent products' })];
    const hero = statHero({ label: 'Tokens burned', value: total, unit: 'tokens', emphasis: 'primary', live: { active: true, text: '2 working now (sample)', marks: marks() }, sublabel: sub() });
    heroSlot.append(hero);
    const stats = [['Tasks completed', 1284], ['Agent actions', 41_920], ['Agents', 6], ['Active days', 73]].map(([label, value]) => statHero({ label, value, format: 'compact' }));
    document.getElementById('flex-stat-examples')?.append(...stats);
    document.getElementById('flex-reduced-example')?.append(statHero({ label: 'Reduced motion (sample)', value: 340_000, format: 'compact', unit: 'tokens', sublabel: 'Compact format: hover for the exact value' }));
    document.getElementById('flex-bump')?.addEventListener('click', () => {
      const step = 9_000 + Math.floor(Math.random() * 60_000);
      total += step; recent += step;
      updateStatHero(hero, { value: total, sublabel: sub() });
      const reduced = document.querySelector('#flex-reduced-example .ds-stat-hero');
      updateStatHero(reduced, { value: Number(reduced.querySelector('.ds-stat-hero-value').dataset.value) + step });
      updateStatHero(stats[1], { value: Number(stats[1].querySelector('.ds-stat-hero-value').dataset.value) + 3 });
    });
    document.getElementById('flex-live')?.addEventListener('click', () => { live = !live; updateStatHero(hero, { live: live ? { active: true, text: '2 working now (sample)', marks: marks() } : { active: false, text: 'No fresh running reports', marks: [] } }); });
  }
}

{
  const host = document.getElementById('workboard-spheres-ds-example');
  if (host) {
    const conflictNote = document.createElement('p');
    conflictNote.className = 'ds-hint';
    conflictNote.setAttribute('role', 'status');
    conflictNote.textContent = 'Illustrative conflict card: click either version to preview selection state locally.';
    const branches = [
      { actor: 'claude-code', value: 'Roll out Postgres session ledger in US region first', updated_at_ms: Date.parse('2026-12-10T10:15:00Z') },
      { actor: 'codex', value: 'Roll out Postgres session ledger globally with read replica fallback', updated_at_ms: Date.parse('2026-12-10T10:16:00Z') },
    ];
    let dsToggles = { effect: 'deny', subjects: ['group:team'], spheres: ['personal'], read: true, write: false, topicPatterns: ['travel/*'], excludeTerms: [] };
    const dsSentence = next => {
      const verb = next.effect === 'allow' ? 'Allow' : next.effect === 'require_approval' ? 'Require explicit human approval for' : 'Deny';
      const ops = [next.read && 'read', next.write && 'write'].filter(Boolean).join(' and ') || 'read and write';
      const topics = Array.isArray(next.topicPatterns) && next.topicPatterns.length ? ` matching topics [${next.topicPatterns.join(', ')}]` : '';
      const excl = Array.isArray(next.excludeTerms) && next.excludeTerms.length ? ` excluding [${next.excludeTerms.join(', ')}]` : '';
      return `${verb} ${ops} access to spheres [${next.spheres.join(', ')}]${topics} for [${next.subjects.join(', ')}]${excl}.`;
    };
    const renderDsWidgets = () => {
      host.replaceChildren(
        conflictChoiceCard({
          field: 'next',
          branches,
          glyph: icon('circle-alert', { size: 15 }),
          onResolve: branch => { conflictNote.textContent = `Selected sample version from ${branch.actor}. No real canvas was changed.`; },
        }),
        conflictNote,
        policyTogglePreview({
          toggles: dsToggles,
          backTranslation: dsSentence(dsToggles),
          glyph: icon('shield-check', { size: 15 }),
          onChange: next => { dsToggles = next; renderDsWidgets(); },
          onConfirm: next => { conflictNote.textContent = `Previewed confirmation: ${dsSentence(next)} (No server change.)`; },
        }),
      );
    };
    renderDsWidgets();
  }
}

{
  const host = document.getElementById('shell-rail');
  if (host) {
    const items = [
      { id: 'attention', label: 'Attention', glyph: 'bell' },
      { id: 'workboard', label: 'Workboard', glyph: 'workflow' },
      { id: 'activity', label: 'Activity', glyph: 'activity' },
      { id: 'memory', label: 'Memory', glyph: 'brain' },
      { id: 'spheres', label: 'Spheres', glyph: 'shield-check' },
    ];
    let current = 'attention';
    const buildRail = expanded => {
      const nav = document.createElement('nav');
      nav.className = 'ds-rail ds-gallery-rail';
      nav.setAttribute('aria-label', expanded ? 'Expanded navigation rail example' : 'Collapsed navigation rail example');
      if (expanded) nav.dataset.expanded = 'true';
      for (const item of items) {
        const link = document.createElement('a');
        link.href = '#shell';
        link.title = item.label;
        if (item.id === current) link.setAttribute('aria-current', 'page');
        const label = document.createElement('span');
        label.textContent = item.label;
        link.append(icon(item.glyph, { size: 18 }), label);
        link.addEventListener('click', event => {
          event.preventDefault();
          current = item.id;
          renderRails();
        });
        nav.append(link);
      }
      return nav;
    };
    const renderRails = () => {
      host.replaceChildren(buildRail(false), buildRail(true));
    };
    renderRails();
  }
}

{
  const host = document.getElementById('tutorial-stage-example');
  if (host) {
    let connected = true;
    let verdict = 'pending'; // pending | approved | steered
    const renderStageSample = () => {
      const stage = document.createElement('div');
      stage.className = 'ds-stage';
      const bar = document.createElement('div');
      bar.className = 'ds-stage-bar';
      const title = document.createElement('span');
      title.className = 'ds-stage-title';
      title.append(icon('sparkles', { size: 14 }), 'Interactive stage & phone push approval sample');
      bar.append(title, statusBadge(verdict === 'approved' ? 'Simulated: approved' : verdict === 'steered' ? 'Simulated: steered' : 'Simulated: waiting'));

      const body = document.createElement('div');
      body.className = 'ds-stage-body';
      const dual = document.createElement('div');
      dual.className = 'ds-dual-stage';

      // Left: Menu bar live agent + connection sample
      const shell = document.createElement('div');
      shell.className = 'ds-menubar-shell';
      const popover = document.createElement('div');
      popover.className = 'ds-menubar-popover';

      const liveCard = document.createElement('div');
      liveCard.className = 'ds-live-agent-card';
      const liveTop = document.createElement('div');
      liveTop.className = 'ds-live-agent-top';
      const liveId = document.createElement('div');
      liveId.className = 'ds-live-agent-id';
      const liveMark = identityMark(visualIcon(agentVisual('antigravity', { harness: 'antigravity' }), { size: 16 }), { size: 'sm', presence: 'working', label: 'Antigravity (live)' });
      const liveName = document.createElement('strong');
      liveName.textContent = 'Antigravity';
      const liveMeta = document.createElement('span');
      liveMeta.className = 'ds-live-agent-meta';
      liveMeta.textContent = '· example-repo · Running';
      liveId.append(liveMark, liveName, liveMeta);
      liveTop.append(liveId, liveSignal('Live', { active: true, compact: true }));
      liveCard.append(liveTop);

      const row = document.createElement('div');
      row.className = 'ds-replica-row';
      row.dataset.connected = String(connected);
      const main = document.createElement('div');
      main.className = 'ds-replica-row-main';
      main.append(identityMark(visualIcon(agentVisual('codex', { harness: 'codex' }), { size: 16 }), { size: 'sm', presence: connected ? 'recent' : 'quiet', label: 'Codex' }));
      const copy = document.createElement('div');
      copy.className = 'ds-replica-row-copy';
      const name = document.createElement('strong');
      name.textContent = 'Codex';
      const sub = document.createElement('span');
      sub.textContent = connected ? 'Keychain · Remote approvals paired' : 'Detected on this Mac';
      copy.append(name, sub);
      main.append(copy);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = connected ? 'ds-button small' : 'ds-button primary small';
      btn.textContent = connected ? 'Connected' : 'Connect';
      btn.addEventListener('click', () => { connected = !connected; renderStageSample(); });
      row.append(main, btn);
      popover.append(liveCard, row);
      shell.append(popover);

      // Right: Phone Home Screen PWA push approval sample
      const phone = document.createElement('div');
      phone.className = 'ds-phone-shell';
      const statusbar = document.createElement('div');
      statusbar.className = 'ds-phone-statusbar';
      const clock = document.createElement('span');
      clock.textContent = '9:42';
      const island = document.createElement('span');
      island.className = 'ds-phone-island';
      island.setAttribute('aria-hidden', 'true');
      const sig = document.createElement('span');
      sig.className = 'ds-phone-status-icons';
      sig.textContent = '5G · 100%';
      statusbar.append(clock, island, sig);

      const push = document.createElement('div');
      push.className = 'ds-phone-push';
      if (verdict !== 'pending') push.dataset.muted = 'true';
      const pIcon = document.createElement('span');
      pIcon.className = 'ds-phone-push-icon';
      const mark = document.createElement('img');
      mark.src = '/brand/engram-mark.svg';
      mark.alt = '';
      mark.width = 16;
      mark.height = 16;
      pIcon.append(mark);
      const pCopy = document.createElement('div');
      pCopy.className = 'ds-phone-push-copy';
      const pHead = document.createElement('div');
      pHead.className = 'ds-phone-push-head';
      const pTitle = document.createElement('strong');
      pTitle.textContent = 'Edith · Example permission';
      const pNow = document.createElement('span');
      pNow.textContent = 'now';
      pHead.append(pTitle, pNow);
      const pBody = document.createElement('span');
      pBody.className = 'ds-phone-push-body';
      pBody.textContent = 'Codex paused on bun test test/example.test.ts';
      pCopy.append(pHead, pBody);
      push.append(pIcon, pCopy);

      const pCard = document.createElement('div');
      pCard.className = 'ds-phone-card';
      const cmd = document.createElement('code');
      cmd.className = 'ds-term-cmd';
      cmd.textContent = 'bun test test/example.test.ts';
      const actions = document.createElement('div');
      actions.className = 'ds-phone-actions';
      const steerBtn = document.createElement('button');
      steerBtn.type = 'button';
      steerBtn.className = 'ds-button small';
      steerBtn.textContent = verdict === 'steered' ? 'Steered ✓' : 'Deny & steer';
      steerBtn.addEventListener('click', () => { verdict = verdict === 'steered' ? 'pending' : 'steered'; renderStageSample(); });
      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'ds-button primary small';
      approveBtn.textContent = verdict === 'approved' ? 'Approved ✓' : 'Approve once';
      approveBtn.addEventListener('click', () => { verdict = verdict === 'approved' ? 'pending' : 'approved'; renderStageSample(); });
      actions.append(steerBtn, approveBtn);
      pCard.append(cmd, actions);

      phone.append(statusbar, push, pCard);
      dual.append(shell, phone);

      const benchCard = document.createElement('div');
      benchCard.className = 'ds-bench-card';
      const bHead = document.createElement('div');
      bHead.className = 'ds-bench-head';
      const bTitle = document.createElement('p');
      bTitle.className = 'ds-bench-title';
      bTitle.textContent = 'Sample paired benchmark meter';
      bHead.append(bTitle, pill('N = 120', { tone: 'neutral' }));
      const bRows = document.createElement('div');
      bRows.className = 'ds-bench-rows';
      for (const [tone, label, valText, pct] of [
        ['accent', 'Edith Bi-Temporal PPR', '100.0%', 100],
        ['', 'Cosine Top-K baseline', '7.5%', 7.5],
      ]) {
        const r = document.createElement('div');
        r.className = 'ds-bench-row';
        if (tone) r.dataset.tone = tone;
        const m = document.createElement('div');
        m.className = 'ds-bench-meta';
        const lSpan = document.createElement('span');
        lSpan.className = 'ds-bench-label';
        lSpan.textContent = label;
        const vSpan = document.createElement('span');
        vSpan.className = 'ds-bench-val';
        vSpan.textContent = valText;
        m.append(lSpan, vSpan);
        const tr = document.createElement('div');
        tr.className = 'ds-bench-track';
        const fl = document.createElement('span');
        fl.className = 'ds-bench-fill';
        fl.style.setProperty('--ds-bench-pct', `${pct}%`);
        tr.append(fl);
        r.append(m, tr);
        bRows.append(r);
      }
      benchCard.append(bHead, bRows);

      body.append(dual, benchCard);

      const foot = document.createElement('div');
      foot.className = 'ds-stage-foot';
      foot.textContent = 'Illustrative tutorial stage. No local files, push endpoints or credentials are touched.';
      stage.append(bar, body, foot);
      host.replaceChildren(stage);
    };
    renderStageSample();
  }
}

const voiceGallery = document.getElementById('voice-steer-gallery');
const voiceStatus = document.getElementById('voice-steer-status');
if (voiceGallery) {
  const input = document.createElement('input');
  input.type = 'text';
  input.placeholder = 'Tell an agent what to do next…';
  input.setAttribute('aria-label', 'Sample voice steering note');
  const voice = voiceSteerControl({
    input,
    onTranscript: value => { if (voiceStatus) voiceStatus.textContent = value ? `Transcript: ${value}` : 'Cleared.'; },
  });
  voiceGallery.append(voice.element);
}

const openSheetPreview = document.getElementById('open-sheet-preview');
if (openSheetPreview) {
  const sheetBody = document.createElement('div');
  sheetBody.className = 'ds-stack';
  const note = document.createElement('input');
  note.type = 'text';
  note.placeholder = 'Run tests first, then report back…';
  note.setAttribute('aria-label', 'Sheet steering note');
  const voice = voiceSteerControl({ input: note });
  const hint = document.createElement('p');
  hint.className = 'ds-hint';
  hint.textContent = 'Sample sheet only. Drag the top handle down on mobile or press Escape to close.';
  sheetBody.append(voice.element, hint);
  const sheet = mobileSheet({
    title: 'Steer Claude Code',
    subtitle: 'Sample online session · billing',
    body: sheetBody,
    footer: (() => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ds-button primary';
      btn.textContent = 'Close preview';
      btn.addEventListener('click', () => sheet.close());
      return btn;
    })(),
  });
  openSheetPreview.addEventListener('click', () => sheet.open());
}

const rcDiffGallery = document.getElementById('rc-diff-gallery');
if (rcDiffGallery) {
  rcDiffGallery.append(diffView({
    filePath: 'crates/edith-proto/src/autonomy.rs',
    patch: [
      '@@ -40,6 +40,8 @@ pub fn evaluate_gate(',
      '     if !in_worktree || level == Manual {',
      '         return RequireApproval;',
      '     }',
      '-    Exec => Allow,',
      '+    _ if !taint.is_empty() => RequireApproval,',
      '+    WriteInWorktree => Allow,',
      '     Exec | NetworkCall if level == Autopilot => Allow,',
    ].join('\n'),
  }));
}

const rcTerminalGallery = document.getElementById('rc-terminal-gallery');
if (rcTerminalGallery) {
  rcTerminalGallery.append(terminalGrid({
    cols: 56,
    rows: 6,
    rev: 12,
    cursorRow: 4,
    cursorCol: 2,
    lines: [
      '$ bun test web/remote-control-view.test.ts',
      'bun test v1.2 (example output)',
      'pass control tier truthfulness',
      'pass terminal patch gap requests snapshot',
      '$ ',
      '',
    ],
  }));
}

const rcPolicyGallery = document.getElementById('rc-policy-gallery');
const rcPolicyStatus = document.getElementById('rc-policy-status');
if (rcPolicyGallery) {
  rcPolicyGallery.append(
    autonomySwitch({
      value: 'Guarded',
      key: 'gallery-autonomy',
      onChange: level => { if (rcPolicyStatus) rcPolicyStatus.textContent = `Example level set to ${level}.`; },
    }),
    taintBanner({
      flags: (1 << 2) | (1 << 1),
      detail: 'Example: the session read a fetched URL and an unreviewed file before proposing this command.',
      onClear: () => { if (rcPolicyStatus) rcPolicyStatus.textContent = 'Example ClearTaint request previewed.'; },
    }),
  );
}

const rcPairGallery = document.getElementById('rc-pair-gallery');
if (rcPairGallery) {
  rcPairGallery.append(qrPairCard({
    workspaceLabel: 'Example workspace',
    pairingCode: 'K7MQ-9R4X',
    hostFingerprint: 'ed25519:a4f9 12c0 88b3 4d1e 90fa 6631 cc08 77e2',
    expiresAtMs: Date.now() + 240_000,
    onCopyCode: () => {},
    onRefresh: () => {},
  }));
}

// ── Beautiful UI Repurposed Atoms & Primitives Gallery ──────────────────────
const panelCard = (title, content) => {
  const card = document.createElement('article');
  card.className = 'ds-panel';
  const head = document.createElement('div');
  head.className = 'ds-panel-header';
  const h = document.createElement('h3');
  h.textContent = title;
  head.append(h);
  const body = document.createElement('div');
  body.className = 'ds-panel-body ds-stack';
  if (Array.isArray(content)) body.append(...content);
  else body.append(content);
  card.append(head, body);
  return card;
};

const rowWrap = (...nodes) => {
  const row = document.createElement('div');
  row.className = 'ds-row';
  row.append(...nodes);
  return row;
};

const buiButtons = document.getElementById('bui-atoms-buttons');
if (buiButtons) {
  buiButtons.append(
    rowWrap(
      uiButton({ label: 'Primary', variant: 'primary', size: 'sm' }),
      uiButton({ label: 'Accent', variant: 'accent', size: 'sm', icon: 'check' }),
      uiButton({ label: 'Secondary', variant: 'secondary', size: 'sm' }),
      uiButton({ label: 'Ghost', variant: 'ghost', size: 'sm' }),
      uiButton({ label: 'Quiet', variant: 'quiet', size: 'sm' }),
      uiButton({ label: 'Danger', variant: 'danger', size: 'sm' }),
    ),
    rowWrap(
      tokenChip('personal/*'),
      tokenChip('read:memory', { tone: 'accent' }),
      tokenChip('guardrail', { tone: 'warning' }),
      entityChip({ label: 'Claude Code', subtitle: 'Warp', tone: 'accent' }),
      toolLogo('codex', { size: 22, label: 'Codex' }),
      monogram('G', { tone: 'info' }),
      valuePill('98.4%', { tone: 'success' }),
    ),
    rowWrap(
      statusPill('Running', { tone: 'running', live: true }),
      statusPill('Waiting', { tone: 'waiting', live: true }),
      statusPill('Approved', { tone: 'approved' }),
      statusPill('Expired', { tone: 'expired' }),
      statusPill('Failed', { tone: 'failed' }),
      statusPill('In progress', { tone: 'progress', electric: true }),
    ),
  );
}

const buiStates = document.getElementById('bui-atoms-states');
if (buiStates) {
  const sampleBusyBtn = document.createElement('button');
  sampleBusyBtn.type = 'button';
  sampleBusyBtn.className = 'ds-button';
  sampleBusyBtn.replaceChildren(busyButtonContent({ idleLabel: 'Save changes', busyLabel: 'Saving…', busy: false }));
  let busyDemo = false;
  sampleBusyBtn.addEventListener('click', () => {
    busyDemo = !busyDemo;
    sampleBusyBtn.setAttribute('aria-busy', String(busyDemo));
    sampleBusyBtn.replaceChildren(busyButtonContent({ idleLabel: 'Save changes', busyLabel: 'Saving…', busy: busyDemo }));
  });
  buiStates.append(
    rowWrap(
      progressRing({ value: 72, max: 100, size: 28, center: '72', label: 'Quota remaining' }),
      progressRing({ indeterminate: true, size: 24, label: 'Loading session' }),
      shimmerText('Indexing workspace memory…', { active: true }),
    ),
    rowWrap(sampleBusyBtn),
    segmentedControl({ items: ['All', 'Live', 'Needs input'], value: 'Live', label: 'Example filter' }),
    rowWrap(
      toggleSwitch({ checked: false, label: 'Off' }),
      toggleSwitch({ checked: true, label: 'Require approval for shell commands' }),
      toggleSwitch({ checked: false, disabled: true, label: 'Disabled off' }),
      toggleSwitch({ checked: true, disabled: true, label: 'Disabled on' }),
    ),
    streamText({ text: 'Memory synced across Claude Code, Codex, and Antigravity (example).', streaming: false }),
    textRow({ label: 'Relay latency', value: '38 ms', mono: true }),
    textRow({ label: 'Observed source', value: 'Local session log', muted: true }),
  );
}

const buiLiveGrid = document.getElementById('bui-primitives-live-grid');
if (buiLiveGrid) {
  const reducedPixelBox = document.createElement('div');
  reducedPixelBox.className = 'ds-row';
  reducedPixelBox.setAttribute('data-motion', 'reduced');
  reducedPixelBox.append(
    pixelLoader({ variant: 'drive', size: 'sm', label: 'Reduced motion (static)' }),
    pixelLoader({ variant: 'surfer', size: 'sm', label: 'Static crest' }),
  );
  buiLiveGrid.append(
    panelCard('Pixel loader (4 variants × 3 sizes, examples)', [
      rowWrap(
        pixelLoader({ variant: 'drive', size: 'sm', label: 'Drive sm' }),
        pixelLoader({ variant: 'drive', size: 'md', label: 'Drive md', elapsedMs: 4200 }),
        pixelLoader({ variant: 'drive', size: 'lg', label: 'Drive lg' }),
      ),
      rowWrap(
        pixelLoader({ variant: 'dots', size: 'sm', label: 'Dots sm' }),
        pixelLoader({ variant: 'dots', size: 'md', label: 'Dots md', elapsedMs: 1800 }),
        pixelLoader({ variant: 'dots', size: 'lg', label: 'Dots lg' }),
      ),
      rowWrap(
        pixelLoader({ variant: 'orbit', size: 'sm', label: 'Orbit sm' }),
        pixelLoader({ variant: 'orbit', size: 'md', label: 'Orbit md', elapsedMs: 12400 }),
        pixelLoader({ variant: 'orbit', size: 'lg', label: 'Orbit lg' }),
      ),
      rowWrap(
        pixelLoader({ variant: 'surfer', size: 'sm', label: 'Surfer sm' }),
        pixelLoader({ variant: 'surfer', size: 'md', label: 'Surfer md', elapsedMs: 6500 }),
        pixelLoader({ variant: 'surfer', size: 'lg', label: 'Surfer lg' }),
      ),
      reducedPixelBox,
      rowWrap(document.createTextNode('Step '), rollingDigits('03'), document.createTextNode(' / 05')),
    ]),
    panelCard('Thinking trace & tool chips', [
      thinkingTrace({
        variant: 'coding',
        title: 'Ran 3 tools (example)',
        expanded: true,
        diffStats: { add: 42, del: 9 },
        steps: [
          { primary: 'Read', secondary: 'web/design-system.css', mono: true },
          { primary: 'Edit', secondary: 'web/theme.js', mono: true, add: 15, del: 0 },
          { primary: 'Run', secondary: 'bun test web/design-system.test.ts', mono: true },
        ],
      }),
      toolChipRun({
        steps: [{ tool: 'search', target: 'hover-states', detail: '0 hover underlines found.' }],
        diffs: [{ path: 'web/design-system.js', add: 120, del: 0, patch: '+ export function approvalCard(...) {}' }],
      }),
    ]),
    panelCard('Streaming answer & citations', streamingAnswer({
      text: 'All 12 atoms and 28 primitives are built with local Lucide icons and Edith tokens (example).',
      sources: [{ label: 'docs/DESIGN-SYSTEM.md' }, { label: 'web/design-system.css' }],
      actions: [{ label: 'Copy', icon: 'copy' }],
      followUps: ['Open #inbox', 'Run browser QA'],
    })),
    panelCard('Human-in-the-loop approval card', approvalCard({
      agentLabel: 'Claude Code',
      workspaceLabel: 'engram',
      questions: [
        { q: 'Allow running database migration locally?', type: 'radio', options: ['Allow once', 'Always allow for this workspace', 'Deny'] },
        { q: 'Include seed data?', type: 'check', options: ['Demo agents', 'Sample policies'] },
      ],
    })),
    panelCard('Lapsed / expired approval recovery', [
      approvalLapsedCard({ state: 'expired', title: 'Shell approval expired', agentLabel: 'Codex', elapsedLabel: '4m ago', detail: 'The session paused safely before running the command.' }),
      approvalLapsedCard({ state: 'approved', title: 'File write approved', agentLabel: 'Antigravity', elapsedLabel: 'Just now', detail: 'Recorded in workspace audit log.' }),
    ]),
    panelCard('Proactive agent ask stack', agentAskStack({
      items: [
        { agent: 'Claude Code', project: 'engram', kind: 'Decision', prompt: 'Should the new theme flip freeze transitions for one frame?', evidence: 'Zero flash on dark ↔ light toggle' },
        { agent: 'Codex', project: 'relay', kind: 'Review', prompt: 'Ready to inspect 2 diff hunks in session mux.', evidence: '+18 −4 lines' },
      ],
    })),
    panelCard('Task rows & live execution plan', [
      taskRows({
        variant: 'capsules',
        rows: [
          { title: 'Vendor Lucide icons', state: 'done', progress: 100, meta: '0.8s' },
          { title: 'Audit light & dark contrast', state: 'running', progress: 65, meta: '4.1s' },
          { title: 'Deploy confirmation', state: 'waiting', progress: 20, meta: 'paused' },
        ],
      }),
      taskPlanCard({
        title: 'Example rollout plan',
        steps: [
          { title: 'Upgrade tokens & shadows', state: 'done' },
          { title: 'Wire primitives into views', state: 'running' },
          { title: 'Run Aside visual QA', state: 'paused' },
        ],
      }),
    ]),
    panelCard('Prompt bar & chat panel', [
      promptBar({ variant: 'rounded', targets: ['Claude Code', 'Codex', 'Antigravity'], commands: ['@memory', '/approve', '/diff'], onVoice: () => {} }),
      chatPanel({ messages: [{ role: 'agent', text: 'Ready for your next instruction.' }, { role: 'user', text: 'Show me pending approvals.' }] }),
    ]),
  );
}

const buiDataGrid = document.getElementById('bui-primitives-data-grid');
if (buiDataGrid) {
  buiDataGrid.append(
    panelCard('Recommendation & retrieved memory', [
      recommendationCard({
        title: 'Switch Codex to Guarded mode',
        summary: 'Recent session touched network tools and unreviewed diffs (example).',
        confidence: 0.91,
        entities: ['Codex'],
        metrics: ['23% quota left'],
        alternatives: ['Keep Manual mode', 'Pause background sync'],
      }),
      contextCards({
        title: 'Retrieved sphere excerpts',
        chunks: [
          { source: 'work', title: 'Hover contract', excerpt: 'Never underline buttons or tabs on hover.', age: '2d ago' },
          { source: 'projects', title: 'CSP contract', excerpt: 'Keep scripts and styles local with zero CDN links.', age: '5h ago' },
        ],
      }),
    ]),
    panelCard('Diff, records & filter tables', [
      diffTable({
        title: 'Proposed policy update',
        columns: [{ key: 'field', label: 'Field' }, { key: 'change', label: 'Change' }],
        rows: [
          { field: 'timeout', change: { old: '30s', new: '120s' } },
          { field: 'autonomy', change: { old: 'Autopilot', new: 'Guarded' } },
        ],
      }),
      filterTable({
        statuses: ['running', 'waiting', 'done'],
        columns: [{ key: 'agent', label: 'Agent' }, { key: 'status', label: 'Status' }],
        rows: [
          { agent: 'Claude Code', status: 'running' },
          { agent: 'Codex', status: 'waiting' },
          { agent: 'Antigravity', status: 'done' },
        ],
      }),
      recordsTable({
        columns: [{ key: 'agent', label: 'Agent' }, { key: 'state', label: 'State' }],
        rows: [
          { agent: 'Claude Code', state: statusPill('Active', { tone: 'running', live: true }) },
          { agent: 'Summary index', state: { calculating: true, label: 'Updating…' } },
        ],
        footerSummary: 'Example records',
      }),
    ]),
    panelCard('Glide menu, sidebar nav & search list', [
      glideMenu({
        items: [
          { key: 'inbox', label: 'Attention', icon: 'inbox', meta: '3' },
          { key: 'remote', label: 'Remote Control', icon: 'terminal', meta: '⌘2' },
          { key: 'spheres', label: 'Memory & Spheres', icon: 'layers', meta: '⌘5' },
        ],
        activeKey: 'inbox',
      }),
      sidebarNav({
        brand: monogram('E', { tone: 'accent', size: 'lg' }),
        groups: [{ title: 'Workspace', items: [{ key: 'inbox', label: 'Attention', icon: 'inbox' }, { key: 'remote', label: 'Remote', icon: 'terminal' }] }],
        activeKey: 'inbox',
      }),
      searchList({
        items: [
          { label: 'Jump to Attention', icon: 'inbox', meta: '#inbox' },
          { label: 'Open Remote Control', icon: 'terminal', meta: '#remote' },
          { label: 'Edit Scoping Rules', icon: 'shield-check', meta: '#spheres' },
        ],
      }),
    ]),
    panelCard('Workflow flowchart & insight cards', [
      workflowFlowchart({
        nodes: [
          { id: 't', kind: 'trigger', title: 'Write attempt', detail: 'Agent edits personal/*' },
          { id: 'c', kind: 'condition', title: 'Shared workspace', detail: 'Matches rule #2' },
          { id: 'a', kind: 'action', title: 'Require approval', detail: 'Notify phone & macOS' },
        ],
      }),
      insightCards({
        pages: [
          { title: 'Session events (example)', series: [{ label: 'Claude', values: [12, 18, 15, 28, 22, 34] }, { label: 'Codex', values: [6, 10, 14, 12, 20, 18] }] },
          { title: 'Approvals resolved (example)', series: [{ label: 'Approved', values: [4, 7, 6, 9, 11, 14] }] },
        ],
      }),
    ]),
    panelCard('Code block & fine-tune controls', [
      codeBlock({
        filename: 'policy.json',
        code: '{\n  "action": "require_approval",\n  "sphere": "personal"\n}',
        diffLines: [
          { kind: 'ctx', text: '{' },
          { kind: 'del', text: '  "action": "allow",' },
          { kind: 'add', text: '  "action": "require_approval",' },
          { kind: 'ctx', text: '  "sphere": "personal"' },
          { kind: 'ctx', text: '}' },
        ],
      }),
      fineTuneCard({
        title: 'Autonomy settings',
        controls: [
          { key: 'confirmWrites', label: 'Confirm outside worktree', type: 'switch', value: true },
          { key: 'timeoutSec', label: 'Gate timeout (s)', type: 'number', value: 60 },
        ],
      }),
    ]),
    panelCard('Agent screen, marble avatars & setup', [
      agentScreenCard({
        title: 'Claude Code',
        subtitle: 'Warp · example',
        status: 'working',
        previewLines: ['$ bun test', '39 pass, 0 fail', 'Ready for review.'],
      }),
      rowWrap(
        agentMarbleAvatar('claude', { size: 32, state: 'working' }),
        agentMarbleAvatar('codex', { size: 32 }),
        agentMarbleAvatar('grokbot', { size: 32 }),
        agentMarbleAvatar('muse', { size: 32 }),
      ),
      credentialSetupCard({
        fields: [
          { key: 'openai', label: 'OpenAI Key', prefix: 'sk-' },
          { key: 'anthropic', label: 'Anthropic Key', prefix: 'sk-ant-' },
        ],
      }),
    ]),
    panelCard('Plain-English scoping sentence', automationSentence({
      tokens: [
        { prefix: 'Always', kind: 'block', label: 'block', options: ['block', 'require approval', 'allow'] },
        { prefix: 'writes in', kind: 'scope', label: 'personal', options: ['personal', 'work', 'clients', 'projects'] },
        { prefix: 'for', kind: 'agent', label: 'all agents', options: ['all agents', 'Codex', 'Claude Code'] },
      ],
      suggestions: [{ label: 'matching acquisitions', kind: 'filter' }, { label: 'unless approved-summary', kind: 'allow' }],
      enabled: false,
    })),
  );
}

const richChatGallery = document.getElementById('rich-chat-gallery');
if (richChatGallery) {
  richChatGallery.append(
    panelCard('Verification & deploy status (KV + presentation header)', [
      renderRichText([
        '### Verification & Deploy Status',
        '- **Tests:** passed (`cargo test --workspace`, 45/45 web & IDE bridge, 129/129 iOS simulator).',
        '- **Local Mac:** ok on `cd10ab0` (`crates/engramd/src/transcript_watch.rs`).',
        '- **Physical iPhone:** installed (`databaseSequenceNumber: 24392`). Screen auto-locked before launch.',
        '- **Cloud Run:** pending `gcloud auth login` to activate the new revision.',
      ].join('\n'), {
        presentation: {
          source: 'jev',
          layout: 'status_report',
          label: 'Status report',
          tone: 'success',
          needsUserAction: true,
        },
      }),
    ]),
    panelCard('Typography, inline chips & safe links', [
      renderRichText([
        '# Heading level 1',
        '## Heading level 2',
        '### Heading level 3',
        '#### Heading level 4',
        'Plain text with **bold emphasis**, *non-italic emphasis*, ~~removed text~~, `inline_code()`, SHA `cd10ab0`, path `web/design-system.js:200`, and [Edith docs](https://engram.ani.computer) plus bare https://typesafe.ai.',
        '---',
        '> Multi-line blockquote explaining why we avoid italics and raw HTML inside transcripts.',
      ].join('\n')),
    ]),
    panelCard('Lists, nesting, ordered steps & checklists', [
      renderRichText([
        '- Top-level finding',
        '  - Nested root cause detail',
        '    - Deep trace reference',
        '',
        '1. Stop emitting `LiveProcess` as output text',
        '2. Discover `antigravity-cli` transcript paths',
        '3. Render every markdown block cleanly',
        '',
        '- [x] Filter Claude background spare workers',
        '- [x] Add `#rich-chat` design-system gallery',
        '- [ ] Pair desktop browser for live web steering',
      ].join('\n')),
    ]),
    panelCard('Code block, unified diff & table', [
      renderRichText([
        '```rust',
        'const VARIANTS: &[&str] = &["antigravity", "antigravity-cli"];',
        'discover_antigravity_transcript(&home, sid)',
        '```',
        '',
        '```diff',
        'diff --git a/crates/engramd/src/live_control.rs b/crates/engramd/src/live_control.rs',
        '@@ -2702,3 +2702,3 @@',
        '- let output = info.last_summary.as_deref().unwrap_or(&info.last_event);',
        '+ let text = sanitize_observed_summary(info.last_summary.as_deref()).unwrap_or_default();',
        '```',
        '',
        '| Surface | Status | Checks |',
        '| --- | :---: | ---: |',
        '| Web | Passed | 45 |',
        '| iOS Simulator | Passed | 129 |',
        '| Cloud Run | Pending | 0 |',
      ].join('\n')),
    ]),
    panelCard('GitHub-style callout alerts', [
      renderRichText([
        '> [!NOTE] Deterministic parsing runs locally in 0ms before any optional Jev request.',
        '',
        '> [!TIP] Use `structuredKv: true` to promote consecutive `**Key:** Value` bullets into a summary card.',
        '',
        '> [!IMPORTANT] Only `http:` and `https:` links are allowed; unsafe schemes render as plain text.',
        '',
        '> [!WARNING] Cloud Run revision activation waits for `gcloud auth login` on `ani@vibetm.ai`.',
        '',
        '> [!CAUTION] Never emit raw HTML or internal hook event names into user transcripts.',
      ].join('\n'), { compact: true }),
    ]),
    panelCard('Live activity loader, cross-agent feed & super-agent bar', [
      activityLoader('Running cargo test --workspace', { elapsed: '0:14' }),
      liveFeedStrip([
        { sessionId: 'demo-agy', label: 'Antigravity', phase: 'working', text: 'Compiling Metal refraction shaders', timeLabel: 'Now' },
        { sessionId: 'demo-cc', label: 'Claude Code', phase: 'waiting', text: 'Waiting for approval: cargo test', timeLabel: '1m' },
      ]),
      superAgentBar({
        state: 'confirmed',
        statusText: '2 working · 1 waiting',
        confirmedText: 'Sent to Antigravity · engram',
      }),
    ].filter(Boolean)),
    panelCard('Queued steer cards (Send now & Cancel)', (() => {
      const slot = document.createElement('div');
      slot.className = 'ds-stack';
      const mountInteractive = (statusBody, statusTitle = '') => {
        slot.replaceChildren(
          queuedSteerCard({
            steerId: 'demo-queued-1',
            body: 'What’s running?',
            statusBody,
            statusTitle,
            canSteer: true,
            onSendNow: () => mountInteractive('Sent now to Antigravity on your Mac'),
            onCancel: () => mountInteractive('Cancelled', 'cancelled'),
          }),
          queuedSteerCard({
            steerId: 'demo-sending-2',
            body: 'Skip the slow integration build and run unit tests',
            statusBody: 'Sending now…',
            canSteer: true,
          }),
          queuedSteerCard({
            steerId: 'demo-error-3',
            body: 'Run the snapshot suite',
            statusBody: 'Claude Code steering turn timed out — queued for next tool turn',
            isError: true,
            canSteer: true,
            onSendNow: () => mountInteractive('Sent now — delivering to Claude Code…'),
            onCancel: () => mountInteractive('Cancelled', 'cancelled'),
          }),
        );
      };
      mountInteractive('Queued for agent’s next tool turn');
      return slot;
    })()),
  );
}

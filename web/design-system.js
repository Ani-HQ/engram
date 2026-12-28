// Shared components. Fixed SVG nodes, text and local product marks:
// no markup parsing, arbitrary asset URLs or external hosts. Motion is opt-in.
// memoryOrbit, sticker, highlightArt and profileLayoutPreview are deprecated:
// kept only for current app callers; marketing pages must not use them.
export { enhanceSelect, observeSelects } from './select-control.js';
import { loadingIndicatorTree, loadingTreeElement } from './loading-pattern.js';

/** A branded indeterminate read; remove it when the owning request settles. */
export function loadingIndicator(options = {}) {
  return loadingTreeElement(loadingIndicatorTree(options));
}

/** Borderless product marks. Callers supply local mark nodes and readable names. */
export function logoList(items = [], { label = 'Products', variant = 'list' } = {}) {
  const list = document.createElement('ul');
  list.setAttribute('class', 'ds-logo-list');
  list.setAttribute('role', 'list');
  list.setAttribute('aria-label', label);
  if (variant === 'marks') list.setAttribute('data-variant', 'marks');
  for (const { key, label: name, mark } of items) {
    const item = document.createElement('li');
    if (key) item.setAttribute('data-logo-key', key);
    item.setAttribute('title', name);
    const image = document.createElement('span');
    image.setAttribute('class', 'ds-logo-list-mark');
    image.setAttribute('aria-hidden', 'true');
    if (mark) image.append(mark);
    const text = document.createElement('span');
    text.setAttribute('class', variant === 'marks' ? 'ds-sr-only' : 'ds-logo-list-name');
    text.textContent = name;
    item.append(image, text); list.append(item);
  }
  return list;
}
const namespace = 'http://www.w3.org/2000/svg';
const tones = new Set(['neutral', 'accent', 'lime', 'lilac', 'apricot', 'success', 'warning', 'danger', 'info']);
function node(tag, attrs = {}, text) {
  const element = document.createElementNS(namespace, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = String(text);
  return element;
}
function graphic(className, viewBox, label) {
  const svg = node('svg', { xmlns: namespace, viewBox, class: className, focusable: 'false', 'aria-hidden': label ? 'false' : 'true' });
  if (label) { svg.setAttribute('role', 'img'); svg.setAttribute('aria-label', String(label)); }
  return svg;
}
function text(svg, value, x, y, className = 'ds-motif-text', attrs = {}) { svg.append(node('text', { x, y, class: className, ...attrs }, value)); }

const orbitAgents = [
  { name: 'Claude', src: '/vendor/simple-icons/claude.svg', x: 104, y: 103, width: 148 },
  { name: 'OpenClaw', src: '/vendor/brands/openclaw.svg', x: 430, y: 40, width: 174 },
  { name: 'Grok Bot', src: '/vendor/brands/grok-bot.png', x: 546, y: 245, width: 164 },
  { name: 'Muse', src: '/vendor/brands/muse.svg', x: 278, y: 430, width: 130 },
  { name: 'Instinct', src: '/vendor/brands/instinct.png', x: 72, y: 383, width: 152 },
];

export function memoryOrbit({ label, className = '', compact = false, motion = 'none', agents = false } = {}) {
  const svg = graphic(['ds-orbit', agents ? 'ds-orbit--agents' : '', compact ? 'ds-orbit--compact' : '', motion === 'intro' ? 'ds-motif-intro' : '', className].filter(Boolean).join(' '), '0 0 720 520', label);
  const paths = node('g', { class: 'ds-motif-rings' });
  paths.append(node('rect', { x: 116, y: 86, width: 488, height: 348, rx: 8, class: 'ds-motif-track' }),
    node('path', { d: 'M190 272h84m172-20h42M360 156v34m0 140v38M190 292h42v98h230', class: 'ds-motif-line' }));
  const core = node('g', { class: 'ds-motif-core' });
  core.append(node('rect', { x: 274, y: 190, width: 172, height: 140, rx: 8, class: 'ds-motif-lime' }),
    node('rect', { x: 284, y: 200, width: 152, height: 120, rx: 4, class: 'ds-motif-track' }));
  text(core, 'shared', 360, 252, 'ds-motif-editorial', { 'text-anchor': 'middle' });
  text(core, 'memory', 360, 284, 'ds-motif-editorial', { 'text-anchor': 'middle', fill: 'var(--ds-accent)' });
  svg.append(paths, core);
  if (agents) {
    for (const [index, agent] of orbitAgents.entries()) {
      const pod = node('g', { class: 'ds-motif-node ds-motif-agent', 'data-order': index });
      pod.append(node('title', {}, agent.name),
        node('rect', { x: agent.x, y: agent.y, width: agent.width, height: 62, rx: 6, class: 'ds-motif-paper' }),
        node('rect', { x: agent.x + 11, y: agent.y + 11, width: 40, height: 40, rx: 5, fill: 'var(--ds-inverse)' }),
        node('image', { href: agent.src, x: agent.x + 16, y: agent.y + 16, width: 30, height: 30, preserveAspectRatio: 'xMidYMid meet', class: 'ds-motif-agent-mark' }));
      text(pod, agent.name, agent.x + 62, agent.y + 38, 'ds-motif-text');
      svg.append(pod);
    }
  } else {
    const labels = [
      { x: 55, y: 240, width: 135, title: 'Useful context', caption: 'CONTEXT' },
      { x: 488, y: 220, width: 177, title: 'Agreed decisions', caption: 'REMEMBER' },
      { x: 282, y: 368, width: 158, title: 'The next task', caption: 'RECALL' },
    ];
    for (const [index, item] of labels.entries()) {
      const card = node('g', { class: 'ds-motif-node', 'data-order': index });
      card.append(node('rect', { x: item.x, y: item.y, width: item.width, height: 68, rx: 6, class: 'ds-motif-paper' }));
      text(card, item.caption, item.x + 12, item.y + 23, 'ds-motif-mono');
      text(card, item.title, item.x + 12, item.y + 47); svg.append(card);
    }
    for (const [cx, cy] of [[274,272],[446,252],[360,190],[360,330]]) svg.append(node('circle', { cx, cy, r: 3, fill: 'var(--ds-accent)' }));
  }
  return svg;
}

export function statusBadge(value, { tone = 'neutral', className = '' } = {}) {
  const badge = document.createElement('span'); badge.className = ['ds-badge', typeof className === 'string' ? className : ''].filter(Boolean).join(' '); badge.dataset.tone = tones.has(tone) ? tone : 'neutral'; badge.textContent = String(value); return badge;
}

/** Compact, text-only evidence. Unknown values must be supplied as words, not zeroes. */
export function evidenceList(rows = [], { label = 'Recorded evidence' } = {}) {
  const list = document.createElement('dl'); list.setAttribute('class', 'ds-evidence-list'); list.setAttribute('aria-label', String(label));
  for (const item of rows) {
    const row = document.createElement('div'); row.setAttribute('class', 'ds-evidence-row');
    const term = document.createElement('dt'); term.textContent = String(item.label ?? '');
    const value = document.createElement('dd'); value.textContent = String(item.value ?? 'Not measured');
    if (item.note) { const note = document.createElement('small'); note.textContent = String(item.note); value.append(note); }
    row.append(term, value); list.append(row);
  }
  return list;
}

const stepStates = { todo: ['To do', 'neutral'], doing: ['In progress', 'info'], done: ['Done', 'success'], dropped: ['Dropped', 'neutral'] };
function recordSection(title, body) {
  const section = document.createElement('section'); section.setAttribute('class', 'ds-task-record-section');
  const heading = document.createElement('h4'); heading.textContent = title;
  section.append(heading, body); return section;
}
function textList(items, ordered = false) {
  const list = document.createElement(ordered ? 'ol' : 'ul'); list.setAttribute('class', 'ds-task-record-list'); list.setAttribute('role', 'list');
  for (const value of items) { const item = document.createElement('li'); item.textContent = String(value); list.append(item); }
  return list;
}

/** A saved task record, rendered as text only. Every field is agent-reported:
 * the owner keeps provenance, save time and the recheck boundary visible. */
export function taskRecord(record = {}, { headingLevel = 4 } = {}) {
  const root = document.createElement('div'); root.setAttribute('class', 'ds-task-record');
  const lead = (label, value, className) => {
    if (typeof value !== 'string' || !value) return null;
    const block = document.createElement('div'); block.setAttribute('class', `ds-task-record-lead ${className}`);
    const term = document.createElement('span'); term.setAttribute('class', 'ds-task-record-label'); term.textContent = label;
    const body = document.createElement('p'); body.textContent = value;
    block.append(term, body); return block;
  };
  for (const block of [lead('Next step', record.next, 'is-next'), lead('Objective', record.objective, 'is-objective')]) if (block) root.append(block);
  const plan = Array.isArray(record.plan) ? record.plan.filter(step => step && typeof step.step === 'string') : [];
  if (plan.length) {
    const list = document.createElement('ol'); list.setAttribute('class', 'ds-task-plan'); list.setAttribute('role', 'list');
    for (const step of plan) {
      const [label, tone] = stepStates[step.status] || stepStates.todo;
      const item = document.createElement('li'); item.setAttribute('class', 'ds-task-plan-step'); item.dataset.status = stepStates[step.status] ? step.status : 'todo';
      const copy = document.createElement('span'); copy.setAttribute('class', 'ds-task-plan-text'); copy.textContent = step.step;
      item.append(copy, statusBadge(label, { tone })); list.append(item);
    }
    root.append(recordSection('Plan', list));
  }
  const decisions = Array.isArray(record.decisions) ? record.decisions.filter(item => item && typeof item.text === 'string') : [];
  if (decisions.length) {
    const list = document.createElement('ul'); list.setAttribute('class', 'ds-task-record-list'); list.setAttribute('role', 'list');
    for (const decision of decisions) {
      const item = document.createElement('li'); item.textContent = decision.text;
      if (typeof decision.why === 'string' && decision.why) { const why = document.createElement('small'); why.textContent = `Why: ${decision.why}`; item.append(why); }
      list.append(item);
    }
    root.append(recordSection('Decisions', list));
  }
  for (const [key, title] of [['blockers', 'Blockers'], ['constraints', 'Constraints'], ['questions', 'Open questions']]) {
    const items = Array.isArray(record[key]) ? record[key].filter(item => typeof item === 'string' && item) : [];
    if (items.length) root.append(recordSection(title, textList(items)));
  }
  const refs = Array.isArray(record.refs) ? record.refs : [];
  const refText = ref => ref?.kind === 'memory' ? `Memory · ${ref.slug}${ref.version ? ` · ${ref.version.slice(0, 12)}` : ''}` : ref?.kind === 'url' ? ref.url : ref?.kind === 'path' ? `File · ${ref.path}` : ref?.kind === 'commit' ? `Commit · ${ref.sha}` : null;
  const refItems = refs.map(refText).filter(Boolean);
  if (refItems.length) root.append(recordSection('References', textList(refItems)));
  const level = Math.min(6, Math.max(2, Number(headingLevel) || 4));
  if (level !== 4) for (const heading of root.querySelectorAll('h4')) { const next = document.createElement(`h${level}`); next.textContent = heading.textContent; heading.replaceWith(next); }
  return root;
}

/** Readable status copy, with an optional decorative sheen for fresh work only. */
export function statusText(label, { active = false, className = '' } = {}) {
  const value = String(label);
  const text = document.createElement('span');
  text.setAttribute('class', ['ds-status-text', typeof className === 'string' ? className : ''].filter(Boolean).join(' '));
  text.setAttribute('data-active', String(active === true));
  text.setAttribute('data-motion-paused', 'true');
  const copy = document.createElement('span'); copy.setAttribute('class', 'ds-status-copy'); copy.textContent = value;
  const sheen = document.createElement('span'); sheen.setAttribute('class', 'ds-status-sheen'); sheen.setAttribute('aria-hidden', 'true');
  const shine = document.createElement('span'); shine.setAttribute('class', 'ds-status-shine'); shine.setAttribute('data-text', value);
  sheen.append(shine); text.append(copy, sheen);
  return text;
}

const publicProfilePhoto = /^\/api\/public\/activity\/(?=[a-z0-9-]{3,48}\/photo\.png)[a-z0-9]+(?:-[a-z0-9]+)*\/photo\.png\?v=[a-f0-9]{64}$/;
const draftProfilePhoto = /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/;
/** A human profile identity. The local memory bloom is a fallback, never a status. */
export function profileAvatar({ src = '', label = 'Profile photo', size = 'md' } = {}) {
  const avatar = document.createElement('span');
  avatar.setAttribute('class', 'ds-profile-avatar');
  avatar.setAttribute('data-size', ['sm', 'md', 'lg'].includes(size) ? size : 'md');
  avatar.setAttribute('data-state', 'empty');
  avatar.setAttribute('role', 'img');
  avatar.setAttribute('aria-label', typeof label === 'string' && label.trim() ? label : 'Profile photo');
  const bloom = graphic('ds-profile-avatar-fallback', '0 0 112 112');
  bloom.append(node('circle', { cx: 56, cy: 56, r: 39, class: 'ds-profile-avatar-halo' }),
    node('circle', { cx: 56, cy: 56, r: 23, class: 'ds-profile-avatar-core' }));
  for (const rotation of [-30, 30, 90]) bloom.append(node('ellipse', { cx: 56, cy: 56, rx: 33, ry: 13, transform: `rotate(${rotation} 56 56)`, class: 'ds-profile-avatar-orbit' }));
  bloom.append(node('path', { d: 'M56 49 63 56 56 63 49 56Z', class: 'ds-profile-avatar-seed' }),
    node('circle', { cx: 84.6, cy: 39.5, r: 2.5, class: 'ds-profile-avatar-seed' }),
    node('circle', { cx: 27.4, cy: 72.5, r: 2.5, class: 'ds-profile-avatar-seed' }));
  avatar.append(bloom);
  // Only the bounded local upload pipeline can supply images. No remote tracking,
  // SVG, object URL, HTML parsing or third-party image fallback is allowed here.
  if (typeof src !== 'string' || src.length > 700_000 || !(publicProfilePhoto.test(src) || draftProfilePhoto.test(src))) return avatar;
  const image = document.createElement('img');
  image.setAttribute('class', 'ds-profile-avatar-image');
  image.setAttribute('alt', ''); image.setAttribute('aria-hidden', 'true');
  image.setAttribute('width', '112'); image.setAttribute('height', '112');
  image.setAttribute('decoding', 'async'); image.setAttribute('draggable', 'false');
  avatar.setAttribute('data-state', 'loading');
  image.addEventListener('load', () => avatar.setAttribute('data-state', 'ready'), { once: true });
  image.addEventListener('error', () => { avatar.setAttribute('data-state', 'error'); image.hidden = true; }, { once: true });
  image.setAttribute('src', src); avatar.append(image);
  return avatar;
}

/** A resource identity with a locally rendered mark. Text never becomes markup. */
export function resourceChip(value, { visual, trailing, onClick, title, actionLabel, disabled = false } = {}) {
  const interactive = typeof onClick === 'function';
  const chip = document.createElement(interactive ? 'button' : 'span');
  chip.className = 'ds-resource-chip';
  chip.setAttribute('title', String(title || value));
  if (interactive) {
    chip.setAttribute('type', 'button'); chip.disabled = Boolean(disabled);
    if (actionLabel) chip.setAttribute('aria-label', String(actionLabel));
    chip.addEventListener('click', onClick);
  }
  if (visual instanceof Node) {
    const mark = document.createElement('span'); mark.className = 'ds-resource-chip-mark'; mark.setAttribute('aria-hidden', 'true'); mark.append(visual); chip.append(mark);
  }
  const label = document.createElement('span'); label.className = 'ds-resource-chip-label'; label.textContent = String(value); chip.append(label);
  if (trailing instanceof Node) { trailing.setAttribute('aria-hidden', 'true'); chip.append(trailing); }
  return chip;
}

export function sticker(value, { tone = 'lime', tilt = 'left' } = {}) {
  const badge = statusBadge(value, { tone }); badge.className = `ds-sticker${['left', 'right'].includes(tilt) ? ` ds-sticker--${tilt}` : ''}`; return badge;
}

const progressFills = new WeakMap();
/** Measured work uses a value; unknown-duration work deliberately omits it. */
export function progressBar({ label = 'Progress', value, max = 100, valueText, className = '' } = {}) {
  const bar = document.createElement('div');
  bar.setAttribute('class', ['ds-progress', typeof className === 'string' ? className : ''].filter(Boolean).join(' '));
  bar.setAttribute('role', 'progressbar');
  const fill = document.createElement('span'); fill.setAttribute('class', 'ds-progress-fill'); fill.setAttribute('aria-hidden', 'true');
  bar.append(fill); progressFills.set(bar, fill);
  return setProgress(bar, { label, value, max, valueText });
}

export function setProgress(bar, { label = 'Progress', value, max = 100, valueText } = {}) {
  if (!bar) return bar;
  const measured = typeof value === 'number' && Number.isFinite(value);
  const total = typeof max === 'number' && Number.isFinite(max) && max > 0 ? max : 100;
  const current = measured ? Math.min(total, Math.max(0, value)) : null;
  bar.setAttribute('aria-label', String(label || 'Progress'));
  bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(total));
  bar.setAttribute('aria-busy', String(!measured)); bar.setAttribute('data-indeterminate', String(!measured));
  if (measured) bar.setAttribute('aria-valuenow', String(current));
  else bar.removeAttribute?.('aria-valuenow');
  if (typeof valueText === 'string' && valueText) bar.setAttribute('aria-valuetext', valueText);
  else bar.removeAttribute?.('aria-valuetext');
  const fill = progressFills.get(bar) || bar.querySelector?.('.ds-progress-fill');
  // Direct CSSOM assignment preserves the existing CSP: no inline style string
  // or dynamic stylesheet is parsed. The only value is a bounded numeric ratio.
  if (fill?.style) {
    if (measured) fill.style.transform = `scaleX(${current / total})`;
    else fill.style.removeProperty('transform');
  }
  return bar;
}

/** A labeled pending read. Its request owner replaces it on success or failure. */
export function loadingState({ label = 'Loading…', description = '', compact = false, lines = 0 } = {}) {
  const wrapper = document.createElement('div'); wrapper.setAttribute('class', 'ds-loading');
  wrapper.setAttribute('role', 'status'); wrapper.setAttribute('aria-live', 'polite'); wrapper.setAttribute('aria-busy', 'true');
  wrapper.setAttribute('data-compact', String(Boolean(compact)));
  const spinner = document.createElement('span'); spinner.setAttribute('class', 'ds-spinner'); spinner.setAttribute('aria-hidden', 'true');
  const body = document.createElement('div'); body.setAttribute('class', 'ds-loading-body');
  const title = document.createElement('span'); title.setAttribute('class', 'ds-loading-label'); title.textContent = String(label); body.append(title);
  if (description) { const detail = document.createElement('span'); detail.setAttribute('class', 'ds-loading-description'); detail.textContent = String(description); body.append(detail); }
  wrapper.append(spinner, body);
  if (!compact) wrapper.append(progressBar({ label: String(label), valueText: 'Waiting for the current request.' }));
  const lineCount = Number.isInteger(lines) ? Math.min(5, Math.max(0, lines)) : 0;
  if (!compact && lineCount) {
    const scaffold = document.createElement('div'); scaffold.setAttribute('class', 'ds-loading-lines'); scaffold.setAttribute('aria-hidden', 'true');
    for (let index = 0; index < lineCount; index++) { const line = document.createElement('span'); line.setAttribute('class', 'ds-skeleton'); scaffold.append(line); }
    wrapper.append(scaffold);
  }
  return wrapper;
}

/** One observer pair per live surface; dispose when that surface unmounts. */
export function observeLoadingMotion(root = document) {
  if (!root?.querySelectorAll || typeof IntersectionObserver !== 'function') return () => {};
  const targets = new Map();
  let disposed = false, queued = false;
  const pause = (target, visible) => {
    target.setAttribute('data-motion-paused', String(document.hidden || !visible));
  };
  const observer = new IntersectionObserver(entries => {
    for (const entry of entries) if (targets.has(entry.target)) {
      targets.set(entry.target, entry.isIntersecting); pause(entry.target, entry.isIntersecting);
    }
  });
  const scan = () => {
    queued = false; if (disposed) return;
    const selector = [
      '.ds-spinner',
      '.ds-spin',
      '.ds-skeleton',
      '.ds-skeleton-row',
      '.ds-pixel-loader',
      '.ds-orbit-loader',
      '.ds-placeholder-surface',
      '.ds-progress[data-indeterminate="true"]',
      '.ds-progress-ring[data-indeterminate="true"]',
      '.ds-status-text[data-active="true"]',
      '.ds-live-signal[data-active="true"]',
      '.ds-shimmer-text[data-active="true"]',
      '.ds-status-pill[data-live="true"]',
    ].join(', ');
    const found = new Set(root.querySelectorAll(selector));
    if (root.matches?.(selector)) found.add(root);
    for (const target of targets.keys()) if (!found.has(target)) { observer.unobserve(target); targets.delete(target); target.removeAttribute('data-motion-paused'); }
    for (const target of found) if (!targets.has(target)) { targets.set(target, false); pause(target, false); observer.observe(target); }
  };
  const changed = () => { if (!queued) { queued = true; queueMicrotask(scan); } };
  const mutation = typeof MutationObserver === 'function' ? new MutationObserver(changed) : null;
  mutation?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-indeterminate', 'data-active', 'data-live', 'aria-busy'] });
  const visibility = () => { for (const [target, visible] of targets) pause(target, visible); };
  document.addEventListener('visibilitychange', visibility); scan();
  return () => { disposed = true; observer.disconnect(); mutation?.disconnect(); document.removeEventListener('visibilitychange', visibility); for (const target of targets.keys()) target.removeAttribute('data-motion-paused'); targets.clear(); };
}

/** Static geometry for an explicitly illustrative highlight, never activity. */
export function highlightArt({ variant = 'orbit', label } = {}) {
  const safeVariant = ['orbit', 'grid', 'layers'].includes(variant) ? variant : 'orbit';
  const svg = graphic(`ds-highlight-art ds-highlight-art--${safeVariant}`, '0 0 480 220', label);
  const attrs = { fill: 'none', stroke: 'var(--ds-line-strong)', 'stroke-width': 1 };
  if (safeVariant === 'orbit') {
    svg.append(node('circle', { cx: 240, cy: 110, r: 57, fill: 'var(--ds-accent-muted)', stroke: 'var(--ds-line-strong)' }),
      node('ellipse', { cx: 240, cy: 110, rx: 122, ry: 42, transform: 'rotate(-18 240 110)', ...attrs }),
      node('ellipse', { cx: 240, cy: 110, rx: 85, ry: 76, transform: 'rotate(24 240 110)', ...attrs }),
      node('circle', { cx: 125, cy: 130, r: 5, fill: 'var(--ds-accent)' }),
      node('circle', { cx: 314, cy: 66, r: 4, fill: 'var(--ds-muted)' }));
  } else if (safeVariant === 'grid') {
    for (let index = 0; index < 7; index++) svg.append(node('path', { d: `M${132 + index * 36} 36v148`, ...attrs }));
    for (let index = 0; index < 5; index++) svg.append(node('path', { d: `M132 ${36 + index * 36}h216`, ...attrs }));
    svg.append(node('rect', { x: 204, y: 72, width: 72, height: 72, rx: 5, fill: 'var(--ds-accent-muted)', stroke: 'var(--ds-accent)' }),
      node('circle', { cx: 240, cy: 108, r: 17, fill: 'none', stroke: 'var(--ds-accent)' }));
  } else {
    for (const [x, y, rotate, fill] of [[142, 75, -13, 'var(--ds-surface-soft)'], [163, 57, -5, 'var(--ds-paper)'], [182, 41, 6, 'var(--ds-accent-muted)']]) svg.append(node('rect', { x, y, width: 156, height: 116, rx: 7, transform: `rotate(${rotate} ${x + 78} ${y + 58})`, fill, stroke: 'var(--ds-line-strong)' }));
    svg.append(node('path', { d: 'M208 81h81m-81 17h62m-62 17h74', stroke: 'var(--ds-accent)', 'stroke-width': 2, 'stroke-linecap': 'round' }));
  }
  return svg;
}

/** Local structural thumbnails. No sample names, metrics, or activity claims. */
export function profileLayoutPreview(layout = 'studio') {
  const studio = layout !== 'field-notes';
  const svg = graphic('ds-layout-preview', '0 0 320 190');
  const rect = (x, y, width, height, fill = 'var(--ds-line)', extra = {}) => node('rect', { x, y, width, height, rx: 3, fill, ...extra });
  svg.append(rect(12, 12, 296, 166, 'var(--ds-paper)', { rx: 8, stroke: 'var(--ds-line-strong)' }),
    node('circle', { cx: 35, cy: 32, r: 8, fill: 'var(--ds-surface-soft)' }), rect(50, 25, 90, 5, 'var(--ds-line-strong)'), rect(50, 36, 67, 4), rect(244, 25, 47, 13, 'var(--ds-accent-muted)'));
  if (studio) {
    svg.append(rect(27, 59, 128, 58, 'var(--ds-surface)', { stroke: 'var(--ds-line)' }), rect(165, 59, 128, 58, 'var(--ds-surface)', { stroke: 'var(--ds-line)' }),
      node('circle', { cx: 91, cy: 88, r: 18, fill: 'var(--ds-accent-muted)', stroke: 'var(--ds-line-strong)' }),
      node('ellipse', { cx: 91, cy: 88, rx: 32, ry: 9, transform: 'rotate(-20 91 88)', fill: 'none', stroke: 'var(--ds-accent)' }),
      rect(202, 72, 48, 29, 'var(--ds-surface-soft)', { transform: 'rotate(-10 226 87)', stroke: 'var(--ds-line-strong)' }),
      rect(210, 76, 48, 29, 'var(--ds-accent-muted)', { transform: 'rotate(6 234 91)', stroke: 'var(--ds-line-strong)' }));
    for (let index = 0; index < 7; index++) svg.append(rect(28 + index * 38, 135, 27, 25, index === 3 ? 'var(--ds-accent-muted)' : 'var(--ds-surface-soft)'));
  } else {
    svg.append(rect(27, 57, 97, 92, 'var(--ds-surface)', { stroke: 'var(--ds-line)' }),
      node('circle', { cx: 75, cy: 103, r: 27, fill: 'var(--ds-accent-muted)', stroke: 'var(--ds-line-strong)' }),
      node('ellipse', { cx: 75, cy: 103, rx: 37, ry: 12, transform: 'rotate(-20 75 103)', fill: 'none', stroke: 'var(--ds-accent)' }),
      rect(139, 63, 148, 8, 'var(--ds-line-strong)'), rect(139, 83, 121, 5), rect(139, 96, 145, 5), rect(139, 109, 131, 5), rect(139, 129, 75, 15, 'var(--ds-accent-muted)'), rect(28, 163, 262, 4));
  }
  return svg;
}

// ── Identity and motion ──────────────────────────────────────────────────────
const presences = new Set(['recent', 'working', 'quiet', 'reconnect']);
const markSizes = new Set(['xs', 'sm', 'md', 'lg', 'xl']);
/** A product or agent mark in a tile. `content` is a node from visualIcon()/icon().
 * Presence is a display of connection state the caller already knows; it never
 * claims work happened. 'working' animates only while a report is running. */
export function identityMark(content, { size = 'md', presence = '', label = '', className = '' } = {}) {
  const mark = document.createElement('span');
  mark.setAttribute('class', ['ds-mark', typeof className === 'string' ? className : ''].filter(Boolean).join(' '));
  mark.setAttribute('data-size', markSizes.has(size) ? size : 'md');
  if (presences.has(presence)) mark.setAttribute('data-presence', presence);
  if (label) { mark.setAttribute('role', 'img'); mark.setAttribute('aria-label', String(label)); mark.title = String(label); }
  else mark.setAttribute('aria-hidden', 'true');
  if (content instanceof Node) mark.append(content);
  return mark;
}

/** A compact live-activity pill: three vertical equalizer bars beside visible words.
 * Animates only while active === true and stops under reduced motion or offscreen. */
export function liveSignal(label = 'Live', { active = true, compact = false, title = '', className = '' } = {}) {
  const tag = document.createElement('span');
  tag.setAttribute('class', ['ds-live-tag', 'ds-live-signal', compact ? 'ds-live-signal--compact' : '', typeof className === 'string' ? className : ''].filter(Boolean).join(' '));
  tag.setAttribute('data-active', String(active === true));
  if (title) tag.setAttribute('title', String(title));
  const bars = document.createElement('span');
  bars.setAttribute('class', 'ds-live-bars');
  bars.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index++) {
    const bar = document.createElement('span');
    bar.setAttribute('class', 'ds-live-bar');
    bars.append(bar);
  }
  const words = document.createElement('span');
  words.setAttribute('class', 'ds-live-words');
  words.textContent = String(label || 'Live');
  tag.append(bars, words);
  return tag;
}

/** A row of overlapping marks, e.g. the agents that contributed to one activity. */
export function markStack(marks = [], { max = 3, label = '' } = {}) {
  const stack = document.createElement('span'); stack.setAttribute('class', 'ds-mark-stack');
  if (label) { stack.setAttribute('role', 'img'); stack.setAttribute('aria-label', String(label)); }
  for (const mark of marks.slice(0, max)) stack.append(mark);
  if (marks.length > max) { const more = document.createElement('span'); more.setAttribute('class', 'ds-mark ds-mark-more'); more.setAttribute('data-size', marks[0]?.getAttribute('data-size') || 'sm'); more.textContent = `+${marks.length - max}`; stack.append(more); }
  return stack;
}

/** An empty state with a quiet graphic: one icon in a glowing tile with orbit dots. */
export function emptyState({ glyph, title, description = '', action = null, variant = '', className = '' } = {}) {
  const wrapper = document.createElement('div'); wrapper.setAttribute('class', ['ds-empty', className].filter(Boolean).join(' '));
  if (variant) wrapper.setAttribute('data-variant', String(variant));
  const art = document.createElement('div'); art.setAttribute('class', 'ds-empty-art'); art.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 3; index++) { const dot = document.createElement('span'); dot.setAttribute('class', 'ds-empty-orbit'); art.append(dot); }
  const tile = document.createElement('span'); tile.setAttribute('class', 'ds-empty-tile'); if (glyph instanceof Node) tile.append(glyph); art.append(tile);
  const heading = document.createElement('h2'); heading.setAttribute('class', 'ds-empty-title'); heading.textContent = String(title || '');
  wrapper.append(art, heading);
  if (description) { const copy = document.createElement('p'); copy.setAttribute('class', 'ds-empty-description'); copy.textContent = String(description); wrapper.append(copy); }
  if (action instanceof Node) wrapper.append(action);
  return wrapper;
}

/** Stagger the entrance of a container's children (first 24). CSS handles reduced motion. */
export function staggerIn(container, selector = ':scope > *') {
  if (typeof container?.querySelectorAll !== 'function') return container;
  container.classList?.add('ds-stagger');
  [...container.querySelectorAll(selector)].slice(0, 24).forEach((child, index) => child.style.setProperty('--ds-i', String(index)));
  return container;
}

/** Briefly highlight elements that are new since the last render, e.g. live activity. */
export function flashNew(elements = []) {
  for (const element of elements) {
    if (typeof element?.classList?.add !== 'function') continue;
    element.classList.remove('ds-flash'); void element.offsetWidth; element.classList.add('ds-flash');
    element.addEventListener('animationend', () => element.classList.remove('ds-flash'), { once: true });
  }
}

// ── Data display ─────────────────────────────────────────────────────────────
// Static charts and tables for real counts the caller supplies. No invented
// data, no animation, no markup parsing. Values stay readable as text.
const ratio = (value, max) => (max > 0 && Number.isFinite(value) ? Math.min(1, Math.max(0, value / max)) : 0);
const count = value => (Number.isFinite(value) ? new Intl.NumberFormat().format(value) : '0');

/** Decorative, independently scaled activity bands inside one day control.
 * The owner supplies exact counts in the control's accessible name and caption.
 * Omitted series are absent; a null level means unavailable, never zero. */
export function contributionBands(rows = []) {
  const series = ['coding', 'engram', 'tokens'];
  const selected = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row && series.includes(row.series) && !selected.has(row.series)) selected.set(row.series, row);
  }
  const bands = document.createElement('span');
  bands.setAttribute('class', 'ds-activity-bands');
  bands.setAttribute('aria-hidden', 'true');
  for (const key of series) {
    const row = selected.get(key);
    if (!row) continue;
    const band = document.createElement('span');
    band.setAttribute('class', 'ds-activity-band');
    band.setAttribute('data-series', key);
    if (Number.isFinite(row.level)) band.setAttribute('data-level', String(Math.max(0, Math.min(4, Math.round(row.level)))));
    else band.setAttribute('data-unavailable', 'true');
    bands.append(band);
  }
  return bands;
}

/** A daily column chart. `points` are `{ label, value, title }` in order; `title`
 * is the full accessible description of one column, e.g. "4 Nov: 12 views". */
export function columnChart(points = [], { label = 'Chart', startLabel = '', endLabel = '' } = {}) {
  const figure = document.createElement('figure'); figure.setAttribute('class', 'ds-column-chart');
  const list = document.createElement('ol'); list.setAttribute('class', 'ds-column-chart-columns'); list.setAttribute('role', 'list'); list.setAttribute('aria-label', String(label));
  const max = Math.max(0, ...points.map(point => Number(point.value) || 0));
  for (const point of points) {
    const item = document.createElement('li'); item.setAttribute('class', 'ds-column');
    const text = String(point.title || `${point.label}: ${count(Number(point.value))}`);
    item.title = text;
    const bar = document.createElement('span'); bar.setAttribute('class', 'ds-column-fill'); bar.setAttribute('aria-hidden', 'true');
    bar.style.setProperty('--ds-column-ratio', String(ratio(Number(point.value), max)));
    if (Number(point.value) > 0) item.setAttribute('data-filled', 'true');
    const sr = document.createElement('span'); sr.setAttribute('class', 'ds-sr-only'); sr.textContent = text;
    item.append(bar, sr); list.append(item);
  }
  figure.append(list);
  if (startLabel || endLabel) {
    const axis = document.createElement('figcaption'); axis.setAttribute('class', 'ds-column-chart-axis'); axis.setAttribute('aria-hidden', 'true');
    const start = document.createElement('span'); start.textContent = String(startLabel);
    const end = document.createElement('span'); end.textContent = String(endLabel);
    axis.append(start, end); figure.append(axis);
  }
  return figure;
}

/** Labeled horizontal bars: `rows` are `{ label, value, note }`. Each bar is
 * scaled to `max` (default: the largest value), and the value is always text. */
export function barList(rows = [], { label = 'Values', max } = {}) {
  const list = document.createElement('ol'); list.setAttribute('class', 'ds-bar-list'); list.setAttribute('role', 'list'); list.setAttribute('aria-label', String(label));
  const top = Number.isFinite(max) ? max : Math.max(0, ...rows.map(row => Number(row.value) || 0));
  for (const row of rows) {
    const item = document.createElement('li'); item.setAttribute('class', 'ds-bar-row');
    const name = document.createElement('span'); name.setAttribute('class', 'ds-bar-label'); name.textContent = String(row.label ?? ''); name.title = String(row.label ?? '');
    const track = document.createElement('span'); track.setAttribute('class', 'ds-bar-track'); track.setAttribute('aria-hidden', 'true');
    const fill = document.createElement('span'); fill.setAttribute('class', 'ds-bar-fill'); fill.style.setProperty('--ds-bar-ratio', String(ratio(Number(row.value), top)));
    track.append(fill);
    const value = document.createElement('span'); value.setAttribute('class', 'ds-bar-value'); value.textContent = count(Number(row.value));
    item.append(name, track, value);
    if (row.note) { const note = document.createElement('span'); note.setAttribute('class', 'ds-bar-note'); note.textContent = String(row.note); item.append(note); }
    list.append(item);
  }
  return list;
}

/** A data table. `columns` are `{ key, label, numeric }`; cells are text or a
 * caller-made Node. The wrapper scrolls sideways on narrow screens. */
export function dataTable({ caption = '', columns = [], rows = [] } = {}) {
  const wrap = document.createElement('div'); wrap.setAttribute('class', 'ds-table-wrap'); wrap.setAttribute('role', 'region'); wrap.setAttribute('tabindex', '0');
  wrap.setAttribute('aria-label', String(caption || 'Table'));
  const table = document.createElement('table'); table.setAttribute('class', 'ds-table');
  if (caption) { const node = document.createElement('caption'); node.setAttribute('class', 'ds-sr-only'); node.textContent = String(caption); table.append(node); }
  const head = document.createElement('thead'), headRow = document.createElement('tr');
  for (const column of columns) { const th = document.createElement('th'); th.setAttribute('scope', 'col'); th.textContent = String(column.label); if (column.numeric) th.setAttribute('data-numeric', 'true'); headRow.append(th); }
  head.append(headRow);
  const body = document.createElement('tbody');
  for (const row of rows) {
    const tr = document.createElement('tr');
    for (const column of columns) {
      const td = document.createElement('td'); const cell = row[column.key];
      if (column.numeric) { td.setAttribute('data-numeric', 'true'); td.textContent = typeof cell === 'number' ? count(cell) : String(cell ?? ''); }
      else if (cell instanceof Node) td.append(cell); else td.textContent = String(cell ?? '');
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(head, body); wrap.append(table);
  return wrap;
}

// ── App shell (dashboard grammar) ────────────────────────────────────────────
// Pills, toasts, route progress, banners and a command palette. Text only, no
// markup parsing; icons come from the caller (icon()) so this module stays dependency-free.
const pillTones = new Set(['neutral', 'accent', 'warning', 'danger', 'success']);
/** A small uppercase pill for a fixed category ("Team", "New", "Read only"). Never a status claim. */
export function pill(text, { tone = 'neutral', className = '' } = {}) {
  const node = document.createElement('span');
  node.setAttribute('class', ['ds-pill', className].filter(Boolean).join(' '));
  node.setAttribute('data-tone', pillTones.has(tone) ? tone : 'neutral');
  node.textContent = String(text);
  return node;
}

let toastRegion = null;
function region() {
  if (toastRegion?.isConnected) return toastRegion;
  toastRegion = document.createElement('div');
  toastRegion.setAttribute('class', 'ds-toast-region');
  toastRegion.setAttribute('role', 'region'); toastRegion.setAttribute('aria-label', 'Notifications');
  document.body.append(toastRegion);
  return toastRegion;
}
/** Measure each toast so a hovered stack fans out to its real heights. */
function layoutToasts(host) {
  let offset = 0;
  for (const item of host.children) { item.style.setProperty('--ds-toast-offset', `${offset}px`); offset += item.offsetHeight + 8; }
}
/**
 * Top-right toast. tone: success | danger | info | pending. Optional action { label, run }.
 * Max three on screen, stacked; hovering the stack fans it out. Returns dismiss(),
 * which also has update({ message, tone, glyph, duration }) to change the toast in place.
 */
export function showToast(message, { tone = 'success', glyph = null, action = null, duration = 4200 } = {}) {
  const host = region();
  const item = document.createElement('div');
  item.setAttribute('class', 'ds-toast-item'); item.setAttribute('data-tone', tone);
  item.setAttribute('role', tone === 'danger' ? 'alert' : 'status');
  const mark = document.createElement('span'); mark.setAttribute('class', 'ds-toast-icon');
  if (glyph instanceof Node) mark.append(glyph); else mark.hidden = true;
  item.append(mark);
  const text = document.createElement('span'); text.setAttribute('class', 'ds-toast-text'); text.textContent = String(message); item.append(text);
  const dismiss = () => { if (!item.isConnected) return; item.setAttribute('data-leaving', 'true'); setTimeout(() => { item.remove(); if (host.isConnected) layoutToasts(host); }, 200); };
  if (action?.label && typeof action.run === 'function') {
    const control = document.createElement('button'); control.type = 'button'; control.setAttribute('class', 'ds-toast-action'); control.textContent = String(action.label);
    control.addEventListener('click', () => { action.run(); dismiss(); }); item.append(control);
  }
  const close = document.createElement('button'); close.type = 'button'; close.setAttribute('class', 'ds-toast-close'); close.setAttribute('aria-label', 'Dismiss notification'); close.textContent = '×';
  close.addEventListener('click', dismiss); item.append(close);
  const bar = document.createElement('span'); bar.setAttribute('class', 'ds-toast-timer'); bar.setAttribute('aria-hidden', 'true'); bar.style.setProperty('--ds-toast-duration', `${Math.max(1000, duration)}ms`); item.append(bar);
  host.prepend(item);
  while (host.children.length > 3) host.lastElementChild.remove();
  layoutToasts(host);
  let timer = tone === 'pending' ? 0 : setTimeout(dismiss, duration);
  item.addEventListener('pointerenter', () => { clearTimeout(timer); item.setAttribute('data-paused', 'true'); });
  item.addEventListener('pointerleave', () => { item.removeAttribute('data-paused'); if (item.dataset.tone !== 'pending') timer = setTimeout(dismiss, 1600); });
  dismiss.update = (next = {}) => {
    if (!item.isConnected) return;
    const nextTone = next.tone || item.dataset.tone;
    item.setAttribute('data-tone', nextTone); item.setAttribute('role', nextTone === 'danger' ? 'alert' : 'status');
    if (next.message !== undefined) text.textContent = String(next.message);
    if (next.glyph instanceof Node) { mark.replaceChildren(next.glyph); mark.hidden = false; }
    item.removeAttribute('data-swapped'); void item.offsetWidth; item.setAttribute('data-swapped', 'true');
    clearTimeout(timer);
    if (nextTone !== 'pending') {
      const wait = Math.max(1000, next.duration ?? duration);
      bar.style.setProperty('--ds-toast-duration', `${wait}ms`);
      bar.getAnimations().forEach(animation => { animation.cancel(); animation.play(); });
      timer = setTimeout(dismiss, wait);
    }
    layoutToasts(host);
  };
  return dismiss;
}

/**
 * One toast that follows a real operation: pending while it runs, then success or
 * failure in place. Returns the promise's own result or rejection.
 */
export async function toastPromise(promise, { pending = 'Working…', success = 'Done', failure = 'Something went wrong', glyphs = {} } = {}) {
  const toast = showToast(pending, { tone: 'pending', glyph: glyphs.pending || null });
  try {
    const value = await promise;
    toast.update({ tone: 'success', message: typeof success === 'function' ? success(value) : success, glyph: glyphs.success });
    return value;
  } catch (error) {
    toast.update({ tone: 'danger', message: typeof failure === 'function' ? failure(error) : failure, glyph: glyphs.failure });
    throw error;
  }
}

/**
 * Add one indicator that glides to the selected child of a tab or segment set.
 * variant 'pill' fills behind the item; 'underline' draws the mint tab rule.
 * Selection is read from aria-pressed, aria-selected, aria-current or data-active.
 * key remembers the last position, so a set rebuilt by a render still glides
 * from the old selection. offset moves the underline below each item's bottom.
 * Returns a disconnect function.
 */
const slidePositions = new Map();
export function slidingIndicator(container, { variant = 'pill', selector = ':scope > *', key = '', offset = 4 } = {}) {
  // Progressive enhancement: without a real DOM (tests, very old browsers) the set keeps its own selected style.
  if (typeof Element === 'undefined' || typeof MutationObserver !== 'function' || typeof requestAnimationFrame !== 'function' || !(container instanceof Element) || container.querySelector(':scope > .ds-slide-indicator')) return () => {};
  const indicator = document.createElement('span');
  indicator.setAttribute('class', 'ds-slide-indicator'); indicator.setAttribute('aria-hidden', 'true');
  if (variant === 'underline') indicator.setAttribute('data-variant', 'underline');
  container.classList.add('ds-slide-host'); container.setAttribute('data-slide', variant);
  container.prepend(indicator);
  const setBox = box => { for (const [name, value] of Object.entries(box)) indicator.style.setProperty(`--ds-slide-${name}`, `${value}px`); };
  const remembered = key && slidePositions.get(key);
  if (remembered) { setBox(remembered); indicator.setAttribute('data-ready', 'true'); }
  const selected = () => [...container.querySelectorAll(selector)].find(item => item !== indicator && (item.getAttribute('aria-pressed') === 'true' || item.getAttribute('aria-selected') === 'true' || item.getAttribute('aria-current') === 'page' || item.getAttribute('data-active') === 'true'));
  let frame = 0;
  const place = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const item = selected();
      if (!item || !item.offsetWidth) { indicator.removeAttribute('data-ready'); return; }
      const box = variant === 'underline'
        ? { x: item.offsetLeft, y: item.offsetTop + item.offsetHeight + offset - 2, w: item.offsetWidth, h: 2 }
        : { x: item.offsetLeft, y: item.offsetTop, w: item.offsetWidth, h: item.offsetHeight };
      setBox(box);
      if (key) slidePositions.set(key, box);
      if (!indicator.hasAttribute('data-ready')) requestAnimationFrame(() => indicator.setAttribute('data-ready', 'true'));
    });
  };
  const watch = new MutationObserver(place);
  watch.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-pressed', 'aria-selected', 'aria-current', 'data-active', 'hidden'] });
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null;
  resize?.observe(container);
  place();
  return () => { watch.disconnect(); resize?.disconnect(); indicator.remove(); container.classList.remove('ds-slide-host'); container.removeAttribute('data-slide'); };
}

/**
 * Flex counter numbers. 'exact' groups digits (1,284,113); 'compact' shortens
 * values of 10,000 and up (12K, 340K, 1.2M, 1.84B). Invalid or negative
 * input is 0: a counter never shows a number the data did not contain.
 */
const exactFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
const compactFormat = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const compactWide = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 2 });
const counterValue = value => { const number = Number(value); return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0; };
export function formatCount(value, format = 'exact') {
  const number = counterValue(value);
  if (format !== 'compact' || number < 10_000) return exactFormat.format(number);
  // Two decimals between 1 and 10 of a unit (1.84B) keep big totals moving visibly.
  const unit = [1e12, 1e9, 1e6, 1e3].find(size => number >= size) || 1;
  return (number / unit < 10 ? compactWide : compactFormat).format(number);
}

/** True when this element (or its page) asked for no motion. */
export function prefersReducedMotion(element) {
  if (element?.closest?.("[data-motion='reduced']")) return true;
  try { return typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches; } catch { return false; }
}

const counters = new WeakMap();
/**
 * Ease a .ds-stat-hero-value (or any element with a [data-counter-digits]
 * child) from the previous real value to the next real value in ~1.2s.
 * Only the two real endpoints are ever reached; nothing is extrapolated, and
 * the final frame always shows the exact target. Instant under reduced motion,
 * on hidden pages, without requestAnimationFrame, or when `animate` is false.
 * The exact value goes to the title and a visually hidden twin at once.
 */
export function counterTo(element, value, { format = 'exact', duration = 1200, animate = true, from, unit = '' } = {}) {
  if (!element) return;
  const target = counterValue(value);
  const state = counters.get(element) || { value: undefined, frame: 0 };
  const digits = element.querySelector?.('[data-counter-digits]') || element;
  const exact = element.querySelector?.('[data-counter-exact]');
  const exactText = `${exactFormat.format(target)}${unit ? ` ${unit}` : ''}`;
  element.setAttribute('title', exactText);
  element.setAttribute('data-value', String(target));
  element.style?.setProperty?.('--ds-stat-hero-chars', String(Math.max(3, formatCount(target, format).length)));
  if (exact && exact.textContent !== exactText) exact.textContent = exactText;
  const start = from !== undefined && state.value === undefined ? counterValue(from) : state.value;
  if (state.frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.frame);
  state.frame = 0;
  const show = number => { const text = formatCount(number, format); if (digits.textContent !== text) digits.textContent = text; };
  const still = !animate || start === undefined || start === target || typeof requestAnimationFrame !== 'function'
    || (typeof document !== 'undefined' && document.hidden) || prefersReducedMotion(element);
  state.value = target;
  counters.set(element, state);
  if (still) { show(target); element.removeAttribute('data-counting'); return; }
  const began = typeof performance !== 'undefined' ? performance.now() : Date.now();
  element.setAttribute('data-counting', 'true');
  const step = now => {
    const progress = Math.min(1, Math.max(0, (now - began) / Math.max(1, duration)));
    const eased = 1 - Math.pow(1 - progress, 3);
    show(progress >= 1 ? target : Math.round(start + (target - start) * eased));
    if (progress < 1) state.frame = requestAnimationFrame(step);
    else { state.frame = 0; element.removeAttribute('data-counting'); }
  };
  state.frame = requestAnimationFrame(step);
}

/**
 * A large real total: label (with an optional live tag), the counter and a
 * sublabel. emphasis 'primary' is the single hero number on a surface.
 * Returns the element; update it with updateStatHero().
 */
export function statHero({ label = '', value = 0, format = 'exact', unit = '', sublabel = '', emphasis = '', live = null, className = '', countFrom } = {}) {
  const root = document.createElement('div');
  root.setAttribute('class', ['ds-stat-hero', className].filter(Boolean).join(' '));
  if (emphasis) root.setAttribute('data-emphasis', emphasis);
  const head = document.createElement('div'); head.setAttribute('class', 'ds-stat-hero-head');
  const name = document.createElement('span'); name.setAttribute('class', 'ds-stat-hero-label'); name.textContent = String(label);
  head.append(name);
  if (live !== null) {
    const tag = document.createElement('span'); tag.setAttribute('class', 'ds-live-tag');
    const dot = document.createElement('span'); dot.setAttribute('class', 'ds-live-dot'); dot.setAttribute('aria-hidden', 'true');
    const words = document.createElement('span'); words.setAttribute('class', 'ds-live-words');
    const marks = document.createElement('span'); marks.setAttribute('class', 'ds-live-marks');
    tag.append(dot, words, marks); head.append(tag);
  }
  const number = document.createElement('strong'); number.setAttribute('class', 'ds-stat-hero-value');
  const digits = document.createElement('span'); digits.setAttribute('data-counter-digits', ''); digits.setAttribute('aria-hidden', 'true');
  const exact = document.createElement('span'); exact.setAttribute('class', 'ds-sr-only'); exact.setAttribute('data-counter-exact', '');
  number.append(digits, exact);
  const sub = document.createElement('span'); sub.setAttribute('class', 'ds-stat-hero-sub');
  root.append(head, number, sub);
  root.setAttribute('data-format', format);
  if (unit) root.setAttribute('data-unit', unit);
  updateStatHero(root, { value, sublabel, live, animate: countFrom !== undefined, from: countFrom });
  return root;
}

/** Update a statHero() in place. live: null hides the tag, { active, text } sets it. */
export function updateStatHero(root, { value, label, sublabel, live, animate = true, from } = {}) {
  if (!root) return;
  if (label !== undefined) { const name = root.querySelector('.ds-stat-hero-label'); if (name && name.textContent !== String(label)) name.textContent = String(label); }
  if (value !== undefined) counterTo(root.querySelector('.ds-stat-hero-value'), value, { format: root.getAttribute('data-format') || 'exact', unit: root.getAttribute('data-unit') || '', animate, from });
  if (sublabel !== undefined) {
    const sub = root.querySelector('.ds-stat-hero-sub');
    if (sub) { if (typeof sublabel === 'string') { if (sub.textContent !== sublabel) sub.textContent = sublabel; } else sub.replaceChildren(...[sublabel].flat().filter(Boolean)); }
  }
  const tag = root.querySelector('.ds-live-tag');
  if (tag && live !== undefined) {
    const active = live?.active === true;
    tag.hidden = !live || !live.text;
    if (live?.title) tag.setAttribute('title', live.title); else tag.removeAttribute('title');
    tag.querySelector('.ds-live-dot')?.setAttribute('data-active', String(active));
    const marks = tag.querySelector('.ds-live-marks');
    if (marks && live?.marks !== undefined) { marks.replaceChildren(...[live.marks].flat().filter(item => item instanceof Node)); marks.hidden = !marks.children.length; }
    const words = tag.querySelector('.ds-live-words');
    if (words && words.textContent !== String(live?.text || '')) words.textContent = String(live?.text || '');
  }
}

/** Replace an element's text with a short rise and blur, only when it changes. */
export function swapContent(element, value) {
  if (!(element instanceof Element)) return;
  const next = String(value);
  if (element.textContent === next) return;
  element.textContent = next;
  element.classList.remove('ds-swap'); void element.offsetWidth; element.classList.add('ds-swap');
}

/** A thin progress bar at the top of the viewport while a view's data loads. */
export const routeProgress = (() => {
  let bar = null, pending = 0, doneTimer;
  const ensure = () => { if (bar?.isConnected) return bar; bar = document.createElement('div'); bar.setAttribute('class', 'ds-route-progress'); bar.setAttribute('aria-hidden', 'true'); document.body.append(bar); return bar; };
  return {
    start() { pending += 1; clearTimeout(doneTimer); const node = ensure(); node.removeAttribute('data-done'); node.setAttribute('data-active', 'true'); },
    done() { pending = Math.max(0, pending - 1); if (pending) return; const node = ensure(); node.setAttribute('data-done', 'true'); doneTimer = setTimeout(() => node.removeAttribute('data-active'), 320); },
  };
})();

/** A dismissible banner: icon tile, title, description, optional action. */
export function banner({ glyph = null, title = '', description = '', action = null, onDismiss = null, tone = 'neutral' } = {}) {
  const node = document.createElement('div'); node.setAttribute('class', 'ds-banner'); node.setAttribute('data-tone', tone);
  if (glyph instanceof Node) { const tile = document.createElement('span'); tile.setAttribute('class', 'ds-banner-icon'); tile.append(glyph); node.append(tile); }
  const copy = document.createElement('div'); copy.setAttribute('class', 'ds-banner-copy');
  const heading = document.createElement('strong'); heading.textContent = String(title); copy.append(heading);
  if (description) { const text = document.createElement('span'); text.textContent = String(description); copy.append(text); }
  node.append(copy);
  if (action instanceof Node) node.append(action);
  if (typeof onDismiss === 'function') {
    const close = document.createElement('button'); close.type = 'button'; close.setAttribute('class', 'ds-banner-close'); close.setAttribute('aria-label', 'Dismiss'); close.textContent = '×';
    close.addEventListener('click', () => { node.remove(); onDismiss(); }); node.append(close);
  }
  return node;
}

/** ⌘K palette. groups: [{ label, items: [{ label, hint, glyph, keywords, run }] }]. Returns { open, close }. */
export function commandPalette(groups = [], { placeholder = 'Type a command or search…' } = {}) {
  const dialog = document.createElement('dialog'); dialog.setAttribute('class', 'ds-palette'); dialog.setAttribute('aria-label', 'Command menu');
  const search = document.createElement('div'); search.setAttribute('class', 'ds-palette-search');
  const input = document.createElement('input'); input.type = 'text'; input.placeholder = placeholder; input.setAttribute('aria-label', 'Search commands'); input.setAttribute('role', 'combobox'); input.setAttribute('aria-expanded', 'true'); input.setAttribute('aria-controls', 'ds-palette-list'); input.autocomplete = 'off'; input.spellcheck = false;
  const esc = document.createElement('kbd'); esc.textContent = 'Esc';
  search.append(input, esc);
  const list = document.createElement('div'); list.id = 'ds-palette-list'; list.setAttribute('class', 'ds-palette-list'); list.setAttribute('role', 'listbox');
  const highlight = document.createElement('span'); highlight.setAttribute('class', 'ds-palette-highlight'); highlight.setAttribute('aria-hidden', 'true');
  const footer = document.createElement('div'); footer.setAttribute('class', 'ds-palette-footer');
  footer.textContent = '↑↓ to move · Enter to select · Esc to close';
  dialog.append(search, list, footer);
  let options = [], active = 0;
  const select = index => {
    active = Math.max(0, Math.min(options.length - 1, index));
    options.forEach((option, i) => option.setAttribute('aria-selected', String(i === active)));
    const current = options[active];
    highlight.hidden = !current;
    if (current) {
      highlight.style.setProperty('--ds-palette-y', `${current.offsetTop}px`);
      highlight.style.setProperty('--ds-palette-h', `${current.offsetHeight}px`);
      current.scrollIntoView({ block: 'nearest' });
      input.setAttribute('aria-activedescendant', current.id);
    }
  };
  const run = option => { const item = option?.__item; if (!item) return; close(); item.run(); };
  function renderList() {
    const query = input.value.trim().toLowerCase();
    list.replaceChildren(highlight); options = [];
    for (const group of groups) {
      const matches = group.items.filter(item => !query || `${item.label} ${item.keywords || ''}`.toLowerCase().includes(query));
      if (!matches.length) continue;
      const label = document.createElement('div'); label.setAttribute('class', 'ds-palette-group'); label.textContent = group.label; list.append(label);
      for (const item of matches) {
        const option = document.createElement('div'); option.id = `ds-palette-option-${options.length}`;
        option.setAttribute('class', 'ds-palette-option'); option.setAttribute('role', 'option'); option.__item = item;
        if (item.glyph instanceof Node) { const mark = document.createElement('span'); mark.setAttribute('class', 'ds-palette-icon'); mark.append(item.glyph.cloneNode(true)); option.append(mark); }
        const text = document.createElement('span'); text.textContent = item.label; option.append(text);
        if (item.hint) { const hint = document.createElement('kbd'); hint.textContent = item.hint; option.append(hint); }
        option.addEventListener('pointermove', () => select(options.indexOf(option)));
        option.addEventListener('click', () => run(option));
        list.append(option); options.push(option);
      }
    }
    if (!options.length) { const none = document.createElement('p'); none.setAttribute('class', 'ds-palette-empty'); none.textContent = `No results for “${input.value.trim()}”`; list.append(none); }
    select(0);
  }
  input.addEventListener('input', renderList);
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') { event.preventDefault(); select(active + 1); }
    else if (event.key === 'ArrowUp') { event.preventDefault(); select(active - 1); }
    else if (event.key === 'Enter') { event.preventDefault(); run(options[active]); }
    else if (event.key === 'Escape') { event.preventDefault(); close(); }
  });
  dialog.addEventListener('click', event => { if (event.target === dialog) close(); });
  function open() { if (!dialog.isConnected) document.body.append(dialog); input.value = ''; renderList(); if (!dialog.open) dialog.showModal(); input.focus(); }
  function close() { if (dialog.open) dialog.close(); }
  return { open, close, element: dialog, setGroups(next) { groups = next; if (dialog.open) renderList(); } };
}

const isDomNode = value => Boolean(value && typeof value === 'object' && (typeof value.nodeType === 'number' || typeof value.setAttribute === 'function'));

/** Side-by-side MV-Register branch chooser for concurrent CRDT field edits. */
export function conflictChoiceCard({ field = '', branches = [], glyph = null, onResolve = null, disabled = false, resolvingIndex = -1 } = {}) {
  const card = document.createElement('section');
  card.setAttribute('class', 'ds-panel ds-conflict-card');
  const label = String(field).startsWith('facets.') ? `Facet · ${String(field).slice(7)}` : String(field || 'Field');
  card.setAttribute('aria-label', `Concurrent edits on ${label}`);

  const head = document.createElement('div');
  head.setAttribute('class', 'ds-panel-header ds-conflict-head');
  const titleWrap = document.createElement('div');
  titleWrap.setAttribute('class', 'ds-conflict-title');
  if (isDomNode(glyph)) titleWrap.append(typeof glyph.cloneNode === 'function' ? glyph.cloneNode(true) : glyph);
  const heading = document.createElement('h4');
  heading.textContent = label;
  titleWrap.append(heading);
  head.append(titleWrap, pill(`${branches.length} versions`, { tone: 'warning' }));

  const grid = document.createElement('div');
  grid.setAttribute('class', 'ds-conflict-branches');
  branches.forEach((branch, index) => {
    const col = document.createElement('article');
    col.setAttribute('class', 'ds-conflict-branch');
    const meta = document.createElement('div');
    meta.setAttribute('class', 'ds-conflict-meta');
    const actor = pill(branch?.actor || 'agent', { tone: 'neutral' });
    const stamp = document.createElement('time');
    const ts = Number(branch?.updated_at_ms);
    if (Number.isFinite(ts) && ts > 0) {
      const iso = new Date(ts).toISOString();
      stamp.setAttribute('datetime', iso);
      stamp.textContent = iso.slice(0, 16).replace('T', ' ') + ' UTC';
    } else {
      stamp.textContent = 'Concurrent edit';
    }
    meta.append(actor, stamp);

    const value = document.createElement('pre');
    value.setAttribute('class', 'ds-conflict-value');
    value.textContent = String(branch?.value ?? '');

    col.append(meta, value);
    if (typeof onResolve === 'function') {
      const action = document.createElement('button');
      action.type = 'button';
      const busy = resolvingIndex === index;
      action.setAttribute('class', 'ds-button small');
      action.disabled = Boolean(disabled || resolvingIndex >= 0);
      if (busy) {
        action.setAttribute('aria-busy', 'true');
        const spinner = document.createElement('span');
        spinner.setAttribute('class', 'ds-spinner');
        spinner.setAttribute('aria-hidden', 'true');
        const copy = document.createElement('span');
        copy.textContent = 'Keeping…';
        action.append(spinner, copy);
      } else {
        action.textContent = 'Keep this version';
      }
      action.addEventListener('click', () => onResolve(branch, index));
      col.append(action);
    }
    grid.append(col);
  });

  const body = document.createElement('div');
  body.setAttribute('class', 'ds-panel-body ds-stack');
  body.append(grid);
  card.append(head, body);
  return card;
}

/** 1:1 toggle inspection card for compiled natural-language scoping rules. */
export function policyTogglePreview({
  toggles = { effect: 'deny', subjects: ['all'], spheres: ['personal'], read: true, write: false, topicPatterns: [], excludeTerms: [] },
  backTranslation = '',
  spheres = ['personal', 'work', 'projects', 'clients'],
  editable = true,
  onChange = null,
  onConfirm = null,
  confirming = false,
  confirmLabel = 'Confirm & enable policy',
  glyph = null,
} = {}) {
  const draft = {
    effect: toggles?.effect || 'deny',
    subjects: Array.isArray(toggles?.subjects) && toggles.subjects.length ? [...toggles.subjects] : ['all'],
    spheres: Array.isArray(toggles?.spheres) && toggles.spheres.length ? [...toggles.spheres] : ['personal'],
    read: toggles?.read !== false,
    write: Boolean(toggles?.write),
    topicPatterns: Array.isArray(toggles?.topicPatterns) ? [...toggles.topicPatterns] : [],
    excludeTerms: Array.isArray(toggles?.excludeTerms) ? [...toggles.excludeTerms] : [],
  };

  const panel = document.createElement('section');
  panel.setAttribute('class', 'ds-panel ds-policy-preview');
  panel.setAttribute('aria-label', 'Compiled scoping rule preview');

  const header = document.createElement('div');
  header.setAttribute('class', 'ds-panel-header ds-policy-head');
  const titleWrap = document.createElement('div');
  titleWrap.setAttribute('class', 'ds-conflict-title');
  if (isDomNode(glyph)) titleWrap.append(typeof glyph.cloneNode === 'function' ? glyph.cloneNode(true) : glyph);
  const heading = document.createElement('h3');
  heading.textContent = 'Compiled rule preview';
  titleWrap.append(heading);
  header.append(titleWrap, pill(draft.effect === 'allow' ? 'Allow' : draft.effect === 'require_approval' ? 'Review first' : 'Block', { tone: draft.effect === 'allow' ? 'success' : draft.effect === 'require_approval' ? 'warning' : 'danger' }));

  const body = document.createElement('div');
  body.setAttribute('class', 'ds-panel-body ds-stack');

  const sentence = document.createElement('p');
  sentence.setAttribute('class', 'ds-policy-sentence');
  sentence.setAttribute('aria-live', 'polite');
  sentence.textContent = backTranslation || 'Adjust the toggles below to preview the exact scoping sentence.';
  body.append(sentence);

  const controls = document.createElement('div');
  controls.setAttribute('class', 'ds-policy-controls');

  const notifyChange = next => { if (typeof onChange === 'function') onChange(next); };

  const effectGroup = document.createElement('div');
  effectGroup.setAttribute('class', 'ds-segmented');
  effectGroup.setAttribute('role', 'group');
  effectGroup.setAttribute('aria-label', 'Rule action');
  for (const [val, label] of [['deny', 'Block'], ['require_approval', 'Require approval'], ['allow', 'Allow']]) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('class', 'small');
    btn.setAttribute('aria-pressed', String(draft.effect === val));
    btn.disabled = !editable || confirming;
    btn.textContent = label;
    btn.addEventListener('click', () => notifyChange({ ...draft, effect: val }));
    effectGroup.append(btn);
  }
  slidingIndicator(effectGroup, { key: 'policy-effect' });
  const effectWrap = document.createElement('div');
  effectWrap.setAttribute('class', 'ds-policy-field');
  const effectLabel = document.createElement('span'); effectLabel.textContent = 'Rule action';
  effectWrap.append(effectLabel, effectGroup);
  controls.append(effectWrap);

  const opWrap = document.createElement('div');
  opWrap.setAttribute('class', 'ds-policy-field');
  const opLabel = document.createElement('span'); opLabel.textContent = 'Operations';
  const opRow = document.createElement('div'); opRow.setAttribute('class', 'ds-row');
  for (const [key, label] of [['read', 'Read memory'], ['write', 'Write memory']]) {
    const lbl = document.createElement('label');
    lbl.setAttribute('class', 'ds-switch-inline');
    const sw = document.createElement('input');
    sw.type = 'checkbox';
    sw.setAttribute('class', 'ds-switch');
    sw.setAttribute('role', 'switch');
    sw.checked = Boolean(draft[key]);
    sw.disabled = !editable || confirming;
    sw.addEventListener('change', () => {
      const next = { ...draft, [key]: sw.checked };
      if (!next.read && !next.write) next[key === 'read' ? 'write' : 'read'] = true;
      notifyChange(next);
    });
    const textNode = document.createElement('span');
    textNode.textContent = label;
    lbl.append(sw, textNode);
    opRow.append(lbl);
  }
  opWrap.append(opLabel, opRow);
  controls.append(opWrap);

  const sphereWrap = document.createElement('div');
  sphereWrap.setAttribute('class', 'ds-policy-field');
  const sphereLabel = document.createElement('span'); sphereLabel.textContent = 'Compartments';
  const sphereRow = document.createElement('div'); sphereRow.setAttribute('class', 'ds-chip-row');
  const allSpheres = [...new Set([...spheres, ...draft.spheres.filter(s => s !== 'all')])];
  for (const s of allSpheres) {
    const chip = document.createElement('label');
    chip.setAttribute('class', 'ds-choice-chip');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = draft.spheres.includes(s) || draft.spheres.includes('all');
    cb.disabled = !editable || confirming;
    cb.addEventListener('change', () => {
      const selected = new Set(draft.spheres.filter(x => x !== 'all'));
      if (cb.checked) selected.add(s); else selected.delete(s);
      if (!selected.size) selected.add(s);
      notifyChange({ ...draft, spheres: [...selected] });
    });
    const name = document.createElement('span'); name.textContent = s;
    chip.append(cb, name);
    sphereRow.append(chip);
  }
  sphereWrap.append(sphereLabel, sphereRow);
  controls.append(sphereWrap);

  const parseTokens = value => value.split(',').map(v => v.trim()).filter(Boolean);
  for (const [key, title, placeholder] of [
    ['subjects', 'Applies to (comma-separated)', 'group:team, label:business-chatgpt, provider:claude, all'],
    ['topicPatterns', 'Topics & keywords (optional)', 'travel/*, health/*, salary'],
    ['excludeTerms', 'Exceptions — skip rule when present (optional)', 'public-status, approved-summary'],
  ]) {
    const fieldWrap = document.createElement('label');
    fieldWrap.setAttribute('class', 'field ds-policy-field');
    const titleSpan = document.createElement('span'); titleSpan.textContent = title;
    const input = document.createElement('input');
    input.type = 'text';
    input.value = draft[key].join(', ');
    input.placeholder = placeholder;
    input.disabled = !editable || confirming;
    input.addEventListener('change', () => notifyChange({ ...draft, [key]: parseTokens(input.value) }));
    fieldWrap.append(titleSpan, input);
    controls.append(fieldWrap);
  }

  body.append(controls);
  panel.append(header, body);

  if (typeof onConfirm === 'function') {
    const footer = document.createElement('div');
    footer.setAttribute('class', 'ds-panel-footer');
    const note = document.createElement('span');
    note.setAttribute('class', 'ds-hint');
    note.textContent = 'Confirmation saves this exact rule to the workspace policy engine.';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.setAttribute('class', 'ds-button primary small');
    btn.disabled = !editable || confirming;
    if (confirming) {
      btn.setAttribute('aria-busy', 'true');
      const spinner = document.createElement('span');
      spinner.setAttribute('class', 'ds-spinner');
      spinner.setAttribute('aria-hidden', 'true');
      const copy = document.createElement('span');
      copy.textContent = 'Enabling…';
      btn.append(spinner, copy);
    } else {
      btn.textContent = confirmLabel;
    }
    btn.addEventListener('click', () => onConfirm(draft));
    footer.append(note, btn);
    panel.append(footer);
  }

  return panel;
}

/** Accessible Light / Dark theme switcher button backed by window.__edithTheme. */
export function themeToggle({ className = '', label = '' } = {}) {
  const api = typeof window !== 'undefined' ? window.__edithTheme : null;
  const button = document.createElement('button');
  button.type = 'button';
  button.setAttribute('class', ['ds-theme-toggle', className].filter(Boolean).join(' '));
  button.dataset.themeToggle = 'true';
  button.dataset.themeManaged = 'true';

  const glyph = document.createElement('span');
  glyph.setAttribute('class', 'ds-icon');
  glyph.setAttribute('aria-hidden', 'true');
  button.append(glyph);

  let textNode = null;
  if (label) {
    textNode = document.createElement('span');
    textNode.textContent = label;
    button.append(textNode);
  }

  const sync = () => {
    const resolved = api ? api.getResolved() : (document.documentElement.dataset.theme === 'light' ? 'light' : 'dark');
    const pref = api ? api.getPreference() : resolved;
    const next = resolved === 'dark' ? 'light' : 'dark';
    const copy = next === 'light' ? 'Switch to light mode' : 'Switch to dark mode';
    button.setAttribute('aria-label', copy);
    button.setAttribute('title', copy + (pref === 'system' ? ' (currently following system)' : ''));
    button.setAttribute('aria-pressed', String(resolved === 'light'));
    button.dataset.themeState = resolved;
    glyph.setAttribute('data-icon', resolved === 'dark' ? 'sun' : 'moon');
    if (textNode) textNode.textContent = resolved === 'dark' ? 'Light mode' : 'Dark mode';
  };

  sync();
  button.addEventListener('click', () => {
    if (api) {
      api.toggle();
    } else {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
    }
    sync();
  });
  if (api && typeof api.subscribe === 'function') {
    api.subscribe(sync);
  }
  return button;
}

/**
 * Progressive-enhancement voice-to-steer composer wrapping an existing text <input>.
 * Uses Web Speech API directly in the browser (no audio uploaded or stored by Edith).
 * Safe on lightweight mock DOMs without window.SpeechRecognition or classList.
 */
export function voiceSteerControl({
  input,
  onTranscript = () => {},
  label = 'Speak steering note',
  disabled = false,
} = {}) {
  const SpeechCtor = typeof window !== 'undefined'
    ? (window.SpeechRecognition || window.webkitSpeechRecognition || null)
    : null;
  const supported = Boolean(SpeechCtor);
  let recognition = null;
  let listening = false;
  let cancelled = false;
  let isDisabled = Boolean(disabled);
  let baseText = '';
  let finalText = '';
  let startedAt = 0;
  let timerId = null;
  let waveId = null;
  let statusResetId = null;
  let phase = 0;

  const makeEl = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      node.append(child);
    }
    return node;
  };

  const micIcon = (name) => {
    const span = makeEl('span', { class: 'ds-icon', 'data-icon': name, 'aria-hidden': 'true' });
    return span;
  };

  const micBtn = makeEl('button', {
    type: 'button',
    class: 'ds-voice-btn',
    'aria-label': label,
    'aria-pressed': 'false',
    title: supported ? label : 'Voice dictation requires a browser with Speech Recognition',
    'data-listening': 'false',
    'aria-disabled': isDisabled ? 'true' : null,
  }, micIcon('mic'));

  const waveBars = Array.from({ length: 7 }, () => makeEl('span', { 'aria-hidden': 'true' }));
  const wave = makeEl('span', { class: 'ds-voice-wave', 'aria-hidden': 'true' }, ...waveBars);
  const timer = makeEl('span', { class: 'ds-voice-timer' }, '0:00');
  const statusText = makeEl('span', { class: 'ds-voice-status', role: 'status', 'aria-live': 'polite' }, '');
  const cancelBtn = makeEl('button', { type: 'button', class: 'ds-button small text' }, 'Cancel');
  const doneBtn = makeEl('button', { type: 'button', class: 'ds-button small primary' }, 'Done');
  const actions = makeEl('span', { class: 'ds-voice-actions' }, cancelBtn, doneBtn);
  const bar = makeEl('div', { class: 'ds-voice-bar', hidden: true }, wave, timer, statusText, actions);
  const composer = makeEl('div', { class: 'ds-voice-composer' }, input, micBtn);
  const wrap = makeEl('div', { class: 'ds-voice-wrap' }, composer, bar);

  function clearTimers() {
    if (timerId) { clearInterval(timerId); timerId = null; }
    if (waveId) { clearInterval(waveId); waveId = null; }
    if (statusResetId) { clearTimeout(statusResetId); statusResetId = null; }
  }

  function formatElapsed(ms) {
    const secs = Math.max(0, Math.floor(ms / 1000));
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function pulseWave(boost = 1) {
    const reduced = typeof prefersReducedMotion === 'function' ? prefersReducedMotion(wrap) : false;
    phase += 0.7;
    waveBars.forEach((node, i) => {
      const level = reduced
        ? 0.45
        : Math.max(0.2, Math.min(1, 0.28 + Math.abs(Math.sin(phase + i * 0.9)) * 0.72 * boost));
      node.style?.setProperty?.('--level', level.toFixed(2));
    });
  }

  function setButtonIcon(name) {
    const glyph = micBtn.querySelector?.('.ds-icon');
    if (glyph) glyph.setAttribute('data-icon', name);
  }

  function emitInput(value) {
    if (!input) return;
    input.value = value;
    try {
      if (typeof Event === 'function' && typeof input.dispatchEvent === 'function') {
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } catch {}
    try { onTranscript(value); } catch {}
  }

  function showNotice(message, tone = 'neutral', autoHideMs = 4500) {
    clearTimers();
    bar.hidden = false;
    bar.setAttribute('data-tone', tone);
    wave.hidden = true;
    timer.hidden = true;
    actions.hidden = true;
    statusText.textContent = message;
    if (autoHideMs > 0) {
      statusResetId = setTimeout(() => {
        if (!listening) { bar.hidden = true; bar.removeAttribute('data-tone'); }
      }, autoHideMs);
    }
  }

  function resetIdle() {
    listening = false;
    clearTimers();
    micBtn.setAttribute('data-listening', 'false');
    micBtn.setAttribute('aria-pressed', 'false');
    micBtn.setAttribute('aria-label', label);
    setButtonIcon('mic');
    bar.hidden = true;
    bar.removeAttribute('data-tone');
    wave.hidden = false;
    timer.hidden = false;
    actions.hidden = false;
    timer.textContent = '0:00';
    statusText.textContent = '';
  }

  function start() {
    if (isDisabled || listening) return;
    if (!supported) {
      showNotice('Voice input isn’t supported in this browser — type your note above.', 'warning', 5000);
      return;
    }
    cancelled = false;
    baseText = String(input?.value || '').trim();
    finalText = '';
    startedAt = Date.now();
    try {
      recognition = new SpeechCtor();
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
    } catch {
      showNotice('Could not start voice dictation on this device.', 'danger', 5000);
      return;
    }

    listening = true;
    micBtn.setAttribute('data-listening', 'true');
    micBtn.setAttribute('aria-pressed', 'true');
    micBtn.setAttribute('aria-label', 'Stop voice dictation');
    setButtonIcon('square');
    bar.hidden = false;
    bar.removeAttribute('data-tone');
    wave.hidden = false;
    timer.hidden = false;
    actions.hidden = false;
    statusText.textContent = 'Listening… speak clearly';
    pulseWave(0.65);

    timerId = setInterval(() => {
      timer.textContent = formatElapsed(Date.now() - startedAt);
    }, 500);
    waveId = setInterval(() => pulseWave(0.85), 140);

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex || 0; i < event.results.length; i++) {
        const res = event.results[i];
        const transcript = String(res?.[0]?.transcript || '').trim();
        if (!transcript) continue;
        if (res.isFinal) {
          finalText = [finalText, transcript].filter(Boolean).join(' ').trim();
        } else {
          interim = [interim, transcript].filter(Boolean).join(' ').trim();
        }
      }
      const combined = [baseText, finalText, interim].filter(Boolean).join(' ').trim();
      emitInput(combined);
      statusText.textContent = interim ? 'Transcribing live…' : 'Listening…';
      pulseWave(1.15);
    };

    recognition.onerror = (event) => {
      const code = event?.error || '';
      if (code === 'aborted' && cancelled) return;
      if (code === 'not-allowed' || code === 'service-not-allowed') {
        resetIdle();
        showNotice('Microphone access blocked. Allow microphone permission to use voice steer.', 'danger', 6000);
      } else if (code === 'no-speech') {
        resetIdle();
        showNotice('No speech detected. Tap the mic to try again.', 'warning', 4000);
      } else {
        resetIdle();
        showNotice('Voice dictation paused. You can type or tap the mic to retry.', 'warning', 4500);
      }
    };

    recognition.onend = () => {
      recognition = null;
      if (listening) {
        resetIdle();
      }
    };

    try {
      recognition.start();
    } catch {
      recognition = null;
      resetIdle();
      showNotice('Could not start microphone right now. Tap to try again.', 'warning', 4500);
    }
  }

  function stop() {
    if (!listening && !recognition) return;
    cancelled = false;
    const active = recognition;
    recognition = null;
    resetIdle();
    try { active?.stop?.(); } catch {}
  }

  function cancel() {
    if (!listening && !recognition) return;
    cancelled = true;
    const active = recognition;
    recognition = null;
    resetIdle();
    emitInput(baseText);
    try { active?.abort?.(); } catch {}
  }

  function setDisabled(value) {
    isDisabled = Boolean(value);
    if (isDisabled) {
      micBtn.setAttribute('aria-disabled', 'true');
      stop();
    } else {
      micBtn.removeAttribute('aria-disabled');
    }
  }

  function pulseAttention() {
    micBtn.setAttribute('data-pulse', 'true');
    setTimeout(() => micBtn.removeAttribute('data-pulse'), 1800);
  }

  micBtn.addEventListener('click', () => {
    if (isDisabled) return;
    if (listening) stop();
    else start();
  });
  cancelBtn.addEventListener('click', () => cancel());
  doneBtn.addEventListener('click', () => {
    stop();
    input?.focus?.({ preventScroll: true });
  });

  return {
    element: wrap,
    button: micBtn,
    supported,
    isListening: () => listening,
    start,
    stop,
    cancel,
    setDisabled,
    pulseAttention,
    dispose() {
      cancelled = true;
      clearTimers();
      try { recognition?.abort?.(); } catch {}
      recognition = null;
    },
  };
}

/**
 * Fluid accessible modal bottom sheet (drag-to-dismiss with rubber-band & velocity projection).
 * Renders as a bottom sheet on <=700px and a centered dialog sheet on desktop.
 */
export function mobileSheet({
  title,
  subtitle = '',
  body,
  footer = null,
  onClose = () => {},
} = {}) {
  let isOpen = false;
  let previouslyFocused = null;
  let dragPointerId = null;
  let dragStartY = 0;
  let lastY = 0;
  let lastTime = 0;
  let velocity = 0;
  let currentOffset = 0;

  const makeEl = (tag, attrs = {}, ...children) => {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === false || v == null) continue;
      if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, String(v));
    }
    for (const child of children) {
      if (child == null || child === false) continue;
      node.append(child);
    }
    return node;
  };

  const titleId = `ds-sheet-title-${Math.random().toString(36).slice(2, 9)}`;
  const closeBtn = makeEl('button', { type: 'button', class: 'ds-icon-button', 'aria-label': 'Close sheet' },
    makeEl('span', { class: 'ds-icon', 'data-icon': 'x', 'aria-hidden': 'true' }));
  const handle = makeEl('div', { class: 'ds-sheet-handle', 'aria-hidden': 'true' });
  const titleEl = makeEl('h2', { id: titleId }, title || '');
  const titleGroup = makeEl('div', { class: 'ds-sheet-title-group' }, titleEl, subtitle ? makeEl('p', {}, subtitle) : null);
  const head = makeEl('div', { class: 'ds-sheet-head' }, titleGroup, closeBtn);
  const bodyWrap = makeEl('div', { class: 'ds-sheet-body' }, body);
  const footWrap = footer ? makeEl('div', { class: 'ds-sheet-foot' }, footer) : null;
  const sheet = makeEl('div', { class: 'ds-sheet', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId }, handle, head, bodyWrap, footWrap);
  const backdrop = makeEl('div', { class: 'ds-sheet-backdrop', hidden: true, 'data-open': 'false' }, sheet);

  function rubberband(overshoot, dim = 240, constant = 0.55) {
    return (overshoot * dim * constant) / (dim + constant * Math.abs(overshoot));
  }

  function finishClose() {
    backdrop.hidden = true;
    backdrop.removeAttribute('data-dragging');
    sheet.style.transform = '';
    sheet.removeAttribute('data-dragging');
    try { previouslyFocused?.focus?.({ preventScroll: true }); } catch {}
    previouslyFocused = null;
    onClose();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    backdrop.setAttribute('data-open', 'false');
    const reduced = typeof prefersReducedMotion === 'function' ? prefersReducedMotion(sheet) : false;
    sheet.style.transform = '';
    sheet.removeAttribute('data-dragging');
    if (reduced) finishClose();
    else setTimeout(() => { if (!isOpen) finishClose(); }, 230);
  }

  function open() {
    if (isOpen) return;
    previouslyFocused = typeof document !== 'undefined' ? document.activeElement : null;
    isOpen = true;
    if (!backdrop.parentNode && typeof document !== 'undefined' && document.body) {
      document.body.append(backdrop);
    }
    backdrop.hidden = false;
    sheet.style.transform = '';
    const reveal = () => { if (isOpen) backdrop.setAttribute('data-open', 'true'); };
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(reveal));
    else reveal();
    setTimeout(() => {
      const target = bodyWrap.querySelector?.('input, textarea, button') || closeBtn;
      target?.focus?.({ preventScroll: true });
    }, 60);
  }

  function onPointerDown(event) {
    if (dragPointerId !== null) return;
    dragPointerId = event.pointerId;
    dragStartY = event.clientY;
    lastY = event.clientY;
    lastTime = event.timeStamp || Date.now();
    velocity = 0;
    currentOffset = 0;
    sheet.setAttribute('data-dragging', 'true');
    handle.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (event.pointerId !== dragPointerId) return;
    const raw = event.clientY - dragStartY;
    const now = event.timeStamp || Date.now();
    const dt = Math.max(1, now - lastTime);
    velocity = (event.clientY - lastY) / dt;
    lastY = event.clientY;
    lastTime = now;
    currentOffset = raw >= 0 ? raw : -rubberband(-raw, 220, 0.5);
    sheet.style.transform = `translate3d(0, ${currentOffset}px, 0)`;
  }

  function onPointerUp(event) {
    if (event.pointerId !== dragPointerId) return;
    dragPointerId = null;
    sheet.removeAttribute('data-dragging');
    const h = sheet.getBoundingClientRect?.().height || 360;
    if (currentOffset > h * 0.28 || velocity > 0.45) {
      close();
    } else {
      sheet.style.transform = '';
    }
    currentOffset = 0;
  }

  const onBackdropClick = (event) => { if (event.target === backdrop) close(); };
  const onKeyDown = (event) => { if (isOpen && event.key === 'Escape') { event.preventDefault(); close(); } };

  closeBtn.addEventListener('click', close);
  backdrop.addEventListener('click', onBackdropClick);
  handle.addEventListener('pointerdown', onPointerDown);
  handle.addEventListener('pointermove', onPointerMove);
  handle.addEventListener('pointerup', onPointerUp);
  handle.addEventListener('pointercancel', onPointerUp);
  if (typeof document !== 'undefined') document.addEventListener('keydown', onKeyDown);

  return {
    element: backdrop,
    sheet,
    open,
    close,
    dispose() {
      isOpen = false;
      if (typeof document !== 'undefined') document.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
    },
  };
}

/** Git diff hunk viewer with accessible per-line labels and tabular counts. */
export function diffView({ filePath = 'patch.diff', added, removed, patch = '', label = '' } = {}) {
  const rawLines = String(patch || '').replace(/\r\n/g, '\n').split('\n');
  let addCount = 0;
  let delCount = 0;
  const parsed = rawLines.map(line => {
    if (line.startsWith('@@')) return { kind: 'hunk', sigil: '@@', text: line, sr: 'Hunk header: ' };
    if (line.startsWith('+') && !line.startsWith('+++')) { addCount += 1; return { kind: 'add', sigil: '+', text: line.slice(1), sr: 'Added line: ' }; }
    if (line.startsWith('-') && !line.startsWith('---')) { delCount += 1; return { kind: 'del', sigil: '−', text: line.slice(1), sr: 'Removed line: ' }; }
    if (line.startsWith(' ') && line.length > 0) return { kind: 'ctx', sigil: ' ', text: line.slice(1), sr: 'Context line: ' };
    return { kind: 'ctx', sigil: ' ', text: line, sr: 'Context line: ' };
  });
  const totalAdd = Number.isFinite(added) && added >= 0 ? Math.floor(added) : addCount;
  const totalDel = Number.isFinite(removed) && removed >= 0 ? Math.floor(removed) : delCount;

  const root = document.createElement('section');
  root.setAttribute('class', 'ds-diff');
  root.setAttribute('aria-label', label || `Diff for ${filePath}`);

  const head = document.createElement('header');
  head.setAttribute('class', 'ds-diff-head');
  const pathEl = document.createElement('span');
  pathEl.setAttribute('class', 'ds-diff-path');
  const fileGlyph = document.createElement('span');
  fileGlyph.setAttribute('class', 'ds-icon');
  fileGlyph.setAttribute('data-icon', 'file-text');
  fileGlyph.setAttribute('aria-hidden', 'true');
  const pathText = document.createElement('span');
  pathText.textContent = String(filePath || 'patch.diff');
  pathEl.append(fileGlyph, pathText);

  const counts = document.createElement('span');
  counts.setAttribute('class', 'ds-diff-counts');
  counts.setAttribute('aria-label', `${totalAdd} ${totalAdd === 1 ? 'line' : 'lines'} added, ${totalDel} ${totalDel === 1 ? 'line' : 'lines'} removed`);
  const addSpan = document.createElement('span');
  addSpan.setAttribute('class', 'ds-diff-add-count');
  addSpan.setAttribute('aria-hidden', 'true');
  addSpan.textContent = `+${totalAdd}`;
  const delSpan = document.createElement('span');
  delSpan.setAttribute('class', 'ds-diff-del-count');
  delSpan.setAttribute('aria-hidden', 'true');
  delSpan.textContent = `−${totalDel}`;
  counts.append(addSpan, delSpan);
  head.append(pathEl, counts);

  const body = document.createElement('div');
  body.setAttribute('class', 'ds-diff-body');
  body.setAttribute('tabindex', '0');
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', `Diff hunk lines for ${filePath}`);
  const list = document.createElement('ol');
  list.setAttribute('class', 'ds-diff-lines');
  for (const row of parsed) {
    const item = document.createElement('li');
    item.setAttribute('class', 'ds-diff-line');
    item.setAttribute('data-kind', row.kind);
    const sigil = document.createElement('span');
    sigil.setAttribute('class', 'ds-diff-sigil');
    sigil.setAttribute('aria-hidden', 'true');
    sigil.textContent = row.sigil;
    const content = document.createElement('code');
    content.setAttribute('class', 'ds-diff-text');
    const sr = document.createElement('span');
    sr.setAttribute('class', 'ds-rc-sr-only');
    sr.textContent = row.sr;
    content.append(sr, document.createTextNode ? document.createTextNode(row.text) : row.text);
    item.append(sigil, content);
    list.append(item);
  }
  body.append(list);
  root.append(head, body);
  return root;
}

/** Monospace virtual terminal screen for vte dirty-row output. */
export function terminalGrid({ cols = 80, rows = 24, lines = [], cursorRow = -1, cursorCol = -1, label = 'Live terminal screen', rev = null } = {}) {
  const safeCols = Math.max(1, Number.isFinite(cols) ? Math.floor(cols) : 80);
  const safeRows = Math.max(1, Number.isFinite(rows) ? Math.floor(rows) : 24);
  const safeLines = Array.isArray(lines) ? lines : [];

  const root = document.createElement('div');
  root.setAttribute('class', 'ds-terminal-grid');
  root.setAttribute('role', 'region');
  root.setAttribute('tabindex', '0');
  root.setAttribute('aria-label', String(label || 'Live terminal screen'));
  root.setAttribute('data-cols', String(safeCols));
  root.setAttribute('data-rows', String(safeRows));
  if (rev !== null && rev !== undefined) root.setAttribute('data-rev', String(rev));

  const meta = document.createElement('div');
  meta.setAttribute('class', 'ds-terminal-meta');
  const dims = document.createElement('span');
  dims.textContent = `${safeCols}×${safeRows}`;
  meta.append(dims);
  if (rev !== null && rev !== undefined) {
    const revEl = document.createElement('span');
    revEl.textContent = `rev ${rev}`;
    meta.append(revEl);
  }

  const screen = document.createElement('div');
  screen.setAttribute('class', 'ds-terminal-screen');
  const rowCount = Math.max(safeLines.length, Math.min(safeRows, 48));
  for (let r = 0; r < rowCount; r += 1) {
    const lineText = String(safeLines[r] ?? '');
    const rowEl = document.createElement('div');
    rowEl.setAttribute('class', 'ds-terminal-row');
    rowEl.setAttribute('data-row', String(r));
    if (r === cursorRow && cursorCol >= 0) {
      const padded = lineText.length <= cursorCol ? lineText.padEnd(cursorCol + 1, ' ') : lineText;
      const before = padded.slice(0, cursorCol);
      const cell = padded.slice(cursorCol, cursorCol + 1) || ' ';
      const after = padded.slice(cursorCol + 1);
      if (before) rowEl.append(document.createTextNode ? document.createTextNode(before) : before);
      const cursor = document.createElement('span');
      cursor.setAttribute('class', 'ds-terminal-cursor');
      cursor.setAttribute('data-cursor', 'true');
      cursor.textContent = cell;
      rowEl.append(cursor);
      if (after) rowEl.append(document.createTextNode ? document.createTextNode(after) : after);
    } else {
      rowEl.textContent = lineText || ' ';
    }
    screen.append(rowEl);
  }

  root.append(meta, screen);
  return root;
}

const AUTONOMY_DESCRIPTIONS = {
  Manual: 'Asks for your approval before every read, edit, command, and network call.',
  Guarded: 'Allows reads and clean edits inside the worktree. Asks before commands, network calls, deploys, or tainted actions.',
  Autopilot: 'Allows reads, clean edits, commands, and network calls inside the worktree. Always asks before pushes to main, deploys, secrets, migrations, deletes outside the worktree, or tainted actions.',
};

/** 3-level autonomy segmented switch built on .ds-segmented and slidingIndicator. */
export function autonomySwitch({ value = 'Guarded', onChange = null, label = 'Autonomy level', disabled = false, key = '' } = {}) {
  const levels = ['Manual', 'Guarded', 'Autopilot'];
  let current = levels.includes(value) ? value : 'Guarded';

  const root = document.createElement('div');
  root.setAttribute('class', 'ds-autonomy-switch');
  root.setAttribute('data-value', current);
  if (disabled) root.setAttribute('data-disabled', 'true');

  const track = document.createElement('div');
  track.setAttribute('class', 'ds-segmented ds-autonomy-track');
  track.setAttribute('role', 'group');
  track.setAttribute('aria-label', String(label || 'Autonomy level'));

  const note = document.createElement('p');
  note.setAttribute('class', 'ds-autonomy-note');
  note.setAttribute('aria-live', 'polite');
  note.textContent = AUTONOMY_DESCRIPTIONS[current];

  const buttons = levels.map(level => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = level;
    btn.setAttribute('data-level', level);
    btn.setAttribute('aria-pressed', String(level === current));
    btn.disabled = Boolean(disabled);
    btn.addEventListener('click', () => {
      if (disabled || current === level) return;
      current = level;
      root.setAttribute('data-value', level);
      note.textContent = AUTONOMY_DESCRIPTIONS[level];
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.getAttribute('data-level') === level));
      if (typeof onChange === 'function') onChange(level);
    });
    return btn;
  });

  for (const btn of buttons) track.append(btn);
  root.append(track, note);
  if (!disabled) slidingIndicator(track, { variant: 'pill', key: key || 'ds-autonomy' });
  return root;
}

const TAINT_LABELS = [
  [1 << 0, 'Untrusted external input'],
  [1 << 1, 'Untrusted file content'],
  [1 << 2, 'Untrusted network response'],
  [1 << 3, 'Untrusted tool output'],
];

/** Honest warning banner shown when untrusted input preceded a pending action. */
export function taintBanner({ flags = 0, detail = '', onClear = null, clearLabel = 'Request taint clear' } = {}) {
  const mask = Number.isFinite(flags) ? (flags | 0) : 0;
  const activeLabels = [];
  for (const [bit, textLabel] of TAINT_LABELS) {
    if ((mask & bit) !== 0) activeLabels.push(textLabel);
  }
  if (mask !== 0 && activeLabels.length === 0) activeLabels.push('Untrusted context bit set');
  if (activeLabels.length === 0) activeLabels.push('Untrusted input observed');

  const root = document.createElement('div');
  root.setAttribute('class', 'ds-taint-banner');
  root.setAttribute('role', 'alert');
  root.setAttribute('data-taint-bits', String(mask));

  const iconTile = document.createElement('span');
  iconTile.setAttribute('class', 'ds-taint-banner-icon');
  iconTile.setAttribute('aria-hidden', 'true');
  const glyph = document.createElement('span');
  glyph.setAttribute('class', 'ds-icon');
  glyph.setAttribute('data-icon', 'triangle-alert');
  iconTile.append(glyph);

  const copy = document.createElement('div');
  copy.setAttribute('class', 'ds-taint-banner-copy');
  const title = document.createElement('strong');
  title.textContent = 'Untrusted input read before this action';
  const body = document.createElement('p');
  body.textContent = detail || 'This session stays flagged until a signed ClearTaint approval is granted. Automatic execution is blocked.';
  const flagRow = document.createElement('div');
  flagRow.setAttribute('class', 'ds-taint-flags');
  for (const item of activeLabels) {
    flagRow.append(pill(item, { tone: 'warning' }));
  }
  copy.append(title, body, flagRow);
  root.append(iconTile, copy);

  if (typeof onClear === 'function') {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.setAttribute('class', 'ds-button ds-taint-action');
    clearBtn.textContent = String(clearLabel);
    clearBtn.addEventListener('click', onClear);
    root.append(clearBtn);
  }
  return root;
}

/** E2EE pairing card displaying host key fingerprint, single-use code and expiry. */
export function qrPairCard({
  hostFingerprint = '',
  pairingCode = '',
  expiresAtMs = 0,
  nowMs = Date.now(),
  workspaceLabel = '',
  qrNode = null,
  onCopyCode = null,
  onRefresh = null,
} = {}) {
  const remainingSec = expiresAtMs ? Math.max(0, Math.ceil((expiresAtMs - nowMs) / 1000)) : 0;
  const expired = Boolean(expiresAtMs && remainingSec <= 0);
  const mins = Math.floor(remainingSec / 60);
  const secs = remainingSec % 60;
  const countdown = expiresAtMs
    ? (expired ? 'Expired' : `Expires in ${mins}:${String(secs).padStart(2, '0')}`)
    : 'Single-use code';

  const root = document.createElement('section');
  root.setAttribute('class', 'ds-qr-pair');
  root.setAttribute('aria-label', 'End-to-end encrypted device pairing');

  const head = document.createElement('div');
  head.setAttribute('class', 'ds-qr-pair-head');
  const titleWrap = document.createElement('span');
  titleWrap.setAttribute('class', 'ds-qr-pair-title');
  const lockGlyph = document.createElement('span');
  lockGlyph.setAttribute('class', 'ds-icon');
  lockGlyph.setAttribute('data-icon', 'lock');
  lockGlyph.setAttribute('aria-hidden', 'true');
  const titleText = document.createElement('span');
  titleText.textContent = workspaceLabel ? `Pair device · ${workspaceLabel}` : 'Pair device (E2EE)';
  titleWrap.append(lockGlyph, titleText);

  const expiryEl = document.createElement('span');
  expiryEl.setAttribute('class', 'ds-qr-expiry');
  if (expired) expiryEl.setAttribute('data-expired', 'true');
  expiryEl.textContent = countdown;
  head.append(titleWrap, expiryEl);

  const body = document.createElement('div');
  body.setAttribute('class', 'ds-qr-pair-body');

  const matrix = document.createElement('div');
  matrix.setAttribute('class', 'ds-qr-matrix');
  if (typeof Node !== 'undefined' && qrNode instanceof Node) {
    matrix.append(qrNode);
  } else {
    const codeCaption = document.createElement('span');
    codeCaption.setAttribute('class', 'ds-qr-fingerprint-label');
    codeCaption.textContent = 'Single-use pairing code';
    const codeEl = document.createElement('span');
    codeEl.setAttribute('class', 'ds-qr-code-value');
    codeEl.setAttribute('data-pairing-code', 'true');
    codeEl.textContent = pairingCode || '—';
    matrix.append(codeCaption, codeEl);
  }

  const fp = document.createElement('div');
  fp.setAttribute('class', 'ds-qr-fingerprint');
  const fpLabel = document.createElement('span');
  fpLabel.setAttribute('class', 'ds-qr-fingerprint-label');
  fpLabel.textContent = 'Host Ed25519 key fingerprint (compare with terminal before approving)';
  const fpValue = document.createElement('code');
  fpValue.setAttribute('class', 'ds-qr-fingerprint-value');
  fpValue.textContent = hostFingerprint || 'Unavailable';
  fp.append(fpLabel, fpValue);

  body.append(matrix, fp);
  root.append(head, body);

  if (typeof onCopyCode === 'function' || typeof onRefresh === 'function') {
    const actions = document.createElement('div');
    actions.setAttribute('class', 'ds-qr-pair-actions');
    if (typeof onCopyCode === 'function') {
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.setAttribute('class', 'ds-button primary');
      copyBtn.disabled = !pairingCode || expired;
      copyBtn.textContent = 'Copy pairing code';
      copyBtn.addEventListener('click', () => onCopyCode(pairingCode));
      actions.append(copyBtn);
    }
    if (typeof onRefresh === 'function') {
      const refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.setAttribute('class', 'ds-button');
      refreshBtn.textContent = expired ? 'Generate new code' : 'Rotate code';
      refreshBtn.addEventListener('click', onRefresh);
      actions.append(refreshBtn);
    }
    root.append(actions);
  }

  return root;
}

// ── Ephemeral Visual Surfaces (MessageBody::Surface, tag 10) ────────────────
// Safe declarative DOM renderer: zero innerHTML, zero inline style attributes,
// local Lucide icons only via .ds-icon[data-icon].

function surfaceIcon(name, extraClass = '') {
  const el = document.createElement('span');
  el.setAttribute('class', extraClass ? `ds-icon ${extraClass}` : 'ds-icon');
  el.setAttribute('data-icon', String(name));
  el.setAttribute('aria-hidden', 'true');
  return el;
}

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:']);

function isSafeHttpUrl(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f]/.test(trimmed)) return false;
  try {
    const parsed = new URL(trimmed);
    return SAFE_URL_PROTOCOLS.has(parsed.protocol) && !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

function classifyInlineCodeKind(code) {
  const trimmed = code.trim();
  if (!trimmed || /\s/.test(trimmed)) return 'code';
  if (/^[0-9a-f]{7,40}$/i.test(trimmed) && /[a-f]/i.test(trimmed) && /[0-9]/.test(trimmed)) return 'sha';
  if (/^(?:[./~]|(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+)(?::\d+(?::\d+)?)?$/.test(trimmed)) return 'path';
  return 'code';
}

function detectLeadingStatusTone(value) {
  const clean = String(value ?? '').replace(/^\*\*|\*\*$/g, '').trim().toLowerCase();
  if (!clean) return null;
  if (/^(?:passed|pass|ok|installed|deployed|healthy|connected|verified|done|complete|completed|ready)\b/.test(clean)) {
    return { tone: 'success' };
  }
  if (/^(?:failed|fail|error|blocked|denied|expired|broken|crash|crashed|timeout|timed out)\b/.test(clean)) {
    return { tone: 'danger' };
  }
  if (/^(?:pending|warning|needs\b|paused|waiting|stale|partial|unverified|reconnecting)\b/.test(clean)) {
    return { tone: 'warning' };
  }
  return null;
}

function createTextNode(text) {
  return document.createTextNode ? document.createTextNode(text) : text;
}

/**
 * Safe inline Markdown renderer (bold, emphasis without italics, strikethrough,
 * inline code / SHA / file path chips, safe http(s) links, and bare URL auto-links).
 * Never parses HTML and never emits italic styling (Design System Rule #5).
 */
function appendInlineMarkdown(target, input) {
  const text = String(input ?? '');
  let i = 0;

  while (i < text.length) {
    const ch = text[i];

    // 1. Inline code span: `...`
    if (ch === '`') {
      const end = text.indexOf('`', i + 1);
      if (end > i + 1) {
        const snippet = text.slice(i + 1, end);
        const code = document.createElement('code');
        code.setAttribute('class', 'ds-rich-code-inline');
        const kind = classifyInlineCodeKind(snippet);
        if (kind !== 'code') code.setAttribute('data-kind', kind);
        code.textContent = snippet;
        target.append(code);
        i = end + 1;
        continue;
      }
    }

    // 2. Markdown link: [label](url) — http/https only
    if (ch === '[') {
      const closeBracket = text.indexOf(']', i + 1);
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2);
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket);
          const url = text.slice(closeBracket + 2, closeParen).trim();
          if (isSafeHttpUrl(url)) {
            const a = document.createElement('a');
            a.setAttribute('class', 'ds-rich-link');
            a.setAttribute('href', url);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            appendInlineMarkdown(a, label);
            target.append(a);
          } else {
            target.append(createTextNode(label));
          }
          i = closeParen + 1;
          continue;
        }
      }
    }

    // 3. Bold: **...**
    if (ch === '*' && text[i + 1] === '*') {
      const end = text.indexOf('**', i + 2);
      if (end > i + 2) {
        const strong = document.createElement('strong');
        strong.setAttribute('class', 'ds-rich-strong');
        appendInlineMarkdown(strong, text.slice(i + 2, end));
        target.append(strong);
        i = end + 2;
        continue;
      }
    }

    // 4. Strikethrough: ~~...~~
    if (ch === '~' && text[i + 1] === '~') {
      const end = text.indexOf('~~', i + 2);
      if (end > i + 2) {
        const del = document.createElement('del');
        del.setAttribute('class', 'ds-rich-strike');
        appendInlineMarkdown(del, text.slice(i + 2, end));
        target.append(del);
        i = end + 2;
        continue;
      }
    }

    // 5. Emphasis without italics (DS Rule #5): *...* -> medium-weight span
    if (ch === '*' && text[i + 1] !== ' ' && text[i + 1] !== '*' && text[i + 1] !== undefined) {
      const end = text.indexOf('*', i + 1);
      if (end > i + 1 && text[end - 1] !== ' ') {
        const span = document.createElement('span');
        span.setAttribute('class', 'ds-rich-emph');
        appendInlineMarkdown(span, text.slice(i + 1, end));
        target.append(span);
        i = end + 1;
        continue;
      }
    }

    // 6. Bare http(s) URL auto-link
    if ((ch === 'h' || ch === 'H') && /^https?:\/\//i.test(text.slice(i))) {
      const prev = i > 0 ? text[i - 1] : '';
      if (!prev || /[\s([<>"']/.test(prev)) {
        const match = /^https?:\/\/[^\s<>"')\]]+/i.exec(text.slice(i));
        if (match) {
          let rawUrl = match[0];
          while (/[.,;:!?]$/.test(rawUrl)) rawUrl = rawUrl.slice(0, -1);
          if (isSafeHttpUrl(rawUrl)) {
            const a = document.createElement('a');
            a.setAttribute('class', 'ds-rich-link');
            a.setAttribute('href', rawUrl);
            a.setAttribute('target', '_blank');
            a.setAttribute('rel', 'noopener noreferrer');
            a.textContent = rawUrl;
            target.append(a);
            i += rawUrl.length;
            continue;
          }
        }
      }
    }

    let next = i + 1;
    while (next < text.length) {
      const nc = text[next];
      if (
        nc === '`'
        || nc === '['
        || nc === '*'
        || (nc === '~' && text[next + 1] === '~')
        || ((nc === 'h' || nc === 'H') && /^https?:\/\//i.test(text.slice(next)))
      ) {
        break;
      }
      next += 1;
    }
    target.append(createTextNode(text.slice(i, next)));
    i = next;
  }
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1);
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (trimmed[i] === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += trimmed[i];
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line) {
  if (!line || !line.includes('|')) return null;
  const cells = splitTableRow(line);
  if (cells.length === 0) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{2,}:?$/.test(cell)) return null;
    if (cell.startsWith(':') && cell.endsWith(':')) aligns.push('center');
    else if (cell.endsWith(':')) aligns.push('right');
    else aligns.push('left');
  }
  return aligns;
}

function isHorizontalRule(trimmed) {
  return /^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed);
}

function parseKvBulletText(text) {
  const t = text.trim();
  const match = /^\*\*([^*\n]{1,64}):\*\*\s+(.+)$/.exec(t)
    || /^\*\*([^*\n]{1,64})\*\*:\s+(.+)$/.exec(t);
  if (!match) return null;
  const key = match[1].trim();
  const value = match[2].trim();
  if (!key || !value) return null;
  return { key, value, tone: detectLeadingStatusTone(value)?.tone ?? null };
}

function countLeadingIndent(rawLine) {
  let spaces = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    if (rawLine[i] === ' ') spaces += 1;
    else if (rawLine[i] === '\t') spaces += 2;
    else break;
  }
  return Math.min(3, Math.floor(spaces / 2));
}

function looksLikeUnifiedDiff(lines, lang) {
  const lowerLang = String(lang || '').toLowerCase();
  if (lowerLang === 'diff' || lowerLang === 'patch') return true;
  if (lines.length < 2) return false;
  const hasHeader = lines.some(l => l.startsWith('diff --git ') || l.startsWith('@@ '));
  const hasChanges = lines.some(l => l.startsWith('+') || l.startsWith('-'));
  return hasHeader && hasChanges;
}

const CALLOUT_META = Object.freeze({
  NOTE: { title: 'Note', tone: 'neutral', icon: 'info' },
  TIP: { title: 'Tip', tone: 'accent', icon: 'sparkles' },
  IMPORTANT: { title: 'Important', tone: 'accent', icon: 'info' },
  WARNING: { title: 'Warning', tone: 'warning', icon: 'triangle-alert' },
  CAUTION: { title: 'Caution', tone: 'danger', icon: 'circle-alert' },
});

/**
 * Parses Markdown into structured block AST nodes without HTML parsing.
 * Supports headings, paragraphs, nested bullet lists, ordered lists, checklists,
 * structured key-value summary cards, fenced code blocks, unified diffs,
 * tables with alignment, blockquotes, GitHub callouts, and horizontal rules.
 */
export function parseRichBlocks(input, { allowDiff = true, structuredKv = true } = {}) {
  const lines = String(input ?? '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // 1. Fenced code block (```lang ... ```)
    const fenceMatch = /^(`{3,}|~{3,})\s*([^\s`~]*)?/.exec(trimmed);
    if (fenceMatch) {
      const fence = fenceMatch[1];
      const lang = fenceMatch[2] ? fenceMatch[2].trim() : '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      if (allowDiff && looksLikeUnifiedDiff(codeLines, lang)) {
        blocks.push({ type: 'diff', patch: codeLines.join('\n') });
      } else {
        blocks.push({ type: 'code', language: lang || null, code: codeLines.join('\n') });
      }
      continue;
    }

    // 2. Bare unified diff block (diff --git ... or @@ ... @@)
    if (allowDiff && (trimmed.startsWith('diff --git ') || (trimmed.startsWith('@@ ') && trimmed.includes(' @@')))) {
      const diffLines = [];
      while (i < lines.length) {
        const l = lines[i];
        const lt = l.trim();
        if (diffLines.length > 0 && !lt) break;
        if (
          diffLines.length === 0
          || l.startsWith('diff --git ')
          || l.startsWith('index ')
          || l.startsWith('--- ')
          || l.startsWith('+++ ')
          || l.startsWith('@@ ')
          || l.startsWith('+')
          || l.startsWith('-')
          || l.startsWith(' ')
          || l.startsWith('\\')
        ) {
          diffLines.push(l);
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ type: 'diff', patch: diffLines.join('\n') });
      continue;
    }

    // 3. Heading (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(trimmed);
    if (headingMatch) {
      blocks.push({ type: 'heading', level: headingMatch[1].length, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    // 4. Horizontal rule
    if (isHorizontalRule(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // 5. Blockquote / GitHub-style callout (> [!NOTE])
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        const nextContent = lines[i].trim().replace(/^>\s?/, '');
        if (quoteLines.length > 0 && /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s|$)/i.test(nextContent.trim())) {
          break;
        }
        quoteLines.push(nextContent);
        i += 1;
      }
      const firstLine = quoteLines[0]?.trim() || '';
      const calloutMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:\s+(.*))?$/i.exec(firstLine);
      if (calloutMatch) {
        const kind = calloutMatch[1].toUpperCase();
        const rest = [];
        if (calloutMatch[2]?.trim()) rest.push(calloutMatch[2].trim());
        rest.push(...quoteLines.slice(1));
        blocks.push({ type: 'callout', kind, text: rest.join('\n').trim() });
      } else {
        blocks.push({ type: 'quote', text: quoteLines.join('\n').trim() });
      }
      continue;
    }

    // 6. Markdown table (header | header + separator row)
    if (trimmed.includes('|') && i + 1 < lines.length) {
      const alignments = parseTableSeparator(lines[i + 1]);
      if (alignments) {
        const headers = splitTableRow(raw);
        if (headers.length === alignments.length) {
          i += 2;
          const rows = [];
          while (i < lines.length && lines[i].trim().includes('|')) {
            const rowTrim = lines[i].trim();
            if (!rowTrim) break;
            const cells = splitTableRow(lines[i]);
            while (cells.length < headers.length) cells.push('');
            rows.push(cells.slice(0, headers.length));
            i += 1;
          }
          blocks.push({ type: 'table', headers, alignments, rows });
          continue;
        }
      }
    }

    // 7. Task checklist (- [x] / - [ ])
    if (/^[-*+]\s+\[[ xX]\]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length) {
        const lm = /^[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(lines[i].trim());
        if (!lm) break;
        items.push({ checked: lm[1].toLowerCase() === 'x', text: lm[2].trim() });
        i += 1;
      }
      blocks.push({ type: 'checklist', items });
      continue;
    }

    // 8. Ordered list (1. item)
    if (/^\d+[.)]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length) {
        const lm = /^(\d+)[.)]\s+(.*)$/.exec(lines[i].trim());
        if (!lm) break;
        items.push({ index: Number(lm[1]), text: lm[2].trim(), indent: countLeadingIndent(lines[i]) });
        i += 1;
      }
      blocks.push({ type: 'orderedList', items });
      continue;
    }

    // 9. Unordered list (possibly nested, or upgraded to structured KV card)
    if (/^[-*+]\s+/.test(trimmed)) {
      const items = [];
      while (i < lines.length) {
        const curRaw = lines[i];
        const curTrim = curRaw.trim();
        if (!curTrim) break;
        if (/^[-*+]\s+\[[ xX]\]\s+/.test(curTrim)) break;
        const bm = /^[-*+]\s+(.*)$/.exec(curTrim);
        if (!bm) break;
        items.push({ text: bm[1].trim(), indent: countLeadingIndent(curRaw) });
        i += 1;
      }
      const allTopLevel = items.length >= 2 && items.every(it => it.indent === 0);
      const kvRows = allTopLevel && structuredKv ? items.map(it => parseKvBulletText(it.text)) : null;
      if (kvRows && kvRows.every(Boolean)) {
        blocks.push({ type: 'kv', rows: kvRows });
      } else {
        blocks.push({ type: 'list', items });
      }
      continue;
    }

    // 10. Paragraph (collect contiguous plain lines)
    const pLines = [trimmed];
    i += 1;
    while (i < lines.length) {
      const nextRaw = lines[i];
      const nextTrim = nextRaw.trim();
      if (!nextTrim) break;
      if (
        /^(`{3,}|~{3,})/.test(nextTrim)
        || /^#{1,4}\s+/.test(nextTrim)
        || nextTrim.startsWith('>')
        || isHorizontalRule(nextTrim)
        || /^[-*+]\s+/.test(nextTrim)
        || /^\d+[.)]\s+/.test(nextTrim)
        || (allowDiff && nextTrim.startsWith('diff --git '))
        || (nextTrim.includes('|') && i + 1 < lines.length && parseTableSeparator(lines[i + 1]) !== null)
      ) {
        break;
      }
      pLines.push(nextTrim);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: pLines.join('\n') });
  }

  return blocks;
}

function buildCodeBlockEl(code, language) {
  const wrap = document.createElement('div');
  wrap.setAttribute('class', 'ds-rich-codeblock');

  const head = document.createElement('div');
  head.setAttribute('class', 'ds-rich-codeblock-head');
  const langWrap = document.createElement('span');
  langWrap.setAttribute('class', 'ds-rich-codeblock-lang');
  langWrap.append(surfaceIcon('code'));
  const langText = document.createElement('span');
  langText.textContent = language || 'code';
  langWrap.append(langText);

  const copyBtn = document.createElement('button');
  copyBtn.setAttribute('type', 'button');
  copyBtn.setAttribute('class', 'ds-rich-codeblock-copy');
  copyBtn.setAttribute('aria-label', `Copy ${language || 'code'} snippet`);
  const copyIcon = surfaceIcon('copy');
  const copyLabel = document.createElement('span');
  copyLabel.textContent = 'Copy';
  copyBtn.append(copyIcon, copyLabel);
  let copyTimer = null;
  copyBtn.addEventListener('click', () => {
    const done = () => {
      copyBtn.setAttribute('data-copied', 'true');
      copyIcon.setAttribute('data-icon', 'check');
      copyLabel.textContent = 'Copied';
      if (copyTimer) clearTimeout(copyTimer);
      copyTimer = setTimeout(() => {
        copyBtn.removeAttribute('data-copied');
        copyIcon.setAttribute('data-icon', 'copy');
        copyLabel.textContent = 'Copy';
      }, 1600);
    };
    if (globalThis.navigator?.clipboard?.writeText) {
      Promise.resolve(globalThis.navigator.clipboard.writeText(code)).then(done).catch(() => {});
    } else {
      done();
    }
  });
  head.append(langWrap, copyBtn);

  const pre = document.createElement('pre');
  pre.setAttribute('class', 'ds-rich-codeblock-body');
  const codeEl = document.createElement('code');
  const lines = String(code ?? '').split('\n');
  if (lines.length >= 2) {
    codeEl.setAttribute('class', 'ds-rich-codeblock-lines');
    lines.forEach((line, idx) => {
      const row = document.createElement('span');
      row.setAttribute('class', 'ds-rich-code-line');
      const ln = document.createElement('span');
      ln.setAttribute('class', 'ds-rich-code-ln');
      ln.setAttribute('aria-hidden', 'true');
      ln.textContent = String(idx + 1);
      const txt = document.createElement('span');
      txt.setAttribute('class', 'ds-rich-code-txt');
      txt.textContent = line.length ? line : ' ';
      row.append(ln, txt);
      codeEl.append(row);
    });
  } else {
    codeEl.textContent = code;
  }
  pre.append(codeEl);

  wrap.append(head, pre);
  return wrap;
}

const PRESENTATION_TONES = new Set(['neutral', 'accent', 'success', 'warning', 'danger']);

/**
 * Full Edith Design System rich chat / message renderer.
 * Pure DOM, zero innerHTML, zero inline styles, strict CSP, no italics (Rule #5).
 */
export function renderRichText(
  text,
  { compact = false, allowDiff = true, structuredKv = true, presentation = null, className = '' } = {},
) {
  const root = document.createElement('div');
  const classes = ['ds-rich'];
  if (compact) classes.push('ds-rich-compact');
  if (className) classes.push(className);
  root.setAttribute('class', classes.join(' '));

  if (presentation && typeof presentation === 'object' && presentation.label && presentation.layout !== 'plain') {
    const bar = document.createElement('div');
    bar.setAttribute('class', 'ds-rich-presentation-bar');
    const tone = PRESENTATION_TONES.has(presentation.tone) ? presentation.tone : 'neutral';
    bar.append(pill(String(presentation.label), { tone }));
    if (presentation.needsUserAction) {
      bar.append(pill('Needs action', { tone: 'warning' }));
    }
    if (presentation.source === 'jev') {
      const hint = document.createElement('span');
      hint.setAttribute('class', 'ds-rich-presentation-source');
      hint.textContent = 'Structured with jev';
      bar.append(hint);
    }
    root.append(bar);
  }

  const blocks = parseRichBlocks(text, { allowDiff, structuredKv });
  for (const block of blocks) {
    if (block.type === 'heading') {
      const tag = block.level === 1 ? 'h3' : block.level === 2 ? 'h4' : block.level === 3 ? 'h5' : 'h6';
      const el = document.createElement(tag);
      el.setAttribute('class', `ds-rich-heading ds-rich-h${block.level}`);
      appendInlineMarkdown(el, block.text);
      root.append(el);
    } else if (block.type === 'paragraph') {
      const p = document.createElement('p');
      p.setAttribute('class', 'ds-rich-p');
      const pLines = block.text.split('\n');
      pLines.forEach((line, idx) => {
        if (idx > 0) p.append(document.createElement('br'));
        appendInlineMarkdown(p, line);
      });
      root.append(p);
    } else if (block.type === 'list') {
      const ul = document.createElement('ul');
      ul.setAttribute('class', 'ds-rich-list');
      ul.setAttribute('role', 'list');
      for (const item of block.items) {
        const li = document.createElement('li');
        li.setAttribute('class', 'ds-rich-list-item');
        if (item.indent > 0) li.setAttribute('data-indent', String(item.indent));
        const dot = document.createElement('span');
        dot.setAttribute('class', 'ds-rich-bullet');
        dot.setAttribute('aria-hidden', 'true');
        const copy = document.createElement('span');
        copy.setAttribute('class', 'ds-rich-item-copy');
        appendInlineMarkdown(copy, item.text);
        li.append(dot, copy);
        ul.append(li);
      }
      root.append(ul);
    } else if (block.type === 'orderedList') {
      const ol = document.createElement('ol');
      ol.setAttribute('class', 'ds-rich-olist');
      for (const item of block.items) {
        const li = document.createElement('li');
        li.setAttribute('class', 'ds-rich-olist-item');
        if (item.indent > 0) li.setAttribute('data-indent', String(item.indent));
        const num = document.createElement('span');
        num.setAttribute('class', 'ds-rich-order-num');
        num.textContent = `${item.index}.`;
        const copy = document.createElement('span');
        copy.setAttribute('class', 'ds-rich-item-copy');
        appendInlineMarkdown(copy, item.text);
        li.append(num, copy);
        ol.append(li);
      }
      root.append(ol);
    } else if (block.type === 'checklist') {
      const ul = document.createElement('ul');
      ul.setAttribute('class', 'ds-rich-checklist');
      ul.setAttribute('role', 'list');
      for (const item of block.items) {
        const li = document.createElement('li');
        li.setAttribute('class', 'ds-rich-check-item');
        li.setAttribute('data-checked', item.checked ? 'true' : 'false');
        const mark = document.createElement('span');
        mark.setAttribute('class', 'ds-rich-check-icon');
        mark.setAttribute('aria-hidden', 'true');
        mark.append(surfaceIcon(item.checked ? 'circle-check' : 'circle-dashed'));
        const copy = document.createElement('span');
        copy.setAttribute('class', 'ds-rich-item-copy');
        appendInlineMarkdown(copy, item.text);
        const sr = document.createElement('span');
        sr.setAttribute('class', 'ds-sr-only');
        sr.textContent = item.checked ? 'Completed: ' : 'Pending: ';
        li.append(sr, mark, copy);
        ul.append(li);
      }
      root.append(ul);
    } else if (block.type === 'kv') {
      const dl = document.createElement('dl');
      dl.setAttribute('class', 'ds-rich-kv');
      for (const row of block.rows) {
        const wrap = document.createElement('div');
        wrap.setAttribute('class', 'ds-rich-kv-row');
        if (row.tone) wrap.setAttribute('data-tone', row.tone);
        const dt = document.createElement('dt');
        dt.textContent = row.key;
        const dd = document.createElement('dd');
        if (row.tone) {
          const dot = document.createElement('span');
          dot.setAttribute('class', 'ds-rich-kv-dot');
          dot.setAttribute('data-tone', row.tone);
          dot.setAttribute('aria-hidden', 'true');
          dd.append(dot);
        }
        const valWrap = document.createElement('span');
        valWrap.setAttribute('class', 'ds-rich-kv-val');
        appendInlineMarkdown(valWrap, row.value);
        dd.append(valWrap);
        wrap.append(dt, dd);
        dl.append(wrap);
      }
      root.append(dl);
    } else if (block.type === 'code') {
      root.append(buildCodeBlockEl(block.code, block.language));
    } else if (block.type === 'diff') {
      const pathMatch = /^diff --git a\/(\S+) b\/(\S+)/m.exec(block.patch);
      root.append(diffView({ filePath: pathMatch ? pathMatch[2] : 'patch.diff', patch: block.patch }));
    } else if (block.type === 'table') {
      const wrap = document.createElement('div');
      wrap.setAttribute('class', 'ds-rich-table-wrap');
      wrap.setAttribute('role', 'region');
      wrap.setAttribute('tabindex', '0');
      wrap.setAttribute('aria-label', 'Data table');
      const table = document.createElement('table');
      table.setAttribute('class', 'ds-rich-table');
      const thead = document.createElement('thead');
      const htr = document.createElement('tr');
      block.headers.forEach((cell, idx) => {
        const th = document.createElement('th');
        th.setAttribute('scope', 'col');
        th.setAttribute('data-align', block.alignments[idx] || 'left');
        appendInlineMarkdown(th, cell);
        htr.append(th);
      });
      thead.append(htr);
      const tbody = document.createElement('tbody');
      for (const row of block.rows) {
        const tr = document.createElement('tr');
        row.forEach((cell, idx) => {
          const td = document.createElement('td');
          td.setAttribute('data-align', block.alignments[idx] || 'left');
          appendInlineMarkdown(td, cell);
          tr.append(td);
        });
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      root.append(wrap);
    } else if (block.type === 'quote') {
      const bq = document.createElement('blockquote');
      bq.setAttribute('class', 'ds-rich-quote');
      block.text.split('\n').forEach((line, idx) => {
        if (idx > 0) bq.append(document.createElement('br'));
        appendInlineMarkdown(bq, line);
      });
      root.append(bq);
    } else if (block.type === 'callout') {
      const meta = CALLOUT_META[block.kind] || CALLOUT_META.NOTE;
      const box = document.createElement('aside');
      box.setAttribute('class', 'ds-rich-callout');
      box.setAttribute('data-kind', block.kind);
      box.setAttribute('data-tone', meta.tone);
      box.setAttribute('role', 'note');
      const head = document.createElement('div');
      head.setAttribute('class', 'ds-rich-callout-head');
      head.append(surfaceIcon(meta.icon));
      const title = document.createElement('strong');
      title.textContent = meta.title;
      head.append(title);
      box.append(head);
      if (block.text) {
        const body = document.createElement('p');
        body.setAttribute('class', 'ds-rich-callout-body');
        block.text.split('\n').forEach((line, idx) => {
          if (idx > 0) body.append(document.createElement('br'));
          appendInlineMarkdown(body, line);
        });
        box.append(body);
      }
      root.append(box);
    } else if (block.type === 'hr') {
      const hr = document.createElement('hr');
      hr.setAttribute('class', 'ds-rich-hr');
      root.append(hr);
    }
  }

  return root;
}

/** Safe subset Markdown renderer delegating to renderRichText. Never parses HTML. */
export function renderSurfaceMarkdown(text) {
  return renderRichText(text, {
    compact: true,
    allowDiff: true,
    structuredKv: true,
    className: 'ds-surface-markdown',
  });
}

const SURFACE_KIND_LABELS = Object.freeze({
  Summary: 'Summary',
  DiffReview: 'Diff review',
  Decision: 'Decision',
  Progress: 'Progress',
  Comparison: 'Comparison',
  Custom: 'Surface',
});

const SURFACE_KIND_TONES = Object.freeze({
  Summary: 'neutral',
  DiffReview: 'accent',
  Decision: 'warning',
  Progress: 'accent',
  Comparison: 'neutral',
  Custom: 'neutral',
});

function readGroupSelection(selectedByGroup, groupId) {
  if (!selectedByGroup) return new Set();
  const entry = selectedByGroup instanceof Map ? selectedByGroup.get(groupId) : selectedByGroup[groupId];
  if (!entry) return new Set();
  return entry instanceof Set ? new Set(entry) : new Set(Array.isArray(entry) ? entry : []);
}

function renderSurfaceBlock(block, { surfaceId, draftScope = '', selectedByGroup, disabled, onSelect }) {
  const focusScope = draftScope ? `${draftScope}:` : '';
  if (!block || typeof block !== 'object') return null;

  if (block.Markdown) {
    return renderSurfaceMarkdown(block.Markdown.text);
  }

  if (block.Metrics && Array.isArray(block.Metrics.items)) {
    const grid = document.createElement('div');
    grid.setAttribute('class', 'ds-surface-metrics');
    for (const item of block.Metrics.items) {
      const cell = document.createElement('div');
      cell.setAttribute('class', 'ds-surface-metric');
      cell.setAttribute('data-tone', String(item.tone || 'Neutral'));
      const label = document.createElement('span');
      label.setAttribute('class', 'ds-surface-metric-label');
      label.textContent = String(item.label ?? '');
      const val = document.createElement('strong');
      val.setAttribute('class', 'ds-surface-metric-value');
      val.textContent = String(item.value ?? '');
      cell.append(label, val);
      grid.append(cell);
    }
    return grid;
  }

  if (block.KeyValue && Array.isArray(block.KeyValue.rows)) {
    const dl = document.createElement('dl');
    dl.setAttribute('class', 'ds-surface-kv');
    for (const row of block.KeyValue.rows) {
      const wrap = document.createElement('div');
      wrap.setAttribute('class', 'ds-surface-kv-row');
      const dt = document.createElement('dt');
      dt.textContent = String(row.key ?? '');
      const dd = document.createElement('dd');
      dd.textContent = String(row.value ?? '');
      wrap.append(dt, dd);
      dl.append(wrap);
    }
    return dl;
  }

  if (block.Diff) {
    return diffView({
      filePath: block.Diff.path || 'patch.diff',
      added: block.Diff.additions,
      removed: block.Diff.deletions,
      patch: block.Diff.hunk || '',
    });
  }

  if (block.Choices && Array.isArray(block.Choices.options)) {
    const { group_id: groupId, prompt, multi, options } = block.Choices;
    const selected = readGroupSelection(selectedByGroup, groupId);
    const fieldset = document.createElement('fieldset');
    fieldset.setAttribute('class', 'ds-surface-choices');
    fieldset.setAttribute('data-group-id', String(groupId || ''));
    if (prompt) {
      const legend = document.createElement('legend');
      legend.textContent = String(prompt);
      fieldset.append(legend);
    }
    for (const opt of options) {
      const isChecked = selected.has(opt.id);
      const label = document.createElement('label');
      label.setAttribute('class', 'ds-surface-choice');
      label.setAttribute('data-option-id', String(opt.id || ''));
      label.setAttribute('data-selected', String(isChecked));
      if (disabled) label.setAttribute('data-disabled', 'true');
      const input = document.createElement('input');
      input.type = multi ? 'checkbox' : 'radio';
      input.name = `ds-surface-${surfaceId}-${groupId}`;
      input.value = String(opt.id || '');
      input.setAttribute('data-focus-key', `surface-choice:${focusScope}${surfaceId}:${groupId}:${opt.id}`);
      input.checked = isChecked;
      input.disabled = Boolean(disabled);
      input.addEventListener('change', () => {
        if (disabled) return;
        const next = readGroupSelection(selectedByGroup, groupId);
        if (multi) {
          if (input.checked) next.add(opt.id);
          else next.delete(opt.id);
        } else {
          next.clear();
          next.add(opt.id);
        }
        onSelect?.(groupId, [...next]);
      });
      const copy = document.createElement('span');
      copy.setAttribute('class', 'ds-surface-choice-copy');
      const optLabel = document.createElement('span');
      optLabel.setAttribute('class', 'ds-surface-choice-label');
      optLabel.textContent = String(opt.label ?? '');
      copy.append(optLabel);
      if (opt.description) {
        const desc = document.createElement('span');
        desc.setAttribute('class', 'ds-surface-choice-desc');
        desc.textContent = String(opt.description);
        copy.append(desc);
      }
      label.append(input, copy);
      fieldset.append(label);
    }
    return fieldset;
  }

  if (block.Checklist && Array.isArray(block.Checklist.items)) {
    const { group_id: groupId, items } = block.Checklist;
    const hasOverride = selectedByGroup instanceof Map
      ? selectedByGroup.has(groupId)
      : Boolean(selectedByGroup && Object.hasOwn(selectedByGroup, groupId));
    const selected = hasOverride
      ? readGroupSelection(selectedByGroup, groupId)
      : new Set(items.filter(item => item.checked).map(item => item.id));
    const fieldset = document.createElement('fieldset');
    fieldset.setAttribute('class', 'ds-surface-checklist');
    fieldset.setAttribute('data-group-id', String(groupId || ''));
    for (const item of items) {
      const isChecked = selected.has(item.id);
      const label = document.createElement('label');
      label.setAttribute('class', 'ds-surface-check-row');
      label.setAttribute('data-item-id', String(item.id || ''));
      label.setAttribute('data-checked', String(isChecked));
      if (disabled) label.setAttribute('data-disabled', 'true');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.value = String(item.id || '');
      input.setAttribute('data-focus-key', `surface-check:${focusScope}${surfaceId}:${groupId}:${item.id}`);
      input.checked = isChecked;
      input.disabled = Boolean(disabled);
      input.addEventListener('change', () => {
        if (disabled) return;
        const next = new Set(selected);
        if (input.checked) next.add(item.id);
        else next.delete(item.id);
        onSelect?.(groupId, [...next]);
      });
      const textSpan = document.createElement('span');
      textSpan.setAttribute('class', 'ds-surface-check-label');
      textSpan.textContent = String(item.label ?? '');
      label.append(input, textSpan);
      fieldset.append(label);
    }
    return fieldset;
  }

  if (block.Timeline && Array.isArray(block.Timeline.steps)) {
    const list = document.createElement('ol');
    list.setAttribute('class', 'ds-surface-timeline');
    list.setAttribute('role', 'list');
    for (const step of block.Timeline.steps) {
      const status = String(step.status || 'Pending');
      const li = document.createElement('li');
      li.setAttribute('class', 'ds-surface-step');
      li.setAttribute('data-status', status);
      const iconWrap = document.createElement('span');
      iconWrap.setAttribute('class', 'ds-surface-step-icon');
      const iconName = status === 'Done'
        ? 'circle-check'
        : status === 'Active'
          ? 'loader-circle'
          : status === 'Failed'
            ? 'circle-x'
            : 'circle-dashed';
      iconWrap.append(surfaceIcon(iconName, status === 'Active' ? 'ds-spin' : ''));
      const copy = document.createElement('span');
      copy.setAttribute('class', 'ds-surface-step-copy');
      const stepLabel = document.createElement('span');
      stepLabel.setAttribute('class', 'ds-surface-step-label');
      stepLabel.textContent = String(step.label ?? '');
      copy.append(stepLabel);
      if (step.detail) {
        const detail = document.createElement('span');
        detail.setAttribute('class', 'ds-surface-step-detail');
        detail.textContent = String(step.detail);
        copy.append(detail);
      }
      li.append(iconWrap, copy);
      list.append(li);
    }
    return list;
  }

  if (block.Code) {
    const wrap = document.createElement('div');
    wrap.setAttribute('class', 'ds-surface-code');
    if (block.Code.language) {
      const head = document.createElement('div');
      head.setAttribute('class', 'ds-surface-code-head');
      head.append(surfaceIcon('code'));
      const lang = document.createElement('span');
      lang.textContent = String(block.Code.language);
      head.append(lang);
      wrap.append(head);
    }
    const pre = document.createElement('pre');
    const code = document.createElement('code');
    code.textContent = String(block.Code.text ?? '');
    pre.append(code);
    wrap.append(pre);
    return wrap;
  }

  if (block.Notice) {
    const tone = String(block.Notice.tone || 'Neutral');
    const notice = document.createElement('div');
    notice.setAttribute('class', 'ds-surface-notice');
    notice.setAttribute('data-tone', tone);
    notice.setAttribute('role', tone === 'Danger' || tone === 'Warning' ? 'alert' : 'status');
    const iconName = tone === 'Danger'
      ? 'circle-alert'
      : tone === 'Warning'
        ? 'triangle-alert'
        : tone === 'Success'
          ? 'circle-check'
          : 'info';
    const text = document.createElement('span');
    text.textContent = String(block.Notice.text ?? '');
    notice.append(surfaceIcon(iconName), text);
    return notice;
  }

  if (block.Progress) {
    const total = Math.max(1, Number(block.Progress.total) || 1);
    const current = Math.max(0, Math.min(total, Number(block.Progress.current) || 0));
    const wrap = document.createElement('div');
    wrap.setAttribute('class', 'ds-surface-progress');
    const head = document.createElement('div');
    head.setAttribute('class', 'ds-surface-progress-head');
    const label = document.createElement('span');
    label.setAttribute('class', 'ds-surface-progress-label');
    label.textContent = String(block.Progress.label ?? 'Progress');
    const countEl = document.createElement('span');
    countEl.setAttribute('class', 'ds-surface-progress-count');
    countEl.textContent = `${current} / ${total}`;
    head.append(label, countEl);
    const bar = document.createElement('progress');
    bar.setAttribute('class', 'ds-surface-progress-bar');
    bar.setAttribute('max', String(total));
    bar.setAttribute('value', String(current));
    bar.setAttribute('aria-label', String(block.Progress.label ?? 'Progress'));
    bar.value = current;
    bar.max = total;
    wrap.append(head, bar);
    return wrap;
  }

  return null;
}

/**
 * Interactive Ephemeral Visual Surface card (MessageBody::Surface, tag 10).
 * Pure data AST renderer: never parses HTML or sets inline styles.
 */
export function surfaceCard(doc = {}, {
  selectedByGroup = null,
  draftScope = '',
  note = '',
  disabled = false,
  feedback = '',
  feedbackTone = 'neutral',
  onSelect = null,
  onNoteChange = null,
  onAction = null,
  onDismiss = null,
} = {}) {
  const surfaceId = String(doc.surface_id || '');
  const rev = String(doc.rev ?? '0');
  const kind = String(doc.kind || 'Summary');
  const actions = Array.isArray(doc.actions) ? doc.actions : [];
  const blocks = Array.isArray(doc.blocks) ? doc.blocks : [];

  const card = document.createElement('article');
  card.setAttribute('class', 'ds-surface-card');
  card.setAttribute('data-surface-id', surfaceId);
  card.setAttribute('data-rev', rev);
  card.setAttribute('data-kind', kind);
  card.setAttribute('aria-label', String(doc.title || 'Visual surface'));

  const head = document.createElement('header');
  head.setAttribute('class', 'ds-surface-head');
  const heading = document.createElement('div');
  heading.setAttribute('class', 'ds-surface-heading');

  const meta = document.createElement('div');
  meta.setAttribute('class', 'ds-surface-meta');
  meta.append(pill(SURFACE_KIND_LABELS[kind] || 'Surface', { tone: SURFACE_KIND_TONES[kind] || 'neutral' }));
  const revTag = document.createElement('span');
  revTag.textContent = `rev ${rev}`;
  meta.append(revTag);
  if (doc.example) meta.append(pill('Example', { tone: 'neutral' }));

  const title = document.createElement('h3');
  title.setAttribute('class', 'ds-surface-title');
  title.textContent = String(doc.title || '');
  heading.append(meta, title);
  if (doc.subtitle) {
    const subtitle = document.createElement('p');
    subtitle.setAttribute('class', 'ds-surface-subtitle');
    subtitle.textContent = String(doc.subtitle);
    heading.append(subtitle);
  }
  head.append(heading);

  if (typeof onDismiss === 'function') {
    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.setAttribute('class', 'ds-button ds-surface-dismiss');
    dismissBtn.setAttribute('data-action', 'dismiss-surface');
    dismissBtn.setAttribute('aria-label', `Dismiss ${String(doc.title || 'surface')}`);
    dismissBtn.append(surfaceIcon('x'));
    dismissBtn.addEventListener('click', () => onDismiss(surfaceId));
    head.append(dismissBtn);
  }
  card.append(head);

  if (blocks.length > 0) {
    const body = document.createElement('div');
    body.setAttribute('class', 'ds-surface-body');
    for (const block of blocks) {
      const rendered = renderSurfaceBlock(block, { surfaceId, draftScope, selectedByGroup, disabled, onSelect });
      if (rendered) body.append(rendered);
    }
    card.append(body);
  }

  if (actions.length > 0 || feedback) {
    const footer = document.createElement('footer');
    footer.setAttribute('class', 'ds-surface-footer');
    if (actions.length > 0) {
      if (typeof onNoteChange === 'function') {
        const noteInput = document.createElement('input');
        noteInput.type = 'text';
        noteInput.setAttribute('class', 'ds-surface-note');
        noteInput.setAttribute('placeholder', 'Optional note for this response…');
        noteInput.setAttribute('aria-label', `Note for ${String(doc.title || 'surface')}`);
        noteInput.setAttribute('data-draft-key', `surface-note:${draftScope ? `${draftScope}:` : ''}${surfaceId}`);
        noteInput.value = String(note || '');
        noteInput.disabled = Boolean(disabled);
        noteInput.addEventListener('input', () => onNoteChange(noteInput.value));
        footer.append(noteInput);
      }
      const actionRow = document.createElement('div');
      actionRow.setAttribute('class', 'ds-surface-actions');
      for (const action of actions) {
        const btn = document.createElement('button');
        btn.type = 'button';
        const styleName = String(action.style || 'Secondary');
        btn.setAttribute('class', styleName === 'Primary' ? 'ds-button primary' : 'ds-button');
        if (styleName === 'Destructive') btn.setAttribute('data-variant', 'danger');
        btn.setAttribute('data-surface-action', String(action.id || ''));
        btn.disabled = Boolean(disabled);
        btn.textContent = String(action.label ?? '');
        btn.addEventListener('click', () => {
          if (disabled) return;
          onAction?.(action);
        });
        actionRow.append(btn);
      }
      footer.append(actionRow);
    }
    if (feedback) {
      const fb = document.createElement('p');
      fb.setAttribute('class', 'ds-surface-feedback');
      fb.setAttribute('data-tone', String(feedbackTone || 'neutral'));
      fb.setAttribute('role', 'status');
      fb.textContent = String(feedback);
      footer.append(fb);
    }
    card.append(footer);
  }

  return card;
}

/* ══════════════════════════════════════════════════════════
 * EDITH BEAUTIFUL UI SYSTEM — 12 Atoms & 28 Primitives
 * Repurposed from beautifului.dev (MIT) with strict CSP safety,
 * local Lucide icons, Edith emerald/mint tokens & zero external deps.
 * ══════════════════════════════════════════════════════════ */

function dsEl(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') node.setAttribute('class', String(v));
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
    else node.setAttribute(k, v === true ? 'true' : String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
  return node;
}

function dsSvg(tag, attrs = {}, children = []) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    node.setAttribute(k, String(v));
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child) node.append(child);
  }
  return node;
}

function dsGlyph(name, size = 14) {
  const g = dsEl('span', { class: 'ds-icon', 'data-icon': name, 'aria-hidden': 'true' });
  if (size && size !== 14) g.style.fontSize = `${size}px`;
  return g;
}

function dsSafeSetStyle(node, prop, value) {
  if (!node || !node.style) return;
  if (typeof node.style.setProperty === 'function') node.style.setProperty(prop, value);
  else node.style[prop] = value;
}

/* ── 12 Atoms ────────────────────────────────────────────── */

export function uiButton({
  label = '',
  variant = 'secondary',
  size = 'md',
  shape = 'pill',
  icon = '',
  trailingIcon = '',
  disabled = false,
  type = 'button',
  onClick = null,
  ariaLabel = '',
  className = '',
} = {}) {
  const btn = dsEl('button', {
    type,
    class: `ds-ui-btn${className ? ` ${className}` : ''}`,
    'data-variant': variant,
    'data-size': size,
    'data-shape': shape,
    'aria-label': ariaLabel || null,
  });
  btn.disabled = Boolean(disabled);
  if (disabled) btn.setAttribute('aria-disabled', 'true');
  if (icon) btn.append(typeof icon === 'string' ? dsGlyph(icon, size === 'xs' ? 12 : 14) : icon);
  if (label) btn.append(dsEl('span', { text: label }));
  if (trailingIcon) btn.append(typeof trailingIcon === 'string' ? dsGlyph(trailingIcon, size === 'xs' ? 12 : 14) : trailingIcon);
  if (typeof onClick === 'function') btn.addEventListener('click', onClick);
  return btn;
}

export function tokenChip(value, { tone = 'neutral', mono = true, className = '' } = {}) {
  return dsEl('span', {
    class: `ds-token-chip${className ? ` ${className}` : ''}`,
    'data-tone': tone,
    'data-mono': String(Boolean(mono)),
    text: String(value ?? ''),
  });
}

export function monogram(label, { tone = 'neutral', size = 'md', className = '' } = {}) {
  const clean = String(label || '?').trim();
  const initials = clean.slice(0, 1).toUpperCase();
  return dsEl('span', {
    class: `ds-monogram${className ? ` ${className}` : ''}`,
    'data-tone': tone,
    'data-size': size,
    'aria-hidden': 'true',
    text: initials,
  });
}

export function entityChip({ label = '', mark = null, tone = 'neutral', subtitle = '', onClick = null, className = '' } = {}) {
  const tag = typeof onClick === 'function' ? 'button' : 'span';
  const node = dsEl(tag, {
    type: tag === 'button' ? 'button' : null,
    class: `ds-entity-chip${className ? ` ${className}` : ''}`,
  });
  node.append(mark || monogram(label, { tone, size: 'sm' }));
  node.append(dsEl('span', { class: 'ds-entity-chip-label', text: label }));
  if (subtitle) node.append(dsEl('span', { class: 'ds-entity-chip-sub', text: subtitle }));
  if (typeof onClick === 'function') node.addEventListener('click', onClick);
  return node;
}

export function progressRing({
  value = 0,
  max = 100,
  size = 20,
  stroke = 2.2,
  indeterminate = false,
  tone = 'accent',
  center = null,
  label = 'Progress',
  className = '',
} = {}) {
  const s = Math.max(14, Number(size) || 20);
  const sw = Math.max(1.5, Number(stroke) || 2.2);
  const r = (s - sw) / 2;
  const c = 2 * Math.PI * r;
  const ratio = indeterminate ? 0.3 : Math.max(0, Math.min(1, max > 0 ? Number(value) / Number(max) : 0));
  const wrap = dsEl('span', {
    class: `ds-progress-ring${className ? ` ${className}` : ''}`,
    role: 'progressbar',
    'aria-label': label,
    'data-tone': tone,
    'data-indeterminate': indeterminate ? 'true' : null,
    'aria-valuenow': indeterminate ? null : String(Math.round(ratio * 100)),
    'aria-valuemin': '0',
    'aria-valuemax': '100',
  });
  dsSafeSetStyle(wrap, 'width', `${s}px`);
  dsSafeSetStyle(wrap, 'height', `${s}px`);
  const svg = dsSvg('svg', { width: s, height: s, viewBox: `0 0 ${s} ${s}`, 'aria-hidden': 'true' }, [
    dsSvg('circle', { class: 'ds-progress-ring-track', cx: s / 2, cy: s / 2, r, 'stroke-width': sw }),
    dsSvg('circle', {
      class: 'ds-progress-ring-arc',
      cx: s / 2,
      cy: s / 2,
      r,
      'stroke-width': sw,
      'stroke-dasharray': c,
      'stroke-dashoffset': c * (1 - ratio),
    }),
  ]);
  wrap.append(svg);
  if (center !== null && center !== undefined) {
    wrap.append(dsEl('span', { class: 'ds-progress-ring-center', text: String(center) }));
  }
  return wrap;
}

export function segmentedControl({ items = [], value = '', onChange = null, label = 'Options', className = '' } = {}) {
  const list = items.map((item) => (typeof item === 'string' ? { value: item, label: item } : item));
  let current = value || (list[0]?.value ?? '');
  const root = dsEl('div', {
    class: `ds-seg-control${className ? ` ${className}` : ''}`,
    role: 'tablist',
    'aria-label': label,
  });
  dsSafeSetStyle(root, 'grid-template-columns', `repeat(${Math.max(1, list.length)}, minmax(0, 1fr))`);
  const thumb = dsEl('span', { class: 'ds-seg-thumb', 'aria-hidden': 'true' });
  const count = Math.max(1, list.length);
  dsSafeSetStyle(thumb, 'width', `calc((100% - 4px) / ${count})`);
  root.append(thumb);

  const buttons = [];
  const sync = () => {
    const idx = Math.max(0, list.findIndex((item) => item.value === current));
    dsSafeSetStyle(thumb, 'transform', `translateX(${idx * 100}%)`);
    buttons.forEach((btn, i) => {
      const active = list[i].value === current;
      btn.setAttribute('aria-selected', String(active));
      btn.setAttribute('tabindex', active ? '0' : '-1');
    });
  };
  list.forEach((item, i) => {
    const btn = dsEl('button', {
      type: 'button',
      class: 'ds-seg-btn',
      role: 'tab',
      'aria-selected': String(item.value === current),
      text: item.label,
    });
    btn.addEventListener('click', () => {
      if (current === item.value) return;
      current = item.value;
      sync();
      if (typeof onChange === 'function') onChange(current);
    });
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      e.preventDefault();
      const next = (i + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
      current = list[next].value;
      sync();
      buttons[next]?.focus?.();
      if (typeof onChange === 'function') onChange(current);
    });
    buttons.push(btn);
    root.append(btn);
  });
  sync();
  return root;
}

export function shimmerText(text, { active = true, className = '' } = {}) {
  return dsEl('span', {
    class: `ds-shimmer-text${className ? ` ${className}` : ''}`,
    'data-active': String(Boolean(active)),
    text: String(text ?? ''),
  });
}

export function statusPill(label, { tone = 'neutral', live = false, electric = false, dot = true, className = '' } = {}) {
  const node = dsEl('span', {
    class: `ds-status-pill${className ? ` ${className}` : ''}`,
    'data-tone': tone,
    'data-live': live ? 'true' : null,
    'data-electric': electric ? 'true' : null,
  });
  if (dot) node.append(dsEl('span', { class: 'ds-status-pill-dot', 'aria-hidden': 'true' }));
  node.append(dsEl('span', { text: String(label ?? '') }));
  return node;
}

export function streamText({ text = '', streaming = false, speed = 18, onDone = null, className = '' } = {}) {
  const full = String(text ?? '');
  const root = dsEl('span', { class: `ds-stream-text${className ? ` ${className}` : ''}` });
  const body = dsEl('span', {});
  const tail = dsEl('span', { class: 'ds-stream-tail' });
  const caret = dsEl('span', { class: 'ds-stream-caret', 'data-streaming': streaming ? 'true' : 'false', 'aria-hidden': 'true' });
  root.append(body, tail, caret);

  if (!streaming || prefersReducedMotion(root)) {
    body.textContent = full;
    caret.setAttribute('data-streaming', 'false');
    return root;
  }
  let idx = 0;
  const tailSize = 6;
  const timer = typeof setInterval === 'function' ? setInterval(() => {
    if (root.isConnected === false) { clearInterval(timer); return; }
    idx += Math.max(1, Math.round(speed / 12));
    if (idx >= full.length) {
      body.textContent = full;
      tail.textContent = '';
      caret.setAttribute('data-streaming', 'false');
      clearInterval(timer);
      if (typeof onDone === 'function') onDone();
      return;
    }
    const split = Math.max(0, idx - tailSize);
    body.textContent = full.slice(0, split);
    tail.textContent = full.slice(split, idx);
  }, 24) : null;
  if (!timer) body.textContent = full;
  return root;
}

export function busyButtonContent({ idleLabel = '', busyLabel = '', busy = false, glyph = null } = {}) {
  const slot = dsEl('span', { class: 'ds-button-icon-slot', 'aria-hidden': 'true' });
  if (busy) {
    slot.append(dsEl('span', { class: 'ds-spinner', 'aria-hidden': 'true', 'data-motion-paused': 'true' }));
  } else if (glyph) {
    slot.append(glyph);
  }
  const idle = String(idleLabel || '');
  const active = String(busyLabel || idle);
  const labels = dsEl('span', {
    class: 'ds-button-label-slot',
    'data-idle-label': idle,
    'data-busy-label': active,
  }, [dsEl('span', { text: busy ? active : idle })]);
  return dsEl('span', { class: 'ds-button-content' }, [slot, labels]);
}

export function toggleSwitch({ checked = false, label = '', disabled = false, onChange = null, id = '', className = '', ariaLabel = '' } = {}) {
  const wrap = dsEl('label', {
    class: ['ds-toggle-wrap', className].filter(Boolean).join(' '),
    'data-disabled': disabled ? 'true' : null,
  });
  const input = dsEl('input', {
    type: 'checkbox',
    class: 'ds-switch',
    role: 'switch',
    id: id || null,
    'aria-label': ariaLabel || label || 'Toggle',
  });
  input.checked = Boolean(checked);
  input.disabled = Boolean(disabled);
  input.addEventListener('change', () => {
    if (input.disabled) return;
    if (typeof onChange === 'function') onChange(input.checked);
  });
  wrap.append(input);
  if (label) wrap.append(dsEl('span', { text: label }));
  return wrap;
}

export function textRow({ label = '', value = '', mono = false, muted = false, className = '' } = {}) {
  return dsEl('div', { class: `ds-text-row${className ? ` ${className}` : ''}` }, [
    dsEl('span', { class: 'ds-text-row-label', text: label }),
    dsEl('span', { class: 'ds-text-row-value', 'data-mono': mono ? 'true' : null, 'data-muted': muted ? 'true' : null, text: String(value ?? '—') }),
  ]);
}

export function toolLogo(productKey = '', { size = 20, label = '', mark = null, className = '' } = {}) {
  const s = Math.max(16, Number(size) || 20);
  const wrap = dsEl('span', {
    class: `ds-tool-logo${className ? ` ${className}` : ''}`,
    title: label || productKey || null,
    'aria-hidden': label ? null : 'true',
  });
  dsSafeSetStyle(wrap, 'width', `${s}px`);
  dsSafeSetStyle(wrap, 'height', `${s}px`);
  if (mark) wrap.append(mark);
  else wrap.append(monogram(label || productKey || '?', { size: 'sm' }));
  return wrap;
}

export function valuePill(value, { tone = 'neutral', mono = true, className = '' } = {}) {
  return dsEl('span', {
    class: `ds-value-pill${className ? ` ${className}` : ''}`,
    'data-tone': tone,
    'data-mono': mono ? 'true' : null,
    text: String(value ?? ''),
  });
}

/* ── 28 Primitives ───────────────────────────────────────── */

/* 1. GlideMenu + attachGlideHighlight */
export function attachGlideHighlight(container, rowSelector = '[data-menu-row]') {
  if (!container) return () => {};
  const highlight = dsEl('span', { class: 'ds-glide-highlight', 'aria-hidden': 'true' });
  if (typeof container.prepend === 'function') container.prepend(highlight);
  else container.append(highlight);

  const moveTo = (target) => {
    const row = target?.closest?.(rowSelector);
    if (!row || (typeof container.contains === 'function' && !container.contains(row))) { hide(); return; }
    if (typeof container.getBoundingClientRect !== 'function' || typeof row.getBoundingClientRect !== 'function') return;
    const cRect = container.getBoundingClientRect();
    const rRect = row.getBoundingClientRect();
    const top = rRect.top - cRect.top + (container.scrollTop || 0);
    const left = rRect.left - cRect.left + (container.scrollLeft || 0);
    dsSafeSetStyle(highlight, 'top', `${top}px`);
    dsSafeSetStyle(highlight, 'left', `${left}px`);
    dsSafeSetStyle(highlight, 'width', `${rRect.width}px`);
    dsSafeSetStyle(highlight, 'height', `${rRect.height}px`);
    dsSafeSetStyle(highlight, 'opacity', '1');
  };
  const hide = () => dsSafeSetStyle(highlight, 'opacity', '0');
  const onOver = (e) => moveTo(e.target);
  const onFocus = (e) => moveTo(e.target);
  const onBlur = (e) => { if (!container.contains?.(e.relatedTarget)) hide(); };
  container.addEventListener?.('mouseover', onOver);
  container.addEventListener?.('mouseleave', hide);
  container.addEventListener?.('focusin', onFocus);
  container.addEventListener?.('focusout', onBlur);
  return () => {
    container.removeEventListener?.('mouseover', onOver);
    container.removeEventListener?.('mouseleave', hide);
    container.removeEventListener?.('focusin', onFocus);
    container.removeEventListener?.('focusout', onBlur);
  };
}

export function glideMenu({ items = [], orientation = 'vertical', onSelect = null, activeKey = '', className = '', label = 'Menu' } = {}) {
  const root = dsEl('div', {
    class: `ds-glide-menu${className ? ` ${className}` : ''}`,
    'data-orientation': orientation,
    role: 'menu',
    'aria-label': label,
  });
  items.forEach((item) => {
    const row = dsEl(item.href ? 'a' : 'button', {
      type: item.href ? null : 'button',
      href: item.href || null,
      class: 'ds-glide-row',
      role: 'menuitem',
      'data-menu-row': 'true',
      'data-key': item.key ?? item.label,
      'data-active': activeKey && (item.key === activeKey || item.label === activeKey) ? 'true' : null,
      'aria-current': activeKey && (item.key === activeKey || item.label === activeKey) ? 'true' : null,
    });
    if (item.icon) row.append(typeof item.icon === 'string' ? dsGlyph(item.icon, 14) : item.icon);
    row.append(dsEl('span', { text: item.label || '' }));
    if (item.meta) row.append(dsEl('span', { class: 'ds-glide-row-meta', text: item.meta }));
    row.addEventListener('click', (e) => {
      if (typeof onSelect === 'function') onSelect(item, e);
    });
    root.append(row);
  });
  attachGlideHighlight(root, '[data-menu-row]');
  return root;
}

/* 2. PixelLoader */
const pixelPhases = Object.freeze({
  drive: [2, 3, 4, 1, 2, 3, 0, 1, 2],
  dots: [null, null, null, 0, 1, 2, null, null, null],
  orbit: [0, 1, 2, 7, null, 3, 6, 5, 4],
  surfer: [3, 1, 3, 2, 0, 2, 1, 2, 4],
});

export function pixelLoader({ variant = 'drive', size = 'md', label = 'Working…', elapsedMs = null, className = '' } = {}) {
  const kind = Object.hasOwn(pixelPhases, variant) ? variant : 'drive';
  const scale = ['sm', 'md', 'lg'].includes(size) ? size : 'md';
  const root = dsEl('div', {
    class: ['ds-pixel-loader', className].filter(Boolean).join(' '),
    role: 'status',
    'aria-live': 'polite',
    'aria-busy': 'true',
    'data-motion-paused': 'true',
    'data-size': scale,
  });
  const grid = dsEl('span', { class: 'ds-pixel-grid', 'data-variant': kind, 'aria-hidden': 'true' });
  pixelPhases[kind].forEach((phase, index) => {
    grid.append(dsEl('span', {
      class: 'ds-pixel-cell',
      'data-phase': phase === null ? null : String(phase),
      'data-off': phase === null ? 'true' : null,
      'data-pixel': String(index),
    }));
  });
  root.append(grid, dsEl('span', { class: 'ds-pixel-label', text: String(label || 'Working…') }));
  if (elapsedMs !== null && Number.isFinite(Number(elapsedMs)) && Number(elapsedMs) >= 0) {
    const secs = Number(elapsedMs) / 1000;
    const fmt = secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m ${Math.floor(secs % 60)}s`;
    root.append(dsEl('span', { class: 'ds-pixel-elapsed', text: fmt }));
  }
  return root;
}

/* 3. ThinkingTrace */
export function thinkingTrace({ variant = 'steps', title = '', steps = [], summary = '', expanded = false, active = false, diffStats = null, className = '' } = {}) {
  let open = Boolean(expanded);
  const root = dsEl('div', {
    class: `ds-thinking${className ? ` ${className}` : ''}`,
    'data-variant': variant,
    'data-expanded': String(open),
  });
  const toggle = dsEl('button', { type: 'button', class: 'ds-thinking-toggle', 'aria-expanded': String(open) });
  toggle.append(dsGlyph(variant === 'search' ? 'search' : variant === 'coding' ? 'terminal' : 'sparkles', 14));
  const heading = title || (active ? 'Thinking…' : summary || 'Thought process');
  toggle.append(active ? shimmerText(heading, { active: true }) : dsEl('span', { text: heading }));
  if (diffStats && (diffStats.add || diffStats.del)) {
    toggle.append(dsEl('span', { class: 'ds-diff-add', text: `+${diffStats.add || 0}` }));
    toggle.append(dsEl('span', { class: 'ds-diff-del', text: `−${diffStats.del || 0}` }));
  }
  const chev = dsGlyph('chevron-down', 14);
  chev.setAttribute('class', 'ds-icon ds-thinking-chevron');
  toggle.append(chev);
  toggle.addEventListener('click', () => {
    open = !open;
    root.setAttribute('data-expanded', String(open));
    toggle.setAttribute('aria-expanded', String(open));
  });
  const body = dsEl('div', { class: 'ds-thinking-body' });
  steps.forEach((step) => {
    const s = typeof step === 'string' ? { primary: step } : step;
    const row = dsEl('div', { class: 'ds-thinking-row', 'data-mono': s.mono ? 'true' : null });
    row.append(dsEl('span', { text: s.primary || '' }));
    if (s.secondary) row.append(dsEl('span', { class: 'ds-thinking-row-sec', text: s.secondary }));
    if (typeof s.add === 'number') row.append(dsEl('span', { class: 'ds-diff-add', text: `+${s.add}` }));
    if (typeof s.del === 'number') row.append(dsEl('span', { class: 'ds-diff-del', text: `−${s.del}` }));
    body.append(row);
  });
  root.append(toggle, body);
  return root;
}

/* 4. StreamingAnswer */
export function streamingAnswer({ text = '', streaming = false, sources = [], actions = [], followUps = [], onSourceClick = null, onFollowUp = null, className = '' } = {}) {
  const root = dsEl('article', { class: `ds-streaming-answer${className ? ` ${className}` : ''}` });
  const prose = dsEl('div', { class: 'ds-streaming-prose' }, [streamText({ text, streaming })]);
  root.append(prose);
  if (sources.length) {
    const srcRow = dsEl('div', { class: 'ds-streaming-sources' });
    sources.forEach((src) => {
      const s = typeof src === 'string' ? { label: src } : src;
      const btn = dsEl('button', { type: 'button', class: 'ds-source-pill' }, [
        dsGlyph('file-text', 11),
        dsEl('span', { text: s.label || s.title || '' }),
      ]);
      btn.addEventListener('click', () => { if (typeof onSourceClick === 'function') onSourceClick(s); });
      srcRow.append(btn);
    });
    root.append(srcRow);
  }
  if (actions.length) {
    const actRow = dsEl('div', { class: 'ds-streaming-actions' });
    actions.forEach((act) => actRow.append(uiButton({ label: act.label, variant: act.variant || 'quiet', size: 'xs', icon: act.icon || '', onClick: act.onClick })));
    root.append(actRow);
  }
  if (followUps.length) {
    const fuRow = dsEl('div', { class: 'ds-streaming-followups' });
    followUps.forEach((fu) => {
      const label = typeof fu === 'string' ? fu : fu.label;
      fuRow.append(uiButton({ label, variant: 'secondary', size: 'xs', trailingIcon: 'corner-down-right', onClick: () => { if (typeof onFollowUp === 'function') onFollowUp(fu); } }));
    });
    root.append(fuRow);
  }
  return root;
}

/* 5. ApprovalCard & RollingDigits */
export function rollingDigits(value) {
  const str = String(value ?? '0');
  const wrap = dsEl('span', { class: 'ds-rolling-digits', 'aria-live': 'polite' });
  for (const ch of str) {
    const slot = dsEl('span', { class: 'ds-rolling-slot' });
    slot.append(dsEl('span', { class: 'ds-rolling-track', text: ch }));
    wrap.append(slot);
  }
  return wrap;
}

export function approvalCard({
  questions = [],
  currentIndex = 0,
  agentLabel = 'Agent',
  workspaceLabel = '',
  onAnswer = null,
  onSubmit = null,
  onCancel = null,
  className = '',
} = {}) {
  const list = questions.length ? questions : [{ q: 'Approve this action?', type: 'radio', options: ['Allow once', 'Always allow', 'Deny'] }];
  let idx = Math.max(0, Math.min(list.length - 1, currentIndex));
  const answers = new Map();
  const root = dsEl('section', { class: `ds-approval-card${className ? ` ${className}` : ''}`, 'aria-label': 'Approval request' });

  const render = () => {
    const q = list[idx];
    const head = dsEl('div', { class: 'ds-approval-head' }, [
      dsEl('div', { class: 'ds-approval-meta' }, [
        monogram(agentLabel, { tone: 'accent', size: 'sm' }),
        dsEl('span', { text: workspaceLabel ? `${agentLabel} · ${workspaceLabel}` : agentLabel }),
      ]),
      dsEl('span', { class: 'ds-rolling-digits' }, [
        rollingDigits(`${idx + 1}`),
        dsEl('span', { text: ` / ${list.length}` }),
      ]),
    ]);
    const body = dsEl('div', { class: 'ds-approval-body' }, [dsEl('p', { class: 'ds-approval-q', text: q.q || q.prompt || '' })]);
    const menu = dsEl('div', { class: 'ds-glide-menu', role: q.type === 'check' ? 'group' : 'radiogroup' });
    const chosen = answers.get(idx) || (q.type === 'check' ? [] : '');
    (q.options || []).forEach((opt) => {
      const optLabel = typeof opt === 'string' ? opt : opt.label;
      const optVal = typeof opt === 'string' ? opt : (opt.value ?? opt.label);
      const selected = q.type === 'check' ? chosen.includes(optVal) : chosen === optVal;
      const btn = dsEl('button', {
        type: 'button',
        class: 'ds-approval-option',
        'data-menu-row': 'true',
        'data-kind': q.type || 'radio',
        'data-selected': String(selected),
        role: q.type === 'check' ? 'checkbox' : 'radio',
        'aria-checked': String(selected),
      }, [
        dsEl('span', { class: 'ds-approval-marker', 'aria-hidden': 'true' }, selected ? [dsGlyph('check', 10)] : []),
        dsEl('span', { text: optLabel }),
      ]);
      btn.addEventListener('click', () => {
        if (q.type === 'check') {
          const next = chosen.includes(optVal) ? chosen.filter((v) => v !== optVal) : [...chosen, optVal];
          answers.set(idx, next);
          if (typeof onAnswer === 'function') onAnswer({ index: idx, value: next });
          render();
        } else {
          answers.set(idx, optVal);
          if (typeof onAnswer === 'function') onAnswer({ index: idx, value: optVal });
          if (idx < list.length - 1) { idx += 1; render(); }
          else render();
        }
      });
      menu.append(btn);
    });
    attachGlideHighlight(menu, '[data-menu-row]');
    body.append(menu);
    const customInput = dsEl('input', {
      type: 'text',
      class: 'ds-approval-custom',
      placeholder: q.customPlaceholder || 'Steer with custom instructions…',
      'aria-label': 'Custom instructions',
    });
    const commitCustomIfPresent = () => {
      const text = String(customInput.value || '').trim();
      if (!text) return false;
      answers.set(idx, text);
      if (typeof onAnswer === 'function') onAnswer({ index: idx, value: text, custom: true });
      return true;
    };
    const advanceOrSubmit = () => {
      commitCustomIfPresent();
      if (idx < list.length - 1) { idx += 1; render(); }
      else if (typeof onSubmit === 'function') onSubmit(Object.fromEntries(answers));
    };
    customInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && String(customInput.value || '').trim()) advanceOrSubmit();
    });
    body.append(customInput);
    const foot = dsEl('div', { class: 'ds-approval-foot' }, [
      uiButton({ label: idx === 0 ? 'Skip' : 'Back', variant: 'quiet', size: 'sm', onClick: () => {
        if (idx > 0) { idx -= 1; render(); }
        else if (typeof onCancel === 'function') onCancel();
      } }),
      uiButton({ label: idx === list.length - 1 ? 'Send decision' : 'Continue', variant: 'primary', size: 'sm', trailingIcon: 'corner-down-left', onClick: advanceOrSubmit }),
    ]);
    root.replaceChildren(head, body, foot);
  };
  render();
  return root;
}

/* 6. ApprovalLapsedCard */
export function approvalLapsedCard({
  state = 'expired',
  title = 'Approval expired',
  agentLabel = 'Agent',
  detail = 'No decision arrived before the session timeout.',
  elapsedLabel = '',
  recoveryLabel = 'Re-request approval',
  onRecover = null,
  onDismiss = null,
  className = '',
} = {}) {
  const toneMap = { waiting: 'waiting', expired: 'expired', timed_out: 'warning', failed: 'failed', approved: 'approved' };
  const labelMap = { waiting: 'Waiting', expired: 'Expired', timed_out: 'Timed out', failed: 'Failed', approved: 'Approved' };
  const root = dsEl('article', { class: `ds-approval-lapsed${className ? ` ${className}` : ''}`, 'data-state': state });
  root.append(
    dsEl('div', { class: 'ds-approval-lapsed-head' }, [
      dsEl('span', { class: 'ds-approval-lapsed-title', text: title }),
      statusPill(labelMap[state] || state, { tone: toneMap[state] || 'neutral', live: state === 'waiting' }),
    ]),
    dsEl('p', { class: 'ds-approval-lapsed-detail', text: detail }),
    dsEl('div', { class: 'ds-approval-lapsed-foot' }, [
      dsEl('span', { class: 'ds-muted', text: elapsedLabel ? `${agentLabel} · ${elapsedLabel}` : agentLabel }),
      dsEl('div', { class: 'ds-row' }, [
        typeof onDismiss === 'function' ? uiButton({ label: 'Dismiss', variant: 'quiet', size: 'xs', onClick: onDismiss }) : null,
        typeof onRecover === 'function' && state !== 'approved' ? uiButton({ label: recoveryLabel, variant: 'secondary', size: 'xs', icon: 'rotate-ccw', onClick: onRecover }) : null,
      ]),
    ]),
  );
  return root;
}

/* 7. AgentAskStack */
export function agentAskStack({ items = [], onAction = null, onDismiss = null, className = '' } = {}) {
  let queue = items.slice();
  const root = dsEl('div', { class: `ds-ask-stack${className ? ` ${className}` : ''}` });
  const render = () => {
    root.replaceChildren();
    if (!queue.length) {
      root.append(dsEl('span', { class: 'ds-ask-folded' }, [dsGlyph('check', 12), dsEl('span', { text: 'All asks resolved' })]));
      return;
    }
    queue.slice(0, 3).forEach((item, depth) => {
      const card = dsEl('article', { class: 'ds-ask-card', 'data-depth': String(depth) });
      card.append(
        dsEl('div', { class: 'ds-ask-head' }, [
          entityChip({ label: item.agent || 'Agent', subtitle: item.project || '' }),
          statusPill(item.kind || 'Needs input', { tone: 'waiting', live: depth === 0 }),
        ]),
        dsEl('p', { class: 'ds-ask-body', text: item.prompt || item.title || '' }),
        item.evidence ? dsEl('div', { class: 'ds-ask-evidence', text: item.evidence }) : null,
        dsEl('div', { class: 'ds-ask-actions' }, [
          uiButton({ label: item.primaryLabel || 'Approve', variant: 'accent', size: 'xs', onClick: () => {
            if (typeof onAction === 'function') onAction(item, 'primary');
            queue = queue.filter((x) => x !== item);
            render();
          } }),
          uiButton({ label: 'Dismiss', variant: 'quiet', size: 'xs', onClick: () => {
            if (typeof onDismiss === 'function') onDismiss(item);
            queue = queue.filter((x) => x !== item);
            render();
          } }),
        ]),
      );
      root.append(card);
    });
  };
  render();
  return root;
}

/* 8. ToolChipRun */
export function toolChipRun({ steps = [], diffs = [], className = '' } = {}) {
  const root = dsEl('div', { class: `ds-tool-run${className ? ` ${className}` : ''}` });
  const row = dsEl('div', { class: 'ds-tool-chips-row' });
  const detail = dsEl('div', { class: 'ds-tool-detail-panel', hidden: true });
  let openIdx = -1;
  const allChips = [
    ...steps.map((s) => ({ kind: 'tool', label: s.tool || s.label || 'tool', meta: s.target || '', detail: s.detail || s.output || '', add: s.add, del: s.del })),
    ...diffs.map((d) => ({ kind: 'diff', label: d.path || d.file || 'file', meta: '', detail: d.patch || '', add: d.add, del: d.del })),
  ];
  allChips.forEach((chip, i) => {
    const btn = dsEl('button', { type: 'button', class: 'ds-tool-chip-btn', 'aria-expanded': 'false' }, [
      dsGlyph(chip.kind === 'diff' ? 'file-text' : 'terminal', 12),
      dsEl('span', { text: chip.meta ? `${chip.label} ${chip.meta}` : chip.label }),
      typeof chip.add === 'number' ? dsEl('span', { class: 'ds-diff-add', text: `+${chip.add}` }) : null,
      typeof chip.del === 'number' ? dsEl('span', { class: 'ds-diff-del', text: `−${chip.del}` }) : null,
    ]);
    btn.addEventListener('click', () => {
      const nextOpen = openIdx === i ? -1 : i;
      openIdx = nextOpen;
      if (row.children) {
        Array.from(row.children).forEach((el, ci) => el.setAttribute('aria-expanded', String(ci === openIdx)));
      }
      if (openIdx === -1) {
        detail.hidden = true;
      } else {
        detail.textContent = chip.detail || `${chip.label}${chip.meta ? ` · ${chip.meta}` : ''}`;
        detail.hidden = false;
      }
    });
    row.append(btn);
  });
  root.append(row, detail);
  return root;
}

/* 9. TaskRows */
export function taskRows({ rows = [], variant = 'capsules', onSelect = null, className = '' } = {}) {
  const root = dsEl('ul', { class: `ds-task-rows${className ? ` ${className}` : ''}`, 'data-variant': variant, role: 'list' });
  rows.forEach((r) => {
    const tone = r.state === 'failed' ? 'danger' : r.state === 'done' ? 'success' : r.state === 'waiting' ? 'warning' : 'accent';
    const hasProgress = Number.isFinite(Number(r.progress));
    const item = dsEl('button', { type: 'button', class: 'ds-task-item' }, [
      progressRing({ value: hasProgress ? Number(r.progress) : (r.state === 'done' ? 100 : 0), indeterminate: r.state === 'running' && !hasProgress, tone, size: 18, label: r.title || 'Task' }),
      dsEl('span', { class: 'ds-task-item-title', text: r.title || 'Untitled task' }),
      r.meta ? dsEl('span', { class: 'ds-task-item-meta', text: r.meta }) : null,
      statusPill(r.state || 'running', { tone, live: r.state === 'running', dot: false }),
    ]);
    item.addEventListener('click', () => { if (typeof onSelect === 'function') onSelect(r); });
    root.append(dsEl('li', {}, [item]));
  });
  return root;
}

/* 10. TaskPlanCard */
export function taskPlanCard({ title = 'Execution plan', steps = [], status = 'proposed', onRun = null, onApproveStep = null, className = '' } = {}) {
  let folded = false;
  let planStatus = status;
  const currentSteps = steps.map((s) => (typeof s === 'string' ? { title: s, state: 'pending' } : { ...s }));
  const root = dsEl('section', { class: `ds-plan-card${className ? ` ${className}` : ''}`, 'data-status': planStatus, 'data-folded': 'false' });
  const render = () => {
    root.setAttribute('data-status', planStatus);
    root.setAttribute('data-folded', String(folded));
    const head = dsEl('div', { class: 'ds-plan-head' }, [
      dsEl('span', { class: 'ds-plan-title', text: title }),
      dsEl('div', { class: 'ds-row' }, [
        statusPill(planStatus, { tone: planStatus === 'running' ? 'running' : planStatus === 'paused' ? 'waiting' : planStatus === 'done' ? 'done' : 'neutral', live: planStatus === 'running' }),
        uiButton({ label: folded ? 'Expand' : 'Fold', variant: 'quiet', size: 'xs', onClick: () => { folded = !folded; render(); } }),
      ]),
    ]);
    const list = dsEl('ol', { class: 'ds-plan-steps' });
    currentSteps.forEach((step, i) => {
      const li = dsEl('li', { class: 'ds-plan-step', 'data-state': step.state || 'pending' });
      const handle = dsGlyph('grip-vertical', 13);
      handle.setAttribute('class', 'ds-icon ds-plan-step-handle');
      const input = dsEl('input', { type: 'text', class: 'ds-plan-step-input', 'aria-label': `Step ${i + 1}` });
      input.value = step.title || '';
      input.addEventListener('input', () => { step.title = input.value; });
      const hasStepProgress = Number.isFinite(Number(step.progress));
      li.append(handle, progressRing({ value: hasStepProgress ? Number(step.progress) : (step.state === 'done' ? 100 : 0), indeterminate: step.state === 'running' && !hasStepProgress, tone: step.state === 'paused' ? 'warning' : step.state === 'done' ? 'success' : 'accent', size: 16 }), input);
      if (step.state === 'paused' && typeof onApproveStep === 'function') {
        li.append(uiButton({ label: 'Approve', variant: 'accent', size: 'xs', onClick: () => onApproveStep(step, i) }));
      }
      list.append(li);
    });
    const foot = dsEl('div', { class: 'ds-plan-foot' }, [
      dsEl('span', { class: 'ds-muted', text: `${currentSteps.length} steps` }),
      uiButton({ label: planStatus === 'proposed' ? 'Run plan' : 'Running…', variant: 'primary', size: 'sm', icon: 'play', disabled: planStatus === 'running', onClick: () => {
        planStatus = 'running';
        if (currentSteps[0]) currentSteps[0].state = 'running';
        render();
        if (typeof onRun === 'function') onRun(currentSteps);
      } }),
    ]);
    root.replaceChildren(head, list, foot);
  };
  render();
  return root;
}

/* 11. ChatPanel */
export function chatPanel({ tabs = ['Conversation', 'Traces'], messages = [], placeholder = 'Message agent…', onSend = null, className = '' } = {}) {
  let active = tabs[0] || 'Conversation';
  const list = messages.slice();
  const root = dsEl('section', { class: `ds-chat-panel${className ? ` ${className}` : ''}` });
  const head = dsEl('div', { class: 'ds-chat-head' }, [segmentedControl({ items: tabs, value: active, onChange: (v) => { active = v; renderBody(); }, label: 'Chat view' })]);
  const msgBox = dsEl('div', { class: 'ds-chat-messages' });
  const renderBody = () => {
    msgBox.replaceChildren();
    list.forEach((m) => {
      msgBox.append(dsEl('div', { class: 'ds-chat-msg', 'data-role': m.role || 'agent', text: m.text || '' }));
    });
  };
  renderBody();
  const input = dsEl('input', { type: 'text', class: 'ds-chat-input', placeholder, 'aria-label': placeholder });
  const send = () => {
    const val = input.value.trim();
    if (!val) return;
    list.push({ role: 'user', text: val });
    input.value = '';
    renderBody();
    if (typeof onSend === 'function') onSend(val);
  };
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') send(); });
  const composer = dsEl('div', { class: 'ds-chat-composer' }, [input, uiButton({ label: 'Send', variant: 'primary', size: 'sm', icon: 'send', onClick: send })]);
  root.append(head, msgBox, composer);
  return root;
}

/* 12. PromptBar */
export function promptBar({
  variant = 'rounded',
  placeholder = 'Steer agent, type @ for memory or / for commands…',
  targets = [],
  selectedTarget = '',
  commands = [],
  onSubmit = null,
  onVoice = null,
  onTargetChange = null,
  disabled = false,
  className = '',
} = {}) {
  const root = dsEl('div', { class: `ds-prompt-bar${className ? ` ${className}` : ''}`, 'data-variant': variant });
  const input = dsEl(variant === 'pill' ? 'input' : 'textarea', {
    class: 'ds-prompt-input',
    placeholder,
    rows: variant === 'pill' ? null : '2',
    'aria-label': placeholder,
  });
  input.disabled = Boolean(disabled);
  const submit = () => {
    const val = input.value.trim();
    if (!val || disabled) return;
    if (typeof onSubmit === 'function') onSubmit(val);
    input.value = '';
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); }
  });
  if (variant === 'pill') {
    root.append(input);
    if (typeof onVoice === 'function') root.append(uiButton({ icon: 'mic', variant: 'quiet', size: 'xs', ariaLabel: 'Voice steer', onClick: onVoice }));
    root.append(uiButton({ icon: 'arrow-up', variant: 'primary', size: 'xs', ariaLabel: 'Send prompt', disabled, onClick: submit }));
    return root;
  }
  const tools = dsEl('div', { class: 'ds-prompt-tools' });
  if (targets.length) {
    const sel = dsEl('select', { class: 'ds-prompt-target', 'aria-label': 'Target agent' });
    targets.forEach((t) => {
      const optVal = typeof t === 'string' ? t : t.value;
      const opt = dsEl('option', { value: optVal, text: typeof t === 'string' ? t : t.label });
      if (optVal === selectedTarget) opt.selected = true;
      sel.append(opt);
    });
    sel.addEventListener('change', () => { if (typeof onTargetChange === 'function') onTargetChange(sel.value); });
    tools.append(sel);
  }
  if (commands.length) {
    const hints = dsEl('div', { class: 'ds-prompt-hints' });
    commands.slice(0, 3).forEach((c) => hints.append(tokenChip(c, { mono: true })));
    tools.append(hints);
  }
  const actions = dsEl('div', { class: 'ds-row' }, [
    typeof onVoice === 'function' ? uiButton({ icon: 'mic', label: 'Voice', variant: 'secondary', size: 'xs', onClick: onVoice }) : null,
    uiButton({ label: 'Send', variant: 'primary', size: 'xs', icon: 'arrow-up', disabled, onClick: submit }),
  ]);
  root.append(input, dsEl('div', { class: 'ds-prompt-foot' }, [tools, actions]));
  return root;
}

/* 13. RecommendationCard */
export function recommendationCard({
  title = 'Recommended action',
  summary = '',
  confidence = 0.85,
  entities = [],
  metrics = [],
  primaryLabel = 'Apply',
  alternatives = [],
  onAccept = null,
  onSelectAlternative = null,
  className = '',
} = {}) {
  let showAlts = false;
  const pct = Math.max(0, Math.min(100, Math.round(confidence * 100)));
  const root = dsEl('article', { class: `ds-rec-card${className ? ` ${className}` : ''}` });
  const meterFill = dsEl('span', { class: 'ds-rec-meter-fill' });
  dsSafeSetStyle(meterFill, 'width', `${pct}%`);
  const altBox = dsEl('div', { class: 'ds-rec-alts', hidden: true });
  alternatives.forEach((alt) => {
    const label = typeof alt === 'string' ? alt : alt.label;
    altBox.append(uiButton({ label, variant: 'quiet', size: 'xs', onClick: () => { if (typeof onSelectAlternative === 'function') onSelectAlternative(alt); } }));
  });
  root.append(
    dsEl('div', { class: 'ds-rec-head' }, [dsEl('h3', { class: 'ds-rec-title', text: title }), valuePill(`${pct}% confidence`, { tone: 'accent', mono: true })]),
    summary ? dsEl('p', { class: 'ds-rec-summary', text: summary }) : null,
    dsEl('div', { class: 'ds-rec-meter' }, [dsEl('span', { class: 'ds-rec-meter-track' }, [meterFill]), dsEl('span', { text: `${pct}%` })]),
    (entities.length || metrics.length) ? dsEl('div', { class: 'ds-rec-pills' }, [
      ...entities.map((e) => entityChip({ label: typeof e === 'string' ? e : e.label })),
      ...metrics.map((m) => valuePill(m, { mono: true })),
    ]) : null,
    dsEl('div', { class: 'ds-row' }, [
      uiButton({ label: primaryLabel, variant: 'accent', size: 'sm', onClick: () => { if (typeof onAccept === 'function') onAccept(); } }),
      alternatives.length ? uiButton({ label: 'Alternatives', variant: 'secondary', size: 'sm', onClick: () => { showAlts = !showAlts; altBox.hidden = !showAlts; } }) : null,
    ]),
    altBox,
  );
  return root;
}

/* 14. ContextCards */
export function contextCards({ chunks = [], title = 'Retrieved memory', onOpen = null, className = '' } = {}) {
  const root = dsEl('section', { class: `ds-context-cards${className ? ` ${className}` : ''}` });
  if (title) root.append(dsEl('h3', { text: title }));
  const list = dsEl('div', { class: 'ds-context-list' });
  chunks.forEach((chunk) => {
    const card = dsEl('button', { type: 'button', class: 'ds-context-chunk' }, [
      dsEl('div', { class: 'ds-row' }, [
        tokenChip(chunk.source || chunk.sphere || 'memory', { tone: 'accent', mono: true }),
        chunk.age ? dsEl('span', { class: 'ds-muted', text: chunk.age }) : null,
      ]),
      dsEl('span', { class: 'ds-context-chunk-title', text: chunk.title || 'Memory excerpt' }),
      dsEl('span', { class: 'ds-context-chunk-excerpt', text: chunk.excerpt || chunk.body || '' }),
    ]);
    card.addEventListener('click', () => { if (typeof onOpen === 'function') onOpen(chunk); });
    list.append(card);
  });
  root.append(list);
  return root;
}

/* 15. DiffTable */
export function diffTable({ title = 'Proposed changes', columns = [], rows = [], onAcceptRow = null, onRejectRow = null, onAcceptAll = null, className = '' } = {}) {
  const root = dsEl('section', { class: `ds-diff-table-wrap${className ? ` ${className}` : ''}` });
  const tbl = dsEl('table', { class: 'ds-diff-table' });
  const thead = dsEl('thead', {}, [dsEl('tr', {}, [
    ...columns.map((c) => dsEl('th', { text: typeof c === 'string' ? c : c.label })),
    (onAcceptRow || onRejectRow) ? dsEl('th', { text: 'Action' }) : null,
  ])]);
  const tbody = dsEl('tbody');
  rows.forEach((r) => {
    const tr = dsEl('tr');
    columns.forEach((c) => {
      const key = typeof c === 'string' ? c : c.key;
      const cell = r[key];
      const td = dsEl('td');
      if (cell && typeof cell === 'object' && ('old' in cell || 'new' in cell)) {
        if (cell.old !== undefined) td.append(dsEl('span', { class: 'ds-diff-old', text: String(cell.old) }));
        if (cell.new !== undefined) td.append(dsEl('span', { class: 'ds-diff-new', text: String(cell.new) }));
      } else td.textContent = String(cell ?? '');
      tr.append(td);
    });
    if (onAcceptRow || onRejectRow) {
      tr.append(dsEl('td', {}, [dsEl('div', { class: 'ds-row' }, [
        typeof onAcceptRow === 'function' ? uiButton({ icon: 'check', variant: 'quiet', size: 'xs', ariaLabel: 'Accept change', onClick: () => onAcceptRow(r) }) : null,
        typeof onRejectRow === 'function' ? uiButton({ icon: 'x', variant: 'quiet', size: 'xs', ariaLabel: 'Reject change', onClick: () => onRejectRow(r) }) : null,
      ])]));
    }
    tbody.append(tr);
  });
  tbl.append(thead, tbody);
  if (title || onAcceptAll) {
    root.append(dsEl('div', { class: 'ds-card-bar ds-row' }, [
      dsEl('strong', { text: title }),
      typeof onAcceptAll === 'function' ? uiButton({ label: 'Accept all', variant: 'accent', size: 'xs', onClick: onAcceptAll }) : null,
    ]));
  }
  root.append(tbl);
  return root;
}

/* 16. RecordsTable */
export function recordsTable({ columns = [], rows = [], selectable = true, sortable = true, footerSummary = '', onRowSelect = null, onRowClick = null, onSort = null, className = '' } = {}) {
  const selected = new Set();
  const root = dsEl('div', { class: `ds-records-shell${className ? ` ${className}` : ''}` });
  const scroll = dsEl('div', { class: 'ds-records-scroll' });
  const table = dsEl('table', { class: 'ds-records-table' });
  const thead = dsEl('thead', {}, [dsEl('tr', {}, [
    selectable ? dsEl('th', { class: 'ds-records-sticky', text: '#' }) : null,
    ...columns.map((c) => {
      const col = typeof c === 'string' ? { key: c, label: c } : c;
      const th = dsEl('th');
      if (sortable) {
        const btn = dsEl('button', { type: 'button', class: 'ds-records-sort-btn' }, [dsEl('span', { text: col.label }), dsGlyph('arrow-down-up', 11)]);
        btn.addEventListener('click', () => { if (typeof onSort === 'function') onSort(col.key); });
        th.append(btn);
      } else th.textContent = col.label;
      return th;
    }),
  ])]);
  const tbody = dsEl('tbody');
  rows.forEach((r, idx) => {
    const id = r.id ?? idx;
    const tr = dsEl('tr', { 'data-selected': 'false' });
    if (selectable) {
      const check = dsEl('input', { type: 'checkbox', class: 'ds-records-check', 'aria-label': `Select row ${idx + 1}` });
      check.addEventListener('click', (e) => {
        e.stopPropagation();
        if (check.checked) selected.add(id); else selected.delete(id);
        tr.setAttribute('data-selected', String(check.checked));
        if (typeof onRowSelect === 'function') onRowSelect(Array.from(selected));
      });
      tr.append(dsEl('td', { class: 'ds-records-sticky' }, [dsEl('span', { class: 'ds-records-rownum', text: String(idx + 1) }), check]));
    }
    columns.forEach((c) => {
      const col = typeof c === 'string' ? { key: c, label: c } : c;
      const val = r[col.key];
      const td = dsEl('td');
      if (val && typeof val === 'object' && val.calculating) {
        td.append(dsEl('span', { class: 'ds-row' }, [dsEl('span', { class: 'ds-records-pulse', 'aria-hidden': 'true' }), shimmerText(val.label || 'Calculating…')]));
      } else if (typeof Node !== 'undefined' && val instanceof Node) td.append(val);
      else td.textContent = String(val ?? '—');
      tr.append(td);
    });
    tr.addEventListener('click', () => { if (typeof onRowClick === 'function') onRowClick(r, idx); });
    tbody.append(tr);
  });
  table.append(thead, tbody);
  scroll.append(table);
  root.append(scroll, dsEl('div', { class: 'ds-records-foot' }, [
    dsEl('span', { text: `${rows.length} record${rows.length === 1 ? '' : 's'}` }),
    dsEl('span', { text: footerSummary }),
  ]));
  return root;
}

/* 17. FilterTable */
export function filterTable({ statuses = [], activeStatus = 'all', columns = [], rows = [], onStatusChange = null, onRowClick = null, className = '' } = {}) {
  let current = activeStatus || 'all';
  const root = dsEl('div', { class: `ds-filter-table${className ? ` ${className}` : ''}` });
  const bar = dsEl('div', { class: 'ds-filter-bar', role: 'toolbar', 'aria-label': 'Filter rows' });
  const tableSlot = dsEl('div', {});
  const allStatuses = [{ key: 'all', label: 'All' }, ...statuses.map((s) => (typeof s === 'string' ? { key: s, label: s } : s))];
  const render = () => {
    bar.replaceChildren(...allStatuses.map((s) => {
      const btn = dsEl('button', { type: 'button', class: 'ds-filter-chip', 'aria-pressed': String(current === s.key), text: s.label });
      btn.addEventListener('click', () => {
        current = s.key;
        if (typeof onStatusChange === 'function') onStatusChange(current);
        render();
      });
      return btn;
    }));
    const filtered = current === 'all' ? rows : rows.filter((r) => String(r.status || '').toLowerCase() === String(current).toLowerCase());
    tableSlot.replaceChildren(recordsTable({ columns, rows: filtered, selectable: false, onRowClick }));
  };
  render();
  root.append(bar, tableSlot);
  return root;
}

/* 18. SidebarNav */
export function sidebarNav({ brand = null, workspaceSlot = null, groups = [], activeKey = '', collapsed = false, onNavigate = null, onToggleCollapse = null, footerSlot = null, className = '' } = {}) {
  let isCollapsed = Boolean(collapsed);
  const root = dsEl('nav', { class: `ds-sidebar-nav${className ? ` ${className}` : ''}`, 'data-collapsed': String(isCollapsed), 'aria-label': 'Primary navigation' });
  const collapseBtn = uiButton({
    icon: isCollapsed ? 'panel-left-open' : 'panel-left-close',
    variant: 'quiet',
    size: 'xs',
    ariaLabel: isCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
    onClick: () => {
      isCollapsed = !isCollapsed;
      root.setAttribute('data-collapsed', String(isCollapsed));
      collapseBtn.setAttribute('aria-label', isCollapsed ? 'Expand sidebar' : 'Collapse sidebar');
      collapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
      const glyph = collapseBtn.querySelector?.('.ds-icon');
      if (glyph) glyph.setAttribute('data-icon', isCollapsed ? 'panel-left-open' : 'panel-left-close');
      if (typeof onToggleCollapse === 'function') onToggleCollapse(isCollapsed);
    },
  });
  collapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
  const head = dsEl('div', { class: 'ds-sidebar-nav-head' }, [brand, collapseBtn]);
  root.append(head);
  if (workspaceSlot) root.append(workspaceSlot);
  groups.forEach((g) => {
    const grp = dsEl('div', { class: 'ds-sidebar-group' });
    if (g.title) grp.append(dsEl('div', { class: 'ds-sidebar-group-title', text: g.title }));
    const menu = dsEl('div', { class: 'ds-glide-menu' });
    (g.items || []).forEach((item) => {
      const link = dsEl(item.href ? 'a' : 'button', {
        href: item.href || null,
        type: item.href ? null : 'button',
        class: 'ds-glide-row',
        'data-menu-row': 'true',
        'data-active': item.key === activeKey ? 'true' : null,
        'aria-current': item.key === activeKey ? 'page' : null,
        title: item.label,
      }, [
        item.icon ? dsGlyph(item.icon, 16) : null,
        dsEl('span', { class: 'ds-sidebar-label', text: item.label }),
        item.meta ? dsEl('span', { class: 'ds-glide-row-meta ds-sidebar-meta', text: item.meta }) : null,
      ]);
      link.addEventListener('click', (e) => { if (typeof onNavigate === 'function') onNavigate(item, e); });
      menu.append(link);
    });
    attachGlideHighlight(menu, '[data-menu-row]');
    grp.append(menu);
    root.append(grp);
  });
  if (footerSlot) root.append(dsEl('div', { class: 'ds-sidebar-nav-foot' }, [footerSlot]));
  return root;
}

/* 19. SearchList */
export function searchList({ items = [], placeholder = 'Search actions, agents, memory…', emptyLabel = 'No matching results.', onSelect = null, onQueryChange = null, className = '' } = {}) {
  const root = dsEl('div', { class: `ds-search-list${className ? ` ${className}` : ''}` });
  const input = dsEl('input', { type: 'search', class: 'ds-search-input', placeholder, 'aria-label': placeholder });
  const clearBtn = uiButton({ icon: 'x', variant: 'quiet', size: 'xs', ariaLabel: 'Clear search', onClick: () => { input.value = ''; render(); input.focus?.(); } });
  const results = dsEl('div', { class: 'ds-search-results ds-glide-menu', role: 'listbox' });
  let detachGlide = () => {};
  const render = () => {
    detachGlide();
    const q = String(input.value || '').trim().toLowerCase();
    clearBtn.hidden = !q;
    if (typeof onQueryChange === 'function') onQueryChange(q);
    const hits = q ? items.filter((item) => `${item.label || ''} ${item.meta || ''}`.toLowerCase().includes(q)) : items;
    results.replaceChildren();
    if (!hits.length) {
      results.append(dsEl('div', { class: 'ds-search-empty', text: emptyLabel }));
      return;
    }
    hits.forEach((item) => {
      const btn = dsEl('button', { type: 'button', class: 'ds-glide-row', 'data-menu-row': 'true', role: 'option' }, [
        item.icon ? dsGlyph(item.icon, 14) : null,
        dsEl('span', { text: item.label || '' }),
        item.meta ? dsEl('span', { class: 'ds-glide-row-meta', text: item.meta }) : null,
      ]);
      btn.addEventListener('click', () => { if (typeof onSelect === 'function') onSelect(item); });
      results.append(btn);
    });
    detachGlide = attachGlideHighlight(results, '[data-menu-row]');
  };
  input.addEventListener('input', render);
  root.append(dsEl('div', { class: 'ds-search-head' }, [dsGlyph('search', 14), input, clearBtn]), results);
  render();
  return root;
}

/* 20. WorkflowFlowchart */
export function workflowFlowchart({ nodes = [], activeNodeId = '', onSelectNode = null, className = '' } = {}) {
  let active = activeNodeId || (nodes[0]?.id ?? '');
  const root = dsEl('div', { class: `ds-flowchart${className ? ` ${className}` : ''}` });
  const canvas = dsEl('div', { class: 'ds-flow-canvas' });
  const render = () => {
    canvas.replaceChildren();
    nodes.forEach((n, i) => {
      if (i > 0) canvas.append(dsEl('span', { class: 'ds-flow-connector', 'aria-hidden': 'true' }));
      const interactive = typeof onSelectNode === 'function';
      const card = dsEl(interactive ? 'button' : 'div', { type: interactive ? 'button' : null, class: 'ds-flow-node', 'data-active': String(n.id === active) }, [
        dsEl('span', { class: 'ds-flow-node-kind', text: n.kind || 'step' }),
        dsEl('span', { class: 'ds-flow-node-title', text: n.title || '' }),
        n.detail ? dsEl('span', { class: 'ds-flow-node-detail', text: n.detail }) : null,
      ]);
      if (interactive) {
        card.addEventListener('click', () => {
          active = n.id;
          render();
          onSelectNode(n);
        });
      }
      canvas.append(card);
    });
  };
  render();
  root.append(canvas);
  return root;
}

/* 21. InsightCards (pure SVG scrubbable charts, zero external libs) */
export function insightCards({ pages = [], title = 'Insights', className = '' } = {}) {
  const list = pages.length ? pages : [{ title: 'Activity trend', series: [{ label: 'Events', values: [12, 18, 14, 24, 21, 32, 28] }] }];
  let pageIdx = 0;
  const root = dsEl('section', { class: `ds-insight-deck${className ? ` ${className}` : ''}` });
  const render = () => {
    const page = list[pageIdx];
    const head = dsEl('div', { class: 'ds-insight-head' }, [
      dsEl('div', { class: 'ds-insight-title-row' }, [dsGlyph('activity', 14), dsEl('span', { text: page.title || title }), valuePill(`${pageIdx + 1}/${list.length}`, { mono: true })]),
      dsEl('div', { class: 'ds-insight-pager' }, [
        uiButton({ icon: 'chevron-left', variant: 'quiet', size: 'xs', ariaLabel: 'Previous insight', onClick: () => { pageIdx = (pageIdx - 1 + list.length) % list.length; render(); } }),
        uiButton({ icon: 'chevron-right', variant: 'quiet', size: 'xs', ariaLabel: 'Next insight', onClick: () => { pageIdx = (pageIdx + 1) % list.length; render(); } }),
      ]),
    ]);
    const stage = dsEl('div', { class: 'ds-insight-chart-stage' });
    const series = page.series || [];
    const colors = ['var(--ds-accent)', 'var(--ds-activity-engram)', 'var(--ds-activity-tokens)'];
    const allVals = series.flatMap((s) => s.values || [0]);
    const maxV = Math.max(1, ...allVals);
    const W = 400;
    const H = 120;
    const svg = dsSvg('svg', { class: 'ds-insight-svg', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    series.forEach((s, si) => {
      const vals = s.values || [];
      if (!vals.length) return;
      const pts = vals.map((v, i) => `${(i / Math.max(1, vals.length - 1)) * W},${H - 12 - (v / maxV) * (H - 24)}`).join(' ');
      svg.append(dsSvg('polyline', { points: pts, fill: 'none', stroke: colors[si % colors.length], 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    });
    const cursor = dsEl('span', { class: 'ds-insight-cursor', hidden: true });
    const tooltip = dsEl('span', { class: 'ds-insight-tooltip', hidden: true });
    stage.addEventListener('pointermove', (e) => {
      if (typeof stage.getBoundingClientRect !== 'function') return;
      const rect = stage.getBoundingClientRect();
      const relX = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
      const pct = rect.width ? relX / rect.width : 0;
      const len = Math.max(1, (series[0]?.values || []).length - 1);
      const dataIdx = Math.round(pct * len);
      cursor.hidden = false;
      tooltip.hidden = false;
      dsSafeSetStyle(cursor, 'left', `${relX}px`);
      dsSafeSetStyle(tooltip, 'left', `${Math.min(rect.width - 90, Math.max(8, relX - 30))}px`);
      tooltip.textContent = series.map((s) => `${s.label}: ${s.values?.[dataIdx] ?? 0}`).join(' · ');
    });
    stage.addEventListener('pointerleave', () => { cursor.hidden = true; tooltip.hidden = true; });
    stage.append(svg, cursor, tooltip);
    const legend = dsEl('div', { class: 'ds-insight-legend' });
    series.forEach((s, si) => {
      const dot = dsEl('span', { class: 'ds-insight-dot' });
      dsSafeSetStyle(dot, 'background', colors[si % colors.length]);
      legend.append(dsEl('span', { class: 'ds-insight-legend-item' }, [dot, dsEl('span', { text: s.label || '' })]));
    });
    root.replaceChildren(head, stage, legend);
  };
  render();
  return root;
}

/* 22. CodeBlock */
export function codeBlock({ filename = 'snippet.ts', code = '', diffLines = null, mode = 'code', showToggle = true, className = '' } = {}) {
  let activeMode = diffLines && mode === 'diff' ? 'diff' : 'code';
  const root = dsEl('div', { class: `ds-code-block${className ? ` ${className}` : ''}` });
  const render = () => {
    let copyTimer = 0;
    const copyBtn = uiButton({ label: 'Copy', icon: 'copy', variant: 'quiet', size: 'xs', onClick: () => {
      const labelSpan = copyBtn.querySelector?.('span:last-child');
      const setLabel = (t) => { if (labelSpan) labelSpan.textContent = t; else copyBtn.textContent = t; };
      const raw = activeMode === 'diff' && diffLines ? diffLines.map((l) => `${l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}${l.text}`).join('\n') : code;
      if (!navigator?.clipboard?.writeText) { setLabel('Unavailable'); return; }
      navigator.clipboard.writeText(raw).then(() => {
        setLabel('Copied');
        clearTimeout(copyTimer);
        copyTimer = setTimeout(() => setLabel('Copy'), 1400);
      }).catch(() => setLabel('Failed'));
    } });
    const head = dsEl('div', { class: 'ds-code-head' }, [
      dsEl('span', { class: 'ds-code-file', text: filename }),
      dsEl('div', { class: 'ds-row' }, [
        showToggle && diffLines ? segmentedControl({ items: [{ value: 'code', label: 'Code' }, { value: 'diff', label: 'Diff' }], value: activeMode, onChange: (m) => { activeMode = m; render(); }, label: 'Code mode' }) : null,
        copyBtn,
      ]),
    ]);
    const body = dsEl('div', { class: 'ds-code-body' });
    const lines = activeMode === 'diff' && diffLines
      ? diffLines
      : String(code || '').split('\n').map((text) => ({ kind: 'ctx', text }));
    lines.forEach((l, i) => {
      body.append(dsEl('div', { class: 'ds-code-line', 'data-kind': l.kind || 'ctx' }, [
        dsEl('span', { class: 'ds-code-ln', text: String(l.line ?? i + 1) }),
        dsEl('span', { text: l.kind === 'add' ? `+ ${l.text}` : l.kind === 'del' ? `− ${l.text}` : l.text }),
      ]));
    });
    root.replaceChildren(head, body);
  };
  render();
  return root;
}

/* 23. FineTuneCard */
export function fineTuneCard({ title = 'Controls', controls = [], onChange = null, onReset = null, className = '' } = {}) {
  const root = dsEl('section', { class: `ds-finetune${className ? ` ${className}` : ''}` });
  root.append(dsEl('div', { class: 'ds-finetune-head' }, [
    dsEl('span', { text: title }),
    typeof onReset === 'function' ? uiButton({ label: 'Reset', variant: 'quiet', size: 'xs', onClick: onReset }) : null,
  ]));
  controls.forEach((c) => {
    const row = dsEl('div', { class: 'ds-finetune-row' }, [dsEl('span', { class: 'ds-finetune-label', text: c.label || c.key })]);
    if (c.type === 'switch') {
      row.append(toggleSwitch({ checked: Boolean(c.value), ariaLabel: c.label || c.key, onChange: (v) => { if (typeof onChange === 'function') onChange(c.key, v); } }));
    } else if (c.type === 'number') {
      const inp = dsEl('input', { type: 'number', class: 'ds-finetune-num', 'aria-label': c.label || c.key });
      inp.value = String(c.value ?? 0);
      inp.addEventListener('change', () => { if (typeof onChange === 'function') onChange(c.key, Number(inp.value)); });
      row.append(inp);
    } else {
      row.append(valuePill(c.value ?? '', { mono: true }));
    }
    root.append(row);
  });
  return root;
}

/* 24. SelectionActions */
export function selectionActions({ targetContainer = null, actions = [], onAction = null } = {}) {
  if (!targetContainer || typeof window === 'undefined') return () => {};
  let bar = null;
  const dismiss = () => { if (bar) { bar.remove(); bar = null; } };
  const onKeyDown = (e) => { if (e.key === 'Escape') dismiss(); };
  const onOutside = (e) => { if (bar && !bar.contains?.(e.target)) dismiss(); };
  const onScrollOrResize = () => dismiss();
  const onMouseUp = () => {
    const sel = window.getSelection?.();
    const text = sel?.toString?.().trim() || '';
    if (!text) { dismiss(); return; }
    const range = sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!range || !targetContainer.contains?.(range.commonAncestorContainer)) { dismiss(); return; }
    dismiss();
    const rect = range.getBoundingClientRect();
    bar = dsEl('div', { class: 'ds-selection-bar', role: 'toolbar', 'aria-label': 'Selection actions' });
    actions.forEach((act) => {
      bar.append(uiButton({ label: act.label, icon: act.icon || '', variant: 'quiet', size: 'xs', onClick: () => {
        if (typeof onAction === 'function') onAction(act, text);
        dismiss();
      } }));
    });
    const mountHost = targetContainer.closest?.('dialog') || document.body;
    mountHost.append(bar);
    const barRect = bar.getBoundingClientRect?.() || { width: 160, height: 36 };
    const top = rect.bottom + 8 + barRect.height > window.innerHeight ? Math.max(8, rect.top - barRect.height - 8) : Math.max(8, rect.bottom + 8);
    const left = Math.max(8, Math.min(window.innerWidth - barRect.width - 8, rect.left));
    dsSafeSetStyle(bar, 'top', `${top}px`);
    dsSafeSetStyle(bar, 'left', `${left}px`);
  };
  targetContainer.addEventListener?.('mouseup', onMouseUp);
  document.addEventListener?.('keydown', onKeyDown);
  document.addEventListener?.('mousedown', onOutside);
  window.addEventListener?.('scroll', onScrollOrResize, true);
  window.addEventListener?.('resize', onScrollOrResize);
  return () => {
    dismiss();
    targetContainer.removeEventListener?.('mouseup', onMouseUp);
    document.removeEventListener?.('keydown', onKeyDown);
    document.removeEventListener?.('mousedown', onOutside);
    window.removeEventListener?.('scroll', onScrollOrResize, true);
    window.removeEventListener?.('resize', onScrollOrResize);
  };
}

/* 25. AgentScreenCard */
export function agentScreenCard({ title = 'Agent screen', subtitle = '', status = 'working', previewLines = [], terminalNode = null, actions = [], onOpen = null, className = '' } = {}) {
  const tone = status === 'working' ? 'running' : status === 'waiting' ? 'waiting' : status === 'failed' ? 'failed' : 'neutral';
  const root = dsEl('section', { class: `ds-agent-screen${className ? ` ${className}` : ''}` });
  const viewport = dsEl('div', { class: 'ds-agent-screen-viewport' });
  if (terminalNode) viewport.append(terminalNode);
  else previewLines.forEach((line) => viewport.append(dsEl('div', { text: line })));
  root.append(
    dsEl('div', { class: 'ds-agent-screen-bar' }, [
      dsEl('div', { class: 'ds-row' }, [monogram(title, { tone: 'accent', size: 'sm' }), dsEl('strong', { text: title }), subtitle ? dsEl('span', { class: 'ds-muted', text: subtitle }) : null]),
      statusPill(status, { tone, live: status === 'working' }),
    ]),
    viewport,
    dsEl('div', { class: 'ds-agent-screen-foot' }, [
      dsEl('div', { class: 'ds-row' }, actions.map((a) => uiButton({ label: a.label, variant: a.variant || 'secondary', size: 'xs', icon: a.icon || '', onClick: a.onClick }))),
      typeof onOpen === 'function' ? uiButton({ label: 'Open screen', variant: 'primary', size: 'xs', trailingIcon: 'arrow-up-right', onClick: onOpen }) : null,
    ]),
  );
  return root;
}

/* 26. AgentMarbleAvatar (deterministic procedural SVG marble, zero WebGL overhead) */
export function agentMarbleAvatar(name = 'agent', { size = 32, state = 'idle', className = '' } = {}) {
  let hash = 0;
  const seed = String(name || 'agent');
  for (let i = 0; i < seed.length; i++) hash = ((hash << 5) - hash + seed.charCodeAt(i)) | 0;
  const palettes = [
    ['#0f7a53', '#77d9ad', '#e3f5ed'],
    ['#1d4ed8', '#93c5fd', '#dbeafe'],
    ['#b45309', '#fcd34d', '#fef3c7'],
    ['#6d28d9', '#c4b5fd', '#ede9fe'],
    ['#0f766e', '#5eead4', '#ccfbf1'],
  ];
  const [c1, c2, c3] = palettes[Math.abs(hash) % palettes.length];
  const s = Math.max(20, Number(size) || 32);
  const cx1 = 30 + (Math.abs(hash >> 2) % 35);
  const cy1 = 28 + (Math.abs(hash >> 5) % 35);
  const cx2 = 68 - (Math.abs(hash >> 7) % 30);
  const cy2 = 66 - (Math.abs(hash >> 9) % 30);
  const wrap = dsEl('span', {
    class: `ds-marble-avatar${className ? ` ${className}` : ''}`,
    'data-state': state,
    role: 'img',
    'aria-label': `${seed} avatar`,
  });
  dsSafeSetStyle(wrap, 'width', `${s}px`);
  dsSafeSetStyle(wrap, 'height', `${s}px`);
  wrap.append(dsSvg('svg', { viewBox: '0 0 100 100', 'aria-hidden': 'true' }, [
    dsSvg('rect', { width: '100', height: '100', fill: c1 }),
    dsSvg('circle', { cx: cx1, cy: cy1, r: '42', fill: c2, opacity: '0.78' }),
    dsSvg('circle', { cx: cx2, cy: cy2, r: '34', fill: c3, opacity: '0.52' }),
    dsSvg('circle', { cx: '32', cy: '26', r: '14', fill: '#ffffff', opacity: '0.35' }),
  ]));
  return wrap;
}

/* 27. CredentialSetupCard (non-secret format check & CLI handoff; never stores raw provider keys) */
export function credentialSetupCard({ title = 'Verify provider setup', description = 'Check a non-secret token prefix format before finishing setup in your local CLI.', fields = [], onDetect = null, onConnect = null, className = '' } = {}) {
  const ready = new Set();
  const root = dsEl('section', { class: `ds-cred-setup${className ? ` ${className}` : ''}` });
  const input = dsEl('input', { type: 'text', class: 'ds-cred-input', autocomplete: 'off', spellcheck: 'false', placeholder: 'Enter non-secret prefix to check (e.g. sk-…)', 'aria-label': 'Token prefix format check' });
  const statusLine = dsEl('span', { class: 'ds-muted', text: 'Configure real secrets in your local CLI or environment.' });
  const listEl = dsEl('div', { class: 'ds-cred-rows' });
  const renderRows = () => {
    listEl.replaceChildren();
    fields.forEach((f) => {
      const matched = ready.has(f.key);
      listEl.append(dsEl('div', { class: 'ds-cred-row' }, [
        dsEl('span', { text: f.label || f.key }),
        statusPill(matched ? 'Format matched' : 'Not configured', { tone: matched ? 'success' : 'neutral' }),
      ]));
    });
  };
  input.addEventListener('input', () => {
    const raw = String(input.value || '').trim();
    if (!raw) return;
    let match = fields.find((f) => f.prefix && raw.startsWith(f.prefix));
    if (!match && typeof onDetect === 'function') match = onDetect(raw);
    if (match) {
      ready.add(match.key);
      statusLine.textContent = `Format matches ${match.label || match.key} (not stored in browser).`;
      input.value = '';
      renderRows();
    } else {
      statusLine.textContent = 'Prefix not recognized yet';
    }
  });
  renderRows();
  root.append(
    dsEl('h3', { text: title }),
    dsEl('p', { class: 'ds-muted', text: description }),
    input,
    statusLine,
    listEl,
    uiButton({ label: 'Copy CLI setup', variant: 'primary', size: 'sm', onClick: () => { if (typeof onConnect === 'function') onConnect(Array.from(ready)); } }),
  );
  return root;
}

/* 28. AutomationSentence */
export function automationSentence({
  tokens = [],
  suggestions = [],
  enabled = false,
  onChange = null,
  onToggleEnabled = null,
  className = '',
} = {}) {
  let isLive = Boolean(enabled);
  const currentTokens = tokens.map((t) => ({ ...t }));
  const root = dsEl('section', { class: `ds-auto-sentence${className ? ` ${className}` : ''}` });
  const render = () => {
    const line = dsEl('div', { class: 'ds-auto-line' });
    currentTokens.forEach((tok, idx) => {
      if (tok.prefix) line.append(dsEl('span', { text: tok.prefix }));
      const chip = dsEl('button', { type: 'button', class: 'ds-auto-token', 'data-kind': tok.kind || 'scope', text: tok.label });
      chip.addEventListener('click', () => {
        const pool = tok.options || [];
        if (!pool.length) return;
        const nextIdx = (pool.indexOf(tok.label) + 1) % pool.length;
        tok.label = pool[nextIdx];
        if (typeof onChange === 'function') onChange(currentTokens.slice(), idx, tok);
        render();
      });
      line.append(chip);
      if (tok.suffix) line.append(dsEl('span', { text: tok.suffix }));
    });
    const suggRow = dsEl('div', { class: 'ds-auto-suggestions' });
    suggestions.forEach((s) => {
      suggRow.append(uiButton({ label: s.label || s, variant: 'quiet', size: 'xs', onClick: () => {
        currentTokens.push({ kind: s.kind || 'filter', label: s.label || s });
        if (typeof onChange === 'function') onChange(currentTokens.slice(), currentTokens.length - 1, s);
        render();
      } }));
    });
    const foot = dsEl('div', { class: 'ds-auto-foot' }, [
      statusPill(isLive ? 'Rule active' : 'Draft rule', { tone: isLive ? 'success' : 'neutral', live: isLive }),
      isLive
        ? toggleSwitch({ checked: true, label: 'Enabled', onChange: (val) => { isLive = val; if (typeof onToggleEnabled === 'function') onToggleEnabled(val); render(); } })
        : uiButton({ label: 'Turn on', variant: 'accent', size: 'sm', onClick: () => { isLive = true; if (typeof onToggleEnabled === 'function') onToggleEnabled(true); render(); } }),
    ]);
    root.replaceChildren(...[line, suggestions.length ? suggRow : null, foot].filter(Boolean));
  };
  render();
  return root;
}

/** Inline emerald activity loader with waveform bars and optional elapsed label. */
export function activityLoader(label = 'Working…', { elapsed = '', className = '' } = {}) {
  const bars = dsEl('span', { class: 'ds-activity-loader-bars', 'aria-hidden': 'true' }, [
    dsEl('span', { class: 'ds-activity-loader-bar' }),
    dsEl('span', { class: 'ds-activity-loader-bar' }),
    dsEl('span', { class: 'ds-activity-loader-bar' }),
  ]);
  const parts = [bars, dsEl('span', { class: 'ds-activity-loader-label', text: String(label || 'Working…') })];
  if (elapsed) parts.push(dsEl('span', { class: 'ds-activity-loader-time', text: String(elapsed) }));
  return dsEl('span', { class: `ds-activity-loader${className ? ` ${className}` : ''}`, role: 'status', 'aria-live': 'polite' }, parts);
}

/** Compact cross-agent live feed rail showing real-time CLI & desktop events. */
export function liveFeedStrip(events = [], { title = 'Live feed', onSelect = null, className = '' } = {}) {
  const visible = Array.isArray(events) ? events.slice(0, 4) : [];
  if (visible.length === 0) return null;
  const list = dsEl('div', { class: 'ds-live-feed-list' });
  for (const ev of visible) {
    const row = dsEl('button', {
      type: 'button',
      class: 'ds-live-feed-row',
      'data-feed-session': ev.sessionId || '',
    }, [
      dsEl('span', { class: 'ds-live-feed-dot', 'data-phase': ev.phase || 'working', 'aria-hidden': 'true' }),
      dsEl('span', { class: 'ds-live-feed-text', text: `${ev.label ? `${ev.label}: ` : ''}${ev.text || ''}` }),
      dsEl('span', { class: 'ds-live-feed-meta', text: ev.timeLabel || '' }),
    ]);
    if (typeof onSelect === 'function' && ev.sessionId) {
      row.addEventListener('click', () => onSelect(ev.sessionId));
    }
    list.append(row);
  }
  return dsEl('section', { class: `ds-live-feed-strip${className ? ` ${className}` : ''}`, 'aria-label': title }, [
    dsEl('div', { class: 'ds-live-feed-head' }, [
      dsEl('span', { text: title }),
      statusPill(`${visible.length} live`, { tone: 'accent', live: true }),
    ]),
    list,
  ]);
}

/** Emerald/mint liquid-glass Super-Agent command bar primitive. */
export function superAgentBar({
  state = 'idle',
  statusText = 'Ask or steer any agent',
  value = '',
  placeholder = 'Tell Antigravity, ask Claude, or type “status”…',
  iconNode = null,
  onSubmit = null,
  onVoice = null,
  voiceSupported = false,
  previewNode = null,
  confirmedText = '',
  onCancel = null,
  className = '',
} = {}) {
  const root = dsEl('section', {
    class: `ds-super-agent-bar${className ? ` ${className}` : ''}`,
    'data-state': state,
    'aria-label': 'Edith super agent command bar',
  });
  const head = dsEl('div', { class: 'ds-super-agent-head' }, [
    dsEl('span', { class: 'ds-super-agent-title' }, [
      iconNode || dsEl('span', { class: 'ds-live-feed-dot', 'data-phase': state === 'cancel' ? 'waiting' : 'working', 'aria-hidden': 'true' }),
      dsEl('span', { text: 'Edith' }),
    ]),
    statusPill(statusText, {
      tone: state === 'cancel' ? 'danger' : state === 'confirmed' ? 'accent' : state === 'listening' ? 'accent' : 'neutral',
      live: state === 'listening' || state === 'dispatching',
    }),
  ]);
  const input = dsEl('input', {
    type: 'text',
    class: 'ds-super-agent-input',
    placeholder,
    value,
    'data-draft-key': 'super-agent-prompt',
    'aria-label': 'Command Edith',
  });
  const form = dsEl('form', { class: 'ds-super-agent-form' });
  form.append(input);
  if (voiceSupported && typeof onVoice === 'function') {
    const micBtn = uiButton({
      label: state === 'listening' ? 'Stop' : 'Speak',
      variant: state === 'listening' ? 'accent' : 'quiet',
      size: 'sm',
      onClick: () => onVoice(),
    });
    micBtn.setAttribute('data-action', 'super-agent-voice');
    form.append(micBtn);
  }
  const askBtn = uiButton({ label: 'Ask', variant: 'accent', size: 'sm' });
  askBtn.type = 'submit';
  form.append(askBtn);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const text = input.value.trim();
    if (text && typeof onSubmit === 'function') onSubmit(text);
  });
  root.append(head, form);
  if (confirmedText) {
    const doneBtn = uiButton({ label: 'Done', variant: 'quiet', size: 'xs', onClick: () => onCancel?.() });
    root.append(dsEl('div', { class: 'ds-super-agent-confirm', role: 'status' }, [
      dsEl('span', { text: confirmedText }),
      doneBtn,
    ]));
  } else if (previewNode) {
    root.append(previewNode);
  }
  return root;
}

/** Classify a steer-status-* transcript entry into one of 5 queued-steer visual states. */
export function classifyQueuedSteerState({ title = '', body = '', isError = false } = {}) {
  const titleLower = String(title || '').trim().toLowerCase();
  const bodyLower = String(body || '').trim().toLowerCase();
  if (titleLower === 'cancelled' || bodyLower === 'cancelled' || bodyLower.startsWith('cancelled')) {
    return 'cancelled';
  }
  if (isError || bodyLower.includes('failed') || bodyLower.includes('timed out') || bodyLower.includes('could not')) {
    return 'error';
  }
  if (bodyLower.includes('sending now') || bodyLower.includes('delivering to') || bodyLower.includes('resuming session')) {
    return 'sending';
  }
  if (bodyLower.includes('queued') || bodyLower.includes('waiting for')) {
    return 'queued';
  }
  return 'sent';
}

/**
 * Paired outgoing steer card for live transcripts: shows queued/sending/error/sent/cancelled
 * states with Cancel and Send now / Retry now actions using Edith semantic tokens (zero inline styles).
 */
export function queuedSteerCard({
  steerId = '',
  body = '',
  messageNode = null,
  statusBody = 'Queued for agent’s next tool turn',
  statusTitle = '',
  isError = false,
  canSteer = false,
  onSendNow = null,
  onCancel = null,
  className = '',
} = {}) {
  const state = classifyQueuedSteerState({ title: statusTitle, body: statusBody, isError });
  const contentNode = messageNode || renderRichText(String(body || ''), { compact: true, allowDiff: true, structuredKv: false });
  const card = dsEl('article', {
    class: `ds-queued-steer-card${className ? ` ${className}` : ''}`,
    'data-state': state,
    'data-steer-id': steerId || null,
    'data-role': 'User',
    'aria-label': `Outgoing steer (${state})`,
  });

  if (state === 'sent' || state === 'cancelled') {
    const bubble = dsEl('div', { class: 'ds-queued-steer-bubble' }, [contentNode]);
    const confirmIcon = dsEl('span', { class: 'ds-queued-steer-confirm-icon', 'aria-hidden': 'true' }, [
      dsGlyph(state === 'sent' ? 'circle-check' : 'circle-x'),
    ]);
    const confirm = dsEl('div', { class: 'ds-queued-steer-confirm', role: 'status' }, [
      confirmIcon,
      dsEl('span', { text: state === 'cancelled' ? 'Cancelled' : String(statusBody || 'Sent') }),
    ]);
    card.append(bubble, confirm);
    return card;
  }

  const lowerStatus = String(statusBody || '').toLowerCase();
  const pillNode = state === 'queued'
    ? statusPill('Queued', { tone: 'waiting', live: true })
    : state === 'sending'
      ? statusPill('Sending now', { tone: 'running', live: true })
      : statusPill('Needs retry', { tone: 'failed' });
  const hintText = state === 'queued'
    ? (lowerStatus.includes('still queued') ? 'Waiting for active turn' : 'Next tool turn')
    : state === 'sending'
      ? 'Delivering now'
      : 'Delivery failed';

  const head = dsEl('header', { class: 'ds-queued-steer-head' }, [
    pillNode,
    dsEl('span', { class: 'ds-queued-steer-hint', text: hintText }),
  ]);

  const bodyChildren = [contentNode];
  if (state === 'error' || (state === 'queued' && lowerStatus.includes('still queued'))) {
    bodyChildren.push(dsEl('p', { class: 'ds-queued-steer-detail', text: String(statusBody || '') }));
  }
  const bodyEl = dsEl('div', { class: 'ds-queued-steer-body' }, bodyChildren);

  const foot = dsEl('footer', { class: 'ds-queued-steer-foot' });
  if (state === 'sending') {
    foot.append(activityLoader(String(statusBody || 'Sending now…')));
  } else if (canSteer && (typeof onSendNow === 'function' || typeof onCancel === 'function')) {
    const actions = dsEl('div', { class: 'ds-queued-steer-actions' });
    if (typeof onCancel === 'function') {
      const cancelBtn = uiButton({
        label: 'Cancel',
        variant: 'secondary',
        size: 'sm',
        ariaLabel: 'Cancel queued message',
        onClick: () => onCancel(steerId),
      });
      cancelBtn.setAttribute('data-action', 'cancel-queued-steer');
      actions.append(cancelBtn);
    }
    if (typeof onSendNow === 'function') {
      const sendBtn = uiButton({
        label: state === 'error' ? 'Retry now' : 'Send now',
        variant: 'accent',
        size: 'sm',
        icon: 'arrow-up',
        ariaLabel: state === 'error' ? 'Retry sending message now' : 'Send queued message now',
        onClick: () => onSendNow(steerId, String(body || '')),
      });
      sendBtn.setAttribute('data-action', 'send-queued-now');
      actions.append(sendBtn);
    }
    foot.append(actions);
  } else {
    foot.append(dsEl('span', { class: 'ds-queued-steer-readonly' }, [
      dsGlyph('info'),
      dsEl('span', { text: 'Queued on host' }),
    ]));
  }

  card.append(head, bodyEl, foot);
  return card;
}

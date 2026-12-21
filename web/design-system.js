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
    const selector = '.ds-spinner, .ds-skeleton, .ds-orbit-loader, .ds-placeholder-surface, .ds-progress[data-indeterminate="true"], .ds-status-text[data-active="true"], .ds-live-signal[data-active="true"]';
    const found = new Set(root.querySelectorAll(selector));
    if (root.matches?.(selector)) found.add(root);
    for (const target of targets.keys()) if (!found.has(target)) { observer.unobserve(target); targets.delete(target); target.removeAttribute('data-motion-paused'); }
    for (const target of found) if (!targets.has(target)) { targets.set(target, false); pause(target, false); observer.observe(target); }
  };
  const changed = () => { if (!queued) { queued = true; queueMicrotask(scan); } };
  const mutation = typeof MutationObserver === 'function' ? new MutationObserver(changed) : null;
  mutation?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-indeterminate', 'data-active'] });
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
export function emptyState({ glyph, title, description = '', action = null, className = '' } = {}) {
  const wrapper = document.createElement('div'); wrapper.setAttribute('class', ['ds-empty', className].filter(Boolean).join(' '));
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

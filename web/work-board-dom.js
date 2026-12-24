import { h } from './profile.js';
import { identityMark, liveSignal, emptyState } from './design-system.js';
import { agentVisual, visualIcon } from './tooling.js';
import { icon } from './icons.js';
import { workTime, workAgo, workDeadline, workFreshness } from './work-board-model.js';

export const workButton = (text, onclick, attrs = {}) => h('button', { type: 'button', onclick, ...attrs }, text);
export const workNotice = (text, { tone = 'neutral', action = null } = {}) => h('div', { class: 'ds-notice work-board-notice', 'data-tone': tone, role: tone === 'danger' ? 'alert' : 'status' }, h('span', {}, text), action);
export const workEmpty = (title, description, action = null, glyph = 'inbox') => emptyState({ glyph: icon(glyph, { size: 22 }), title, description, action, variant: 'dashed', className: 'work-board-empty' });
export const workSection = (title, ...content) => h('section', { class: 'work-board-section ds-heading-group' }, h('h3', {}, title), ...content);
export const productName = item => agentVisual(item?.agent || item?.product || 'Agent', { harness: item?.product }).label;
export function workIdentity(item, { compact = false, presence = '', liveLabel = '' } = {}) {
  const visual = agentVisual(item?.agent || item?.product || 'Agent', { harness: item?.product });
  const fullName = [visual.label, item?.agent, item?.host, item?.profile].filter(Boolean).join(' · ');
  return h('span', { class: 'work-board-identity', title: fullName, 'aria-label': fullName },
    h('span', { class: 'work-board-identity-main' },
      identityMark(visualIcon(visual, { size: compact ? 14 : 18 }), { size: compact ? 'xs' : 'sm', presence }),
      h('span', { class: 'work-board-identity-label' }, [item?.agent || visual.label, item?.host, item?.profile].filter(Boolean).join(' · '))),
    liveLabel ? liveSignal(liveLabel, { active: true, compact: true }) : null);
}
export function workState(text, { glyph = 'circle-dot' } = {}) { return h('span', { class: 'work-board-state' }, icon(glyph, { size: 15 }), h('span', {}, text)); }
export const timeNode = (value, now) => h('time', { datetime: value, title: workTime(value) }, workAgo(value, now));
export function codeScope(label, value) {
  return h('div', { class: 'ds-heading-group' }, h('h4', {}, label), h('pre', { class: 'ds-code-scroll', tabindex: '0', role: 'region', 'aria-label': `${label}. Complete selectable text. Scroll horizontally to read.` }, h('code', {}, value)));
}
export function workSelect(label, onChange) {
  const select = h('select', { 'aria-label': label, onchange: event => onChange(event.target.value) });
  return { select, field: h('label', { class: 'field work-board-filter' }, h('span', {}, label), select) };
}
export function updateOptions(select, first, entries, value = '') {
  const choices = [['', first], ...entries];
  const signature = JSON.stringify(choices);
  if (select.dataset.options !== signature) {
    select.replaceChildren(...choices.map(([id, label]) => h('option', { value: id }, label)));
    select.dataset.options = signature;
  }
  select.value = value;
}

export function refreshWorkTimes(root, now = Date.now()) {
  for (const node of root.querySelectorAll('[data-work-relative]')) {
    const relative = workAgo(node.getAttribute('data-work-relative'), now);
    const prefix = node.getAttribute('data-work-prefix') || '';
    node.textContent = `${prefix} ${prefix === 'Waiting' ? relative.replace(/ ago$/, '') : relative}`.trim();
  }
  for (const node of root.querySelectorAll('[data-work-deadline]')) node.textContent = workDeadline(node.getAttribute('data-work-deadline'), now);
  for (const node of root.querySelectorAll('[data-work-freshness]')) node.textContent = workFreshness(node.getAttribute('data-work-freshness'), now);
}

/** Refresh text without losing the person's selected control or disclosure. */
export function preserveWorkFocus(root, update) {
  const active = typeof document !== 'undefined' ? document.activeElement : null;
  const key = active && root.contains?.(active) ? active.getAttribute?.('data-work-focus') : null;
  const open = [...root.querySelectorAll('details[data-work-disclosure]')].filter(node => node.open).map(node => node.getAttribute('data-work-disclosure'));
  const scroll = root.scrollTop;
  update();
  for (const node of root.querySelectorAll('details[data-work-disclosure]')) node.open = open.includes(node.getAttribute('data-work-disclosure'));
  root.scrollTop = scroll;
  if (key) {
    const next = [...root.querySelectorAll('[data-work-focus]')].find(node => node.getAttribute('data-work-focus') === key) || root.querySelector('[data-work-focus="check-request"]') || root.querySelector('[data-work-heading]');
    next?.focus({ preventScroll: true });
  }
}

/** Reconcile keyed cards in place. Unchanged rows retain their DOM and focus. */
export function keyedWorkRows(container, rows, render, cache, selectedState = null) {
  const wanted = new Set(rows.map(item => item.id));
  for (const [id, entry] of cache) if (!wanted.has(id)) { entry.node.remove(); cache.delete(id); }
  for (const item of rows) {
    const signature = JSON.stringify(item), previous = cache.get(item.id);
    if (!previous) { const node = render(item); cache.set(item.id, { node, signature }); container.append(node); }
    else if (previous.signature !== signature) {
      // A focused row stays still until its next explicit interaction. Its detail
      // always reloads from the server before offering a native decision.
      if (previous.node.contains(document.activeElement)) {
        if (typeof selectedState === 'function') previous.node.setAttribute?.('data-selected', selectedState(item));
        continue;
      }
      const node = render(item); previous.node.replaceWith(node); cache.set(item.id, { node, signature });
    } else if (typeof selectedState === 'function') {
      previous.node.setAttribute?.('data-selected', selectedState(item));
    }
  }
}

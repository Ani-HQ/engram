// One static tree for the server's first paint and the browser's pending read.
// No HTML is parsed in the browser; text and attributes use safe DOM methods.
const element = (tag, attrs = {}, ...children) => ({ tag, attrs, children: children.flat(Infinity) });
const skeleton = (shape = 'line') => element('span', { class: 'ds-skeleton', 'data-shape': shape });

/** Kokonut UI's layered-ring Loader, adapted to local Engram tokens and assets. */
export function loadingIndicatorTree({ label = 'Loading activity', description = 'The latest public view is on its way.' } = {}) {
  return element('div', { class: 'ds-orbit-loader', role: 'status', 'aria-live': 'polite', 'aria-busy': 'true' },
    element('span', { class: 'ds-orbit-loader-mark', 'aria-hidden': 'true' },
      element('span', { class: 'ds-orbit-loader-ring', 'data-ring': 'outer' }),
      element('span', { class: 'ds-orbit-loader-ring', 'data-ring': 'inner' }),
      element('img', { src: '/brand/engram-mark.svg', width: '28', height: '28', alt: '' })),
    element('div', { class: 'ds-orbit-loader-copy' },
      element('span', { class: 'ds-orbit-loader-label' }, String(label)),
      ...(description ? [element('span', { class: 'ds-orbit-loader-description' }, String(description))] : [])));
}

/** Decorative shapes only: no assumed identity, statistics or activity. */
export function profileLoadingTree() {
  return element('div', { class: 'profile-skeleton', 'data-profile-loading': '', 'aria-busy': 'true' },
    element('div', { class: 'profile-loading-status' }, loadingIndicatorTree()),
    element('div', { class: 'profile-loading-scaffold ds-placeholder-surface', 'aria-hidden': 'true', inert: '' },
      element('div', { class: 'profile-loading-identity' }, skeleton('avatar'),
        element('div', { class: 'profile-loading-lines' }, skeleton('eyebrow'), skeleton('title'), skeleton('bio'))),
      element('div', { class: 'profile-loading-summary ds-placeholder-panel' },
        element('div', { class: 'profile-loading-primary' }, skeleton('eyebrow'), skeleton('number'), skeleton('caption')),
        element('div', { class: 'profile-loading-metrics' }, Array.from({ length: 4 }, () =>
          element('div', { class: 'profile-loading-lines' }, skeleton('eyebrow'), skeleton('stat'))))),
      element('div', { class: 'profile-loading-columns' },
        element('div', { class: 'profile-loading-desk ds-placeholder-panel' }, skeleton('section'),
          element('div', { class: 'profile-loading-pair' }, skeleton('tile'), skeleton('tile')),
          Array.from({ length: 3 }, () => element('div', { class: 'profile-loading-row' }, skeleton('mark'),
            element('div', { class: 'profile-loading-lines' }, skeleton('row-title'), skeleton('caption'))))),
        element('div', { class: 'profile-loading-calendar ds-placeholder-panel' }, skeleton('section'),
          element('div', { class: 'profile-loading-pair' }, skeleton('tile'), skeleton('tile'), skeleton('tile')),
          element('div', { class: 'profile-loading-grid' }, Array.from({ length: 84 }, () => skeleton('day'))),
          skeleton('caption')))));
}

export function loadingTreeElement(tree, doc = document) {
  if (typeof tree === 'string') return doc.createTextNode(tree);
  const node = doc.createElement(tree.tag);
  for (const [name, value] of Object.entries(tree.attrs)) node.setAttribute(name, value);
  for (const child of tree.children) node.append(loadingTreeElement(child, doc));
  return node;
}

const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
export function loadingTreeHtml(tree) {
  if (typeof tree === 'string') return escape(tree);
  const attrs = Object.entries(tree.attrs).map(([name, value]) => ` ${name}="${escape(value)}"`).join('');
  return `<${tree.tag}${attrs}>${tree.tag === 'img' ? '' : `${tree.children.map(loadingTreeHtml).join('')}</${tree.tag}>`}`;
}

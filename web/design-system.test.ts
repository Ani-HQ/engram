import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { contributionBands, loadingState, logoList, observeLoadingMotion, profileAvatar, progressBar, setProgress, statusText, themeToggle } from './design-system.js';

class Element {
  attrs: Record<string, string> = {};
  children: Element[] = [];
  text = '';
  hidden = false;
  dataset: Record<string, string> = {};
  listeners: Record<string, Function[]> = {};
  style: Record<string, unknown> = { removeProperty(name: string) { delete this[name]; } };
  constructor(public tag: string) {}
  setAttribute(name: string, value: string) { this.attrs[name] = value; }
  removeAttribute(name: string) { delete this.attrs[name]; }
  append(...children: Element[]) { this.children.push(...children); }
  addEventListener(event: string, callback: Function) { (this.listeners[event] ||= []).push(callback); }
  dispatch(event: string) { for (const callback of this.listeners[event] || []) callback(); }
  get textContent(): string { return this.text + this.children.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.children = []; this.text = value; }
}
const all = (node: Element): Element[] => [node, ...node.children.flatMap(all)];
const hasClass = (node: Element, value: string) => node.attrs.class?.split(' ').includes(value);
const original = globalThis.document;
beforeEach(() => Object.assign(globalThis, { document: { documentElement: { dataset: {} }, createElement: (tag: string) => new Element(tag), createElementNS: (_: string, tag: string) => new Element(tag) } }));
afterEach(() => Object.assign(globalThis, { document: original }));

describe('borderless product lists', () => {
  test('compact marks keep accessible names without motion or interactive controls', () => {
    const mark = new Element('svg');
    const list = logoList([{ key: 'codex', label: 'Codex', mark }], { label: 'Connected agents', variant: 'marks' }) as Element;
    expect(list.attrs).toMatchObject({ class: 'ds-logo-list', role: 'list', 'aria-label': 'Connected agents', 'data-variant': 'marks' });
    expect(list.children[0].attrs).toMatchObject({ title: 'Codex', 'data-logo-key': 'codex' });
    expect(list.children[0].children[0].attrs['aria-hidden']).toBe('true');
    expect(list.children[0].children[0].children[0]).toBe(mark);
    expect(list.children[0].children[1].attrs.class).toBe('ds-sr-only');
    expect(list.textContent).toBe('Codex');
    expect(all(list).some(element => ['button', 'a', 'animate'].includes(element.tag) || element.attrs.tabindex)).toBe(false);
    const named = logoList([{ label: 'Plain product', mark: new Element('svg') }]) as Element;
    expect(named.children[0].children[1].attrs.class).toBe('ds-logo-list-name');
    expect((logoList() as Element).children).toHaveLength(0);
  });
});

describe('one-day activity bands', () => {
  test('keeps source order and supplied levels without adding a unit or focus stop', () => {
    const bands = contributionBands([{ series: 'tokens', level: 1 }, { series: 'coding', level: 4 }, { series: 'engram', level: 2 }]) as Element;
    expect(bands.attrs).toEqual({ class: 'ds-activity-bands', 'aria-hidden': 'true' });
    expect(bands.children.map(row => row.attrs['data-series'])).toEqual(['coding', 'engram', 'tokens']);
    expect(bands.children.map(row => row.attrs['data-level'])).toEqual(['4', '2', '1']);
    expect(all(bands).some(row => row.tag !== 'span' || row.attrs.tabindex || row.attrs.role)).toBe(false);
    expect(bands.textContent).toBe('');
  });

  test('distinguishes unavailable from zero and removes omitted sources', () => {
    const bands = contributionBands([{ series: 'coding', level: null }, { series: 'engram', level: 0 }]) as Element;
    expect(bands.children).toHaveLength(2);
    expect(bands.children[0].attrs['data-unavailable']).toBe('true');
    expect(bands.children[0].attrs['data-level']).toBeUndefined();
    expect(bands.children[1].attrs['data-level']).toBe('0');
    expect(bands.children[1].attrs['data-unavailable']).toBeUndefined();
    expect(bands.children.some(row => row.attrs['data-series'] === 'tokens')).toBe(false);
  });

  test('accepts only closed source and level values as DOM attributes', () => {
    const bands = contributionBands([{ series: '<script>private</script>', level: 4 }, { series: 'coding', level: 100 }, { series: 'coding', level: 0 }, { series: 'engram', level: -3 }, { series: 'tokens', level: 'url(secret)' }]) as Element;
    expect(bands.children).toHaveLength(3);
    expect(bands.children.map(row => row.attrs['data-level'])).toEqual(['4', '0', undefined]);
    expect(bands.children[2].attrs['data-unavailable']).toBe('true');
    expect(JSON.stringify(all(bands).map(row => row.attrs))).not.toContain('secret');
    expect((contributionBands(null) as Element).children).toHaveLength(0);
  });
});

describe('human profile images', () => {
  const publicPhoto = `/api/public/activity/alex-jane/photo.png?v=${'a'.repeat(64)}`;
  const draftPhoto = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  test('uses one safe image label and a static local fallback at bounded sizes', () => {
    const label = '<img src=x onerror=alert(1)> Alex’s profile photo';
    const avatar = profileAvatar({ label, size: 'lg' }) as Element;
    expect(avatar.attrs.role).toBe('img'); expect(avatar.attrs['aria-label']).toBe(label);
    expect(avatar.attrs['data-state']).toBe('empty'); expect(avatar.attrs['data-size']).toBe('lg');
    expect(avatar.children).toHaveLength(1); expect(avatar.children[0].tag).toBe('svg');
    expect(avatar.children[0].attrs['aria-hidden']).toBe('true');
    expect(all(avatar).filter(element => element.tag === 'ellipse')).toHaveLength(3);
    expect(all(avatar).some(element => ['img', 'script', 'image', 'animate'].includes(element.tag))).toBe(false);
    expect(avatar.attrs.tabindex).toBeUndefined(); expect(avatar.attrs['aria-busy']).toBeUndefined();
    expect((profileAvatar({ label: ' ', size: 'huge' }) as Element).attrs).toMatchObject({ 'aria-label': 'Profile photo', 'data-size': 'md' });
  });

  test('accepts only versioned local public photos or bounded local PNG drafts', () => {
    for (const src of [publicPhoto, draftPhoto, `/api/public/activity/${'a'.repeat(48)}/photo.png?v=${'0'.repeat(64)}`]) {
      const avatar = profileAvatar({ src }) as Element;
      expect(avatar.attrs['data-state']).toBe('loading');
      const image = avatar.children[1]; expect(image.tag).toBe('img'); expect(image.attrs.src).toBe(src);
      expect(image.attrs.alt).toBe(''); expect(image.attrs['aria-hidden']).toBe('true');
    }
    for (const src of [
      'https://example.com/photo.png', `https://example.com${publicPhoto}`, `//example.com${publicPhoto}`,
      '/photo.png', publicPhoto.replace('alex-jane', 'ab'), publicPhoto.replace('alex-jane', 'a'.repeat(49)),
      publicPhoto.replace('alex-jane', '-alex'), publicPhoto.replace('alex-jane', 'alex--jane'),
      publicPhoto.replace('alex-jane', 'alex%2fjane'), publicPhoto.replace('?v=', '?redirect='), publicPhoto + '&x=1',
      publicPhoto.replace(/a$/, 'A'), publicPhoto.split('?')[0], 'data:image/svg+xml;base64,PHN2Zz4=',
      'data:image/png,<svg/>', 'blob:https://example.com/1', 'javascript:alert(1)', `data:image/png;base64,${'a'.repeat(700_000)}`,
    ]) {
      const avatar = profileAvatar({ src }) as Element;
      expect(avatar.attrs['data-state']).toBe('empty'); expect(all(avatar).some(element => element.tag === 'img')).toBe(false);
    }
  });

  test('image success reveals the same photo and failure retains the labeled fallback', () => {
    const ready = profileAvatar({ src: publicPhoto, label: 'Alex’s profile photo' }) as Element;
    const [fallback, image] = ready.children;
    image.dispatch('load'); expect(ready.attrs['data-state']).toBe('ready');
    expect(ready.children[0]).toBe(fallback); expect(ready.children[1]).toBe(image);
    expect(ready.attrs['aria-label']).toBe('Alex’s profile photo');
    const failed = profileAvatar({ src: draftPhoto }) as Element;
    failed.children[1].dispatch('error'); expect(failed.attrs['data-state']).toBe('error');
    expect(failed.children[1].hidden).toBe(true); expect(failed.children[0].tag).toBe('svg');
    expect(failed.attrs.role).toBe('img'); expect(failed.attrs['aria-label']).toBe('Profile photo');
    expect(failed.attrs.tabindex).toBeUndefined();
  });
});

describe('shared pending and measured progress', () => {
  test('unknown to measured to unknown preserves the bar and fill while exposing only actual counts', () => {
    const bar = progressBar({ label: 'Checking setup' }) as Element;
    const fill = bar.children[0];
    expect(bar.attrs.role).toBe('progressbar');
    expect(bar.attrs['aria-valuenow']).toBeUndefined();
    expect(bar.attrs['data-indeterminate']).toBe('true');
    expect(setProgress(bar, { label: 'Setup checks', value: 2, max: 3, valueText: '2 of 3 checks observed' })).toBe(bar);
    expect(bar.children[0]).toBe(fill);
    expect(bar.attrs['aria-valuenow']).toBe('2');
    expect(bar.attrs['aria-valuemax']).toBe('3');
    expect(bar.attrs['aria-valuetext']).toBe('2 of 3 checks observed');
    expect(fill.style.transform).toBe('scaleX(0.6666666666666666)');
    expect(setProgress(bar, { label: 'Checking setup' })).toBe(bar);
    expect(bar.children[0]).toBe(fill);
    expect(bar.attrs['aria-valuenow']).toBeUndefined();
    expect(bar.attrs['aria-valuetext']).toBeUndefined();
    expect(fill.style.transform).toBeUndefined();
  });

  test('measured counts clamp to their real bounds and nonfinite values remain unknown', () => {
    const bar = progressBar({ value: -1, max: 3 }) as Element;
    expect(bar.attrs['aria-valuenow']).toBe('0');
    expect(bar.children[0].style.transform).toBe('scaleX(0)');
    setProgress(bar, { value: 8, max: 3 });
    expect(bar.attrs['aria-valuenow']).toBe('3');
    expect(bar.children[0].style.transform).toBe('scaleX(1)');
    for (const value of [NaN, Infinity, null]) {
      setProgress(bar, { value, max: 3 });
      expect(bar.attrs['aria-valuenow']).toBeUndefined();
      expect(bar.attrs['data-indeterminate']).toBe('true');
    }
  });

  test('loading has one truthful label, bounded decorative lines and no fabricated stages or percentage', () => {
    const view = loadingState({ label: 'Loading memory…', lines: 100 }) as Element;
    expect(view.attrs.role).toBe('status');
    expect(view.attrs['aria-busy']).toBe('true');
    expect(view.textContent).toBe('Loading memory…');
    expect(view.textContent).not.toMatch(/\d+%|stage|complete|verified|success/i);
    const bars = all(view).filter(node => node.attrs.role === 'progressbar');
    expect(bars).toHaveLength(1);
    expect(bars[0].attrs['aria-valuenow']).toBeUndefined();
    const lines = all(view).filter(node => hasClass(node, 'ds-skeleton'));
    expect(lines).toHaveLength(5);
    expect(lines.every(node => !node.textContent)).toBe(true);
    expect(all(loadingState({ label: 'Checking…', compact: true }) as Element).some(node => node.attrs.role === 'progressbar')).toBe(false);
  });
});

describe('quiet activity text', () => {
  test('keeps one safe readable label and starts static even when activity is fresh', () => {
    const label = '<img src=x onerror=alert(1)> File activity';
    const active = statusText(label, { active: true, className: 'activity-label' }) as Element;
    expect(active.attrs.class).toBe('ds-status-text activity-label');
    expect(active.attrs['data-active']).toBe('true');
    expect(active.attrs['data-motion-paused']).toBe('true');
    expect(active.textContent).toBe(label);
    expect(active.children[0].textContent).toBe(label);
    expect(active.children[1].attrs['aria-hidden']).toBe('true');
    expect(active.children[1].textContent).toBe('');
    expect(active.children[1].children[0].attrs['data-text']).toBe(label);
    expect(all(active).some(node => ['img', 'script'].includes(node.tag))).toBe(false);
    expect(active.attrs.role).toBeUndefined();
    expect(active.attrs['aria-busy']).toBeUndefined();
    expect((statusText('Completed') as Element).attrs['data-active']).toBe('false');
  });

  test('shares visibility observation and stops observing settled activity without changing its text', () => {
    const saved = { IntersectionObserver: globalThis.IntersectionObserver, MutationObserver: globalThis.MutationObserver, queueMicrotask: globalThis.queueMicrotask };
    const active = statusText('File activity', { active: true }) as Element;
    const listeners = new Map<string, Function>(), queued: Function[] = [];
    const observed = new Set<Element>();
    let intersection: Function, mutation: Function, observedOptions: any, disconnected = false, mutationDisconnected = false;
    const doc = { hidden: false, addEventListener: (event: string, callback: Function) => listeners.set(event, callback), removeEventListener: (event: string) => listeners.delete(event) };
    const root = { querySelectorAll: (selector: string) => { expect(selector).toContain('.ds-status-text[data-active="true"]'); return active.attrs['data-active'] === 'true' ? [active] : []; } };
    try {
      Object.assign(globalThis, {
        document: doc,
        queueMicrotask: (callback: Function) => queued.push(callback),
        IntersectionObserver: class { constructor(callback: Function) { intersection = callback; } observe(target: Element) { observed.add(target); } unobserve(target: Element) { observed.delete(target); } disconnect() { disconnected = true; observed.clear(); } },
        MutationObserver: class { constructor(callback: Function) { mutation = callback; } observe(_root: any, options: any) { observedOptions = options; } disconnect() { mutationDisconnected = true; } },
      });
      const dispose = observeLoadingMotion(root as any);
      expect(observed.has(active)).toBe(true);
      expect(active.attrs['data-motion-paused']).toBe('true');
      expect(observedOptions.attributeFilter).toContain('data-active');
      intersection!([{ target: active, isIntersecting: true }]);
      expect(active.attrs['data-motion-paused']).toBe('false');
      doc.hidden = true; listeners.get('visibilitychange')!();
      expect(active.attrs['data-motion-paused']).toBe('true');
      doc.hidden = false; listeners.get('visibilitychange')!();
      expect(active.attrs['data-motion-paused']).toBe('false');
      intersection!([{ target: active, isIntersecting: false }]);
      expect(active.attrs['data-motion-paused']).toBe('true');
      active.setAttribute('data-active', 'false'); mutation!(); queued.shift()!();
      expect(observed.has(active)).toBe(false);
      expect(active.attrs['data-motion-paused']).toBeUndefined();
      expect(active.textContent).toBe('File activity');
      active.setAttribute('data-active', 'true'); mutation!(); queued.shift()!();
      expect(observed.has(active)).toBe(true);
      dispose();
      expect(disconnected).toBe(true); expect(mutationDisconnected).toBe(true);
      expect(listeners.has('visibilitychange')).toBe(false);
      expect(active.attrs['data-motion-paused']).toBeUndefined();
    } finally { Object.assign(globalThis, saved); }
  });

  test('no visibility observer leaves fresh text static', () => {
    const saved = globalThis.IntersectionObserver;
    try {
      Object.assign(globalThis, { IntersectionObserver: undefined });
      const active = statusText('File activity', { active: true }) as Element;
      expect(typeof observeLoadingMotion({ querySelectorAll: () => [active] } as any)).toBe('function');
      expect(active.attrs['data-motion-paused']).toBe('true');
    } finally { Object.assign(globalThis, { IntersectionObserver: saved }); }
  });
});

describe('flex counters', () => {
  test('formats exact and compact counts without inventing values', async () => {
    const { formatCount } = await import('./design-system.js');
    expect(formatCount(1284113)).toBe('1,284,113');
    expect(formatCount(9876, 'compact')).toBe('9,876');
    expect(formatCount(12_345, 'compact')).toBe('12.3K');
    expect(formatCount(340_000, 'compact')).toBe('340K');
    expect(formatCount(1_842_000_000, 'compact')).toBe('1.84B');
    expect(formatCount(1_200_000, 'compact')).toBe('1.2M');
    for (const value of [-5, Number.NaN, 'x', undefined, null]) expect(formatCount(value as any, 'compact')).toBe('0');
  });

  const frames: Function[] = [];
  const realGlobals = { requestAnimationFrame: (globalThis as any).requestAnimationFrame, cancelAnimationFrame: (globalThis as any).cancelAnimationFrame, matchMedia: (globalThis as any).matchMedia };
  const useMotion = (reduced: boolean) => Object.assign(globalThis, {
    requestAnimationFrame: (callback: Function) => frames.push(callback), cancelAnimationFrame: () => {},
    matchMedia: (query: string) => ({ matches: reduced && query.includes('reduce') }),
  });
  afterEach(() => { frames.length = 0; Object.assign(globalThis, realGlobals); });

  test('eases from the previous real value to the next and lands exactly on it', async () => {
    const { counterTo } = await import('./design-system.js');
    useMotion(false);
    const value = new Element('strong');
    counterTo(value as any, 1000);
    expect(value.textContent).toBe('1,000'); expect(frames).toHaveLength(0);
    counterTo(value as any, 2000, { duration: 100 });
    expect(value.attrs['data-counting']).toBe('true'); expect(value.attrs.title).toBe('2,000');
    const seen: number[] = [];
    const start = performance.now();
    for (const at of [start + 25, start + 50, start + 75, start + 200]) { const next = frames.shift()!; next(at); seen.push(Number(value.textContent.replace(/,/g, ''))); }
    expect(seen.every(number => number >= 1000 && number <= 2000)).toBe(true);
    expect(seen.at(-1)).toBe(2000); expect(value.attrs['data-counting']).toBeUndefined(); expect(frames).toHaveLength(0);
  });

  test('jumps straight to the new value under reduced motion', async () => {
    const { counterTo } = await import('./design-system.js');
    useMotion(true);
    const value = new Element('strong');
    counterTo(value as any, 10); counterTo(value as any, 99_000, { format: 'compact' });
    expect(frames).toHaveLength(0); expect(value.textContent).toBe('99K'); expect(value.attrs.title).toBe('99,000');
  });
});

describe('conflictChoiceCard and policyTogglePreview', () => {
  test('renders MV-Register conflict branches cleanly and wires selection callback', async () => {
    const { conflictChoiceCard } = await import('./design-system.js');
    const chosen: string[] = [];
    const card = conflictChoiceCard({
      field: 'facets.architecture',
      branches: [
        { actor: 'claude', value: 'Use Postgres ledger', updated_at_ms: Date.parse('2026-12-10T10:00:00Z') },
        { actor: 'codex', value: 'Use SQLite edge cache', updated_at_ms: Date.parse('2026-12-10T10:01:00Z') },
      ],
      onResolve: branch => chosen.push(branch.actor),
    }) as Element;
    expect(hasClass(card, 'ds-conflict-card')).toBe(true);
    expect(card.textContent).toContain('Facet · architecture');
    expect(card.textContent).toContain('2 versions');
    const buttons = all(card).filter(n => n.tag === 'button');
    expect(buttons).toHaveLength(2);
    buttons[1].dispatch('click');
    expect(chosen).toEqual(['codex']);
  });

  test('renders 1:1 NL policy toggles and deterministic back-translation', async () => {
    const { policyTogglePreview } = await import('./design-system.js');
    let confirmed = false;
    let changedTo: any = null;
    const panel = policyTogglePreview({
      toggles: { effect: 'deny', subjects: ['provider:openai'], spheres: ['personal'], read: true, write: false, topicPatterns: [], excludeTerms: [] },
      backTranslation: 'Block provider:openai from reading personal memories.',
      onChange: next => { changedTo = next; },
      onConfirm: () => { confirmed = true; },
    }) as Element;
    expect(hasClass(panel, 'ds-policy-preview')).toBe(true);
    expect(panel.textContent).toContain('Block provider:openai from reading personal memories.');
    expect(panel.textContent).toContain('Applies to (comma-separated)');
    expect(panel.textContent).toContain('Topics & keywords (optional)');
    expect(panel.textContent).toContain('Exceptions — skip rule when present (optional)');
    const allowBtn = all(panel).find(n => n.tag === 'button' && n.textContent === 'Allow');
    allowBtn?.dispatch('click');
    expect(changedTo?.effect).toBe('allow');
    const confirmBtn = all(panel).find(n => n.tag === 'button' && n.textContent === 'Confirm & enable policy');
    confirmBtn?.dispatch('click');
    expect(confirmed).toBe(true);
  });
});

describe('liveSignal', () => {
  test('renders three decorative equalizer bars alongside readable label text', async () => {
    const { liveSignal } = await import('./design-system.js');
    const active = liveSignal('Live', { active: true, compact: true, title: 'Active agent session' }) as Element;
    expect(hasClass(active, 'ds-live-tag')).toBe(true);
    expect(hasClass(active, 'ds-live-signal')).toBe(true);
    expect(hasClass(active, 'ds-live-signal--compact')).toBe(true);
    expect(active.attrs['data-active']).toBe('true');
    expect(active.attrs.title).toBe('Active agent session');
    const bars = active.children[0];
    expect(hasClass(bars, 'ds-live-bars')).toBe(true);
    expect(bars.attrs['aria-hidden']).toBe('true');
    expect(bars.children).toHaveLength(3);
    expect(bars.children.every(bar => hasClass(bar, 'ds-live-bar'))).toBe(true);
    expect(active.textContent).toBe('Live');

    const quiet = liveSignal('Quiet', { active: false }) as Element;
    expect(quiet.attrs['data-active']).toBe('false');
    expect(hasClass(quiet, 'ds-live-signal--compact')).toBe(false);
    expect(quiet.textContent).toBe('Quiet');
  });

  test('themeToggle flips dark/light state, aria-pressed, and icon glyph', () => {
    const doc = globalThis.document as unknown as { documentElement: { dataset: Record<string, string> } };
    doc.documentElement.dataset.theme = 'dark';
    const toggle = themeToggle({ label: 'Theme' }) as unknown as Element;
    const icon = toggle.children[0];
    expect(toggle.dataset.themeState).toBe('dark');
    expect(toggle.attrs['aria-pressed']).toBe('false');
    expect(toggle.attrs['aria-label']).toBe('Switch to light mode');
    expect(icon.attrs['data-icon']).toBe('sun');

    toggle.dispatch('click');
    expect(doc.documentElement.dataset.theme).toBe('light');
    expect(toggle.dataset.themeState).toBe('light');
    expect(toggle.attrs['aria-pressed']).toBe('true');
    expect(toggle.attrs['aria-label']).toBe('Switch to dark mode');
    expect(icon.attrs['data-icon']).toBe('moon');
    expect(toggle.children[1].textContent).toBe('Dark mode');

    toggle.dispatch('click');
    expect(doc.documentElement.dataset.theme).toBe('dark');
    expect(icon.attrs['data-icon']).toBe('sun');
  });
});

describe('Beautiful UI atoms and primitives (repurposed for Edith)', () => {
  const prevDoc = globalThis.document;
  beforeEach(() => {
    class RichElement extends Element {
      prepend(...items: Element[]) { this.children.unshift(...items); }
      replaceChildren(...items: Element[]) { this.children = items.filter(Boolean); this.text = ''; }
      remove() {}
      focus() {}
      contains() { return false; }
      closest() { return null; }
      getBoundingClientRect() { return { top: 0, left: 0, width: 100, height: 32, bottom: 32, right: 100 }; }
    }
    Object.assign(globalThis, {
      document: {
        documentElement: { dataset: {} },
        createElement: (tag: string) => new RichElement(tag),
        createElementNS: (_: string, tag: string) => new RichElement(tag),
        createTextNode: (text: string) => { const n = new RichElement('#text'); n.text = text; return n; },
        body: new RichElement('body'),
      },
    });
  });
  afterEach(() => Object.assign(globalThis, { document: prevDoc }));

  test('renders all 12 atoms with safe attributes and zero inline HTML style strings', async () => {
    const ds = await import('./design-system.js');
    const nodes = [
      ds.uiButton({ label: 'Approve', variant: 'accent', size: 'sm', icon: 'check' }),
      ds.tokenChip('personal/*'),
      ds.monogram('Claude', { tone: 'accent' }),
      ds.entityChip({ label: 'Codex', subtitle: 'Warp' }),
      ds.progressRing({ value: 64, max: 100, center: '64', label: 'Quota' }),
      ds.segmentedControl({ items: ['All', 'Live', 'Idle'], value: 'Live' }),
      ds.shimmerText('Syncing memory…', { active: true }),
      ds.statusPill('Waiting', { tone: 'waiting', live: true }),
      ds.streamText({ text: 'Ready.', streaming: false }),
      ds.toggleSwitch({ checked: true, label: 'Auto-approve safe reads' }),
      ds.textRow({ label: 'Latency', value: '42 ms', mono: true }),
      ds.toolLogo('claude', { label: 'Claude Code' }),
      ds.valuePill('98%', { tone: 'success' }),
    ] as unknown as Element[];
    for (const node of nodes) {
      expect(node.attrs.class).toBeTruthy();
      expect(node.attrs.style).toBeUndefined();
    }
  });

  test('renders all 28 primitives with accessible semantics and Edith defaults', async () => {
    const ds = await import('./design-system.js');
    const nodes = [
      ds.glideMenu({ items: [{ key: 'a', label: 'Attention' }, { key: 'b', label: 'Remote' }], activeKey: 'a' }),
      ds.pixelLoader({ variant: 'orbit', label: 'Checking sessions…', elapsedMs: 3200 }),
      ds.thinkingTrace({ variant: 'coding', title: 'Ran 3 tools', steps: [{ primary: 'Edit', secondary: 'app.js', mono: true, add: 12, del: 4 }], expanded: true }),
      ds.streamingAnswer({ text: 'Done.', sources: ['memory/architecture'], followUps: ['Run tests'] }),
      ds.rollingDigits('12'),
      ds.approvalCard({ agentLabel: 'Claude Code', workspaceLabel: 'engram', questions: [{ q: 'Allow shell command?', type: 'radio', options: ['Allow once', 'Always allow', 'Deny'] }] }),
      ds.approvalLapsedCard({ state: 'expired', title: 'Timed out', agentLabel: 'Codex' }),
      ds.agentAskStack({ items: [{ agent: 'Claude', prompt: 'Should I merge?', evidence: 'CI green' }] }),
      ds.toolChipRun({ steps: [{ tool: 'read', target: 'web/app.js' }], diffs: [{ path: 'web/design-system.css', add: 10, del: 2 }] }),
      ds.taskRows({ rows: [{ title: 'Index repo', state: 'running', progress: 45 }] }),
      ds.taskPlanCard({ title: 'Release plan', steps: ['Run tests', 'Build bundle', 'Verify UI'] }),
      ds.chatPanel({ messages: [{ role: 'agent', text: 'Ready to steer.' }] }),
      ds.promptBar({ variant: 'rounded', targets: ['Claude Code', 'Codex'], commands: ['@memory', '/approve'] }),
      ds.recommendationCard({ title: 'Pause background sync', confidence: 0.9, entities: ['Codex'], metrics: ['23% left'], alternatives: ['Keep running'] }),
      ds.contextCards({ chunks: [{ source: 'work', title: 'API Contract', excerpt: 'Keep backward compatibility.' }] }),
      ds.diffTable({ columns: [{ key: 'k', label: 'Key' }, { key: 'v', label: 'Value' }], rows: [{ k: 'timeout', v: { old: '5s', new: '15s' } }] }),
      ds.recordsTable({ columns: [{ key: 'agent', label: 'Agent' }], rows: [{ agent: 'Claude Code' }] }),
      ds.filterTable({ statuses: ['running', 'done'], columns: [{ key: 'title', label: 'Task' }, { key: 'status', label: 'Status' }], rows: [{ title: 'Build', status: 'running' }, { title: 'Test', status: 'done' }] }),
      ds.sidebarNav({ groups: [{ title: 'Workspace', items: [{ key: 'inbox', label: 'Attention', icon: 'inbox' }] }], activeKey: 'inbox' }),
      ds.searchList({ items: [{ label: 'Remote Control', meta: '#remote' }] }),
      ds.workflowFlowchart({ nodes: [{ id: 't', kind: 'trigger', title: 'Write attempt' }, { id: 'a', kind: 'action', title: 'Require approval' }] }),
      ds.insightCards({ pages: [{ title: 'Sessions', series: [{ label: 'Active', values: [2, 5, 4, 8] }] }] }),
      ds.codeBlock({ filename: 'policy.json', code: '{"allow": true}', diffLines: [{ kind: 'add', text: '"allow": true' }] }),
      ds.fineTuneCard({ title: 'Autonomy', controls: [{ key: 'confirm', label: 'Require approval', type: 'switch', value: true }, { key: 'ttl', label: 'Timeout (s)', type: 'number', value: 60 }] }),
      ds.agentScreenCard({ title: 'Claude Code', subtitle: 'Warp', status: 'working', previewLines: ['$ bun test'] }),
      ds.agentMarbleAvatar('grokbot', { size: 32, state: 'working' }),
      ds.credentialSetupCard({ fields: [{ key: 'openai', label: 'OpenAI', prefix: 'sk-' }] }),
      ds.automationSentence({ tokens: [{ prefix: 'Block', kind: 'block', label: 'write', options: ['write', 'read'] }, { prefix: 'in', kind: 'scope', label: 'personal', options: ['personal', 'work'] }] }),
    ] as unknown as Element[];
    for (const node of nodes) {
      expect(node.attrs.class).toBeTruthy();
      expect(node.attrs.style).toBeUndefined();
    }
    const marble = ds.agentMarbleAvatar('grokbot') as unknown as Element;
    expect(marble.attrs.role).toBe('img');
    expect(all(marble).some(el => el.tag === 'svg')).toBe(true);
  });

  test('pixelLoader validates variants and sizes with closed data-phase attributes and zero inline styles', async () => {
    const ds = await import('./design-system.js');
    for (const variant of ['drive', 'dots', 'orbit', 'surfer']) {
      for (const size of ['sm', 'md', 'lg']) {
        const loader = ds.pixelLoader({ variant, size, label: 'Checking…' }) as unknown as Element;
        const grid = all(loader).find(el => hasClass(el, 'ds-pixel-grid'))!;
        expect(grid.attrs['data-variant']).toBe(variant);
        expect(loader.attrs['data-size']).toBe(size);
        expect(loader.attrs['data-motion-paused']).toBe('true');
        expect(loader.attrs.role).toBe('status');
        expect(loader.attrs['aria-busy']).toBe('true');
        const cells = all(loader).filter(el => hasClass(el, 'ds-pixel-cell'));
        expect(cells).toHaveLength(9);
        for (const cell of cells) {
          if (cell.attrs['data-off'] === 'true') expect(cell.attrs['data-phase']).toBeUndefined();
          else expect(cell.attrs['data-phase']).toMatch(/^[0-7]$/);
          expect(cell.attrs.style).toBeUndefined();
          expect(cell.style.animationDelay).toBeUndefined();
        }
      }
    }
    const fallback = ds.pixelLoader({ variant: 'bogus', size: 'huge' }) as unknown as Element;
    const fallbackGrid = all(fallback).find(el => hasClass(el, 'ds-pixel-grid'))!;
    expect(fallbackGrid.attrs['data-variant']).toBe('drive');
    expect(fallback.attrs['data-size']).toBe('md');
  });

  test('toggleSwitch renders native input.ds-switch with role=switch, change handling, disabled guard, and ariaLabel', async () => {
    const ds = await import('./design-system.js');
    const seen: boolean[] = [];
    const wrap = ds.toggleSwitch({ checked: false, ariaLabel: 'Auto-approve reads', onChange: val => seen.push(val) }) as unknown as Element;
    const input = all(wrap).find(el => el.tag === 'input')! as Element & { checked?: boolean };
    expect(input.attrs.type).toBe('checkbox');
    expect(input.attrs.class).toBe('ds-switch');
    expect(input.attrs.role).toBe('switch');
    expect(input.attrs['aria-label']).toBe('Auto-approve reads');
    input.checked = true;
    input.dispatch('change');
    expect(seen).toEqual([true]);

    const locked: boolean[] = [];
    const disabledWrap = ds.toggleSwitch({ checked: true, disabled: true, label: 'Locked', onChange: val => locked.push(val) }) as unknown as Element;
    const disabledInput = all(disabledWrap).find(el => el.tag === 'input')! as Element & { checked?: boolean; disabled?: boolean };
    expect(disabledInput.disabled).toBe(true);
    disabledInput.checked = false;
    disabledInput.dispatch('change');
    expect(locked).toEqual([]);
  });

  test('busyButtonContent preserves ds-spinner and toggles idle/busy labels without shift', async () => {
    const ds = await import('./design-system.js');
    const idle = ds.busyButtonContent({ idleLabel: 'Save', busyLabel: 'Saving…', busy: false }) as unknown as Element;
    const idleLabels = all(idle).find(el => hasClass(el, 'ds-button-label-slot'))!;
    expect(idleLabels.attrs['data-idle-label']).toBe('Save');
    expect(idleLabels.attrs['data-busy-label']).toBe('Saving…');
    expect(all(idle).some(el => hasClass(el, 'ds-spinner'))).toBe(false);
    const active = ds.busyButtonContent({ idleLabel: 'Save', busyLabel: 'Saving…', busy: true }) as unknown as Element;
    expect(all(active).some(el => hasClass(el, 'ds-spinner'))).toBe(true);
    expect(active.textContent).toContain('Saving…');
  });

  test('observeLoadingMotion tracks pixelLoader and skeleton-row elements and pauses offscreen', async () => {
    const ds = await import('./design-system.js');
    const saved = { IntersectionObserver: globalThis.IntersectionObserver, MutationObserver: globalThis.MutationObserver };
    const loader = ds.pixelLoader({ variant: 'dots', label: 'Loading…' }) as unknown as Element;
    const skeleton = new Element('div');
    skeleton.setAttribute('class', 'ds-skeleton-row');
    const observed = new Set<Element>();
    let intersection: Function;
    const doc = { hidden: false, addEventListener: () => {}, removeEventListener: () => {} };
    const root = { querySelectorAll: (selector: string) => {
      expect(selector).toContain('.ds-pixel-loader');
      expect(selector).toContain('.ds-skeleton-row');
      return [loader, skeleton];
    } };
    try {
      Object.assign(globalThis, {
        document: doc,
        IntersectionObserver: class { constructor(cb: Function) { intersection = cb; } observe(t: Element) { observed.add(t); } unobserve(t: Element) { observed.delete(t); } disconnect() { observed.clear(); } },
        MutationObserver: class { observe() {} disconnect() {} },
      });
      const dispose = observeLoadingMotion(root as any);
      expect(observed.has(loader)).toBe(true);
      expect(observed.has(skeleton)).toBe(true);
      expect(loader.attrs['data-motion-paused']).toBe('true');
      intersection!([{ target: loader, isIntersecting: true }, { target: skeleton, isIntersecting: true }]);
      expect(loader.attrs['data-motion-paused']).toBe('false');
      expect(skeleton.attrs['data-motion-paused']).toBe('false');
      intersection!([{ target: loader, isIntersecting: false }]);
      expect(loader.attrs['data-motion-paused']).toBe('true');
      dispose();
      expect(loader.attrs['data-motion-paused']).toBeUndefined();
      expect(skeleton.attrs['data-motion-paused']).toBeUndefined();
    } finally { Object.assign(globalThis, saved); }
  });
});

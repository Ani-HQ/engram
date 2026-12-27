import { describe, expect, test } from 'bun:test';

class MockTextNode {
  constructor(public data: string) {}
  get textContent() { return this.data; }
}

class MockElement {
  tag: string;
  attrs: Record<string, string> = {};
  children: (MockElement | MockTextNode)[] = [];
  listeners: Record<string, Function[]> = {};
  private _text = '';

  constructor(tag: string) {
    this.tag = tag.toLowerCase();
  }
  setAttribute(name: string, val: string) {
    this.attrs[name] = String(val);
  }
  getAttribute(name: string) {
    return Object.hasOwn(this.attrs, name) ? this.attrs[name] : null;
  }
  removeAttribute(name: string) {
    delete this.attrs[name];
  }
  append(...items: any[]) {
    for (const item of items) {
      if (item == null || item === false) continue;
      if (typeof item === 'string' || typeof item === 'number') {
        this.children.push(new MockTextNode(String(item)));
      } else {
        this.children.push(item);
      }
    }
  }
  addEventListener(type: string, fn: Function) {
    (this.listeners[type] ||= []).push(fn);
  }
  set textContent(val: string) {
    this._text = String(val ?? '');
    this.children = [];
  }
  get textContent(): string {
    if (this.children.length === 0) return this._text;
    return this.children.map(c => c.textContent).join('');
  }
  allElements(): MockElement[] {
    const out: MockElement[] = [this];
    for (const child of this.children) {
      if (child instanceof MockElement) out.push(...child.allElements());
    }
    return out;
  }
}

(globalThis as any).document = {
  createElement: (tag: string) => new MockElement(tag),
  createElementNS: (_ns: string, tag: string) => new MockElement(tag),
  createTextNode: (data: string) => new MockTextNode(String(data)),
};

const { parseRichBlocks, renderRichText, renderSurfaceMarkdown } = await import('../web/design-system.js');

function findByTag(root: MockElement, tag: string) {
  return root.allElements().filter(el => el.tag === tag.toLowerCase());
}

function findByClass(root: MockElement, cls: string) {
  return root.allElements().filter(el => (el.getAttribute('class') || '').split(/\s+/).includes(cls));
}

describe('parseRichBlocks & renderRichText', () => {
  test('parses every major block permutation', () => {
    const sample = [
      '# Title',
      '## Subtitle',
      'Paragraph with **bold**, *emph*, ~~old~~, `cd10ab0`, `web/design-system.js:12`, and [docs](https://engram.ani.computer).',
      '- Parent',
      '  - Child',
      '1. First',
      '2. Second',
      '- [x] Done task',
      '- [ ] Open task',
      '- **Tests:** passed locally',
      '- **Cloud Run:** pending auth',
      '```ts',
      'export const ok = true;',
      '```',
      '```diff',
      'diff --git a/a.ts b/a.ts',
      '@@ -1 +1 @@',
      '-old',
      '+new',
      '```',
      '| Surface | State | Count |',
      '| --- | :---: | ---: |',
      '| Web | Passed | 45 |',
      '> Quoted text',
      '> [!WARNING] Watch out',
      '---',
    ].join('\n');

    const blocks = parseRichBlocks(sample);
    const types = blocks.map((b: any) => b.type);
    expect(types).toEqual([
      'heading',
      'heading',
      'paragraph',
      'list',
      'orderedList',
      'checklist',
      'kv',
      'code',
      'diff',
      'table',
      'quote',
      'callout',
      'hr',
    ]);

    const kv = blocks.find((b: any) => b.type === 'kv') as any;
    expect(kv.rows).toHaveLength(2);
    expect(kv.rows[0].tone).toBe('success');
    expect(kv.rows[1].tone).toBe('warning');

    const table = blocks.find((b: any) => b.type === 'table') as any;
    expect(table.alignments).toEqual(['left', 'center', 'right']);
    expect(table.rows[0]).toEqual(['Web', 'Passed', '45']);

    const callout = blocks.find((b: any) => b.type === 'callout') as any;
    expect(callout.kind).toBe('WARNING');
    expect(callout.text).toBe('Watch out');
  });

  test('renders safe DOM with zero inline styles, zero script/img HTML parsing, and no italics', () => {
    const md = [
      '### Status',
      '<script>alert(1)</script> <img src=x onerror=alert(2)>',
      'Unsafe [click](javascript:alert(3)) and [safe](https://example.com).',
      'Bare https://typesafe.ai/docs link.',
      'Code `cd10ab0` and `src/app.ts` and *non-italic emphasis*.',
    ].join('\n');

    const el = renderRichText(md, {
      presentation: {
        source: 'jev',
        layout: 'status_report',
        label: 'Status report',
        tone: 'success',
        needsUserAction: true,
      },
    }) as MockElement;

    expect(findByTag(el, 'script')).toHaveLength(0);
    expect(findByTag(el, 'img')).toHaveLength(0);
    expect(findByTag(el, 'em')).toHaveLength(0);
    expect(findByTag(el, 'i')).toHaveLength(0);
    expect(el.allElements().filter(e => e.getAttribute('style') !== null)).toHaveLength(0);

    const barText = findByClass(el, 'ds-rich-presentation-bar')[0]?.textContent || '';
    expect(barText).toContain('Status report');
    expect(barText).toContain('Needs action');
    expect(barText).toContain('Structured with jev');

    const links = findByTag(el, 'a');
    expect(links.map(a => a.getAttribute('href'))).toEqual([
      'https://example.com',
      'https://typesafe.ai/docs',
    ]);
    for (const a of links) {
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
    }

    const codeChips = findByClass(el, 'ds-rich-code-inline');
    expect(codeChips.find(c => c.getAttribute('data-kind') === 'sha')?.textContent).toBe('cd10ab0');
    expect(codeChips.find(c => c.getAttribute('data-kind') === 'path')?.textContent).toBe('src/app.ts');
    expect(findByClass(el, 'ds-rich-emph')[0]?.textContent).toBe('non-italic emphasis');
    expect(el.textContent).toContain('<script>alert(1)</script>');
    expect(el.textContent).toContain('click');
  });

  test('renderSurfaceMarkdown preserves .ds-surface-markdown class and delegates cleanly', () => {
    const el = renderSurfaceMarkdown('### Check\n- **Build:** passed\n- **Deploy:** pending') as MockElement;
    expect(el.getAttribute('class')).toContain('ds-surface-markdown');
    expect(el.getAttribute('class')).toContain('ds-rich');
    expect(findByClass(el, 'ds-rich-kv')).toHaveLength(1);
  });

  test('handles unclosed code fences safely', () => {
    const blocks = parseRichBlocks('```bash\necho hi');
    expect(blocks).toEqual([{ type: 'code', language: 'bash', code: 'echo hi' }]);
  });
});

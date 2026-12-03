// @vitest-environment happy-dom
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createReviewEditor, type MermaidRenderer, type ReviewEditor } from './editor';

const stub: MermaidRenderer = { render: async () => 'error' };
const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

async function open(markdown: string, o: { mermaid?: MermaidRenderer; links?: { owner: string; repo: string; headOid: string; path: string } } = {}) {
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { markdown, theme: 'light', mermaid: o.mermaid ?? stub, links: o.links });
  opened.push(ed);
  return { el, ed };
}
const SPEC = ['---', 'title: t', '---', '', '# Heading', '', '| a | b |', '| - | - |', '| 1 | 2 |', '', '> [!NOTE]', '> careful', '', '```js', 'const x = 1;', '```', '', '<div onclick="alert(1)" class="x">raw <b>html</b></div>', '', '$$', 'x^2', '$$', '', 'text', ''].join('\n');

describe('createReviewEditor', () => {
  test('renders headings, tables, alert callout, chips and highlighted code; nothing editable, nothing scripted', async () => {
    const { el, ed } = await open(SPEC);
    expect(el.querySelector('h1')?.textContent).toBe('Heading');
    expect(el.querySelector('table th')?.textContent).toBe('a');
    expect(el.querySelector('[data-node="alert"][data-kind="note"]')?.textContent).toContain('careful');
    expect(el.querySelector('[data-node="front_matter"]')?.textContent).toContain('title: t');
    expect(el.querySelector('[data-node="html_block"] [data-role="html-preview"] b')?.textContent).toBe('html');
    expect(el.querySelector('[data-node="math_block"]')?.textContent).toContain('x^2');
    expect(el.querySelector('pre code .hljs-keyword')?.textContent).toBe('const');
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('[onclick],[onerror],[onload]')).toBeNull();
    expect(el.querySelector('[data-role="html-preview"] [class],[data-role="html-preview"] [style]')).toBeNull();
    expect(ed.view.editable).toBe(false);
    expect((el.querySelector('.ProseMirror') as HTMLElement).getAttribute('contenteditable')).toBe('false');
  });

  test('exposes the document, a source map and decoration/destroy hooks', async () => {
    const { ed } = await open('# a\n\ntext\n');
    expect(ed.doc.childCount).toBe(2);
    expect(ed.sourceMap.blocks.length).toBe(2);
    expect(typeof ed.setDecorations).toBe('function');
    expect(ed.view.state.doc).toBe(ed.doc);
  });

  test('a document that is a lone BOM-prefixed file parses from the text without the mark', async () => {
    const { ed } = await open('﻿# a\n');
    expect(ed.sourceMap.info.bom).toBe(true);
    expect(ed.doc.firstChild?.type.name).toBe('heading');
  });

  test('links: external links get target and rel; relative links open GitHub at the head commit; hostile ones are plain text', async () => {
    const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
    const { el } = await open('[ext](https://example.com/a) [rel](../x.md#h) [frag](#heading) [bad](javascript:alert(1)) <javascript:alert(2)>\n', { links });
    const a = Array.from(el.querySelectorAll('a'));
    expect(a.map((x) => x.textContent)).toEqual(['ext', 'rel', 'frag']);
    expect(a[0]!.getAttribute('href')).toBe('https://example.com/a');
    expect(a[0]!.getAttribute('target')).toBe('_blank');
    expect(a[0]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a[1]!.getAttribute('href')).toBe(`https://github.com/acme/docs/blob/${'b'.repeat(40)}/x.md#h`);
    expect(a[1]!.getAttribute('target')).toBe('_blank');
    expect(a[1]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    // Review Minor 2 / R97: a fragment link has no href at all, so middle-click, Ctrl-click and "copy link" have nothing to open.
    expect(a[2]!.hasAttribute('href')).toBe(false);
    expect(a[2]!.getAttribute('data-fragment')).toBe('heading');
    expect(a[2]!.getAttribute('role')).toBe('link');
    expect(a[2]!.getAttribute('tabindex')).toBe('0');
    expect(a[2]!.hasAttribute('target')).toBe(false);
  });

  test('a route-shaped fragment link [x](#/other/repo/pull/9) carries no address anywhere in the page', async () => {
    const { el } = await open('[x](#/other/repo/pull/9)\n');
    const a = el.querySelector('[data-fragment]')!;
    expect(a.textContent).toBe('x');
    expect(a.hasAttribute('href')).toBe(false);
    expect(el.querySelector('[href*="#/"]')).toBeNull();
    const before = location.href;
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(location.href).toBe(before);
  });

  test('a fragment link scrolls on Enter and on Space too', async () => {
    const { el } = await open('[go](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('[data-fragment]') as HTMLElement;
    for (const key of ['Enter', ' ']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      a.dispatchEvent(ev);
      expect(ev.defaultPrevented, key).toBe(true);
    }
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  test('raw HTML previews: relative links go to GitHub at the head commit; route-shaped ones are dropped', async () => {
    const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
    const { el } = await open('<div><a href="other.md">o</a> <a href="/#/attacker/repo/pull/1?file=x.md">r</a></div>\n', { links });
    const a = Array.from(el.querySelectorAll('[data-role="html-preview"] a'));
    expect(a.map((x) => x.getAttribute('href'))).toEqual([`https://github.com/acme/docs/blob/${'b'.repeat(40)}/docs/other.md`, null]);
  });

  test('raw HTML previews are pre-scanned: a tag with too many attributes, or a block that is too long, shows its source with a plain note', async () => {
    const many = '<div ' + Array.from({ length: 65 }, (_, i) => `a${i}`).join(' ') + '>hello</div>';
    const long = '<div>' + 'y'.repeat(20_000) + '</div>';
    const { el } = await open(`${many}

text

${long}

<p><b>fine</b></p>
`);
    const chips = Array.from(el.querySelectorAll('[data-node="html_block"]'));
    expect(chips).toHaveLength(3);
    for (const c of chips.slice(0, 2)) {
      expect(c.querySelector('[data-role="html-preview"]')).toBeNull();
      expect(c.textContent).toContain('Too complex to preview');
      expect(c.querySelector('pre code')?.textContent?.startsWith('<div')).toBe(true);
    }
    expect(chips[2]!.querySelector('[data-role="html-preview"] b')?.textContent).toBe('fine');
  });

  test('a document previews at most 200,000 characters of raw HTML; later blocks show their source', async () => {
    const block = '<p>' + 'x'.repeat(19_990) + '</p>';
    const { el } = await open(Array.from({ length: 11 }, () => block).join('\n\n') + '\n');
    const chips = Array.from(el.querySelectorAll('[data-node="html_block"]'));
    expect(chips).toHaveLength(11);
    expect(chips.filter((c) => c.querySelector('[data-role="html-preview"]')).length).toBe(10);
    expect(chips[10]!.textContent).toContain('Too complex to preview');
  });

  test('a fragment link scrolls to its heading instead of changing the address', async () => {
    const { el } = await open('[go](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('a') as HTMLElement;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(scroll).toHaveBeenCalledOnce();
  });

  test('images keep a validated address but load nothing yet', async () => {
    const { el } = await open('![alt text](img/a.png "t") ![bad](javascript:alert(1))\n');
    expect(el.querySelectorAll('img:not(.ProseMirror-separator)')).toHaveLength(0);
    const ph = el.querySelectorAll('[data-node="image"]');
    expect(ph).toHaveLength(1);
    expect(ph[0]!.getAttribute('data-src')).toBe('img/a.png');
    expect(ph[0]!.textContent).toContain('alt text');
    expect(el.textContent).toContain('bad');
  });

  test('inline raw HTML is shown as text', async () => {
    const { el } = await open('a <img src=x onerror=alert(1)> b\n');
    expect(el.querySelector('img:not(.ProseMirror-separator)')).toBeNull();
    expect(el.querySelector('p')?.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  describe('mermaid', () => {
    const src = ['```mermaid', 'graph TD', '  A --> B', '```', ''].join('\n');
    test('hands a host element, the source and the theme to the renderer', async () => {
      const render = vi.fn(async (host: HTMLElement, _source: string, _theme: 'light' | 'dark') => { host.setAttribute('data-drawn', '1'); return 'rendered' as const; });
      const { el } = await open(src, { mermaid: { render } });
      await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
      const [host, source, theme] = render.mock.calls[0]!;
      expect(source).toBe('graph TD\n  A --> B');
      expect(theme).toBe('light');
      expect(el.contains(host)).toBe(true);
      expect(el.querySelector('[data-node="mermaid"] [data-drawn]')).not.toBeNull();
      expect(el.querySelector('[data-role="mermaid-fallback"]')).toBeNull();
    });
    test.each([
      ['error', "couldn't be drawn"],
      ['over_limit', 'too many diagrams'],
      ['timeout', 'took too long'],
    ] as const)('%s shows the source as code with a plain note', async (result, note) => {
      const { el } = await open(src, { mermaid: { render: async () => result } });
      await vi.waitFor(() => expect(el.querySelector('[data-role="mermaid-fallback"]')).not.toBeNull());
      const fb = el.querySelector('[data-role="mermaid-fallback"]')!;
      expect(fb.querySelector('pre code')?.textContent).toBe('graph TD\n  A --> B');
      expect(fb.textContent).toContain(note);
    });
    test('a renderer that throws also falls back to the source', async () => {
      const { el } = await open(src, { mermaid: { render: async () => { throw new Error('boom'); } } });
      await vi.waitFor(() => expect(el.querySelector('[data-role="mermaid-fallback"]')).not.toBeNull());
    });
  });

  test('only the Task 15 decoration hook may restyle: setDecorations accepts a DecorationSet', async () => {
    const { ed } = await open('hello\n');
    const { Decoration, DecorationSet } = await import('@milkdown/kit/prose/view');
    ed.setDecorations(DecorationSet.create(ed.doc, [Decoration.inline(1, 3, { class: 'earmark' })]));
    await vi.waitFor(() => expect(ed.view.dom.querySelector('.earmark')?.textContent).toBe('he'));
    ed.setDecorations(DecorationSet.empty);
    await vi.waitFor(() => expect(ed.view.dom.querySelector('.earmark')).toBeNull());
  });
});

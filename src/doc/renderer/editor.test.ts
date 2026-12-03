// @vitest-environment happy-dom
import { NodeType } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { buildHighlightPlan, htmlClearance, parseChecked } from '../guard-work';
import type { GuardedText } from '../parse-guard';
import { createReviewEditor, type MermaidRenderer, type ReviewEditor } from './editor';
import { createDocParser } from './schema';

const stub: MermaidRenderer = { render: async () => 'error' };
const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

async function open(markdown: string, o: { mermaid?: MermaidRenderer; links?: { owner: string; repo: string; headOid: string; path: string }; html?: boolean[] | null } = {}) {
  const el = document.createElement('div');
  document.body.append(el);
  // What DocumentView does: the guard's text and the Worker's answers (built here in-process).
  const parsed = parseChecked(await createDocParser(), markdown);
  const highlight = parsed.ok ? buildHighlightPlan(parsed.doc) : null;
  const html = o.html !== undefined ? o.html : parsed.ok ? htmlClearance(parsed.doc) : null;
  const ed = await createReviewEditor(el, { markdown: markdown as GuardedText, theme: 'light', mermaid: o.mermaid ?? stub, links: o.links, highlight, html });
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

  test('R103: only blocks the Worker cleared are previewed; the others show their source with a plain note', async () => {
    const many = '<div ' + Array.from({ length: 65 }, (_, i) => `a${i}`).join(' ') + '>hello</div>';
    const deep = '<div>'.repeat(70) + 'deep';
    const { el } = await open(`${many}

text

${deep}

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

  test("R103: no answer from the Worker, or one that does not match the document's blocks, previews nothing", async () => {
    const md = '<p>a</p>\n\n<p>b</p>\n';
    for (const html of [null, [true], [true, true, true]]) {
      const { el } = await open(md, { html });
      expect(el.querySelectorAll('[data-role="html-preview"]'), JSON.stringify(html)).toHaveLength(0);
      expect(el.querySelectorAll('[data-role="html-too-complex"]')).toHaveLength(2);
    }
    const { el } = await open(md, { html: [false, true] });
    expect(Array.from(el.querySelectorAll('[data-node="html_block"]')).map((c) => !!c.querySelector('[data-role="html-preview"]'))).toEqual([false, true]);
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

// R95: the editor cannot be built from text that has not been through the parse guard.
describe('createReviewEditor takes guarded text only (R95)', () => {
  test('a plain string is a type error (checked by npm run typecheck)', () => {
    const neverCalled = () => {
      const el = document.createElement('div');
      // @ts-expect-error a plain string is not GuardedText: only guardParse can make one
      void createReviewEditor(el, { markdown: '# not guarded', theme: 'light', mermaid: stub });
      // @ts-expect-error nor is a string widened from GuardedText's base type
      void createReviewEditor(el, { markdown: String('# x'), theme: 'light', mermaid: stub, highlight: null });
    };
    expect(typeof neverCalled).toBe('function');
  });
});

// R96 / sweep S4, S13, S15: heading ids are computed once, linearly, GitHub-style, and never equal an app id.
describe('heading ids', () => {
  test('every heading gets user-content-<slug>; repeats get -1, -2; nothing comes from the text unprefixed', async () => {
    const { el } = await open('# process\n\n## config\n\n# /acme/docs/pull/1\n\n# Hello World!\n\n# Hello World!\n\n### Hello World!\n\n# files-title\n');
    const ids = Array.from(el.querySelectorAll('h1,h2,h3')).map((h) => h.id);
    expect(ids).toEqual(['user-content-process', 'user-content-config', 'user-content-acmedocspull1', 'user-content-hello-world', 'user-content-hello-world-1', 'user-content-hello-world-2', 'user-content-files-title']);
    expect(el.querySelector('#files-title, #process, #config')).toBeNull();
  });

  test('a fragment link scrolls to the heading with that slug, repeats included', async () => {
    const { el } = await open('[go](#hello-world-1)\n\n# Hello World!\n\n# Hello World!\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    (el.querySelector('[data-fragment]') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledOnce();
  });

  test("Milkdown's editing-only plugins are not in the read-only editor, and heading attrs stay untouched", async () => {
    const { ed } = await open('# a\n\n1. x\n2. y\n\n| a |\n| - |\n| b |\n');
    const keys = ed.view.state.plugins.map((p) => String((p as unknown as { key: string }).key));
    const editingOnly = /MILKDOWN_(HEADING_ID|KEEP_LIST_ORDER|KEEP_TABLE_ALIGN_PLUGIN|INLINE_NODES_CURSOR|HARDBREAK_MARKS|HARDBREAK_FILTER)|selectingCells|tableColumnResizing/;
    expect(keys.filter((k) => editingOnly.test(k))).toEqual([]);
    expect(ed.doc.child(0).attrs.id).toBe('a'); // R101: set while the document is built, not by Milkdown's plugin
  });
});

// R98: the page refuses to draw a document the parser would silently drop content from.
describe('dropped content (R98)', () => {
  test('an alert holding an HTML block is drawn with its text and a chip', async () => {
    const { el } = await open('> [!IMPORTANT]\n> Send the release key.\n>\n> <!-- x -->\n');
    const alert = el.querySelector('[data-node="alert"][data-kind="important"]')!;
    expect(alert.textContent).toContain('Send the release key.');
    expect(alert.querySelector('[data-node="html_block"]')).not.toBeNull();
  });

  test('if a node cannot be created while the page builds the document, createReviewEditor rejects', async () => {
    const real = NodeType.prototype.createAndFill;
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const el = document.createElement('div');
    document.body.append(el);
    const spy = vi.spyOn(NodeType.prototype, 'createAndFill').mockImplementation(function (this: NodeType, ...a: Parameters<NodeType['createAndFill']>) {
      return this.name === 'alert' ? null : real.apply(this, a);
    });
    try {
      await expect(createReviewEditor(el, { markdown: 'a\n\n> [!NOTE]\n> hidden\n' as GuardedText, theme: 'light', mermaid: stub, highlight: null })).rejects.toThrow(/could not be built/);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(el.childElementCount).toBe(0);
  });
});

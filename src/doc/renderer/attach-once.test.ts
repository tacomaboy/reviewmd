// @vitest-environment happy-dom
// R115: the editor is built off the document and attached exactly once, so the browser lays the document out once.
// R116: each distinct address is resolved once per document, and the page recomputes the drawn weight itself.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { MAX_NODE_MARKS } from '../guard-protocol';
import type { GuardedText } from '../parse-guard';
import { guarded } from '../test-support/inprocess-worker';
import { drawnWeight } from '../weights';
import { createReviewEditor, DocumentTooComplex, type MermaidRenderer, type ReviewEditor } from './editor';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); vi.restoreAllMocks(); });
const noDiagram: MermaidRenderer = { render: async () => 'error' };
const LINKS = { owner: 'acme', repo: 'docs', headOid: 'a'.repeat(40), path: 'docs/spec.md' };

async function build(md: string, o: { mermaid?: MermaidRenderer; change?: (g: GuardedText) => GuardedText } = {}) {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc: o.change ? o.change(g.doc) : g.doc, theme: 'light', mermaid: o.mermaid ?? noDiagram, links: LINKS });
  opened.push(ed);
  return { el, ed, g };
}

describe('R115: built off the document, attached once', () => {
  test('nothing is in the page while the editor is being built; afterwards the whole editor is, in one step', async () => {
    const g = await guarded('# Title\n\nSome text.\n\n```mermaid\ngraph TD\n```\n');
    const el = document.createElement('div');
    document.body.append(el);
    const seen: number[] = [];
    const watch = new MutationObserver((records) => { for (const r of records) seen.push(r.addedNodes.length); });
    watch.observe(el, { childList: true });
    let connectedWhenDrawn: boolean | null = null;
    const mermaid: MermaidRenderer = { render: async (host) => { connectedWhenDrawn = host.isConnected; return 'error'; } };
    const made = createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid });
    expect(el.childNodes).toHaveLength(0);
    const ed = await made;
    opened.push(ed);
    await new Promise((r) => setTimeout(r, 0));
    watch.disconnect();
    // one insertion of one node: the finished editor
    expect(seen).toEqual([1]);
    expect(el.children).toHaveLength(1);
    expect(el.firstElementChild!.className).toBe('milkdown');
    expect(el.querySelector('.milkdown > .ProseMirror')).toBe(ed.view.dom);
    expect(ed.view.dom.isConnected).toBe(true);
    expect(el.querySelector('h1')!.textContent).toBe('Title');
    // a diagram is handed to its renderer only once its host is in the page
    expect(connectedWhenDrawn).toBe(true);
  });

  test('after the attach: a fragment link still scrolls to its heading, the Mermaid fallback is drawn, and destroy empties the host', async () => {
    const scrolled: Element[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (this: HTMLElement) { scrolled.push(this); });
    const { el, ed } = await build('[go](#the-end)\n\n```mermaid\ngraph TD\n```\n\n## The end\n');
    await new Promise((r) => setTimeout(r, 0));
    expect(el.querySelector('[data-role="mermaid-fallback"] pre code')!.textContent).toBe('graph TD');
    (el.querySelector('[data-fragment="the-end"]') as HTMLElement).click();
    expect(scrolled).toEqual([el.querySelector('h2')]);
    ed.destroy();
    opened.length = 0;
    await new Promise((r) => setTimeout(r, 0));
    expect(el.querySelector('.ProseMirror')).toBeNull();
  });

  test('a refused document leaves the host empty', async () => {
    const g = await guarded('x\n');
    const el = document.createElement('div');
    document.body.append(el);
    const bad = { ...g.doc, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }] }] }] } } as GuardedText;
    await expect(createReviewEditor(el, { doc: bad, theme: 'light', mermaid: noDiagram })).rejects.toBeDefined();
    expect(el.childNodes).toHaveLength(0);
  });
});

describe('R116: link resolution is linear in the distinct addresses', () => {
  test('one long relative path used 2,000 times is decoded once, and every use gets the same address', async () => {
    const path = '/' + 'a/'.repeat(1000) + 'z.md';
    const decode = vi.spyOn(globalThis, 'decodeURIComponent');
    const { el } = await build(`[r]: ${path}\n\n` + '[r] '.repeat(2000) + '\n');
    const hrefs = new Set(Array.from(el.querySelectorAll('a'), (a) => a.getAttribute('href')));
    expect(el.querySelectorAll('a')).toHaveLength(2000);
    expect(hrefs.size).toBe(1);
    expect([...hrefs][0]).toBe(`https://github.com/acme/docs/blob/${'a'.repeat(40)}/${'a/'.repeat(1000)}z.md`);
    expect(decode.mock.calls.filter(([s]) => s.length > 1000).length).toBeLessThanOrEqual(2);
  });

  test('different addresses still resolve to different places, refused ones stay inert, fragments stay fragments', async () => {
    const { el } = await build('[a](one.md) [b](two.md) [c](one.md) [d](#frag) [e](https://example.com/x)\n');
    const out = Array.from(el.querySelectorAll('a'), (a) => a.getAttribute('href') ?? `#${a.getAttribute('data-fragment')}`);
    const base = `https://github.com/acme/docs/blob/${'a'.repeat(40)}/docs/`;
    expect(out).toEqual([`${base}one.md`, `${base}two.md`, `${base}one.md`, '#frag', 'https://example.com/x']);
  });
});

describe('R116: the page recomputes the drawn weight on the document it materialized', () => {
  test('the Worker\'s document weight is carried by the guard and equals the page\'s own count', async () => {
    const { ed, g } = await build('# a\n\n- b\n- c\n\n| x |\n| - |\n| y |\n');
    expect(g.doc.drawn).toBe(drawnWeight(ed.doc).weight);
  });

  test('a document whose weight is not what the Worker said is refused as too complex, and nothing is drawn', async () => {
    const g = await guarded('# a\n\nb\n');
    const el = document.createElement('div');
    document.body.append(el);
    const lied = { ...g.doc, drawn: g.doc.drawn - 1 } as GuardedText;
    await expect(createReviewEditor(el, { doc: lied, theme: 'light', mermaid: noDiagram })).rejects.toBeInstanceOf(DocumentTooComplex);
    expect(el.childNodes).toHaveLength(0);
  });

  test('a document heavier than the budget is refused even when the Worker claims a small weight', async () => {
    const g = await guarded('x\n');
    const el = document.createElement('div');
    document.body.append(el);
    const chip = { type: 'html_block', attrs: { source: '<br>', value: '<br>' } };
    const heavy = { ...g.doc, drawn: 1, doc: { type: 'doc', content: Array.from({ length: 6000 }, () => chip) } } as GuardedText;
    await expect(createReviewEditor(el, { doc: heavy, theme: 'light', mermaid: noDiagram })).rejects.toBeInstanceOf(DocumentTooComplex);
    expect(el.childNodes).toHaveLength(0);
  });

  test('the cap on marks per node is the number of mark types the schema has', async () => {
    const { ed } = await build('x\n');
    expect(Object.keys(ed.view.state.schema.marks)).toHaveLength(MAX_NODE_MARKS);
  });
});

// @vitest-environment jsdom
// R110: the page's 300 ms preview budget covers sanitize, copy and append together, and nothing a preview does throws
// into the node view: a block DOMPurify cannot give a fragment for shows its source with "Too complex to preview".
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { guarded } from '../../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from '../editor';
import { createDocParser } from '../schema';
import { htmlBlockView } from './html-block';

type View = { dom: HTMLElement };
const draw = (view: ReturnType<typeof htmlBlockView>, node: PmNode) => (view as unknown as (n: PmNode) => View)(node).dom;
const previewed = (dom: HTMLElement) => dom.querySelector('[data-role="html-preview"]') !== null;
const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); vi.restoreAllMocks(); });

describe('R110: the preview budget and null results', () => {
  test('copying and appending a preview count against the 300 ms budget, not only sanitizing', async () => {
    const doc = (await createDocParser())('<p>a</p>\n\n<p>b</p>\n');
    let t = 0;
    const append = Element.prototype.append;
    // sanitizing costs nothing on this clock; putting the preview in its box costs 400 ms
    vi.spyOn(Element.prototype, 'append').mockImplementation(function (this: Element, ...nodes: Array<Node | string>) {
      if (this.getAttribute('data-role') === 'html-preview') t += 400;
      return append.apply(this, nodes);
    });
    const view = htmlBlockView(undefined, () => true, () => t);
    expect([0, 1].map((i) => previewed(draw(view, doc.child(i))))).toEqual([true, false]);
  });

  test('a <frameset> block, cleared by the Worker, shows its source; the rest of the document is drawn', async () => {
    const g = await guarded('# Frames\n\nSome text GitHub shows.\n\n<frameset cols="50%,50%"><frame src="a.html"><frame src="b.html"></frameset>\n\nMore text after.\n');
    expect(g.doc.html).toEqual([true]);
    const el = document.createElement('div');
    document.body.append(el);
    const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: { render: async () => 'error' } });
    opened.push(ed);
    const chip = el.querySelector('[data-node="html_block"]')!;
    expect(chip.querySelector('[data-role="html-preview"]')).toBeNull();
    expect(chip.textContent).toContain('Too complex to preview');
    expect(chip.querySelector('details summary')!.textContent).toBe('Show the HTML'); // R118: the source is behind the closed disclosure
    expect(el.textContent).toContain('More text after.');
  });

  test('a preview that throws anywhere shows its source instead of failing the document', async () => {
    const doc = (await createDocParser())('<p>a</p>\n');
    const view = htmlBlockView(undefined, () => true, () => { throw new Error('clock broke'); });
    const dom = draw(view, doc.child(0));
    expect(previewed(dom)).toBe(false);
    expect(dom.textContent).toContain('Too complex to preview');
  });
});

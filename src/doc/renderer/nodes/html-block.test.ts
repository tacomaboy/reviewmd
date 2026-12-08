// @vitest-environment happy-dom
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { describe, expect, test } from 'vitest';
import { createDocParser } from '../schema';
import { htmlBlockView } from './html-block';

type View = { dom: HTMLElement };
const draw = (view: ReturnType<typeof htmlBlockView>, node: PmNode) => (view as unknown as (n: PmNode) => View)(node).dom;
const previewed = (dom: HTMLElement) => dom.querySelector('[data-role="html-preview"]') !== null;

// R103: the page previews only what the Worker cleared, and stops once 300 ms of sanitizing has been spent on the document.
describe('htmlBlockView', () => {
  test('a block the Worker did not clear is never sanitized: a plain note, and its source behind the closed disclosure (R118)', async () => {
    const doc = (await createDocParser())('<p>a</p>\n');
    let calls = 0;
    const dom = draw(htmlBlockView(undefined, () => false, () => { calls++; return 0; }), doc.child(0));
    expect(previewed(dom)).toBe(false);
    expect(dom.querySelector('[data-role="html-too-complex"]')?.textContent).toContain('Too complex to preview');
    expect(dom.querySelector('pre')).toBeNull();
    expect(dom.querySelector('details summary')?.textContent).toBe('Show the HTML');
    expect(calls).toBe(0);
  });

  test('previews stop once the document has spent 300 ms in the sanitizer; a block drawn again keeps its answer', async () => {
    const doc = (await createDocParser())('<p>a</p>\n\n<p>b</p>\n\n<p>c</p>\n');
    let t = 0;
    const view = htmlBlockView(undefined, () => true, () => (t += 200)); // every sanitize costs 200 ms on this clock
    expect([0, 1, 2].map((i) => previewed(draw(view, doc.child(i))))).toEqual([true, true, false]);
    expect(previewed(draw(view, doc.child(0)))).toBe(true);
    expect(previewed(draw(view, doc.child(2)))).toBe(false);
  });
});

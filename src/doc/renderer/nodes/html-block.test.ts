// @vitest-environment jsdom
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { describe, expect, test } from 'vitest';
import { htmlClearance } from '../../guard-work';
import type { ImageResult, ImageSlots } from '../../images';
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

  test.each([['source', 'img'], ['img', 'source']] as const)('a failed picture img gets its link when the %s resolves before the %s', async (first, second) => {
    const doc = (await createDocParser())('<div><picture><source srcset="dark.png"><img src="fallback.png"></picture></div>\n');
    const callbacks = new Map<string, (result: ImageResult) => void>();
    const slots: ImageSlots = { watch: (_el, src, apply) => { callbacks.set(src, apply); } };
    const dom = draw(htmlBlockView(undefined, () => true, undefined, slots), doc.child(0));
    const href = 'https://example.com/fallback.png';
    const camo = 'https://camo.githubusercontent.com/dark';
    const complete = {
      source: () => callbacks.get('dark.png')!({ kind: 'camo', url: camo }),
      img: () => callbacks.get('fallback.png')!({ kind: 'placeholder', href }),
    };
    complete[first]();
    complete[second]();
    expect(dom.querySelector('source')?.getAttribute('srcset')).toBe(camo);
    expect(dom.querySelector('a > picture')?.parentElement?.getAttribute('href')).toBe(href);
  });

  // F-43: an address the loader made can still fail in the browser (camo answers 404). The preview image then shows its
  // description, as a placeholder does, inside a link to the original; the wrapper is swapped, so the count stays.
  test('a preview image that fails to load becomes a placeholder link to the original', async () => {
    const doc = (await createDocParser())('<div><img src="https://ci.example/badge.svg" alt="build status"></div>\n');
    const camo = 'https://camo.githubusercontent.com/badge';
    const slots: ImageSlots = { watch: (_el, src, apply) => { apply({ kind: 'camo', url: camo, href: src }); } };
    const dom = draw(htmlBlockView(undefined, () => true, undefined, slots), doc.child(0));
    const img = dom.querySelector('img')!;
    expect(img.getAttribute('src')).toBe(camo);
    const nodes = dom.querySelectorAll('*').length;
    img.dispatchEvent(new Event('error'));
    expect(img.hasAttribute('src')).toBe(false);
    const link = img.parentElement!;
    expect(link.localName).toBe('a');
    expect(link.getAttribute('href')).toBe('https://ci.example/badge.svg');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(dom.querySelectorAll('*').length).toBe(nodes);
  });

  test('a picture whose loaded source fails shows its img description inside a link, with no address left on it', async () => {
    const doc = (await createDocParser())('<div><picture><source srcset="dark.png"><img src="fallback.png" alt="Logo"></picture></div>\n');
    const slots: ImageSlots = { watch: (_el, src, apply) => {
      apply({ kind: 'camo', url: `https://camo.githubusercontent.com/${src}`, href: `https://example.com/${src}` });
    } };
    const dom = draw(htmlBlockView(undefined, () => true, undefined, slots), doc.child(0));
    dom.querySelector('img')!.dispatchEvent(new Event('error'));
    expect(dom.querySelector('img')!.hasAttribute('src')).toBe(false);
    expect(dom.querySelector('source')!.hasAttribute('srcset')).toBe(false);
    // the img's own original is preferred, as for placeholders
    expect(dom.querySelector('a > picture')?.parentElement?.getAttribute('href')).toBe('https://example.com/fallback.png');
  });

  test('a failed preview image inside a link keeps the author\'s link and only loses its address', async () => {
    const doc = (await createDocParser())('<div><a href="https://example.com/ci"><img src="https://ci.example/badge.svg" alt="ci"></a></div>\n');
    const slots: ImageSlots = { watch: (_el, src, apply) => { apply({ kind: 'camo', url: 'https://camo.githubusercontent.com/x', href: src }); } };
    const dom = draw(htmlBlockView(undefined, () => true, undefined, slots), doc.child(0));
    dom.querySelector('img')!.dispatchEvent(new Event('error'));
    expect(dom.querySelector('img')!.hasAttribute('src')).toBe(false);
    expect(dom.querySelectorAll('a')).toHaveLength(1);
    expect(dom.querySelector('a')!.getAttribute('href')).toBe('https://example.com/ci');
  });

  test('a preview placeholder gives the link a label and preserves missing and empty alt attributes', async () => {
    const doc = (await createDocParser())('<div><img src="missing.png"><img src="empty.png" alt=""></div>\n');
    const slots: ImageSlots = { watch: (_el, src, apply) => { apply({ kind: 'placeholder', href: `https://example.com/${src}` }); } };
    const dom = draw(htmlBlockView(undefined, () => true, undefined, slots), doc.child(0));
    const imgs = Array.from(dom.querySelectorAll('a > img'));
    expect(imgs.map((img) => img.getAttribute('alt'))).toEqual([null, '']);
    expect(imgs.map((img) => img.parentElement?.getAttribute('aria-label'))).toEqual(['Image not shown', 'Image not shown']);
  });

  test('the Worker overcounts when sanitizing moves an img into its picture', async () => {
    const parse = await createDocParser();
    const plain = parse('<div><picture><img src="logo.png"></picture></div>\n');
    const nested = parse('<div><picture><form><img src="logo.png"></form></picture></div>\n');
    const view = htmlBlockView(undefined, () => true);
    const normal = draw(view, plain.child(0)).querySelector('[data-role="html-preview"]')!;
    const moved = draw(view, nested.child(0)).querySelector('[data-role="html-preview"]')!;
    expect(moved.innerHTML).toBe(normal.innerHTML);
    expect(moved.querySelectorAll('span > picture > img')).toHaveLength(1);
    expect(htmlClearance(nested).weight - htmlClearance(plain).weight).toBe(2); // the removed form and the unused img wrapper
  });
});

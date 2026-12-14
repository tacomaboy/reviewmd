// @vitest-environment jsdom
// Task 17: the image view. Whatever state it is in, it draws exactly two nodes (weights.ts counts an image as 2, and the
// e2e compares Chromium's DOM with that count): the wrapper and one child, the description text or the img.
import { describe, expect, test } from 'vitest';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { EditorView } from '@milkdown/kit/prose/view';
import type { ImageResult, ImageSlots } from '../../images';
import { DRAWN } from '../../weights';
import { imageView } from './image';

const node = (src: string, alt = '', title = '', link = false) => ({ attrs: { src, alt, title }, marks: link ? [{ type: { name: 'link' } }] : [] }) as unknown as PmNode;
function slots() {
  const seen: Array<{ el: Element; src: string; apply: (r: ImageResult) => void }> = [];
  const s: ImageSlots = { watch: (el, src, apply) => { seen.push({ el, src, apply }); } };
  return { s, seen };
}
const draw = (n: PmNode, s?: ImageSlots) => {
  const v = imageView(s)(n, {} as EditorView, () => 0, [] as never, {} as never);
  return v.dom as HTMLElement;
};
const count = (el: Node): number => 1 + Array.from(el.childNodes).reduce((n, c) => n + count(c), 0);

describe('image view', () => {
  test('before it loads: the description, two nodes, no address anywhere in the DOM', () => {
    const { s, seen } = slots();
    const dom = draw(node('img/a.png', 'A chart', 't'), s);
    expect(dom.getAttribute('data-node')).toBe('image');
    expect(dom.textContent).toBe('Image: A chart');
    expect(count(dom)).toBe(DRAWN.image);
    expect(dom.outerHTML).not.toContain('img/a.png');
    expect(dom.hasAttribute('href')).toBe(false);
    expect(seen.map((x) => x.src)).toEqual(['img/a.png']);
    expect(seen[0]!.el).toBe(dom);
  });

  for (const url of ['blob:http://localhost:3000/abc', 'data:image/svg+xml;base64,PHN2Zy8+', `https://camo.githubusercontent.com/${'ab'.repeat(20)}/cd`]) {
    test(`loaded (${url.slice(0, 12)}…): one img with that address, its description and title; still two nodes`, () => {
      const { s, seen } = slots();
      const dom = draw(node('x.png', 'A chart', 'Tip'), s);
      seen[0]!.apply({ kind: url.startsWith('blob:') ? 'blob' : url.startsWith('data:') ? 'data' : 'camo', url });
      const img = dom.querySelector('img')!;
      expect(img.getAttribute('src')).toBe(url);
      expect(img.getAttribute('alt')).toBe('A chart');
      expect(img.getAttribute('title')).toBe('Tip');
      expect(count(dom)).toBe(DRAWN.image);
    });
  }

  test('an address that is not one the loader makes is never set (defence in depth)', () => {
    for (const url of ['https://evil.example/x.png', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'blob:https://evil.example/1', 'http://camo.githubusercontent.com/x', 'data:image/svg+xml,<svg onload=alert(1)>']) {
      const { s, seen } = slots();
      const dom = draw(node('x.png', 'd'), s);
      seen[0]!.apply({ kind: 'camo', url });
      expect(dom.querySelector('img'), url).toBeNull();
      expect(count(dom)).toBe(DRAWN.image);
    }
  });

  test('a placeholder opens the original in a new tab, only on click; no link where there is none to give', () => {
    const { s, seen } = slots();
    const dom = draw(node('https://example.com/x.png', 'Diagram'), s);
    seen[0]!.apply({ kind: 'placeholder', href: 'https://example.com/x.png' });
    expect(dom.localName).toBe('a');
    expect(dom.getAttribute('href')).toBe('https://example.com/x.png');
    expect(dom.getAttribute('target')).toBe('_blank');
    expect(dom.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(dom.textContent).toBe('Image not shown: Diagram');
    expect(count(dom)).toBe(DRAWN.image);

    const two = slots();
    const none = draw(node('../../../etc/passwd'), two.s);
    two.seen[0]!.apply({ kind: 'placeholder', href: null });
    expect(none.hasAttribute('href')).toBe(false);
    expect(none.textContent).toBe('Image not shown');
    for (const bad of ['javascript:alert(1)', '#/acme/docs/pull/1', '/api/gh/op', 'mailto:a@b.c']) {
      const t = slots();
      const d = draw(node('x.png'), t.s);
      t.seen[0]!.apply({ kind: 'placeholder', href: bad });
      expect(d.hasAttribute('href'), bad).toBe(false);
    }
  });

  test('inside a link the placeholder takes no address of its own (the link around it goes where the author said)', () => {
    const { s, seen } = slots();
    const dom = draw(node('x.png', 'Badge', '', true), s);
    seen[0]!.apply({ kind: 'placeholder', href: 'https://example.com/x.png' });
    expect(dom.hasAttribute('href')).toBe(false);
  });

  // F-43: camo (or the browser) can still fail to deliver an address the loader made. The image then goes back to the
  // placeholder, with the link to the original the loader handed over, and stays two nodes.
  for (const [kind, url] of [['camo', `https://camo.githubusercontent.com/${'ab'.repeat(20)}/cd`], ['blob', 'blob:http://localhost:3000/abc']] as const) {
    test(`a ${kind} image that fails to load becomes the placeholder that opens the original`, () => {
      const { s, seen } = slots();
      const dom = draw(node('https://ci.example/badge.svg', 'build status'), s);
      seen[0]!.apply({ kind, url, href: 'https://ci.example/badge.svg' });
      const img = dom.querySelector('img')!;
      img.dispatchEvent(new Event('error'));
      expect(dom.querySelector('img')).toBeNull();
      expect(dom.textContent).toBe('Image not shown: build status');
      expect(dom.getAttribute('href')).toBe('https://ci.example/badge.svg');
      expect(dom.getAttribute('target')).toBe('_blank');
      expect(dom.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      expect(count(dom)).toBe(DRAWN.image);
      img.dispatchEvent(new Event('error')); // once only
      expect(count(dom)).toBe(DRAWN.image);
    });
  }

  test('a failed image inside a link, or with nothing to open, is the placeholder text with no address of its own', () => {
    for (const [inLink, href] of [[true, 'https://ci.example/badge.svg'], [false, null], [false, 'javascript:alert(1)']] as const) {
      const { s, seen } = slots();
      const dom = draw(node('x.png', 'Badge', '', inLink), s);
      seen[0]!.apply({ kind: 'camo', url: `https://camo.githubusercontent.com/${'ab'.repeat(20)}`, href });
      dom.querySelector('img')!.dispatchEvent(new Event('error'));
      expect(dom.textContent).toBe('Image not shown: Badge');
      expect(dom.hasAttribute('href'), String(href)).toBe(false);
      expect(count(dom)).toBe(DRAWN.image);
    }
  });

  test('without a loader nothing is fetched and the description is shown', () => {
    const dom = draw(node('img/a.png', 'A chart'));
    expect(dom.textContent).toBe('Image: A chart');
    expect(count(dom)).toBe(DRAWN.image);
  });
});

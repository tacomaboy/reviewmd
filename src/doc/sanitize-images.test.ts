// @vitest-environment jsdom
// Task 17: images in raw HTML previews. A preview never gets the document's own address back: the sanitizer keeps each
// image's address outside the DOM (previewImages), and the page sets src/srcset only to what the image loader made.
import { describe, expect, test } from 'vitest';
import { previewImages, sanitizeHtml } from './sanitize';

const CTX = { owner: 'acme', repo: 'docs', headOid: 'a'.repeat(40), path: 'README.md' };

describe('preview images', () => {
  test('a centered logo keeps no src in the DOM; its address is kept aside, in order', () => {
    const f = sanitizeHtml('<p align="center"><img src="docs/logo.png" alt="Logo" width="200"></p>', CTX)!;
    expect(f).not.toBeNull();
    expect(f.querySelectorAll('[src],[srcset]')).toHaveLength(0);
    expect(Array.from(f.querySelectorAll('*')).some((el) => Array.from(el.attributes).some((a) => a.name.startsWith('data-')))).toBe(false);
    expect(f.querySelector('img')?.getAttribute('alt')).toBe('Logo');
    expect(previewImages(f)).toEqual(['docs/logo.png']);
  });

  test('picture: the first candidate of each source and of the img, descriptors dropped, media kept', () => {
    const f = sanitizeHtml(
      '<picture><source media="(prefers-color-scheme: dark)" srcset="dark.png 1x, dark@2x.png 2x"><source media="(prefers-color-scheme: light)" srcset=" light.png, light@2x.png 2x">'
      + '<img src="light.png" srcset="small.png 300w, big.png 900w" alt="Project"></picture>',
      CTX,
    )!;
    expect(f).not.toBeNull();
    expect(f.querySelectorAll('[src],[srcset]')).toHaveLength(0);
    expect(f.querySelectorAll('source')[0]!.getAttribute('media')).toBe('(prefers-color-scheme: dark)');
    expect(previewImages(f)).toEqual(['dark.png', 'light.png', 'small.png']);
  });

  test('an img with no srcset candidate falls back to src, and a comma inside a candidate is kept', () => {
    const f = sanitizeHtml('<div><img src="fallback.png" srcset=" , , "><img srcset="one,two.png, other.png 2x"></div>', CTX)!;
    expect(previewImages(f)).toEqual(['fallback.png', 'one,two.png']);
  });

  test('addresses the image allow-list refuses are kept as null (the element stays, with its description)', () => {
    const f = sanitizeHtml('<div><img src="javascript:alert(1)" alt="a"><img src="data:image/svg+xml,<svg>" alt="b"><img alt="c"><img src="//evil.example/x.png" alt="d"><img src="https://example.com/e.png" alt="e"></div>', CTX)!;
    expect(previewImages(f)).toEqual([null, null, null, null, 'https://example.com/e.png']);
    expect(f.querySelectorAll('[src]')).toHaveLength(0);
  });

  test('a copy lines up with the list: the same elements in the same order', () => {
    const f = sanitizeHtml('<p><img src="a.png"><picture><source srcset="b.png"><img src="c.png"></picture></p>', CTX)!;
    const copy = f.cloneNode(true) as DocumentFragment;
    expect(Array.from(copy.querySelectorAll('img, source')).map((e) => e.localName)).toEqual(['img', 'source', 'img']);
    expect(previewImages(f)).toEqual(['a.png', 'b.png', 'c.png']);
  });

  test('a fragment the sanitizer did not make has no images list', () => {
    expect(previewImages(document.createDocumentFragment())).toEqual([]);
  });
});

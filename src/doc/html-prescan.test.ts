import { describe, expect, test } from 'vitest';
import { MAX_PREVIEW_ATTRS, MAX_PREVIEW_BLOCK_CHARS, MAX_PREVIEW_DOC_CHARS, previewBudget, isPreviewable } from './html-prescan';

const attrs = (n: number) => Array.from({ length: n }, (_, i) => `a${i}="v"`).join(' ');

// R96 / S9: DOMPurify's attribute loop is quadratic in one element's attribute count, so a block is checked, in one linear
// pass, before it is ever handed to the sanitizer.
describe('isPreviewable (raw HTML pre-scan)', () => {
  test('the limits are the agreed ones', () => {
    expect(MAX_PREVIEW_BLOCK_CHARS).toBe(20_000);
    expect(MAX_PREVIEW_ATTRS).toBe(64);
    expect(MAX_PREVIEW_DOC_CHARS).toBe(200_000);
  });

  test('ordinary blocks pass', () => {
    expect(isPreviewable('<div onclick="alert(1)" class="x">raw <b>html</b></div>')).toBe(true);
    expect(isPreviewable('<details>\n<summary>More</summary>\n\nText\n</details>')).toBe(true);
    expect(isPreviewable(`<div ${attrs(64)}>x</div>`)).toBe(true);
    expect(isPreviewable('<!-- a comment -->')).toBe(true);
  });

  test('a tag with more than 64 attributes does not, however they are written', () => {
    expect(isPreviewable(`<div ${attrs(65)}>x</div>`)).toBe(false);
    expect(isPreviewable(`<p>ok</p><img ${Array.from({ length: 65 }, (_, i) => `b${i}`).join(' ')}>`)).toBe(false);
    expect(isPreviewable(`<div ${Array.from({ length: 65 }, (_, i) => `c${i}='x y'`).join('\t')}>`)).toBe(false);
    expect(isPreviewable(`<div ${Array.from({ length: 65 }, (_, i) => `d${i}=u`).join('\n')}/>`)).toBe(false);
    expect(isPreviewable(`<div${Array.from({ length: 65 }, (_, i) => ` e${i}`).join('')}`)).toBe(false); // unterminated tag
  });

  test('quoted values are skipped, so a ">" or spaces inside one are not counted as attributes', () => {
    expect(isPreviewable(`<div title="${'x '.repeat(500)}>" ${attrs(10)}>y</div>`)).toBe(true);
  });

  test('a block over 20,000 characters is not previewed', () => {
    expect(isPreviewable(`<div>${'x'.repeat(20_000 - 11)}</div>`)).toBe(true);
    expect(isPreviewable(`<div>${'x'.repeat(20_000 - 10)}</div>`)).toBe(false);
  });

  test('runs in linear time on the sweep input (200,000 distinct attributes on one tag)', () => {
    const names = Array.from({ length: 200_000 }, (_, i) => `x${i.toString(36)}`);
    const big = `<div ${names.join(' ')}>\nhello\n</div>`;
    const t0 = performance.now();
    expect(isPreviewable(big)).toBe(false);
    // also when the length cap does not apply: scanning stops at the 65th attribute
    expect(isPreviewable(big.slice(0, 19_000))).toBe(false);
    expect(performance.now() - t0).toBeLessThan(50);
  });

  test('a document previews at most 200,000 characters of HTML, in document order', () => {
    const budget = previewBudget();
    const block = `<p>${'x'.repeat(19_990)}</p>`; // 19,997 characters
    const answers = Array.from({ length: 12 }, () => budget(block));
    expect(answers.filter(Boolean)).toHaveLength(10);
    expect(answers.slice(10)).toEqual([false, false]);
    expect(previewBudget()('<b>x</b>')).toBe(true);
  });
});

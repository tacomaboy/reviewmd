// R110: the Worker's clearing of raw HTML: parse5 with every node counted (elements, text and comments), the 20,000-character
// block cap back, and the select family never cleared (Chromium builds their content differently from the specification
// parse5 implements, parse5-gate #0).
import { describe, expect, test } from 'vitest';
import { HTML_BLOCK_CHARS, HTML_MAX_NODES, MAX_DOC_DEPTH } from './guard-protocol';
import { htmlClearance, parseChecked } from './guard-work';
import { createDocParser } from './renderer/schema';
import { PREVIEW_EXTRA, PREVIEW_LEVELS } from './weights';

const cleared = async (block: string) => {
  const r = parseChecked(await createDocParser(), '# Notes\n\n' + block + '\n');
  if (!r.ok) throw new Error('did not parse');
  return htmlClearance(r.doc).cleared;
};

describe('R110: clearing raw HTML in the Worker', () => {
  test('the limits are the agreed ones', () => {
    expect(HTML_BLOCK_CHARS).toBe(20_000);
    expect(HTML_MAX_NODES).toBe(2000);
  });

  test('a block over 20,000 characters is not cleared; one at the cap is', async () => {
    const at = '<div title="' + 'a'.repeat(HTML_BLOCK_CHARS - 30) + '">x</div>';
    expect(at.length).toBeLessThanOrEqual(HTML_BLOCK_CHARS);
    expect(await cleared(at)).toEqual([true]);
    expect(await cleared('<div ' + 'a'.repeat(30_000) + '>x</div>')).toEqual([false]);
  });

  test.each([
    '<div><select><div><b>x</b></div></select></div>', '<div>x</SELECT></div>', '<div><Option>a</div>', '<div><optgroup label="a">x</div>',
    '<div><selectedcontent></selectedcontent></div>', '<div><datalist>x</datalist></div>', '<div></option></div>',
  ])('%s names the select family: never cleared', async (block) => {
    expect(await cleared(block)).toEqual([false]);
  });

  test('comments and text count as nodes: 1,000 comments with text between them are too many; 600 are not', async () => {
    expect(await cleared('<div dir="auto">' + '1<!>'.repeat(1_000) + '</div>')).toEqual([false]);
    expect(await cleared('<div>' + '1<!>'.repeat(600) + '</div>')).toEqual([true]);
  });

  test('the round-1 formatting wrapper inside <select> is not cleared (parse5-gate #0)', async () => {
    const block = '<div><select><p>' + Array.from({ length: 300 }, (_, i) => `<b ${String.fromCharCode(0x4e00 + i)}>`).join('') + '<p>x'.repeat(300) + '</select></div>';
    expect(await cleared(block)).toEqual([false]);
  });

  // R128: the page parses a block behind DOMPurify's FORCE_BODY marker, so the block is built in the body. Without the
  // marker parse5 read this one in the head, where nested <noscript> tags are ignored: a tiny tree, cleared.
  test('R128: a block is built as the page builds it, in the body: 1,900 nested <noscript> are too deep, and not cleared', async () => {
    expect(await cleared('<noscript>\n' + '<noscript>'.repeat(1900) + '<b>x</b>')).toEqual([false]);
    expect(await cleared('<div><noscript><b>x</b></noscript></div>')).toEqual([true]);
  });

  test('R128: the marker is not counted: a block weighs what it weighed, and a block of text alone is no deeper than before', async () => {
    const weigh = async (block: string, quotes = 0) => {
      const r = parseChecked(await createDocParser(), '> '.repeat(quotes) + block + '\n');
      if (!r.ok) throw new Error('did not parse');
      return htmlClearance(r.doc);
    };
    // html, head, body, div, b, "x", " y": seven nodes, and the preview's two
    expect((await weigh('<div><b>x</b> y</div>')).weight).toBe(PREVIEW_EXTRA + 7);
    expect((await weigh('<!-- note -->')).weight).toBe(PREVIEW_EXTRA + 4);
    // 2,000 nodes is still the cap: html, head, body, div and 1,996 <b> fit; one more does not
    expect((await weigh('<div>' + '<b></b>'.repeat(1996) + '</div>')).cleared).toEqual([true]);
    expect((await weigh('<div>' + '<b></b>'.repeat(1997) + '</div>')).cleared).toEqual([false]);
    // depth: a comment draws nothing below the preview box, so it is cleared right up to the cap (the chip is at level 77)
    expect((await weigh('<!-- note -->', MAX_DOC_DEPTH - PREVIEW_LEVELS - 1)).cleared).toEqual([true]);
  });

  // R128 (R120): Chromium's layout goes deeper for some elements than their one DOM level. Measured in the e2e browser
  // (a bare page): nested div, blockquote, pre, figure, p, li, dd and headings render 179–183 deep; ruby with an
  // annotation renders 44 deep (4.2 levels each, and 29 inside 60 divs); open details 91 (2 levels each).
  test('R128: ruby counts five levels and details two, so 42 nested ruby (which crashed the e2e browser) are not cleared', async () => {
    const ruby = (n: number) => '<div>' + '<ruby>'.repeat(n) + 'x' + '<rt>r</rt></ruby>'.repeat(n) + '</div>';
    expect(await cleared(ruby(42))).toEqual([false]);
    expect(await cleared(ruby(60))).toEqual([false]);
    // the chip (level 1), the preview's three levels, the div, then five a ruby, and the text: 14 fit under 80, 16 do not
    expect(await cleared(ruby(14))).toEqual([true]);
    expect(await cleared(ruby(16))).toEqual([false]);
    const details = (n: number) => '<details open><summary>s</summary>'.repeat(n) + 'x' + '</details>'.repeat(n);
    expect(await cleared(details(36))).toEqual([true]);
    expect(await cleared(details(40))).toEqual([false]);
    // plain elements still count one level each: 60 nested divs are cleared as before
    expect(await cleared('<div>'.repeat(60) + 'x' + '</div>'.repeat(60))).toEqual([true]);
  });

  test('ordinary README HTML is still cleared', async () => {
    expect(await cleared('<p align="center">\n  <img src="docs/logo.png" alt="Logo" width="120">\n</p>')).toEqual([true]);
    expect(await cleared('<details>\n<summary>More</summary>\n\nBody.\n\n</details>'.split('\n\n')[0]!)).toEqual([true]);
  });

  test('image and picture wrappers fit only with their weight and depth reserved', async () => {
    const block = '<div><img src="logo.png"><picture><source srcset="dark.png"><img src="light.png"></picture></div>';
    const parse = await createDocParser();
    // Five preview elements, three parse5 document elements, and two image wrappers.
    const extra = PREVIEW_EXTRA + 5 + 3 + 2;
    const doc = parse(block);
    expect(htmlClearance(doc, { budget: extra })).toEqual({ cleared: [true], weight: extra });
    expect(htmlClearance(doc, { budget: extra - 1 })).toEqual({ cleared: [false], weight: 0 });
    // Below the preview box: div, wrapper, picture, img. The chip itself takes one more level.
    const at = MAX_DOC_DEPTH - PREVIEW_LEVELS - 4 - 1;
    expect(htmlClearance(parse('> '.repeat(at) + block)).cleared).toEqual([true]);
    expect(htmlClearance(parse('> '.repeat(at + 1) + block)).cleared).toEqual([false]);
  });
});

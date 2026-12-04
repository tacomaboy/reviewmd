// R110: the Worker's clearing of raw HTML: parse5 with every node counted (elements, text and comments), the 20,000-character
// block cap back, and the select family never cleared (Chromium builds their content differently from the specification
// parse5 implements, parse5-gate #0).
import { describe, expect, test } from 'vitest';
import { HTML_BLOCK_CHARS, HTML_MAX_NODES } from './guard-protocol';
import { htmlClearance, parseChecked } from './guard-work';
import { createDocParser } from './renderer/schema';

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

  test('ordinary README HTML is still cleared', async () => {
    expect(await cleared('<p align="center">\n  <img src="docs/logo.png" alt="Logo" width="120">\n</p>')).toEqual([true]);
    expect(await cleared('<details>\n<summary>More</summary>\n\nBody.\n\n</details>'.split('\n\n')[0]!)).toEqual([true]);
  });
});

import { NodeType } from '@milkdown/kit/prose/model';
import { describe, expect, test, vi } from 'vitest';
import {
  checkHighlightPlan, DRAW_BUDGET, HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MAX_RANGES, HTML_MAX_ATTRS, HTML_MAX_DEPTH, HTML_MAX_NODES,
  HTML_TABLE_SLOTS, HTML_WORKER_BUDGET_MS, SOURCE_SYNTAX_BUDGET_MS, type HighlightPlan,
} from './guard-protocol';
import { buildHighlightPlan, drawnWeight, htmlClearance as clearance, parseChecked, sourceSyntaxCleared as clearedInfo } from './guard-work';
import { analyzeSource } from './source';

const htmlClearance = (doc: Parameters<typeof clearance>[0], now?: () => number) => clearance(doc, { now }).cleared;
const sourceSyntaxCleared = (text: string, now?: () => number) => clearedInfo(analyzeSource(text), now);
import { createDocParser } from './renderer/schema';

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const parse = async (md: string) => {
  const r = parseChecked(await createDocParser(), md);
  if (!r.ok) throw new Error('did not parse');
  return r.doc;
};
const blockText = (plan: HighlightPlan, i: number, code: string) => plan.blocks[i]!.ranges.map(([f, t, c]) => [code.slice(f, t), plan.classes[c]]);

describe('the Worker side of the parse guard', () => {
  test('the limits are the agreed ones', () => {
    expect(HIGHLIGHT_BLOCK_CHARS).toBe(20_000);
    expect(HIGHLIGHT_LINE_CHARS).toBe(1_000);
    expect(HIGHLIGHT_DOC_CHARS).toBe(200_000);
  });

  test('a code block is highlighted into ranges over its text, with hljs-* class names only, in document order', async () => {
    const md = '# t\n\n' + fence('js', 'const x = 1; // hi') + '\n' + fence('', 'plain') + '\n- item\n\n  ' + fence('css', 'a { color: red }').replace(/\n(?!$)/g, '\n  ');
    const plan = buildHighlightPlan(await parse(md));
    expect(plan.blocks).toHaveLength(3);
    expect(plan.blocks[1]).toBeNull();
    expect(plan.blocks[0]!.len).toBe('const x = 1; // hi'.length);
    expect(blockText(plan, 0, 'const x = 1; // hi')).toEqual([['const', 'hljs-keyword'], ['1', 'hljs-number'], ['// hi', 'hljs-comment']]);
    expect(plan.blocks[2]!.ranges.length).toBeGreaterThan(0);
    for (const c of plan.classes) expect(c).toMatch(/^hljs-[a-z0-9_-]{1,40}$/);
    expect(checkHighlightPlan(plan, ['const x = 1; // hi', 'plain', 'a { color: red }'])).toBe(true);
  });

  test('hostile language names are never highlighted and never reach a class name', async () => {
    const langs = ['"><img src=x onerror=alert(1)>', "js' onmouseover='alert(1)", '<script>alert(1)</script>', 'js"><svg onload=alert(1)>', '__proto__', 'constructor', 'hasOwnProperty'];
    const plan = buildHighlightPlan(await parse(langs.map((l) => fence(l, 'const a = "<b>x</b>";')).join('\n')));
    expect(plan.blocks).toEqual(langs.map(() => null));
    expect(plan.classes).toEqual([]);
  });

  test('a block over 20,000 characters, or with a line over 1,000 characters, is not highlighted (the sweep ini fence)', async () => {
    const plan = buildHighlightPlan(await parse(fence('ini', 'a'.repeat(99_990)) + '\n' + fence('js', ('x = 1;\n').repeat(3000)) + '\n' + fence('js', 'y'.repeat(1001)) + '\n' + fence('js', 'z'.repeat(1000))));
    expect(plan.blocks.slice(0, 3)).toEqual([null, null, null]);
    expect(plan.blocks[3]).not.toBeNull();
  });

  test('a document stops highlighting after 200,000 characters; the rest are left plain', async () => {
    // one comment range per 1,000-character line, so the 30,000-range cap (R101) is not what stops it
    const body = ('// ' + 'x'.repeat(996) + '\n').repeat(19).slice(0, 19_000);
    const plan = buildHighlightPlan(await parse(Array.from({ length: 12 }, () => fence('js', body)).join('\n')));
    expect(plan.blocks.map((b) => b !== null)).toEqual([...Array(10).fill(true), false, false]);
  });


  test('content the Milkdown parser would silently drop makes parsed.ok false (R98); so does a parser that throws', async () => {
    const parser = await createDocParser();
    expect(parseChecked(parser, '> [!IMPORTANT]\n> text\n>\n> <!-- x -->\n').ok).toBe(true);
    const real = NodeType.prototype.createAndFill;
    const spy = vi.spyOn(NodeType.prototype, 'createAndFill').mockImplementation(function (this: NodeType, ...a: Parameters<NodeType['createAndFill']>) {
      return this.name === 'alert' ? null : real.apply(this, a);
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(parseChecked(parser, '> [!NOTE]\n> hidden\n').ok).toBe(false);
    } finally {
      spy.mockRestore();
      quiet.mockRestore();
    }
    expect(parseChecked(() => { throw new RangeError('Maximum call stack size exceeded'); }, 'x').ok).toBe(false);
  });
});

// R101/R111: what the page will draw is bounded. The Worker counts the drawn elements (text nodes included, plus the
// spans and extra text nodes highlight marks add) and stops highlighting before 30,000 ranges or 50,000 drawn elements.
describe('drawn-element and range budgets (R101, R111)', () => {
  const splitsPair = (s: string, i: number) => i > 0 && i < s.length && /[\uD800-\uDBFF]/.test(s[i - 1]!) && /[\uDC00-\uDFFF]/.test(s[i]!);
  const ranges = (plan: HighlightPlan) => plan.blocks.reduce((n, b) => n + (b?.ranges.length ?? 0), 0);

  test('the budgets are the agreed ones', () => {
    expect(DRAW_BUDGET).toBe(50_000);
    expect(HIGHLIGHT_MAX_RANGES).toBe(30_000);
  });

  test('drawnWeight counts every element and text node the page draws', async () => {
    // doc, h1, "a", p, "para ", em, "em" inside it, hr
    expect(drawnWeight(await parse('# a\n\npara *em*\n\n---\n')).weight).toBe(8);
  });

  test('parseChecked reports the weight', async () => {
    const r = parseChecked(await createDocParser(), '# a\n\nb\n');
    expect(r.ok && r.weight).toBe(5);
  });

  test('a range boundary never falls inside a surrogate pair (perl and an emoji)', async () => {
    const code = 'my $😀 = 1;\nmy $x😀y = 2;';
    const plan = buildHighlightPlan(await parse(fence('perl', code)));
    expect(plan.blocks[0]!.ranges.length).toBeGreaterThan(0);
    for (const [f, t] of plan.blocks[0]!.ranges) {
      expect(splitsPair(code, f), `from ${f}`).toBe(false);
      expect(splitsPair(code, t), `to ${t}`).toBe(false);
    }
    expect(checkHighlightPlan(plan, [code])).toBe(true);
  });

  test('highlighting stops before the document passes 30,000 ranges', async () => {
    const body = ('1,'.repeat(499) + '1\n').repeat(20).slice(0, 19_999);
    const plan = buildHighlightPlan(await parse(Array.from({ length: 5 }, () => fence('json', body)).join('\n')));
    expect(plan.blocks[0]).not.toBeNull();
    expect(ranges(plan)).toBeLessThanOrEqual(30_000);
    expect(plan.blocks[4]).toBeNull();
  });

  test('highlighting stops before the drawn elements would pass 50,000', async () => {
    const small = await parse('a\n\n'.repeat(10) + fence('json', '1,1,1,1,1,1,1,1,1,1'));
    expect(buildHighlightPlan(small).blocks[0]).not.toBeNull();
    const near = await parse('a\n\n'.repeat(24_995) + fence('json', '1,1,1,1,1,1,1,1,1,1'));
    expect(drawnWeight(near).weight).toBe(1 + 24_995 * 2 + 3); // doc, paragraphs and their text, the code block (pre, code) and its text
    expect(buildHighlightPlan(near).blocks[0]).toBeNull();
  });
});

// R103: raw HTML is previewed only if parse5 (the HTML standard's tree builder, as DOMParser runs it for DOMPurify) builds
// it within the limits in the Worker: elements ≤ 2,000, depth ≤ 64, attributes ≤ 64 on every element, ≤ 300 ms per document.
describe('HTML previews are cleared in the Worker by parse5 (R103)', () => {
  const attrs = (n: number, prefix = 'a') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
  const html = async (block: string) => htmlClearance(await parse(block.trim() + '\n'));

  test('the limits are the agreed ones', () => {
    expect([HTML_MAX_NODES, HTML_MAX_DEPTH, HTML_MAX_ATTRS, HTML_WORKER_BUDGET_MS]).toEqual([2000, 64, 64, 300]);
  });

  test('one answer per HTML block, in document order, nested blocks included; inline HTML is not a block', async () => {
    const doc = await parse('<div>a</div>\n\n> [!NOTE]\n> x\n>\n> <p>b</p>\n\n- item\n\n  <div>c</div>\n\ntext <b>inline</b>\n\n<div ' + attrs(65) + '>d</div>\n');
    expect(htmlClearance(doc)).toEqual([true, true, true, false]);
  });

  test('64 attributes, 64 levels and 2,000 nodes are fine; one more of any is not', async () => {
    expect(await html('<div ' + attrs(64) + '>x</div>')).toEqual([true]);
    expect(await html('<div ' + attrs(65) + '>x</div>')).toEqual([false]);
    // html, body and the block's own elements: 62 divs is depth 64
    expect(await html('<div>'.repeat(62) + 'x')).toEqual([true]);
    expect(await html('<div>'.repeat(63) + 'x')).toEqual([false]);
    // R110: html, head, body and p, then an element and its text per <i>x</i>
    expect(await html('<p>' + '<i>x</i>'.repeat(998))).toEqual([true]);
    expect(await html('<p>' + '<i>x</i>'.repeat(999))).toEqual([false]);
  });

  test('the sweep inputs are refused, each quickly', async () => {
    const cjk = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + i)).join(' ');
    const fmt = (n: number) => '<div><p>' + Array.from({ length: n }, (_, i) => `<b ${String.fromCharCode(0x4e00 + i)}>`).join('') + '<p>x'.repeat(n);
    const hidden = (open: string, close: string) => `<div>${open}<a b="${close}<div ${cjk(9_000)}>"</div></div>`;
    const inputs: Record<string, string> = {
      'formatting reconstruction 300 x 300': fmt(300),
      'formatting reconstruction 400 x 400': fmt(400),
      'a quote in a comment hides a 9,000-attribute tag': hidden('<!--', '-->'),
      'the same in <textarea>': hidden('<textarea>', '</textarea>'),
      'the same in <title>': hidden('<title>', '</title>'),
      'the same in <svg> CDATA': hidden('<svg><![CDATA[', ']]></svg>'),
      '<body> attributes merging onto one element': Array.from({ length: 3 }, (_, k) => '<body ' + attrs(64, `b${k}x`) + '>').join(''),
      '<html> attributes merging onto one element': Array.from({ length: 3 }, (_, k) => '<html ' + attrs(64, `h${k}x`) + '>').join(''),
    };
    for (const [name, block] of Object.entries(inputs)) {
      const t0 = performance.now();
      expect(await html(block), name).toEqual([false]);
      expect(performance.now() - t0, name).toBeLessThan(1_000);
    }
  });

  test('an unterminated quote is read as the HTML standard reads it: the tag never ends, so no element (and no attribute) is built', async () => {
    const block = '<div a="' + '<div ' + Array.from({ length: 2_000 }, (_, i) => 'x' + i).join(' ') + '>'; // under the 20,000-character cap
    const t0 = performance.now();
    expect(await html(block)).toEqual([true]);
    expect(performance.now() - t0).toBeLessThan(1_000);
  });

  test('once the document has spent 300 ms in parse5, the later blocks are not cleared', async () => {
    let t = 0;
    const doc = await parse('<p>a</p>\n\n<p>b</p>\n\n<p>c</p>\n\n<p>d</p>\n');
    // every chunk parse5 is given costs 100 ms on this clock
    expect(htmlClearance(doc, () => (t += 50))).toEqual([true, true, true, false]);
  });
});

// R292: Firefox builds a cell-map entry for every slot a table cell spans and WebKit a grid of rows times columns, both
// with rowspan as written (up to 65,534) even past the last row: 624 cells spanning 1,000 columns and 65,534 rows took a
// Firefox tab past 15 GB. The tables of the previewed blocks share a budget of grid slots; a block past it shows its source.
describe('a table grid the browser could not build is not previewed (R292)', () => {
  const html = async (block: string) => htmlClearance(await parse(block.trim() + '\n'));
  const table = (rows: string) => '<table>' + rows + '</table>';

  test('the budget fits the widest colspan table the e2e previews: 1,175 cells spanning 1,000 columns in one row', async () => {
    expect(HTML_TABLE_SLOTS).toBe(1_200_000);
    expect(await html(table('<tr>' + '<td colspan=1000>'.repeat(1_175)))).toEqual([true]);
  });

  test('the input that ran Firefox out of memory is refused', async () => {
    expect(await html(table('<tr>' + '<td colspan=1000 rowspan=65534>x'.repeat(624)))).toEqual([false]);
  });

  test('rows count whether a rowspan or the rows themselves make them', async () => {
    expect(await html(table('<tr><td colspan=1000 rowspan=1200>x'))).toEqual([true]);
    expect(await html(table('<tr><td colspan=1000 rowspan=1201>x'))).toEqual([false]);
    expect(await html(table('<tr><td colspan=1000>x' + '<tr>'.repeat(1_199)))).toEqual([true]);
    expect(await html(table('<tr><td colspan=1000>x' + '<tr>'.repeat(1_200)))).toEqual([false]);
    // rowspan=0 spans to the end of its row group, so the cell below it sits beside it
    const toEnd = (rows: number) => table('<tr><td colspan=1000 rowspan=0>x<tr><td colspan=1000>y' + '<tr>'.repeat(rows - 2));
    expect(await html(toEnd(600))).toEqual([true]);
    expect(await html(toEnd(601))).toEqual([false]);
    // in the last row of its group it is two rows, as Firefox builds it
    expect(await html(table('<tr>' + '<td colspan=1000 rowspan=0>'.repeat(600)))).toEqual([true]);
    expect(await html(table('<tr>' + '<td colspan=1000 rowspan=0>'.repeat(601)))).toEqual([false]);
  });

  test('spans are read as the HTML standard reads them: colspan 1 to 1,000, rowspan up to 65,534', async () => {
    expect(await html(table('<tr><td colspan=5000 rowspan=1200>x'))).toEqual([true]);
    expect(await html(table('<tr><td colspan=18 rowspan=99999999>x'))).toEqual([true]); // 18 x 65,534
    expect(await html(table('<tr><td colspan=19 rowspan=99999999>x'))).toEqual([false]);
    expect(await html(table('<tr><td colspan=" +1000x" rowspan="\t1201.5">x'))).toEqual([false]);
    for (const readAsOne of ['-1201', '1e9', 'x', '']) expect(await html(table(`<tr><td colspan=1000 rowspan="${readAsOne}">x`)), readAsOne).toEqual([true]);
    expect(await html(table('<tr>' + '<td colspan=0 rowspan=65534>'.repeat(19)))).toEqual([false]); // colspan 0 is 1
  });

  test('a span after any space DOMPurify trims away is counted, as the page will read it', async () => {
    for (const space of ['\u00a0', '&nbsp;', '\v', '\u3000', '\ufeff', '\u2028', '\u1680', '\u202f']) {
      expect(await html(table(`<tr><td colspan="${space}1000" rowspan="${space}1201">x`)), JSON.stringify(space)).toEqual([false]);
      expect(await html(table(`<tr><td colspan="${space}1000" rowspan="${space}1200">x`)), JSON.stringify(space)).toEqual([true]);
    }
  });

  test('a cell beside a rowspan starts after it, so the table is as wide as both', async () => {
    const beside = (rows: number) => table('<tr><td colspan=1000 rowspan=' + rows + '>x<tr><td colspan=1000>y' + '<tr>'.repeat(rows - 2));
    expect(await html(beside(600))).toEqual([true]);
    expect(await html(beside(601))).toEqual([false]);
  });

  test('each row group adds its rows; nested tables add their own grid', async () => {
    const group = (tag: string, rows: number) => `<${tag}><tr><td colspan=1000 rowspan=${rows}>x`;
    expect(await html(table(group('thead', 600) + group('tbody', 600)))).toEqual([true]);
    expect(await html(table(group('thead', 600) + group('tbody', 601)))).toEqual([false]);
    const nested = (rows: number) => table('<tr><td>' + table('<tr><td colspan=1000 rowspan=' + rows + '>x') + '<td>');
    expect(await html(nested(1_199))).toEqual([true]); // 1,199,000 inside, 2 outside
    expect(await html(nested(1_200))).toEqual([false]);
  });

  test('the budget is the document\'s: once its previews have used it, a later table is shown as its source', async () => {
    const half = table('<tr><td colspan=1000 rowspan=500>x');
    const small = table('<tr><td>a<td>b');
    const doc = await parse([half, '<p>no table</p>', half, small, half, small].join('\n\n') + '\n');
    // a block shown as its source leaves what it would have used to the blocks after it
    expect(htmlClearance(doc)).toEqual([true, true, true, true, false, true]);
  });

  test('an ordinary table is far inside the budget', async () => {
    expect(await html(table('<tr><th>a<th>b<th>c' + '<tr><td>1<td>2<td>3'.repeat(200)))).toEqual([true]);
  });
});

// R105: the Source view's syntax is cleared on the same EditorState the Source view builds (sourceState), finished to the end.
describe('Source syntax is cleared on exactly what the Source view parses (R105)', () => {
  test('the budget is 150 ms', () => {
    expect(SOURCE_SYNTAX_BUDGET_MS).toBe(150);
  });

  test('a lone CR in a mixed-ending file splits the line in the Source view, so the heavy paragraph after it counts', () => {
    expect(sourceSyntaxCleared('    x\r' + '[]('.repeat(8_000) + '\n')).toBe(false);
    expect(sourceSyntaxCleared('~~~\n~~~\r' + '[]('.repeat(8_000) + '\n')).toBe(false);
  });

  test('CRLF and CR-only files are measured as the Source view splits them', () => {
    expect(sourceSyntaxCleared('# a\r\n' + '[]('.repeat(8_000) + '\r\n')).toBe(false);
    expect(sourceSyntaxCleared('x\r' + '[]('.repeat(8_000))).toBe(false);
    for (const ok of ['# a\r\nb\r\n', 'a\rb\rc', 'a\r\nb\rc\n', '# a\n\n[x](y)\n']) expect(sourceSyntaxCleared(ok), JSON.stringify(ok)).toBe(true);
  });

  test('cleared only when the whole tree is finished within 150 ms', () => {
    let t = 0;
    expect(sourceSyntaxCleared('# a\n', () => (t += 75))).toBe(true);
    t = 0;
    expect(sourceSyntaxCleared('# a\n', () => (t += 151))).toBe(false);
  });
});

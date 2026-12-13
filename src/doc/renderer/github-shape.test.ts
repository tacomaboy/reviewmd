// @vitest-environment happy-dom
// R119: tables and footnotes as GitHub draws them (rows cut or padded to the header's width; unreferenced definitions
// dropped, nested ones hoisted), done in the Worker before the document is built. R120: weights and depth match the DOM.
// Folded minors: validated alignment and list order, no false refusals, CR-only alerts.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, test } from 'vitest';
import { MAX_DOC_DEPTH, type DocJson } from '../guard-protocol';
import type { GuardedText } from '../parse-guard';
import { guarded, guardInProcess } from '../test-support/inprocess-worker';
import { parseChecked } from '../guard-work';
import { drawnWeight } from '../weights';
import { parseMdast } from '../source';
import { createReviewEditor, type ReviewEditor } from './editor';
import { footnoteKey, githubShape } from './github-shape';
import { createDocParser } from './schema';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

async function open(md: string) {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: { render: async () => 'error' } });
  opened.push(ed);
  await new Promise((r) => setTimeout(r, 0));
  return { el, ed, g };
}
async function openJson(md: string, json: DocJson) {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc: { ...g.doc, doc: json } as GuardedText, theme: 'light', mermaid: { render: async () => 'error' } });
  opened.push(ed);
  return { el, ed };
}
const shape = (n: PmNode): unknown => (n.isText ? n.text : n.childCount === 0 ? n.type.name : [n.type.name, ...Array.from({ length: n.childCount }, (_, i) => shape(n.child(i)))]);
const cells = (el: HTMLElement) => Array.from(el.querySelectorAll('tr'), (tr) => tr.children.length);
/** How many element and text levels the deepest node sits below the editor's root. */
function domDepth(root: Node): number {
  let max = 0;
  const walk = (n: Node, d: number) => { if (d > max) max = d; for (const c of Array.from(n.childNodes)) walk(c, d + 1); };
  walk(root, 0);
  return max;
}
function domNodes(root: Node): number {
  let n = 0;
  const walk = (x: Node) => { for (const c of Array.from(x.childNodes)) { n++; walk(c); } };
  walk(root);
  return n;
}

describe('R119: tables as GitHub draws them', () => {
  test('cells beyond the header\'s count are not drawn, and the file is not refused', async () => {
    const { el } = await open('| abc | def |\n| --- | --- |\n| bar | baz | ZQ9 excess cell |\n');
    expect(cells(el)).toEqual([2, 2]);
    expect(el.textContent).toContain('baz');
    expect(el.textContent).not.toContain('ZQ9');
  });

  test('short rows are padded with empty cells', async () => {
    const { el } = await open('| a | b | c |\n| - | - | - |\n| d |\n| e | f |\n');
    expect(cells(el)).toEqual([3, 3, 3]);
  });

  test('16,600 excess cells under a one-column header weigh a one-column table', async () => {
    const r = await guardInProcess('| a |\n| - |\n| ' + 'b | '.repeat(16_600) + '\n');
    expect(r.status).toBe('ok');
    if (r.status === 'ok') expect(r.doc.drawn).toBeLessThan(30);
  });

  test('defence in depth: the column weight follows the widest drawn row, not the header', async () => {
    const parse = await createDocParser();
    const even = parse('| a |\n| - |\n| b |\n');
    const schema = even.type.schema;
    const cell = (type: string) => ({ type, attrs: { alignment: 'left' }, content: [{ type: 'paragraph' }] });
    const ragged = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'table', content: [
      { type: 'table_header_row', content: [cell('table_header')] },
      { type: 'table_row', content: Array.from({ length: 10 }, () => cell('table_cell')) },
    ] }] });
    const plain = schema.nodeFromJSON({ type: 'doc', content: [{ type: 'table', content: [
      { type: 'table_header_row', content: [cell('table_header')] },
      { type: 'table_row', content: [cell('table_cell')] },
    ] }] });
    // nine more cells (a td, its p and the p's trailing break each), and nine more columns at 3 each
    expect(drawnWeight(ragged).weight - drawnWeight(plain).weight).toBe(9 * 3 + 9 * 3);
  });
});

describe('R119: footnotes as GitHub draws them', () => {
  test('a definition nothing refers to is not drawn, and the file is not refused', async () => {
    const { el } = await open('a\n\n[^x]: hidden on GitHub ZQ7\n');
    expect(el.querySelector('dl')).toBeNull();
    expect(el.textContent).not.toContain('ZQ7');
    expect(el.textContent).toContain('a');
  });

  test('a referenced definition stays where it is; an unreferenced one beside it goes', async () => {
    const { ed, el } = await open('a[^1]\n\n[^1]: shown\n\n[^2]: ZQ7 hidden\n\nend\n');
    expect(shape(ed.doc)).toEqual(['doc', ['paragraph', 'a', 'footnote_reference'], ['footnote_definition', ['paragraph', 'shown']], ['paragraph', 'end']]);
    expect(el.textContent).not.toContain('ZQ7');
  });

  test('a reference inside another definition counts', async () => {
    const { el } = await open('a[^1]\n\n[^1]: see[^2]\n\n[^2]: second\n');
    expect(el.querySelectorAll('dl')).toHaveLength(2);
  });

  test('nested definitions are hoisted to follow the definition that held them, in document order', async () => {
    const md = 'x[^0][^1][^2]\n\n[^0]: zero\n\n    tail of zero\n\n    [^1]: one\n\n        [^2]: two\n\nafter\n';
    const { ed } = await open(md);
    expect(shape(ed.doc)).toEqual(['doc',
      ['paragraph', 'x', 'footnote_reference', 'footnote_reference', 'footnote_reference'],
      ['footnote_definition', ['paragraph', 'zero'], ['paragraph', 'tail of zero']],
      ['footnote_definition', ['paragraph', 'one']],
      ['footnote_definition', ['paragraph', 'two']],
      ['paragraph', 'after'],
    ]);
  });

  test('88 nested definitions are flat: the document is shallow and is drawn', async () => {
    let md = 'x[^0]\n\n';
    for (let i = 0; i < 88; i++) md += ' '.repeat(4 * i) + `[^${i}]: ` + (i < 87 ? `d${i}[^${i + 1}]\n\n` : 'a\n');
    const { el, g, ed } = await open(md);
    expect(el.querySelectorAll('dl').length).toBeGreaterThan(80);
    expect(el.querySelector('dl dl')).toBeNull();
    expect(drawnWeight(ed.doc).depth).toBeLessThan(10);
    expect(g.doc.drawn).toBe(drawnWeight(ed.doc).weight);
  });

  test('an unreferenced definition holding a referenced one: the outer goes, the inner is kept', async () => {
    const { el } = await open('a[^in]\n\n[^out]: ZQ7 outer\n\n    [^in]: inner kept\n');
    expect(el.textContent).not.toContain('ZQ7');
    expect(el.textContent).toContain('inner kept');
  });
});

describe('R125: footnotes as cmark-gfm keeps them', () => {
  const DUPLICATES: Array<[string, string]> = [
    ['the same label twice', 'a[^x]\n\n[^x]: ZQ-FIRST\n\n[^x]: ZQ-SECOND\n'],
    ['labels that differ only in case', 'a[^x]\n\n[^x]: ZQ-FIRST\n\n[^X]: ZQ-SECOND\n'],
    ['labels that fold to the same text (ss and ß)', 'a[^ss]\n\n[^ss]: ZQ-FIRST\n\n[^ß]: ZQ-SECOND\n'],
    ['a duplicate nested in another definition', 'a[^x][^y]\n\n[^x]: ZQ-FIRST\n\n[^y]: other\n\n    [^x]: ZQ-SECOND\n'],
  ];
  test.each(DUPLICATES)('%s: only the first definition is drawn, and the file is not refused', async (_n, md) => {
    const { el } = await open(md);
    expect(el.textContent).toContain('ZQ-FIRST');
    expect(el.textContent).not.toContain('ZQ-SECOND');
  });

  test('a duplicate nested inside the first definition wins (cmark-gfm records a definition when it ends)', async () => {
    const { el, ed } = await open('a[^x]\n\n[^x]: ZQ-OUTER\n\n    [^x]: ZQ-NESTED\n\nafter\n');
    expect(el.textContent).toContain('ZQ-NESTED');
    expect(el.textContent).not.toContain('ZQ-OUTER');
    expect(shape(ed.doc)).toEqual(['doc', ['paragraph', 'a', 'footnote_reference'], ['footnote_definition', ['paragraph', 'ZQ-NESTED']], ['paragraph', 'after']]);
  });

  test('four duplicates of a large definition weigh one definition', async () => {
    const big = 'aא'.repeat(2000);
    const r = await guardInProcess('a[^x]\n\n[^x]: a\n\n' + `[^x]: ${big}\n\n`.repeat(4));
    expect(r.status).toBe('ok');
    if (r.status === 'ok') expect(JSON.stringify(r.doc.doc).split('א').length - 1).toBe(0);
  });

  test('a call in a table cell beyond the header\'s count does not keep its definition', async () => {
    const { el } = await open('| a |\n| - |\n| b | [^x] |\n\n[^x]: ZQ-DEFMARK\n');
    expect(cells(el)).toEqual([1, 1]);
    expect(el.querySelector('dl')).toBeNull();
    expect(el.textContent).not.toContain('ZQ-DEFMARK');
  });

  test('a call in a cell that is drawn still keeps its definition', async () => {
    const { el } = await open('| a | c |\n| - | - |\n| b | [^x] | ![i[^y]](u.png) |\n\n[^x]: ZQ-KEPT\n\n[^y]: ZQ-GONE\n');
    expect(el.textContent).toContain('ZQ-KEPT');
    expect(el.textContent).not.toContain('ZQ-GONE');
  });

  const IMAGES: Array<[string, string]> = [
    ['an inline image', 'See the chart ![Revenue by quarter[^1]](chart.png).\n\n[^1]: ZQ-IMG Source: internal finance data, Q3 2026.\n'],
    ['a reference-style image', 'See ![logo [^n]][l].\n\n[l]: logo.png\n\n[^n]: ZQ-IMG the logo is a trademark.\n'],
    ['a linked badge', '[![badge[^b]](b.svg)](https://e.example)\n\n[^b]: ZQ-IMG build status.\n'],
    ['a label written in another case, with an escaped bracket before it', 'x ![a \\] b [^Note]](i.png)\n\n[^note]: ZQ-IMG folded.\n'],
  ];
  test.each(IMAGES)('a call inside the description of %s keeps its definition drawn', async (_n, md) => {
    const { el } = await open(md);
    expect(el.querySelectorAll('dl')).toHaveLength(1);
    expect(el.textContent).toContain('ZQ-IMG');
  });

  test('an image without a call keeps nothing: the definition beside it is still dropped', async () => {
    const { el } = await open('See ![chart](chart.png) [x] ^1.\n\n[^1]: ZQ-HIDDEN\n');
    expect(el.textContent).not.toContain('ZQ-HIDDEN');
  });

  test('scanning image descriptions is linear: 20,000 images with unclosed calls', async () => {
    const md = '![a [^b](u.png) '.repeat(20_000) + '\n\n[^b]: x\n';
    const t0 = performance.now();
    expect((await guardInProcess(md)).status).toBeDefined();
    expect(performance.now() - t0).toBeLessThan(5000);
  });
});

describe('F-2: a call GitHub trims still keeps its definition', () => {
  // micromark does not take a label with white space at either end as a call, so the tree has only text; cmark-gfm
  // trims it (and matches the definition), so GitHub draws the footnote.
  const TRIMMED: Array<[string, string]> = [
    ['a space before the label', 'Note a[^ x].\n\n[^x]: ZQ-TRIM\n'],
    ['a space after the label', 'Note a[^x ].\n\n[^x]: ZQ-TRIM\n'],
    ['a tab before the label', 'Note a[^\tx].\n\n[^x]: ZQ-TRIM\n'],
    ['spaces both sides, another case', 'Note a[^  X  ].\n\n[^x]: ZQ-TRIM\n'],
    ['a heading', '# Title[^ x]\n\n[^x]: ZQ-TRIM\n'],
    ['a table cell', '| a |\n| - |\n| b[^ x] |\n\n[^x]: ZQ-TRIM\n'],
    ['a list item', '- item[^x ]\n\n[^x]: ZQ-TRIM\n'],
    ['a label broken over two lines of a block quote', '> See[^\n> x]\n\n[^x]: ZQ-TRIM\n'],
    ['a label holding emphasis', 'Note a[^ *x*].\n\n[^*x*]: ZQ-TRIM\n'],
    ['inside another definition', 'a[^1]\n\n[^1]: see[^ x]\n\n[^x]: ZQ-TRIM\n'],
  ];
  test.each(TRIMMED)('%s: the definition is drawn, and the file is not refused', async (_n, md) => {
    const { el } = await open(md);
    expect(el.textContent).toContain('ZQ-TRIM');
  });

  test('a label that is only white space, or a call GitHub does not make, still keeps nothing', async () => {
    for (const md of ['Note a[^ ].\n\n[^x]: ZQ-HIDDEN\n', 'Note a[^ y].\n\n[^x]: ZQ-HIDDEN\n', 'Note a[ ^x].\n\n[^x]: ZQ-HIDDEN\n', '```\n[^x]\n```\n\n[^x]: ZQ-HIDDEN\n']) {
      const { el } = await open(md);
      expect(el.textContent, md).not.toContain('ZQ-HIDDEN');
    }
  });

  test('scanning for calls is linear: 40,000 paragraphs and a single call at the very end', async () => {
    const md = 'para\n\n'.repeat(40_000) + 'end [^ x]\n\n[^x]: kept\n';
    const root = parseMdast(md);
    const t0 = performance.now();
    githubShape(root, md);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(JSON.stringify(root)).toContain('"footnoteDefinition"');
  });
});

describe('F-3: labels are folded as cmark-gfm folds them', () => {
  test('dotless ı and i are two labels: both definitions are drawn', async () => {
    const { el } = await open('See[^i] and[^ı].\n\n[^i]: ZQ-BENIGN\n\n[^ı]: ZQ-HIDDEN\n');
    expect(el.textContent).toContain('ZQ-BENIGN');
    expect(el.textContent).toContain('ZQ-HIDDEN');
    expect(el.querySelectorAll('dl')).toHaveLength(2);
  });

  test.each([
    ['I and i', 'a[^I]\n\n[^I]: ZQ-FIRST\n\n[^i]: ZQ-SECOND\n'],
    ['ı twice', 'a[^ı]\n\n[^ı]: ZQ-FIRST\n\n[^ı]: ZQ-SECOND\n'],
    ['K and the Kelvin sign', 'a[^k]\n\n[^k]: ZQ-FIRST\n\n[^K]: ZQ-SECOND\n'],
    ['σ and final ς', 'a[^aσ]\n\n[^aσ]: ZQ-FIRST\n\n[^aς]: ZQ-SECOND\n'],
  ])('%s are one label: only the first definition is drawn', async (_n, md) => {
    const { el } = await open(md);
    expect(el.textContent).toContain('ZQ-FIRST');
    expect(el.textContent).not.toContain('ZQ-SECOND');
  });

  test('the fold merges two characters only when Unicode case folding does (checked over every code point)', () => {
    const esc = (s: string) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&');
    const apart: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) continue;
      const c = String.fromCodePoint(cp);
      const k = footnoteKey(c);
      // The `iu` flags compare by Unicode simple case folding.
      if (k !== c && [...k].length === 1 && !new RegExp(`^${esc(k)}$`, 'iu').test(c)) apart.push(cp.toString(16));
    }
    expect(apart).toEqual([]);
    expect(footnoteKey('ß')).toBe(footnoteKey('ss'));
    expect(footnoteKey('ı')).not.toBe(footnoteKey('i'));
    expect(footnoteKey('İ')).not.toBe(footnoteKey('i'));
  });
});

describe('R120: weights and depth match what is drawn', () => {
  const EXACT: Array<[string, string]> = [
    ['soft line breaks', 'a\nb\nc\n'],
  ];
  // The trailing separator image is Chromium's alone (the e2e counts the DOM there), and marks are counted per node
  // where ProseMirror draws one element for neighbours that share a mark, so these may weigh a little more here.
  const AT_LEAST: Array<[string, string, number]> = [
    ['soft breaks inside emphasis', '*a\nb*\n', 2],
    ['a marked footnote reference', 'a **[^1]**\n\n[^1]: b\n', 1],
    ['marked inline HTML', 'a [~~<b>~~](https://e.example/1) [~~<i>~~](https://e.example/2) c\n', 2],
    ['a linked image', '[![x](https://e.example/i.png)](https://e.example) after\n', 1],
    ['an image that starts the paragraph', '![x](https://e.example/i.png) after\n', 1],
    ['adjacent images', 'a ![x](https://e.example/i.png)![y](https://e.example/j.png)\n', 2],
    ['adjacent inline HTML', 'a<b><i><u>\n', 2],
    ['adjacent footnote references', 'a[^1][^2]\n\n[^1]: b\n\n[^2]: c\n', 2],
    ['a hard break that starts a line of breaks', 'a\\\n\\\nb\n', 2],
  ];
  test.each(EXACT)('%s: the weight is exactly what is drawn', async (_n, md) => {
    const { ed, g } = await open(md);
    expect(g.doc.drawn).toBe(1 + domNodes(ed.view.dom));
  });
  test.each(AT_LEAST)('%s: the weight is at least what is drawn, and within its slack', async (_n, md, slack) => {
    const { ed, g } = await open(md);
    const drawn = 1 + domNodes(ed.view.dom);
    expect(g.doc.drawn).toBeGreaterThanOrEqual(drawn);
    expect(g.doc.drawn - drawn).toBeLessThanOrEqual(slack);
  });

  const DEPTHS: Array<[string, string]> = [
    ['a paragraph', 'a\n'],
    ['marks nest', '[***a***](https://e.example)\n'],
    ['nested lists', '- a\n  - b\n    - c\n      1. d\n'],
    ['nested quotes', '> > > > a\n'],
    ['a table', '| a |\n| - |\n| b |\n'],
    ['an alert', '> [!NOTE]\n> a\n'],
    ['a footnote definition in a quote', 'a[^1]\n\n> [^1]: b\n'],
    ['a fence in a list', '- a\n\n  ```\n  x\n  ```\n'],
    ['a math chip in a quote', '> $$\n> a\n> $$\n'],
    ['a Mermaid fence', '```mermaid\ngraph TD\n```\n'],
    ['front matter', '---\na: 1\n---\n\ntext\n'],
    ['an image in a heading', '# ![x](https://e.example/i.png)\n'],
  ];
  test('a raw HTML chip is counted with its disclosure open (one level more than it draws closed)', async () => {
    const { ed } = await open('- a\n\n  <div ' + 'a'.repeat(30_000) + '>x</div>\n');
    expect(drawnWeight(ed.doc).depth).toBe(domDepth(ed.view.dom) + 1);
  });
  test.each(DEPTHS)('%s: depth is counted in drawn DOM levels', async (_n, md) => {
    const { ed } = await open(md);
    expect(drawnWeight(ed.doc).depth).toBe(domDepth(ed.view.dom));
  });

  // R128: highlighting wraps a code block's text in a span, one level more than the plain block draws.
  test('R128: a fence with a language is counted with the span highlighting draws', async () => {
    const md = '> ```js\n> const a = 1;\n> ```\n';
    const { ed } = await open(md);
    expect(ed.view.dom.querySelector('pre code span[class^="hljs-"]')).not.toBeNull();
    // the Worker's count, made on the document before it is highlighted, is the depth the highlighted document draws
    const counted = parseChecked(await createDocParser(), md);
    expect(counted.ok && counted.depth).toBe(domDepth(ed.view.dom));
    const quoted = (quotes: number) => '>'.repeat(quotes) + ' ```js\n' + '>'.repeat(quotes) + ' const a = 1;\n' + '>'.repeat(quotes) + ' ```\n';
    const at = await open(quoted(MAX_DOC_DEPTH - 4));
    expect(domDepth(at.ed.view.dom)).toBe(MAX_DOC_DEPTH);
    expect((await guardInProcess(quoted(MAX_DOC_DEPTH - 3))).status).toBe('too_complex'); // it would draw 81 levels
    // without a language nothing is highlighted, and the block is counted as it was
    expect((await guardInProcess(quoted(MAX_DOC_DEPTH - 3).replace('```js', '```'))).status).toBe('ok');
  });

  test('a previewed raw HTML block is never deeper than the cap: deep previews in deep containers are not cleared', async () => {
    const deep = '<div>'.repeat(60) + 'x' + '</div>'.repeat(60);
    const top = await open(deep + '\n');
    expect(top.el.querySelector('[data-role="html-preview"]')).not.toBeNull();
    expect(domDepth(top.ed.view.dom)).toBeLessThanOrEqual(MAX_DOC_DEPTH);
    const nested = await open('> '.repeat(Math.max(1, MAX_DOC_DEPTH - 20)) + deep + '\n');
    expect(nested.el.querySelector('[data-role="html-preview"]')).toBeNull();
    expect(domDepth(nested.ed.view.dom)).toBeLessThanOrEqual(MAX_DOC_DEPTH);
  });

  test('nesting past the cap is too complex, for lists, quotes and footnotes in quotes alike', async () => {
    expect((await guardInProcess('- '.repeat(MAX_DOC_DEPTH) + 'a\n')).status).toBe('too_complex');
    expect((await guardInProcess('>'.repeat(MAX_DOC_DEPTH) + ' a\n')).status).toBe('too_complex');
    expect((await guardInProcess('>'.repeat(10) + ' a\n')).status).toBe('ok');
  });
});

describe('folded minors', () => {
  test('alignment is a validated data attribute styled by the stylesheet, never a style attribute', async () => {
    const { el } = await open('| a | b | c |\n| :- | :-: | -: |\n| d | e | f |\n');
    expect(Array.from(el.querySelectorAll('th, td'), (c) => c.getAttribute('data-align'))).toEqual(['left', 'center', 'right', 'left', 'center', 'right']);
    expect(el.querySelector('[style]')).toBeNull();
  });

  const table = (alignment: unknown): DocJson => ({ type: 'doc', content: [{ type: 'table', content: [
    { type: 'table_header_row', content: [{ type: 'table_header', attrs: { alignment } as never, content: [{ type: 'paragraph' }] }] },
    { type: 'table_row', content: [{ type: 'table_cell', attrs: { alignment: 'left' }, content: [{ type: 'paragraph' }] }] },
  ] }] });
  test.each(['left; position: fixed; inset: 0', 'justify', 7, ''])('alignment %j is refused when the document is checked', async (alignment) => {
    await expect(openJson('x\n', table(alignment))).rejects.toBeDefined();
  });
  test.each(['left', 'center', 'right', null])('alignment %j is accepted', async (alignment) => {
    const g = await guarded('| a |\n| - |\n| b |\n');
    const el = document.createElement('div');
    document.body.append(el);
    const ed = await createReviewEditor(el, { doc: { ...g.doc, doc: table(alignment) } as GuardedText, theme: 'light', mermaid: { render: async () => 'error' } });
    opened.push(ed);
    expect(el.querySelector('th')!.hasAttribute('style')).toBe(false);
  });

  const list = (order: unknown): DocJson => ({ type: 'doc', content: [{ type: 'ordered_list', attrs: { order, spread: false } as never, content: [{ type: 'list_item', content: [{ type: 'paragraph' }] }] }] });
  test.each([-1, 1.5, 1_000_000_000, Number.MAX_SAFE_INTEGER, '3'])('list order %j is refused', async (order) => {
    await expect(openJson('x\n', list(order))).rejects.toBeDefined();
  });
  test('a nine-digit list start is drawn', async () => {
    const { el } = await open('999999999. a\n');
    expect(el.querySelector('ol')!.getAttribute('start')).toBe('999999999');
  });

  test('with CR-only line endings an alert is an alert', async () => {
    const parse = await createDocParser();
    expect(shape(parse('> [!NOTE]\r> ZQ8 text\r'))).toEqual(['doc', ['alert', ['paragraph', 'ZQ8 text']]]);
    expect(shape(parse('>\r> [!WARNING]\r> ZQ8 text\r'))).toEqual(['doc', ['alert', ['paragraph', 'ZQ8 text']]]);
  });
});

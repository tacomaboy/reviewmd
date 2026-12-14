import { beforeAll, describe, expect, test } from 'vitest';
import { analyzeSource, parseMdast } from './source';
import { buildSourceMap, lineToPos, locateQuote, locateQuoteMatch, posToLine, renderedQuoteReader, renderedSelectionLines, trimRenderedSelection, type BlockRange } from './sourcemap';
import { splitsPair } from './guard-protocol';
import { parseChecked } from './guard-work';
import { githubShape } from './renderer/github-shape';
import { createDocParser, type DocParser } from './renderer/schema';
import { corpusNames, corpusText } from '../../test/support/corpus.mjs';
let parse: DocParser;

beforeAll(async () => {
  parse = await createDocParser();
});

function build(text: string) {
  const info = analyzeSource(text);
  const root = parseMdast(info.text);
  githubShape(root, info.text); // as the parse Worker does (R119, R125): the tree is shaped as GitHub draws it before it is mapped
  const doc = parse(info.text);
  return { info, root, doc, map: buildSourceMap(info, root, doc) };
}

function walk(blocks: BlockRange[], fn: (b: BlockRange) => void) {
  for (const b of blocks) {
    fn(b);
    if (b.children) walk(b.children, fn);
  }
}

const corpusFiles = corpusNames();

function checkNoOverlap(blocks: BlockRange[]) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    expect(b.from).toBeLessThan(b.to);
    expect(b.startLine).toBeLessThanOrEqual(b.endLine);
    if (i > 0) {
      expect(b.from).toBeGreaterThanOrEqual(blocks[i - 1].to);
      expect(b.pmPos).toBeGreaterThanOrEqual(blocks[i - 1].pmPos + blocks[i - 1].pmSize);
    }
    if (b.children) {
      for (const c of b.children) {
        expect(c.from).toBeGreaterThanOrEqual(b.from);
        expect(c.to).toBeLessThanOrEqual(b.to);
        expect(c.pmPos).toBeGreaterThan(b.pmPos);
        expect(c.pmPos + c.pmSize).toBeLessThanOrEqual(b.pmPos + b.pmSize);
      }
      checkNoOverlap(b.children);
    }
  }
}

describe('document parser (schema)', () => {
  test('front matter, raw HTML, alert, mermaid and block math become source-preserving nodes', () => {
    const md = '---\ntitle: T\n---\n\n<div>raw</div>\n\n> [!NOTE]\n> careful\n\n```mermaid\ngraph TD; A-->B\n```\n\n$$\nx^2\n$$\n\ntext with <b>inline</b> html and $5 and $10\n';
    const doc = parse(md);
    expect(doc.content.content.map((n) => n.type.name)).toEqual(['front_matter', 'html_block', 'alert', 'mermaid', 'math_block', 'paragraph']);
    expect(doc.child(0).attrs.source).toBe('---\ntitle: T\n---');
    expect(doc.child(1).attrs.source).toBe('<div>raw</div>');
    expect(doc.child(2).attrs.kind).toBe('note');
    expect(doc.child(2).textContent).toBe('careful');
    expect(doc.child(3).attrs.source).toBe('```mermaid\ngraph TD; A-->B\n```');
    expect(doc.child(4).attrs.source).toBe('$$\nx^2\n$$');
    expect(doc.child(5).textContent).toContain('$5 and $10');
  });

  test('a plain blockquote that is not an alert stays a blockquote', () => {
    expect(parse('> [!UNKNOWN]\n> hi\n').child(0).type.name).toBe('blockquote');
  });

  test('an alert marker with text after it on the same line is a plain block quote, as on GitHub', () => {
    expect(parse('> [!NOTE] text on the same line\n> more\n').child(0).type.name).toBe('blockquote');
    expect(parse('> [!NOTE]\n> text\n').child(0).type.name).toBe('alert');
    expect(parse('> [!warning]  \n> text\n').child(0).attrs.kind).toBe('warning');
  });
});

describe('buildSourceMap', () => {
  test('every corpus doc maps 1:1 or reports coarse; no block ranges overlap', () => {
    expect(corpusFiles.length).toBeGreaterThanOrEqual(20);
    const coarse: string[] = [];
    for (const f of corpusFiles) {
      const { map, root, doc, info } = build(corpusText(f));
      if (map.coarse) {
        expect(map.blocks).toEqual([]);
        coarse.push(f);
        continue;
      }
      // F-19: a link reference definition draws nothing, so it has no block.
      expect(map.blocks.length, f).toBe(root.children.filter((c) => c.type !== 'definition').length);
      expect(map.blocks.length, f).toBe(doc.childCount);
      checkNoOverlap(map.blocks);
      walk(map.blocks, (b) => {
        expect(b.endLine, f).toBeLessThanOrEqual(info.lineCount);
        expect(b.startLine, f).toBeGreaterThanOrEqual(1);
      });
    }
    // 21 is CR-only. Any other coarse file is a regression (F-19: 20 and 26, whose link definitions the editor drops,
    // map block for block).
    expect(coarse).toEqual(['21-cr-only.md']);
  });

  test('the kitchen sink without link definitions maps block for block (setext headings, nested quote, image, rules)', () => {
    const { map, root, info } = build(corpusText('24-mixed-everything-no-definitions.md'));
    expect(map.coarse).toBe(false);
    expect(root.children.map((c) => c.type)).toEqual(['heading', 'heading', 'heading', 'paragraph', 'thematicBreak', 'thematicBreak', 'blockquote', 'list', 'table']);
    expect(map.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[1, 1], [3, 4], [6, 7], [9, 10], [12, 12], [14, 14], [16, 21], [23, 25], [27, 30]]);
    expect(info.text.slice(map.blocks[1].from, map.blocks[1].to)).toBe('A setext heading\n================');
    // The quote holds a paragraph, a nested quote and a closing paragraph, and the nested quote has its own children.
    const quote = map.blocks[6];
    expect(quote.children?.map((c) => [c.startLine, c.endLine])).toEqual([[16, 16], [18, 19], [21, 21]]);
    expect(quote.children![1].children?.length).toBe(1);
    expect(map.blocks[7].children?.map((c) => c.startLine)).toEqual([23, 24, 25]);
    expect(map.blocks[8].children?.map((c) => c.startLine)).toEqual([27, 29, 30]);
  });

  test('a top-level drop plus add with equal counts is coarse, never a wrong map', () => {
    const info = analyzeSource('# H\n\npara\n');
    const root = parseMdast(info.text);
    const swapped = parse('para\n\n# H\n');
    expect(swapped.childCount).toBe(root.children.length);
    expect(buildSourceMap(info, root, swapped).coarse).toBe(true);
  });

  test('a child whose type does not match its source gets no child ranges', () => {
    const info = analyzeSource('> a\n>\n> b\n');
    const root = parseMdast(info.text);
    expect(buildSourceMap(info, root, parse('> a\n>\n> b\n')).blocks[0].children?.length).toBe(2);
    const mismatched = buildSourceMap(info, root, parse('> # a\n>\n> b\n'));
    expect(mismatched.coarse).toBe(false);
    expect(mismatched.blocks[0].children).toBeUndefined();
  });

  test('CR-only files are coarse', () => {
    const { map } = build(corpusText('21-cr-only.md'));
    expect(map.coarse).toBe(true);
  });

  test('a lone CR inside an LF file is coarse (parser and GitHub would disagree on lines)', () => {
    expect(build('a\nb\rc\n\nd\n').map.coarse).toBe(true);
  });

  test('CRLF and BOM files keep GitHub line numbers', () => {
    const lf = build('# T\n\npara\n\n- a\n- b\n');
    const crlf = build('\uFEFF# T\r\n\r\npara\r\n\r\n- a\r\n- b\r\n');
    expect(crlf.map.coarse).toBe(false);
    expect(crlf.map.blocks.map((b) => [b.startLine, b.endLine])).toEqual(lf.map.blocks.map((b) => [b.startLine, b.endLine]));
    expect(crlf.map.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[1, 1], [3, 3], [5, 6]]);
    expect(crlf.info.text.slice(crlf.map.blocks[1].from, crlf.map.blocks[1].to)).toBe('para');
  });

  test('mdast/PM count mismatch is reported as coarse', () => {
    const info = analyzeSource('a\n\nb\n');
    const root = parseMdast(info.text);
    const doc = parse('a\n');
    expect(buildSourceMap(info, root, doc).coarse).toBe(true);
  });

  test('list items and table rows get child ranges; block quote children too', () => {
    const { map, info } = build('- one\n- two\n  - nested\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n> q1\n>\n> q2\n');
    expect(map.coarse).toBe(false);
    const [list, table, quote] = map.blocks;
    expect(list.children?.map((c) => [c.startLine, c.endLine])).toEqual([[1, 1], [2, 3]]);
    expect(info.text.slice(list.children![1].from, list.children![1].to)).toBe('- two\n  - nested');
    expect(list.children![1].children?.length).toBe(2);
    expect(table.children?.map((c) => c.startLine)).toEqual([5, 7, 8]);
    expect(quote.children?.map((c) => c.startLine)).toEqual([10, 12]);
  });

  test('lineToPos/posToLine round-trip on block starts for every corpus doc', () => {
    for (const f of corpusFiles) {
      const { map, doc } = build(corpusText(f));
      walk(map.blocks, (b) => {
        const pos = lineToPos(map, doc, b.startLine);
        expect(pos, f).not.toBeNull();
        expect(posToLine(map, pos!), `${f} line ${b.startLine}`).toBe(b.startLine);
      });
    }
  });

  test('lineToPos handles blank lines, out-of-range lines and code lines', () => {
    const { map, doc } = build('para\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n');
    expect(lineToPos(map, doc, 0)).toBeNull();
    expect(lineToPos(map, doc, 99)).toBeNull();
    expect(lineToPos(map, doc, 2)).toBe(map.blocks[1].pmPos);
    const code = map.blocks[1];
    const second = lineToPos(map, doc, 5)!;
    expect(doc.textBetween(second, second + 12)).toBe('const b = 2;');
    expect(code.startLine).toBe(3);
    expect(posToLine(map, -1)).toBeNull();
  });

  test('a blank line between blocks maps to the start of the next block, and a trailing blank line to the end of the last block', () => {
    const { map, doc, info } = build('first\n\nsecond\n\n\n');
    expect(info.lineCount).toBe(5);
    expect(map.blocks.map((b) => b.startLine)).toEqual([1, 3]);
    expect(lineToPos(map, doc, 2)).toBe(map.blocks[1].pmPos);
    // lines 4 and 5 come after the last block: its end
    const end = map.blocks[1].pmPos + map.blocks[1].pmSize;
    expect(lineToPos(map, doc, 4)).toBe(end);
    expect(lineToPos(map, doc, 5)).toBe(end);
    expect(lineToPos(map, doc, 6)).toBeNull();
    // a leading blank line goes to the first block
    const lead = build('\n\nonly\n');
    expect(lineToPos(lead.map, lead.doc, 1)).toBe(lead.map.blocks[0].pmPos);
  });

  test('analysing and mapping the largest corpus doc stays under 200 ms', () => {
    const f = corpusFiles.map((n) => ({ n, s: corpusText(n).length })).sort((a, b) => b.s - a.s)[0].n;
    const text = corpusText(f);
    parse(text); // warm up
    const t0 = performance.now();
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    buildSourceMap(info, root, doc);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('locateQuote', () => {
  const text = 'Alpha beta gamma.\n\nsecond paragraph with a repeated word beta here.\n\nthird paragraph\nwrapped over lines with beta again.\n\n' + 'filler\n\n'.repeat(12) + 'far paragraph with unique-far-word.\n';
  const q = (exact: string, prefix = '', suffix = ''): { exact: string; prefix: string; suffix: string } => ({ exact, prefix, suffix });

  test('shares and exhausts the character and candidate budgets', () => {
    const { doc, map } = build('a thing\n');
    const chars = { chars: 3, candidates: 10 };
    expect(locateQuote(doc, map, 1, q('thing'), chars)).toBeNull();
    expect(chars.chars).toBe(0);
    const candidates = { chars: 100, candidates: 1 };
    expect(locateQuote(doc, map, 1, q('thing'), candidates)).toEqual({ from: 3, to: 8 });
    expect(candidates.candidates).toBe(0);
    expect(locateQuote(doc, map, 1, q('thing'), candidates)).toBeNull();
  });

  test('refuses more than 1,000 candidates even when context uniquely identifies one', () => {
    for (const count of [1000, 1001]) {
      const { doc, map } = build(`a${'x'.repeat(count)}!\n`);
      expect(locateQuote(doc, map, 1, q('x', 'a'))).toEqual(count === 1000 ? { from: 2, to: 3 } : null);
    }
  });

  test('counts only the candidates within five lines toward the per-quote cap', () => {
    const text = Array.from({ length: 3000 }, (_, i) => i < 1997 || [2496, 2499, 2502].includes(i) ? 'word' : 'filler').join('\n');
    const { doc, info, map } = build(text);
    const budget = { chars: 3 * text.length, candidates: 2100 };
    const from = info.lineStarts[2499];
    expect(locateQuoteMatch(doc, map, 2500, q('word'), budget)).toEqual({ from: from + 1, to: from + 5, source: { from, to: from + 4 } });
    expect(budget.candidates).toBe(100);
  });

  test('charges alignment for the text it reads in a list block with 500 items', () => {
    const text = Array.from({ length: 500 }, (_, i) => `- item ${i + 1}\n`).join('');
    const { doc, map, info } = build(text);
    // Exercise the parent-block scan used when a list has no child ranges.
    expect(map.blocks[0].children).toHaveLength(500);
    map.blocks[0].children = undefined;
    for (const line of [496, 500]) {
      const exact = `item ${line}`;
      const from = info.lineStarts[line - 1] + 2;
      const match = locateQuoteMatch(doc, map, line, q(exact), { chars: 3 * text.length, candidates: 100 });
      expect(match?.source).toEqual({ from, to: from + exact.length });
    }
  });

  test('a failed alignment leaves the starting offset available for the next textblock', () => {
    const text = '- &eacute;\n' + '- filler\n'.repeat(6) + '- needle\n';
    const { doc, map, info } = build(text);
    map.blocks[0].children = undefined;
    const from = info.lineStarts[7] + 2;
    const match = locateQuoteMatch(doc, map, 8, q('needle'), { chars: 4 * text.length, candidates: 100 });
    expect(match?.source).toEqual({ from, to: from + 6 });
  });

  // Linear work takes about 4x as long on four times the text and quadratic work about 16x; 8x is the midpoint (geometric
  // mean) between them. Each sample runs for at least 40 ms and the two sizes alternate, best of five: 15 calls of
  // 0.2 ms each (3 ms) swung the ratio from 3.4x to 6.8x on CI's runner with no change in the code.
  test.each(['paragraph', 'code block'])('quote search in a %s takes less than eight times as long on four times the text', (kind) => {
    const code = kind === 'code block';
    const inputs = [20_000, 80_000].map((length) => {
      const row = `${'x'.repeat(98)}a${code ? '\n' : ' '}`;
      const body = row.repeat(length / row.length - 1) + 'x'.repeat(98) + 'a!';
      const input = build(code ? `\`\`\`\n${body}\n\`\`\`\n` : body);
      return { ...input, line: code ? input.info.lineCount - 1 : 1 };
    });
    const needle = q('a', '', '!');
    for (const { doc, map, line } of inputs) {
      for (let i = 0; i < 3; i++) {
        const match = locateQuote(doc, map, line, needle);
        expect(match).toEqual({ from: doc.content.size - 3, to: doc.content.size - 2 });
      }
    }
    const sample = ({ doc, map, line }: (typeof inputs)[number]) => {
      const start = performance.now();
      let calls = 0;
      let elapsed: number;
      do {
        locateQuote(doc, map, line, needle);
        calls++;
        elapsed = performance.now() - start;
      } while (elapsed < 40);
      return elapsed / calls;
    };
    const timings = [Infinity, Infinity];
    for (let trial = 0; trial < 5; trial++) inputs.forEach((input, i) => { timings[i] = Math.min(timings[i], sample(input)); });
    const ratio = timings[1] / timings[0];
    console.log(`R137 ${kind} linearity (20k / 80k): ${timings.map((n) => n.toFixed(3)).join(' / ')} ms (${ratio.toFixed(2)}x)`);
    expect(ratio).toBeLessThan(8);
  });

  test('finds the quote on its own line, using prefix/suffix as tie-breakers', () => {
    const { map, doc } = build(text);
    const r = locateQuote(doc, map, 3, q('beta', 'repeated word ', ' here'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('beta');
    expect(doc.textBetween(r.from - 14, r.to + 5)).toBe('repeated word beta here');
    const first = locateQuote(doc, map, 1, q('beta', 'Alpha ', ' gamma'))!;
    expect(first.from).toBeLessThan(r.from);
  });

  test('falls back within ±5 lines, nearest first', () => {
    const { map, doc } = build(text);
    // quote lives on line 3, anchored at line 5 (wrapped para starts at 5)
    const r = locateQuote(doc, map, 5, q('repeated word'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('repeated word');
    // "beta" is on lines 1, 3 and 6; asked from line 7, the one on line 6 is nearest
    const near = locateQuote(doc, map, 7, q('beta'))!;
    expect(doc.textBetween(near.from - 10, near.to)).toContain('with beta');
  });

  test('returns null rather than guessing when the quote is missing or too far away', () => {
    const { map, doc } = build(text);
    expect(locateQuote(doc, map, 3, q('does not appear'))).toBeNull();
    expect(locateQuote(doc, map, 1, q('unique-far-word'))).toBeNull();
    expect(locateQuote(doc, map, 3, q(''))).toBeNull();
  });

  test('coarse maps search the whole document and refuse ambiguous quotes', () => {
    const { map, doc } = build('x beta y\rbeta z\r');
    expect(map.coarse).toBe(true);
    expect(locateQuote(doc, map, 1, q('beta'))).toBeNull();
    const r = locateQuote(doc, map, 1, q('beta', 'x ', ' y'));
    expect(r).not.toBeNull();
  });

  test('returns positions inside inline-formatted text and lists', () => {
    const { map, doc } = build('- item with **bold phrase** inside\n- second item\n');
    const r = locateQuote(doc, map, 1, q('bold phrase inside'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('bold phrase inside');
  });

  // A hard-wrapped paragraph of 20 lines with the phrase on its first and its 18th line.
  const wrapped = Array.from({ length: 20 }, (_, i) => (i === 0 || i === 17 ? `line ${i + 1} mentions the request here` : `line ${i + 1} is filler text`)).join('\n') + '\n';

  test('long wrapped paragraph: the occurrence on the asked line wins, not the first in the block', () => {
    const { map, doc } = build(wrapped);
    const text = doc.child(0).textContent;
    const at18 = 1 + text.lastIndexOf('the request');
    const at1 = 1 + text.indexOf('the request');
    expect(at18).not.toBe(at1);
    expect(locateQuote(doc, map, 18, q('the request'))).toEqual({ from: at18, to: at18 + 'the request'.length });
    expect(locateQuote(doc, map, 1, q('the request'))).toEqual({ from: at1, to: at1 + 'the request'.length });
    // from line 16 only the line-18 one is inside the window, and line 1 is far outside it
    expect(locateQuote(doc, map, 16, q('the request'))).toEqual({ from: at18, to: at18 + 'the request'.length });
    // line 10 is more than 5 lines from both
    expect(locateQuote(doc, map, 10, q('the request'))).toBeNull();
  });

  test('long code block: a match far down inside a block that starts in the window is refused; a near one is found', () => {
    const body = Array.from({ length: 40 }, (_, i) => (i === 36 ? 'const needle = 1;' : `const v${i} = ${i};`)).join('\n');
    const { map, doc } = build(`intro\n\n\`\`\`ts\n${body}\n\`\`\`\n`);
    // fence on line 3, so code line i (0-based) is source line 4 + i; "needle" is on source line 40
    expect(map.blocks[1].startLine).toBe(3);
    expect(locateQuote(doc, map, 3, q('needle'))).toBeNull();
    expect(locateQuote(doc, map, 1, q('needle'))).toBeNull();
    const r = locateQuote(doc, map, 38, q('needle'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('needle');
    expect(locateQuote(doc, map, 50, q('needle'))).toBeNull();
    const near = locateQuote(doc, map, 5, q('v1 '))!;
    expect(doc.textBetween(near.from - 6, near.to)).toBe('const v1 ');
  });

  test('table rows are located by their own line', () => {
    const rows = Array.from({ length: 30 }, (_, i) => `| r${i} | ${i === 3 || i === 27 ? 'dup' : 'x'} |`).join('\n');
    const { map, doc } = build(`| a | b |\n|---|---|\n${rows}\n`);
    // row i is on source line 3 + i: "dup" is on lines 6 and 30
    const r = locateQuote(doc, map, 30, q('dup'))!;
    expect(doc.textBetween(r.from - 12, r.to)).toContain('r27');
    expect(locateQuote(doc, map, 17, q('dup'))).toBeNull();
  });

  test('a true tie between equally near, equally scored matches returns null', () => {
    const { map, doc } = build('alpha target\n\nbeta target\n');
    expect(locateQuote(doc, map, 2, q('target'))).toBeNull();
    // the prefix breaks the tie
    const r = locateQuote(doc, map, 2, q('target', 'beta '))!;
    expect(doc.textBetween(r.from - 5, r.to)).toBe('beta target');
    // being nearer breaks the tie too
    const near = locateQuote(doc, map, 3, q('target'))!;
    expect(doc.textBetween(near.from - 5, near.to)).toBe('beta target');
  });

  test('does not match inside a surrogate pair or in front of a combining mark', () => {
    const { map, doc } = build('café and café and é e\n\nemoji \u{1F600} here\n');
    // the only "cafe" is the one followed by a combining acute accent, so it is not a match
    expect(locateQuote(doc, map, 1, q('cafe'))).toBeNull();
    const e = locateQuote(doc, map, 1, q('e', ' ', ''))!;
    expect(doc.textBetween(e.from - 2, e.to)).toBe('́ e');
    expect(locateQuote(doc, map, 3, q('\ud83d'))).toBeNull();
    expect(locateQuote(doc, map, 3, q('\ude00'))).toBeNull();
    const whole = locateQuote(doc, map, 3, q('\u{1F600}'))!;
    expect(doc.textBetween(whole.from, whole.to)).toBe('\u{1F600}');
  });
});

describe('R125: the source map follows the footnotes GitHub keeps', () => {
  const lineOf = (text: string, marker: string) => text.slice(0, text.indexOf(marker)).split('\n').length;
  const CASES: Array<[string, string, string]> = [
    ['duplicate definitions', 'a[^x]\n\n[^x]: ZQ-FIRST\n\n[^x]: ZQ-SECOND\n\nZQ-AFTER\n', 'ZQ-FIRST'],
    ['a duplicate nested in the first definition', 'a[^x]\n\n[^x]: ZQ-OUTER\n\n    [^x]: ZQ-NESTED\n\nZQ-AFTER\n', 'ZQ-NESTED'],
    ['a call in an excess table cell', '| a |\n| - |\n| b | [^x] |\n\n[^x]: ZQ-GONE\n\nZQ-AFTER\n', 'ZQ-AFTER'],
    ['a call inside an image description', 'See ![chart[^1]](chart.png).\n\n[^1]: ZQ-IMG\n\nZQ-AFTER\n', 'ZQ-IMG'],
  ];
  test.each(CASES)('%s: every drawn block maps to its own lines', (_n, text, marker) => {
    const { map, doc } = build(text);
    expect(map.coarse).toBe(false);
    expect(map.blocks).toHaveLength(doc.childCount);
    for (const m of [marker, 'ZQ-AFTER']) {
      const line = lineOf(text, m);
      const pos = lineToPos(map, doc, line)!;
      expect(doc.textBetween(pos, Math.min(doc.content.size, pos + 40), '\n'), m).toContain(m);
    }
  });
});

describe('Task 21: reading a selection in the rendered view', () => {
  test('a triple-click selection ending at a long code block stays on the paragraph', () => {
    const { doc, map } = build(`one\n\ntwo\n\n\`\`\`text\n${'code\n'.repeat(100)}\`\`\``);
    const from = map.blocks[1].pmPos + 1;
    const codeStart = map.blocks[2].pmPos + 1;
    const trimmed = trimRenderedSelection(doc, from, codeStart);
    expect(trimmed).toEqual({ from, to: from + 'two'.length });
    expect(renderedSelectionLines(map, trimmed!.from, trimmed!.to)).toEqual({ startLine: 3, endLine: 3 });
    expect(renderedQuoteReader(doc)(trimmed!.from, trimmed!.to)).toEqual({ exact: 'two', prefix: '', suffix: '' });
  });

  test('trims both textblock boundaries across wrappers and skips structural-only selections', () => {
    const { doc, map } = build('Opening\n\n> Quoted words\n\nClosing');
    const openingEnd = doc.resolve(1).end();
    const closingStart = map.blocks[2].pmPos + 1;
    const quoteStart = map.blocks[1].pmPos + 2;
    expect(trimRenderedSelection(doc, openingEnd, quoteStart)).toBeNull();
    const trimmed = trimRenderedSelection(doc, openingEnd, closingStart)!;
    expect(trimmed.from).toBe(quoteStart);
    expect(renderedSelectionLines(map, trimmed.from, trimmed.to)).toEqual({ startLine: 3, endLine: 3 });
    expect(renderedQuoteReader(doc)(trimmed.from, trimmed.to).exact).toBe('Quoted words');
  });

  test.each([
    ['second fenced line', '```ts\nconst a = 1;\nconst b = 2;\n```', 'const b', 3],
    ['later paragraph line', 'Opening line\nselected words\nlast line', 'selected', 2],
    ['link text', 'Opening line\n[a link](https://example.org) and more', 'a link', 2],
  ] as const)('maps %s through the real parser', (_name, text, selected, line) => {
    const { doc, map } = build(text);
    const from = doc.firstChild!.textContent.indexOf(selected) + 1;
    expect(doc.textBetween(from, from + selected.length)).toBe(selected);
    expect(renderedSelectionLines(map, from, from + selected.length)).toEqual({ startLine: line, endLine: line });
  });

  test('a selection ending in a block with no literal run uses the end of that block', () => {
    const { doc, map } = build('opening\nselected\n\nbefore &amp;\nafter');
    const from = doc.firstChild!.textContent.indexOf('selected') + 1;
    const to = map.blocks[1].pmPos + 1 + 'before &'.length;
    expect(doc.textBetween(from, to, '\n')).toBe('selected\nbefore &');
    expect(renderedSelectionLines(map, from, to)).toEqual({ startLine: 2, endLine: 5 });
    expect(renderedSelectionLines(map, to - 1, to)).toEqual({ startLine: 4, endLine: 5 });
  });

  // The previous linear lookup, kept here as the reference for the binary search that replaced it.
  function posToLineLinear(map: ReturnType<typeof build>['map'], pos: number): number | null {
    if (map.coarse || pos < 0) return null;
    let found: BlockRange | null = null;
    let level = map.blocks;
    for (;;) {
      const hit = level.find((b) => pos >= b.pmPos && pos < b.pmPos + b.pmSize);
      if (!hit) break;
      found = hit;
      if (!hit.children) break;
      level = hit.children;
    }
    return found ? found.startLine : null;
  }

  test('renderedQuoteReader reads exactly what doc.textBetween reads, and its context is the text around the selection', () => {
    let ranges = 0;
    for (const f of corpusFiles) {
      const { doc } = build(corpusText(f));
      const read = renderedQuoteReader(doc);
      const size = doc.content.size;
      const step = Math.max(1, Math.floor(size / 60));
      for (let from = 0; from < size; from += step) {
        for (const width of [1, 7, 40, 400]) {
          const to = Math.min(size, from + width);
          if (to <= from) continue;
          const q = read(from, to);
          expect(q.exact, `${f} ${from}-${to}`).toBe(doc.textBetween(from, to, '\n'));
          expect(doc.textBetween(Math.max(0, from - 64), from, '\n').endsWith(q.prefix), `${f} prefix ${from}`).toBe(true);
          expect(doc.textBetween(to, Math.min(size, to + 64), '\n').startsWith(q.suffix), `${f} suffix ${to}`).toBe(true);
          expect(q.prefix.length).toBeLessThanOrEqual(32);
          expect(q.suffix.length).toBeLessThanOrEqual(32);
          ranges++;
        }
      }
    }
    expect(ranges).toBeGreaterThan(1000);
    const before = 'a'.repeat(31);
    const after = 'b'.repeat(31);
    const { doc } = build(`😀${before}pick${after}😀`);
    const read = renderedQuoteReader(doc);
    const from = 1 + 2 + before.length;
    expect(read(from, from + 4)).toEqual({ exact: 'pick', prefix: before, suffix: after });
    expect(read(from - 1, from + 5)).toEqual({ exact: 'apickb', prefix: `😀${before.slice(1)}`, suffix: `${after.slice(1)}😀` });
  });

  test('posToLine (binary search) agrees with a linear scan at every position of every corpus file', () => {
    for (const f of corpusFiles) {
      const { doc, map } = build(corpusText(f));
      for (let pos = -1; pos <= doc.content.size + 1; pos++) expect(posToLine(map, pos), `${f} ${pos}`).toBe(posToLineLinear(map, pos));
    }
  });
});

describe('final review: the source map', () => {
  const lines = (blocks: BlockRange[] | undefined) => blocks?.map((b) => [b.startLine, b.endLine]);

  test('F-19: link reference definitions draw nothing, and the blocks around them still map one for one', () => {
    const text = '# Title\n\nSee [the guide][g] and [v1].\n\n[g]: https://example.com/guide\n\n- one\n- two\n\n[v1]: https://example.com/v1\n';
    const { map, doc } = build(text);
    expect(map.coarse).toBe(false);
    expect(lines(map.blocks)).toEqual([[1, 1], [3, 3], [7, 8]]);
    expect(map.blocks.map((b) => b.pmPos)).toEqual([0, doc.child(0).nodeSize, doc.child(0).nodeSize + doc.child(1).nodeSize]);
    // A definition's line is treated like a blank line: the next block's start, or after the last block, its end.
    expect(lineToPos(map, doc, 5)).toBe(map.blocks[2].pmPos);
    expect(lineToPos(map, doc, 10)).toBe(doc.content.size);
    const two = lineToPos(map, doc, 8)!;
    expect(doc.textBetween(two, two + 4, '\n')).toContain('two');
    expect(posToLine(map, two)).toBe(8);
    const see = map.blocks[1].pmPos + 1;
    expect(renderedSelectionLines(map, see, see + 3)).toEqual({ startLine: 3, endLine: 3 });
  });

  test('F-19: definitions inside a list item and a block quote keep their containers\' child ranges', () => {
    const { map } = build('- a\n\n  [x]: https://example.com/x\n\n  b\n\n> q\n>\n> [y]: https://example.com/y\n>\n> r\n');
    expect(map.coarse).toBe(false);
    const [list, quote] = map.blocks;
    expect(lines(list.children![0].children)).toEqual([[1, 1], [5, 5]]);
    expect(lines(quote.children)).toEqual([[7, 7], [11, 11]]);
  });

  test('F-19: the kitchen sink and a Keep a Changelog file map block for block through the Worker\'s pipeline', () => {
    for (const f of ['20-mixed-everything.md', '26-changelog-keepachangelog.md']) {
      const r = parseChecked(parse, corpusText(f));
      expect(r.ok, f).toBe(true);
      if (r.ok) expect(r.map.coarse, f).toBe(false);
    }
    // 20 is 24 with two link definitions at its end: the same blocks on the same source. (In 24 the reference link has
    // no definition, so it is drawn as its literal text and editor positions differ.)
    const source = (blocks: BlockRange[]): unknown => blocks.map((b) => ({ from: b.from, to: b.to, startLine: b.startLine, endLine: b.endLine, children: b.children && source(b.children) }));
    expect(source(build(corpusText('20-mixed-everything.md')).map.blocks)).toEqual(source(build(corpusText('24-mixed-everything-no-definitions.md')).map.blocks));
  });

  test('F-45: a blank line inside a list or block quote maps to the next child, or to the end of the container', () => {
    const list = build('1. a\n\n   more\n\n2. b\n');
    const [first, second] = list.map.blocks[0].children!;
    expect(lineToPos(list.map, list.doc, 2)).toBe(first.children![1].pmPos);
    expect(lineToPos(list.map, list.doc, 4)).toBe(second.pmPos);
    // the line before a blank one ends where the next child starts, so a range over it is not empty
    expect(lineToPos(list.map, list.doc, 4)!).toBeGreaterThan(lineToPos(list.map, list.doc, 3)!);
    const quote = build('> a\n>\n> b\n>\n\nafter\n');
    const q = quote.map.blocks[0];
    expect(q.endLine).toBe(4);
    expect(lineToPos(quote.map, quote.doc, 2)).toBe(q.children![1].pmPos);
    expect(lineToPos(quote.map, quote.doc, 4)).toBe(q.pmPos + q.pmSize - 1);
    expect(lineToPos(quote.map, quote.doc, 5)).toBe(quote.map.blocks[1].pmPos);
  });

  test.each([
    ['at the top level', 'intro\n\n```ts\none\ntwo\nthree\n', 3],
    ['at the top level, with blank lines at the end', '```\none\ntwo\nthree\n\n\n', 1],
    ['inside a list', '- x\n\n  ```\n  one\n  two\n  three\n\nafter\n', 3],
    ['inside a block quote', '> ~~~\n> one\n> two\n> three\n\nafter\n', 1],
  ] as const)('F-46: the lines of a fenced code block with no closing fence %s map to their own code lines', (_name, text, fence) => {
    const { map, doc } = build(text);
    expect(map.coarse).toBe(false);
    ['one', 'two', 'three'].forEach((word, i) => {
      const pos = lineToPos(map, doc, fence + 1 + i)!;
      expect(doc.resolve(pos).parent.type.name, word).toBe('code_block');
      expect(doc.textBetween(pos, pos + word.length), word).toBe(word);
    });
  });

  test('F-46: closed fences and indented code keep their line offsets', () => {
    const { map, doc } = build('```\none\ntwo\n```\n\n    three\n    four\n    five\n');
    for (const [line, word] of [[2, 'one'], [3, 'two'], [7, 'four'], [8, 'five']] as const) {
      const pos = lineToPos(map, doc, line)!;
      expect(doc.textBetween(pos, pos + word.length), word).toBe(word);
    }
    // a block's first line is the block's start
    expect(lineToPos(map, doc, 6)).toBe(map.blocks[1].pmPos);
  });

  test('F-47: an estimated position inside a paragraph never splits a surrogate pair', () => {
    const rocket = '\u{1F680}';
    const one = build(`ab\n${rocket.repeat(10)}`);
    const pos = lineToPos(one.map, one.doc, 2)!;
    expect(splitsPair(one.doc.child(0).textContent, pos - 1)).toBe(false);
    // every line of a hard-wrapped paragraph of emoji, whatever its odd or even prefix
    const text = Array.from({ length: 30 }, (_, i) => `${'a'.repeat(i % 3)}${rocket.repeat(7 + (i % 5))}`).join('\n');
    const { map, doc } = build(text);
    const content = doc.child(0).textContent;
    for (let line = 1; line <= 30; line++) expect(splitsPair(content, lineToPos(map, doc, line)! - 1), `line ${line}`).toBe(false);
  });

  // The previous estimate, which read the two characters with doc.textBetween (a walk from the paragraph's start), kept
  // here as the reference for the child index that replaced it. Only for a document that is one paragraph from line 1.
  function paragraphLinePosLinear({ map, doc }: ReturnType<typeof build>, line: number): number {
    const block = map.blocks[0];
    const node = doc.child(0);
    if (line === block.startLine) return block.pmPos;
    const offset = Math.round(node.content.size * ((line - block.startLine) / (block.endLine - block.startLine + 1)));
    if (offset <= 0 || offset >= node.content.size) return block.pmPos + 1 + offset;
    const leaf = (n: { type: { name: string } }) => (n.type.name === 'hardbreak' ? '\n' : '￼');
    return block.pmPos + 1 + (splitsPair(node.textBetween(offset - 1, offset + 1, undefined, leaf), 1) ? offset + 1 : offset);
  }

  test('F-47, R153: every line of a one-paragraph document maps where the textBetween reading put it', () => {
    const rocket = '\u{1F680}';
    const mixed = [`*${rocket}*${rocket}`, `![i](x.png)${rocket}`, `<b>${rocket}</b>`, `\`${rocket}\`${rocket}`, `[${rocket}](https://e.x)`,
      `${rocket}\\`, `a${rocket}  `, `**a${rocket}**${rocket}`, `a<br>${rocket}${rocket}`];
    const texts = [
      'a\n'.repeat(2_000),
      Array.from({ length: 300 }, (_, i) => `${'a'.repeat(i % 3)}${rocket.repeat(1 + (i % 5))}`).join('\n'),
      Array.from({ length: 300 }, (_, i) => `${'a'.repeat(i % 2)}${mixed[i % mixed.length]}`).join('\n') + '\n',
    ];
    for (const text of texts) {
      const built = build(text);
      expect(built.doc.childCount).toBe(1);
      expect(built.doc.child(0).type.name).toBe('paragraph');
      expect(built.map.blocks[0].startLine).toBe(1);
      for (let line = 1; line <= built.map.blocks[0].endLine; line++) {
        expect(lineToPos(built.map, built.doc, line), `${text.slice(0, 12)} line ${line}`).toBe(paragraphLinePosLinear(built, line));
      }
    }
  });

  // As in R137's quote search: linear work takes about 4x as long on four times the lines and quadratic work about 16x.
  test('R153: mapping every line of one paragraph takes less than eight times as long on four times the lines', () => {
    const inputs = [4_000, 16_000].map((lines) => build('a\n'.repeat(lines)));
    const sample = ({ map, doc }: (typeof inputs)[number]) => {
      const start = performance.now();
      let passes = 0;
      let elapsed: number;
      do {
        for (let line = 1; line <= map.info.lineCount; line++) lineToPos(map, doc, line);
        passes++;
        elapsed = performance.now() - start;
      } while (elapsed < 40);
      return elapsed / passes;
    };
    const timings = [Infinity, Infinity];
    for (let trial = 0; trial < 5; trial++) inputs.forEach((input, i) => { timings[i] = Math.min(timings[i], sample(input)); });
    const ratio = timings[1] / timings[0];
    console.log(`R153 lineToPos linearity (4,000 / 16,000 soft line breaks): ${timings.map((n) => n.toFixed(3)).join(' / ')} ms (${ratio.toFixed(2)}x)`);
    expect(ratio).toBeLessThan(8);
  });

  test('F-48: a file starting with two byte-order marks maps every block to its own lines', () => {
    const { map, info, doc } = build('\uFEFF\uFEFFa\n\nb\n\n```\ncode\n```\n');
    expect(info.text.charCodeAt(0)).toBe(0xfeff);
    expect(map.coarse).toBe(false);
    expect(lines(map.blocks)).toEqual([[1, 1], [3, 3], [5, 7]]);
    expect(map.blocks.map((b) => info.text.slice(b.from, b.to))).toEqual(['a', 'b', '```\ncode\n```']);
    const b = map.blocks[1].pmPos + 1;
    expect(renderedSelectionLines(map, b, b + 1)).toEqual({ startLine: 3, endLine: 3 });
    const code = lineToPos(map, doc, 6)!;
    expect(doc.textBetween(code, code + 4)).toBe('code');
    expect(map.quoteRuns?.map((r) => info.text.slice(r.from, r.from + r.length))).toEqual(['a', 'b', 'code']);
  });
});

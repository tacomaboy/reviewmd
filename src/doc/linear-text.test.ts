// R122: the Markdown parser does no quadratic work on a long paragraph (linear-text.ts), and the syntax tree it
// builds is exactly the one it built before.
import { afterEach, describe, expect, test, vi } from 'vitest';
import remarkFrontmatter from 'remark-frontmatter';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { corpusNames, corpusText } from '../../test/support/corpus.mjs';
import { createDocParser } from './renderer/schema';
import { parseMdast, REMARK_MATH_OPTIONS } from './source';

afterEach(() => vi.restoreAllMocks());

/** The parser as it was: the same plugins, without the linear-text plugin. */
const reference = (text: string) => unified().use(remarkParse).use(remarkFrontmatter, ['yaml']).use(remarkGfm).use(remarkMath, REMARK_MATH_OPTIONS).parse(text);

/**
 * How many array entries `work` moves by splicing: for each `array.splice(start, ...)`, the entries after `start`.
 * micromark's merge of neighbouring text tokens splices the middle of a paragraph's whole event list once per line.
 */
function movedBySplices(work: () => unknown): number {
  let moved = 0;
  const original = Array.prototype.splice;
  vi.spyOn(Array.prototype, 'splice').mockImplementation(function (this: unknown[], ...args: unknown[]) {
    const from = typeof args[0] === 'number' ? args[0] : 0;
    const start = Math.min(this.length, from < 0 ? Math.max(0, this.length + from) : from);
    moved += this.length - start;
    return (original as (...a: unknown[]) => unknown[]).apply(this, args);
  });
  try { work(); } finally { vi.restoreAllMocks(); }
  return moved;
}
const lines = (line: string, n: number) => line.repeat(n);
const SHAPES: Array<[string, string]> = [
  ['lines of two words', 'aaaa aaaa\n'],
  ['lines with a stray &', 'a & b\n'],
  ['lines with a stray !, < and ]', 'a ! b < c ] d\n'],
  ['lines with a stray backslash', 'a \\ b\n'],
];

// R128: what this fixes is the merging of neighbouring text tokens. It is counted here in entries moved by splices; that
// count says nothing about the parser's other quadratic work (see linear-text.ts), which is why a line with a stray `]`
// passes this test and is still slow.
describe('R122: merging the text tokens of one long paragraph costs the parser linear work', () => {
  // Quadratic work moves four times as much for twice the lines (measured before the fix: 3.9 to 4.0 times).
  // 30 s: this counts work, not time, and the stray `]` shape's other (accepted) parser cost took 9.5 s in a loaded full run.
  test.each(SHAPES)('%s: twice the lines, about twice the entries moved by splices (not four times)', (_name, line) => {
    const at = (n: number) => movedBySplices(() => parseMdast(lines(line, n)));
    expect(at(4000) / at(2000)).toBeLessThan(2.5);
  }, 30_000);

  // R128: strings (titles, addresses, fence info, the text on a `$$` line) merge their tokens the same way. A run of
  // `& ` alone is one token run and could never show it; a failed `&` next to a real reference makes one run each.
  const STRINGS: Array<[string, (n: number) => string]> = [
    ['a link title', (n) => '[a](/b "' + '& &amp; '.repeat(n) + '")\n'],
    ['a definition title', (n) => '[a]\n\n[a]: /b "' + '& &amp; '.repeat(n) + '"\n'],
    ['a link address', (n) => '[a](/' + '&amp;x&y'.repeat(n) + ')\n'],
    ['fence info', (n) => '```x ' + '& &amp; '.repeat(n) + '\ncode\n```\n'],
    ['the text on a $$ line', (n) => '$$ ' + '& &amp; '.repeat(n) + '\nx\n$$\n'],
  ];
  test.each(STRINGS)('%s: twice the length, about twice the entries moved by splices (not four times)', (_name, make) => {
    const at = (n: number) => movedBySplices(() => parseMdast(make(n)));
    expect(at(1024) / at(512)).toBeLessThan(2.5);
  });
  test.each(STRINGS)('%s: the syntax tree is the one the parser built before', (_name, make) => {
    for (const n of [1, 3, 40]) for (const t of endings(make(n))) expect(JSON.stringify(parseMdast(t))).toBe(JSON.stringify(reference(t)));
  });

  test('the same holds for the parser the Worker uses', async () => {
    const parse = await createDocParser();
    const at = (n: number) => movedBySplices(() => parse.withTree(lines('aaaa aaaa\n', n)));
    expect(at(4000) / at(2000)).toBeLessThan(2.5);
    const text = lines('aaaa aaaa\n', 2000);
    expect(parse(text).textContent.length).toBe(text.length - 1); // every line, joined by its soft breaks' spaces
  });

});

const CASES: Record<string, string> = {
  autolinks: 'mail a@b.co and x.y+z@example.com, www.example.com/x, http://e.example/a?b=c. And https://x.y_z/w\n',
  words: 'a  \nb\\\nc &amp; d & e &x; f < g <b> h <!-- c --> i\n',
  marks: '*a* **b** _c_ __d__ ~~e~~ `f` ``g` h`` [i](j "k & l") ![m](n) [o][p] [q] ] [ ) ( !x !\n\n[p]: /p "t \\& u & v"\n',
  edges: 'x\n y\n\tz  \nw \n& \n&\n\\\n\\a\n`\n``a\n<\n<a\n$ $$x$$ $\n1. a.b_c-d+e/f 1a a1 _a_b_ a_b_c\n',
  table: '| a & b | c ] d |\n| - | - |\n| e `f | g \\| h |\n',
  footnotes: 'a[^1] b[^x y] c[^2]\n\n[^1]: d & e\n\n[^2]: f\n',
  html: '<div>a & b</div>\n\ntext <span a="b & c">d</span> e\n',
  fences: '```js & info \\x\ncode & more\n```\n\n~~~ a&b\nx\n~~~\n',
  headings: 'a & b\n===\n\n# c & d #\n\n> e & f\n> - g ! h\n',
  unicode: 'é ñ 一 二 & 😀 ! \u0000 x\u00a0y\n',
  brackets: '[]('.repeat(200) + '\n\n' + '![ '.repeat(100) + '\n\n' + '] '.repeat(100) + '\n',
  strays: '& '.repeat(500) + '\n\n' + '&&&&&&&&\n\n' + '\\ '.repeat(100) + '\n',
  math: '$$ a &lt; b\nx\n$$\n\nText $$a & b$$ text\n',
  frontMatter: '---\ntitle: a & b\n---\n\n> [!NOTE]\n> a & b\n',
};
const endings = (text: string) => [text, text.replace(/\n/g, '\r\n'), text.replace(/\n/g, '\r')];
const same = (text: string) => JSON.stringify(parseMdast(text)) === JSON.stringify(reference(text));

describe('R122: the syntax tree is unchanged, positions included', () => {
  test.each(Object.entries(CASES))('%s (with \\n, \\r\\n and \\r line endings)', (_name, text) => {
    for (const t of endings(text)) expect(JSON.stringify(parseMdast(t))).toBe(JSON.stringify(reference(t)));
  });

  test('every corpus document, with each kind of line ending', () => {
    const names = corpusNames();
    expect(names.length).toBeGreaterThan(10);
    for (const name of names) for (const t of endings(corpusText(name))) expect(same(t), name).toBe(true);
  });

  test('R128: 3,000 random titles, addresses, fence infos and $$ lines of references and stray characters', () => {
    const alphabet = ['a', ' ', '&', '&amp;', '&#35;', '&x;', '\\', '\\&', '\\"', '<', '>', '(', ')', '[', ']', '*', '_', '`', '.', '/', ':', '#', 'é', '\t', "'"];
    let seed = 20261208;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const wrap = [(s: string) => `[a](/b "${s}")\n`, (s: string) => `[a]\n\n[a]: /b '${s}'\n`, (s: string) => `[a](<${s}>)\n`, (s: string) => `[a](${s})\n`, (s: string) => '```' + s + '\ncode\n```\n', (s: string) => `$$ ${s}\nx\n$$\n`];
    const different: string[] = [];
    for (let i = 0; i < 3000; i++) {
      let s = '';
      const length = 1 + Math.floor(random() * 24);
      for (let k = 0; k < length; k++) s += alphabet[Math.floor(random() * alphabet.length)];
      const text = wrap[i % wrap.length]!(s);
      if (!same(text)) different.push(text);
    }
    expect(different).toEqual([]);
  }, 120_000);

  test('4,000 random strings of Markdown punctuation and words', () => {
    const alphabet = ['a', 'b', ' ', ' ', '\n', '\n\n', '&', '&amp;', '<', '>', '[', ']', '(', ')', '!', '*', '_', '`', '~', '\\', '@', '.', 'www.', 'http://', ':', '/', '-', '+', '#', '|', '$', '1', '  \n', '\t', 'é', '^', '"', "'"];
    let seed = 20261207;
    const random = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const different: string[] = [];
    for (let i = 0; i < 4000; i++) {
      let s = '';
      const length = 5 + Math.floor(random() * 60);
      for (let k = 0; k < length; k++) s += alphabet[Math.floor(random() * alphabet.length)];
      if (!same(s)) different.push(s);
    }
    expect(different).toEqual([]);
  }, 120_000);
});

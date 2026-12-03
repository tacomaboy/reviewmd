import { NodeType } from '@milkdown/kit/prose/model';
import { describe, expect, test, vi } from 'vitest';
import { checkHighlightPlan, HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, HIGHLIGHT_MAX_RANGES, NODE_BUDGET, SOURCE_SYNTAX_BUDGET_MS, type HighlightPlan } from './guard-protocol';
import { buildHighlightPlan, countNodes, extrasFor, parseChecked, sourceSyntaxCleared } from './guard-work';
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
    expect(SOURCE_SYNTAX_BUDGET_MS).toBe(500);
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

  test('the extras for an ordinary file: a plan, and Source syntax cleared', async () => {
    const md = '# a\n\n' + fence('js', 'let y');
    const x = extrasFor(await parse(md), md);
    expect(x.sourceSyntax).toBe(true);
    expect(x.highlight?.blocks).toHaveLength(1);
  });

  test('Source syntax is only cleared when the Source view parser finishes within 500 ms', () => {
    let t = 0;
    expect(sourceSyntaxCleared('# a\n', () => (t += 100))).toBe(true);
    t = 0;
    expect(sourceSyntaxCleared('# a\n', () => (t += 501))).toBe(false);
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

// R101/R102: what the page will draw is bounded. The Worker counts the nodes (text nodes included, plus the extra text
// nodes highlight marks split code into) and stops highlighting before 30,000 ranges or 60,000 drawn nodes.
describe('node and range budgets (R101, R102)', () => {
  const splitsPair = (s: string, i: number) => i > 0 && i < s.length && /[\uD800-\uDBFF]/.test(s[i - 1]!) && /[\uDC00-\uDFFF]/.test(s[i]!);
  const ranges = (plan: HighlightPlan) => plan.blocks.reduce((n, b) => n + (b?.ranges.length ?? 0), 0);

  test('the budgets are the agreed ones', () => {
    expect(NODE_BUDGET).toBe(60_000);
    expect(HIGHLIGHT_MAX_RANGES).toBe(30_000);
  });

  test('countNodes counts every node the page draws, text nodes included', async () => {
    // doc, heading, "a", paragraph, "para ", "em", hr
    expect(countNodes(await parse('# a\n\npara *em*\n\n---\n'))).toBe(7);
  });

  test('parseChecked reports the node count', async () => {
    const r = parseChecked(await createDocParser(), '# a\n\nb\n');
    expect(r.ok && r.nodes).toBe(5);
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

  test('highlighting stops before the drawn nodes would pass 60,000', async () => {
    const small = await parse('a\n\n'.repeat(10) + fence('json', '1,1,1,1,1,1,1,1,1,1'));
    expect(buildHighlightPlan(small).blocks[0]).not.toBeNull();
    const near = await parse('a\n\n'.repeat(29_995) + fence('json', '1,1,1,1,1,1,1,1,1,1'));
    expect(countNodes(near)).toBe(1 + 29_995 * 2 + 2); // doc, paragraphs and their text, the code block and its text
    expect(buildHighlightPlan(near).blocks[0]).toBeNull();
  });
});

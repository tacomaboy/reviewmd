import { NodeType } from '@milkdown/kit/prose/model';
import { describe, expect, test, vi } from 'vitest';
import { checkHighlightPlan, HIGHLIGHT_BLOCK_CHARS, HIGHLIGHT_DOC_CHARS, HIGHLIGHT_LINE_CHARS, SOURCE_SYNTAX_BUDGET_MS, type HighlightPlan } from './guard-protocol';
import { buildHighlightPlan, extrasFor, parseChecked, sourceSyntaxCleared } from './guard-work';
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
    expect(checkHighlightPlan(plan, [18, 5, 16])).toBe(true);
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
    const body = ('let a = 1;\n').repeat(1727).slice(0, 19_000);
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

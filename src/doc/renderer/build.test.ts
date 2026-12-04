// @vitest-environment happy-dom
// R101: the document is built once, linearly. Highlighting is an `hljs` mark inside code blocks, heading ids are node
// attributes, and nothing draws a document-wide DecorationSet (DecorationSet.create was O(blocks × decorations)).
import { DecorationSet } from '@milkdown/kit/prose/view';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { HighlightPlan } from '../guard-protocol';
import type { GuardedText } from '../parse-guard';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from './editor';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); vi.restoreAllMocks(); });

async function open(md: string, plan?: HighlightPlan | null) {
  const g = await guarded(md);
  const doc = plan === undefined ? g.doc : ({ ...g.doc, highlight: plan } as GuardedText);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc, theme: 'light', mermaid: { render: async () => 'error' } });
  opened.push(ed);
  return { el, ed };
}
const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';

describe('one linear build (R101)', () => {
  test('highlighting is an hljs mark on the code block text: same text, same positions, spans with the class', async () => {
    const { el, ed } = await open('# t\n\n' + fence('js', 'const x = 1;'));
    let code = ed.doc.child(1);
    expect(code.type.name).toBe('code_block');
    expect(code.textContent).toBe('const x = 1;');
    const marked: Array<[string, string]> = [];
    code.forEach((t) => { for (const m of t.marks) marked.push([t.text ?? '', String(m.attrs.class)]); expect(t.marks.every((m) => m.type.name === 'hljs')).toBe(true); });
    expect(marked).toContainEqual(['const', 'hljs-keyword']);
    expect(marked).toContainEqual(['1', 'hljs-number']);
    expect(el.querySelector('pre code span.hljs-keyword')?.textContent).toBe('const');
    code = ed.view.state.doc.child(1);
    expect(code.nodeSize).toBe('const x = 1;'.length + 2);
  });

  test('the hljs mark cannot be parsed or pasted in, is allowed only inside code blocks, and validates its class', async () => {
    const { ed } = await open('a\n');
    const s = ed.doc.type.schema;
    const hljs = s.marks.hljs!;
    expect(hljs).toBeDefined();
    expect(hljs.spec.parseDOM ?? []).toEqual([]);
    expect(s.nodes.code_block!.allowsMarkType(hljs)).toBe(true);
    for (const n of ['paragraph', 'heading', 'doc', 'blockquote']) expect(s.nodes[n]!.allowsMarkType(hljs), n).toBe(false);
    expect(() => hljs.create({ class: 'hljs-keyword' })).not.toThrow();
    for (const bad of ['x', 'hljs-a b', 'hljs-a" onclick="x', 'hljs-' + 'a'.repeat(41), '']) expect(() => hljs.create({ class: bad }), bad).toThrow();
  });

  test('nothing builds a DecorationSet while the editor is created, and no plugin draws decorations over the document', async () => {
    const create = vi.spyOn(DecorationSet, 'create');
    const { ed } = await open('# a\n\n# a\n\n' + fence('js', 'let y = 2;') + '\n> # quoted\n');
    expect(create).not.toHaveBeenCalled();
    for (const p of ed.view.state.plugins) {
      const d = p.props.decorations?.call(p, ed.view.state);
      if (d) expect((d as DecorationSet).find().length).toBe(0);
    }
  });

  test('heading ids are node attributes (prefixed in the page), GitHub-deduplicated, set while the document is built', async () => {
    const { el, ed } = await open('# a\n\n# a\n\n# a-1\n\n> # q\n\n> [!NOTE]\n> # n\n\n- # in a list\n');
    expect(ed.doc.child(0).attrs.id).toBe('a');
    expect(ed.doc.child(1).attrs.id).toBe('a-1');
    expect(ed.doc.child(2).attrs.id).toBe('a-1-1');
    expect(Array.from(el.querySelectorAll('h1')).map((h) => h.id)).toEqual(['user-content-a', 'user-content-a-1', 'user-content-a-1-1', 'user-content-q', 'user-content-n', 'user-content-in-a-list']);
    expect(new Set(Array.from(el.querySelectorAll('[id]')).map((x) => x.id)).size).toBe(el.querySelectorAll('[id]').length);
  });

  test('build-marks #2: headings inside list items count toward numbering as on GitHub, and get their ids', async () => {
    const { el } = await open('# b\n\n1. # b\n\n# b\n\n- # In list\n\n# In list\n');
    expect(Array.from(el.querySelectorAll('h1')).map((h) => h.id)).toEqual(['user-content-b', 'user-content-b-1', 'user-content-b-2', 'user-content-in-list', 'user-content-in-list-1']);
  });

  test('a fragment link finds its heading through the ids (GitHub numbering, -2 after a literal -1)', async () => {
    const { el } = await open('[go](#a-2)\n\n# a-1\n\n# a\n\n# a\n');
    const hs = el.querySelectorAll('h1');
    expect(Array.from(hs).map((h) => h.id)).toEqual(['user-content-a-1', 'user-content-a', 'user-content-a-2']);
    const scroll = vi.fn();
    (hs[2] as HTMLElement).scrollIntoView = scroll;
    (el.querySelector('[data-fragment]') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledOnce();
  });
});

describe('the page re-applies the plan caps and rejects the whole plan on any violation (R101)', () => {
  const md = fence('js', 'const x = 1;') + '\n' + fence('js', 'let y');
  const marksIn = (ed: ReviewEditor) => { let n = 0; ed.doc.descendants((x) => { n += x.marks.length; }); return n; };

  test('a valid plan is applied', async () => {
    const { ed } = await open(md, { classes: ['hljs-keyword'], blocks: [{ len: 12, ranges: [[0, 5, 0]] }, null] });
    expect(marksIn(ed)).toBe(1);
  });

  test('a boundary inside a surrogate pair rejects the plan', async () => {
    const { ed } = await open(fence('perl', 'my $😀 = 1;'), { classes: ['hljs-variable'], blocks: [{ len: 11, ranges: [[3, 5, 0]] }] });
    expect(marksIn(ed)).toBe(0);
  });

  test('more than 30,000 ranges in the document rejects the plan', async () => {
    const body = 'a'.repeat(15_001 * 2);
    const ranges: Array<[number, number, number]> = [];
    for (let i = 0; i < 30_001; i++) ranges.push([i, i + 1, 0]);
    const { ed } = await open(fence('js', body.slice(0, 15_001)) + '\n' + fence('js', body.slice(0, 15_000)), {
      classes: ['hljs-a'],
      blocks: [{ len: 15_001, ranges: ranges.slice(0, 15_001) }, { len: 15_000, ranges: ranges.slice(15_001).map(([f, t, c]) => [f - 15_001, t - 15_001, c]) }],
    });
    expect(marksIn(ed)).toBe(0);
  });

  test('a highlighted block over 20,000 characters rejects the plan', async () => {
    const { ed } = await open(fence('js', 'a'.repeat(20_001)), { classes: ['hljs-a'], blocks: [{ len: 20_001, ranges: [[0, 1, 0]] }] });
    expect(marksIn(ed)).toBe(0);
  });

  test('more than 200,000 highlighted characters in the document rejects the plan', async () => {
    const block = fence('js', 'a'.repeat(19_000));
    const { ed } = await open(Array.from({ length: 11 }, () => block).join('\n'), { classes: ['hljs-a'], blocks: Array.from({ length: 11 }, () => ({ len: 19_000, ranges: [[0, 1, 0]] as Array<[number, number, number]> })) });
    expect(marksIn(ed)).toBe(0);
  });
});

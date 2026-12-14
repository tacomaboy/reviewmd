// @vitest-environment happy-dom
// R111: the Worker's drawn-element weights are measured against the real node views here, so they cannot drift from what
// the page draws. For each kind: the weight the Worker gives a document is at least the number of DOM nodes (elements and
// text nodes) the editor draws for it, and for documents of one kind it is exactly that number.
import { afterEach, describe, expect, test } from 'vitest';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type MermaidRenderer, type ReviewEditor } from './editor';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

function domNodes(root: Node): number {
  let n = 0;
  const walk = (x: Node) => { for (const c of Array.from(x.childNodes)) { n++; walk(c); } };
  walk(root);
  return n;
}

/** The weight the Worker gave the document (previews included), and what the page drew for it. */
async function measure(md: string, mermaid: MermaidRenderer = { render: async () => 'error' }): Promise<{ weight: number; drawn: number }> {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid });
  opened.push(ed);
  await new Promise((r) => setTimeout(r, 0)); // Mermaid's fallback is drawn after the renderer answers
  // the document's own element counts too: it is the editor's root
  return { weight: g.doc.weight, drawn: 1 + domNodes(ed.view.dom) };
}

const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const KINDS: Array<[string, string]> = [
  ['empty headings', '#\n'.repeat(5)],
  ['headings', '# a\n'.repeat(5)],
  ['paragraphs', 'a\n\n'.repeat(5)],
  ['emphasis and links', '*a* **b** ~~c~~ `d` [e](https://example.com) [*f*](https://example.com)\n'],
  ['hard breaks', 'a  \nb\\\nc\n'],
  ['inline HTML', 'a <b>x</b> c\n'],
  ['block quotes', '> a\n\n'.repeat(3)],
  ['alerts', '> [!NOTE]\n> a\n\n'.repeat(3)],
  ['lists', '- a\n- b\n\n1. c\n2. d\n'],
  ['task lists', '- [ ] a\n- [x] b\n'],
  ['rules', '***\n\n'.repeat(3)],
  ['empty fences', fence('', '').repeat(3)],
  ['fences', fence('', 'x').repeat(3)],
  ['highlighted fences', fence('js', 'const a = 1; // b').repeat(3)],
  ['math', '$$\na\n$$\n\n'.repeat(3)],
  ['mermaid', fence('mermaid', 'graph TD').repeat(3)],
  ['empty mermaid', fence('mermaid', '')],
  ['front matter', '---\na: 1\n---\n\ntext\n'],
  ['raw HTML, not previewed', '<div ' + 'a'.repeat(30_000) + '>x</div>\n\n'],
];
// Footnote references are counted with the separator image Chromium adds after an inline node it cannot edit into;
// whether ProseMirror adds it for this view differs between browsers, so the weight may be one more per reference.
// A table also weighs 3 per column for its layout (guard-work.ts), beyond the elements it draws.
// An image (or any inline node that is not text) at the end of a paragraph is counted with that separator too (R120).
const OVER: Array<[string, string, number]> = [
  ['footnotes', 'a[^1]\n\n[^1]: b\n', 1], ['tables', '| a | b |\n| - | - |\n| c | d |\n| e | f |\n', 6],
  ['images', '![a](https://example.com/a.png) ![](https://example.com/b.png)\n', 1],
];

describe('R111: weights match what the node views draw', () => {
  test.each(KINDS)('%s', async (_kind, md) => {
    const { weight, drawn } = await measure(md);
    expect(weight).toBe(drawn);
  });

  test.each(OVER)('%s (at most %i over)', async (_kind, md, slack) => {
    const { weight, drawn } = await measure(md);
    expect(weight).toBeGreaterThanOrEqual(drawn);
    expect(weight - drawn).toBeLessThanOrEqual(slack);
  });

  test('Mermaid fallbacks weigh what they draw, including the button after the cap', async () => {
    let count = 0;
    const mermaid: MermaidRenderer = { render: async () => ++count > 50 ? 'over_limit' : 'error' };
    const { weight, drawn } = await measure(fence('mermaid', 'graph TD').repeat(51), mermaid);
    expect(weight).toBe(drawn);
    expect(weight).toBe(1 + 50 * 7 + 9);
  });

  test('the Mermaid fallback reservation covers the iframe', async () => {
    const mermaid: MermaidRenderer = { render: async (host) => {
      const frame = document.createElement('iframe');
      frame.srcdoc = '';
      host.append(frame);
      return 'rendered';
    } };
    expect(await measure(fence('mermaid', 'graph TD'), mermaid)).toEqual({ weight: 8, drawn: 4 });
  });

  test('a previewed raw HTML block weighs at least what it draws', async () => {
    const { weight, drawn } = await measure('<div align="center"><p>a <b>b</b></p><details><summary>c</summary>d</details></div>\n');
    expect(weight).toBeGreaterThanOrEqual(drawn);
    expect(weight).toBeLessThanOrEqual(drawn + 11); // parse5 counts <html>, <head> and <body> too; the disclosure's source is drawn only when opened (R118)
  });
});

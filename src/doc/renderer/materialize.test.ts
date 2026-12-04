// @vitest-environment happy-dom
// R109: the page builds the editor from the document the Worker sent (Node.fromJSON, then doc.check(), which runs every
// attribute validator), never from Markdown text. A document the schema refuses is never drawn.
import { afterEach, describe, expect, test } from 'vitest';
import type { DocJson } from '../guard-protocol';
import type { GuardedText } from '../parse-guard';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from './editor';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });
const mermaid = { render: async () => 'error' as const };

async function draw(doc: GuardedText) {
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc, theme: 'light', mermaid });
  opened.push(ed);
  return { el, ed };
}

/** The guard's document for `md`, with its JSON swapped for `json` (a test standing in for a misbehaving Worker). */
async function withJson(md: string, json: DocJson): Promise<GuardedText> {
  const g = await guarded(md);
  return { ...g.doc, doc: json } as GuardedText;
}

describe('the editor is built from the Worker\'s document (R109)', () => {
  test('the document drawn is the one the Worker sent, not a parse of the text', async () => {
    const b = await guarded('# B from the Worker\n');
    const a = await guarded('# A in the text\n');
    const { el, ed } = await draw({ ...a.doc, doc: b.doc.doc } as GuardedText);
    expect(el.querySelector('h1')?.textContent).toBe('B from the Worker');
    expect(ed.doc.firstChild?.textContent).toBe('B from the Worker');
  });

  test('the source map is the Worker\'s, with the page\'s own line table', async () => {
    const g = await guarded('# a\n\ntext\n');
    const { ed } = await draw(g.doc);
    expect(ed.sourceMap.blocks).toEqual(g.doc.map.blocks);
    expect(ed.sourceMap.info.lineCount).toBe(3);
  });

  const para = (content: DocJson[]): DocJson => ({ type: 'doc', content: [{ type: 'paragraph', content }] });
  test.each([
    ['a javascript: link', para([{ type: 'text', text: 'x', marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)', title: null } }] }])],
    ['an hljs mark outside a code block', para([{ type: 'text', text: 'x', marks: [{ type: 'hljs', attrs: { class: 'hljs-keyword' } }] }])],
    ['an unknown node', { type: 'doc', content: [{ type: 'iframe' }] }],
    ['an image with a refused address', para([{ type: 'image', attrs: { src: 'javascript:alert(1)', alt: '', title: '' } }])],
    ['a paragraph directly holding a list', { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'bullet_list', content: [] }] }] }],
  ] as Array<[string, DocJson]>)('%s is refused: the editor is not built and nothing is drawn', async (_what, json) => {
    const doc = await withJson('x\n', json);
    const el = document.createElement('div');
    document.body.append(el);
    await expect(createReviewEditor(el, { doc, theme: 'light', mermaid })).rejects.toThrow();
    expect(el.childNodes.length).toBe(0);
  });
});

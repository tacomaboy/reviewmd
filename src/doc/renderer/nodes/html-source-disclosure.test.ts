// @vitest-environment jsdom
// R118: a raw HTML block's source is drawn only on request: it sits in a closed "Show the HTML" disclosure, cleared or
// not, is not in the page until that is opened, and then shows at most the first 20,000 characters.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { describe, expect, test } from 'vitest';
import { htmlClearance } from '../../guard-work';
import { HTML_BLOCK_CHARS } from '../../guard-protocol';
import { createDocParser } from '../schema';
import { htmlBlockView } from './html-block';

type View = { dom: HTMLElement };
const draw = (view: ReturnType<typeof htmlBlockView>, node: PmNode) => (view as unknown as (n: PmNode) => View)(node).dom;
const open = (dom: HTMLElement) => {
  const details = dom.querySelector('details')!;
  details.open = true;
  details.dispatchEvent(new Event('toggle'));
  return details;
};

describe('R118: HTML block source only on request', () => {
  test('a block that is not cleared shows the note and a closed disclosure; its source is not in the page', async () => {
    const big = '<!-- ' + 'aא'.repeat(50_000) + ' -->';
    const doc = (await createDocParser())(big + '\n');
    const dom = draw(htmlBlockView(undefined, () => false), doc.child(0));
    expect(dom.querySelector('[data-role="html-too-complex"]')?.textContent).toContain('Too complex to preview');
    const details = dom.querySelector('details')!;
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')!.textContent).toBe('Show the HTML');
    expect(dom.querySelector('pre')).toBeNull();
    expect(dom.textContent).not.toContain('aא');
  });

  test('opened, it draws at most the first 20,000 characters, then says where the full text is', async () => {
    const big = '<div title="' + 'x'.repeat(30_000) + '">END-MARK</div>';
    const doc = (await createDocParser())(big + '\n');
    const dom = draw(htmlBlockView(undefined, () => false), doc.child(0));
    const details = open(dom);
    const code = details.querySelector('pre code')!;
    expect(code.textContent).toBe(big.slice(0, HTML_BLOCK_CHARS));
    expect(code.textContent!.length).toBe(20_000);
    expect(details.querySelector('[data-role="html-source-cut"]')!.textContent).toMatch(/first 20,000 characters.*Source view/);
    // opening again draws nothing more
    details.open = false;
    details.dispatchEvent(new Event('toggle'));
    open(dom);
    expect(details.querySelectorAll('pre')).toHaveLength(1);
  });

  test('a short block opens to its whole source, with no note', async () => {
    const doc = (await createDocParser())('<p>a</p>\n');
    const dom = draw(htmlBlockView(undefined, () => false), doc.child(0));
    const details = open(dom);
    expect(details.querySelector('pre code')!.textContent).toBe('<p>a</p>');
    expect(details.querySelector('[data-role="html-source-cut"]')).toBeNull();
  });

  test('a cleared block shows its preview and the same closed disclosure', async () => {
    const doc = (await createDocParser())('<p>a <b>b</b></p>\n');
    const dom = draw(htmlBlockView(undefined, () => true), doc.child(0));
    expect(dom.querySelector('[data-role="html-preview"]')!.textContent).toBe('a b');
    expect(dom.querySelector('details')!.open).toBe(false);
    expect(dom.querySelector('pre')).toBeNull();
    expect(open(dom).querySelector('pre code')!.textContent).toBe('<p>a <b>b</b></p>');
  });

  test('a preview that lost text (R117) falls back to the note and the disclosure', async () => {
    const doc = (await createDocParser())('<div><p>Setup.</p><div is="x">PARTIAL-HIDDEN</div></div>\n');
    const dom = draw(htmlBlockView(undefined, () => true), doc.child(0));
    expect(dom.querySelector('[data-role="html-preview"]')).toBeNull();
    expect(dom.querySelector('[data-role="html-too-complex"]')).not.toBeNull();
    expect(open(dom).querySelector('pre code')!.textContent).toContain('PARTIAL-HIDDEN');
  });

  test('R117: the Worker never clears a block whose tree holds a template', async () => {
    const parse = await createDocParser();
    const doc = parse('<div><template>ZQ18 template</template></div>\n\n<div>plain</div>\n\n<table><tr><td><TEMPLATE>x</TEMPLATE></td></tr></table>\n');
    expect(htmlClearance(doc).cleared).toEqual([false, true, false]);
  });
});

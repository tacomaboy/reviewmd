import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { HTML_SANITIZE_BUDGET_MS } from '../../guard-protocol';
import type { LinkContext } from '../../links';
import { sanitizeHtml } from '../../sanitize';
import { chip, sourceBlock } from './chip';

/**
 * A raw HTML block: a labelled chip with a sanitized preview and the original text behind a disclosure. One factory per
 * document (R103, R110): a block is previewed only if the parse Worker cleared it (`previewable`) and the page has spent
 * less than 300 ms on this document's previews so far, counting sanitizing, copying and appending together. Otherwise,
 * or if anything in the preview fails (a frameset document gives no fragment), it shows its source with a plain note.
 */
export function htmlBlockView(links: LinkContext | undefined, previewable: (node: PmNode) => boolean, now: () => number = () => performance.now()): NodeViewConstructor {
  let spent = 0;
  // The document never changes (read-only), so a node drawn again keeps the answer, and the clean copy, it got the first time.
  const decided = new WeakMap<PmNode, DocumentFragment | null>();
  return (node) => {
    const value = String(node.attrs.value);
    const { dom, body } = chip('html_block', 'Raw HTML (a safe preview; your text is kept as written)');
    let box: HTMLElement | null = null;
    try {
      const known = decided.get(node);
      const t0 = known === undefined && previewable(node) && spent < HTML_SANITIZE_BUDGET_MS ? now() : null;
      const clean = known !== undefined ? known : t0 !== null ? sanitizeHtml(value, links) : null;
      if (clean !== null) {
        box = document.createElement('div');
        box.setAttribute('data-role', 'html-preview');
        box.append(clean.cloneNode(true)); // a sanitized DocumentFragment: copied and appended with DOM calls, never written as a string
      }
      if (t0 !== null) spent += now() - t0;
      if (known === undefined) decided.set(node, clean);
    } catch {
      box = null;
      decided.set(node, null);
    }
    if (box !== null) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Show the HTML';
      details.append(summary, sourceBlock(value));
      body.append(box, details);
    } else {
      const note = document.createElement('p');
      note.className = 'muted';
      note.setAttribute('data-role', 'html-too-complex');
      note.textContent = 'Too complex to preview. The HTML is shown as written.';
      body.append(note, sourceBlock(value));
    }
    return { dom, stopEvent: () => true, ignoreMutation: () => true };
  };
}

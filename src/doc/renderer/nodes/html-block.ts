import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { previewBudget } from '../../html-prescan';
import type { LinkContext } from '../../links';
import { sanitizeHtml } from '../../sanitize';
import { chip, sourceBlock } from './chip';

/**
 * A raw HTML block: a labelled chip with a sanitized preview and the original text behind a disclosure. One factory per
 * document: blocks are pre-scanned (R96) in document order, and one that is too long, has a tag with too many attributes,
 * or would take the document past its preview allowance shows its source with a plain note instead of a preview.
 */
export function htmlBlockView(links?: LinkContext): NodeViewConstructor {
  const allow = previewBudget();
  // The document never changes (read-only), so a node drawn again keeps the answer it got the first time.
  const decided = new WeakMap<PmNode, boolean>();
  return (node) => {
    const value = String(node.attrs.value);
    let preview = decided.get(node);
    if (preview === undefined) {
      preview = allow(value);
      decided.set(node, preview);
    }
    const { dom, body } = chip('html_block', 'Raw HTML (a safe preview; your text is kept as written)');
    if (preview) {
      const box = document.createElement('div');
      box.setAttribute('data-role', 'html-preview');
      box.append(sanitizeHtml(value, links)); // a DocumentFragment: appended with DOM calls, never written as a string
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

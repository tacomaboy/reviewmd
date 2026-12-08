import type { Node as PmNode } from '@milkdown/kit/prose/model';
import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { HTML_BLOCK_CHARS, HTML_SANITIZE_BUDGET_MS } from '../../guard-protocol';
import type { LinkContext } from '../../links';
import { sanitizeHtml } from '../../sanitize';
import { chip, sourceBlock } from './chip';

/**
 * The closed "Show the HTML" disclosure (R118). The block's source is not in the page until it is opened, so it costs
 * no layout unless the reader asks; opened, it shows at most the first 20,000 characters, then says where the rest is.
 */
function sourceDisclosure(value: string): HTMLElement {
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Show the HTML';
  details.append(summary);
  let drawn = false;
  details.addEventListener('toggle', () => {
    if (drawn || !details.open) return;
    drawn = true;
    details.append(sourceBlock(value.length > HTML_BLOCK_CHARS ? value.slice(0, HTML_BLOCK_CHARS) : value));
    if (value.length > HTML_BLOCK_CHARS) {
      const cut = document.createElement('p');
      cut.className = 'muted';
      cut.setAttribute('data-role', 'html-source-cut');
      cut.textContent = 'Only the first 20,000 characters are shown here. The full text is in the Source view.';
      details.append(cut);
    }
  });
  return details;
}

/**
 * A raw HTML block: a labelled chip with a sanitized preview, or a plain note when there is none, and the original text
 * behind a closed disclosure either way (R118: GitHub never draws a block's source, so neither does the page until it
 * is asked). One factory per document (R103, R110): a block is previewed only if the parse Worker cleared it
 * (`previewable`) and the page has spent less than 300 ms on this document's previews so far, counting sanitizing (its
 * text check included, R117), copying and appending together. If anything in the preview fails, or the preview would
 * lose text, there is no preview.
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
    if (box !== null) body.append(box, sourceDisclosure(value));
    else {
      const note = document.createElement('p');
      note.className = 'muted';
      note.setAttribute('data-role', 'html-too-complex');
      note.textContent = 'Too complex to preview.';
      body.append(note, sourceDisclosure(value));
    }
    return { dom, stopEvent: () => true, ignoreMutation: () => true };
  };
}

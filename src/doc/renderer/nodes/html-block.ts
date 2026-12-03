import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { sanitizeHtml } from '../../sanitize';
import { chip, sourceBlock } from './chip';

/** A raw HTML block: a labelled chip with a sanitized preview and the original text behind a disclosure. */
export const htmlBlockView: NodeViewConstructor = (node) => {
  const value = String(node.attrs.value);
  const { dom, body } = chip('html_block', 'Raw HTML (a safe preview; your text is kept as written)');
  const preview = document.createElement('div');
  preview.setAttribute('data-role', 'html-preview');
  preview.append(sanitizeHtml(value)); // a DocumentFragment: appended with DOM calls, never written as a string
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'Show the HTML';
  details.append(summary, sourceBlock(value));
  body.append(preview, details);
  return { dom, stopEvent: () => true, ignoreMutation: () => true };
};

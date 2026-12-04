import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { languageOf } from '../../code-blocks';

/**
 * A fenced code block: `<pre><code>` where `<code>` is ProseMirror's content hole, so positions and DOM selections inside
 * code map to the document (R92). Highlighting is not done here: it is `hljs` marks that renderer/build.ts puts on the
 * code text from the parse Worker's checked plan (R101); no decorations. The language is a data attribute (set as an
 * attribute value, never as markup).
 */
export const codeBlockView: NodeViewConstructor = (node) => {
  const dom = document.createElement('pre');
  dom.className = 'rmd-code';
  dom.setAttribute('data-node', 'code_block');
  const lang = languageOf(node.attrs.language);
  if (lang !== null) dom.setAttribute('data-lang', lang);
  const contentDOM = document.createElement('code');
  dom.append(contentDOM);
  return { dom, contentDOM };
};

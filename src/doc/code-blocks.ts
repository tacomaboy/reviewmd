// Code blocks as both sides of the parse guard see them. The Worker plans highlighting over this list and the page
// checks the plan against its own copy, so both must walk the document the same way. No highlighter here.
import type { Node as PmNode } from '@milkdown/kit/prose/model';

const LANG_OK = /^[a-z0-9_+#.-]{1,32}$/i;

/** The language from a fence's info string: its first word, lower case, and only if it looks like a language name. */
export function languageOf(info: unknown): string | null {
  const word = (typeof info === 'string' ? info : '').trim().split(/\s+/)[0] ?? '';
  return LANG_OK.test(word) ? word.toLowerCase() : null;
}

/** Every code block in document order, with its position. Linear. */
export function codeBlocksOf(doc: PmNode): Array<{ node: PmNode; pos: number }> {
  const out: Array<{ node: PmNode; pos: number }> = [];
  doc.descendants((node, pos) => {
    if (node.type.name === 'code_block') {
      out.push({ node, pos });
      return false;
    }
    return node.isTextblock ? false : undefined;
  });
  return out;
}

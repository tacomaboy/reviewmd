import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { common, createLowlight } from 'lowlight';
import { toDom } from 'hast-util-to-dom';

const lowlight = createLowlight(common);
// Highlighting a huge block would stall the page; past this it is shown as plain text.
const MAX_HIGHLIGHT_CHARS = 100_000;
const LANG_OK = /^[a-z0-9_+#.-]{1,32}$/i;

/** The language from a fence's info string: its first word, lower case, and only if it looks like a language name. */
export function languageOf(info: string | null | undefined): string | null {
  const word = (info ?? '').trim().split(/\s+/)[0] ?? '';
  return LANG_OK.test(word) ? word.toLowerCase() : null;
}

/**
 * Puts the code into `target`: highlighted spans when the language is known, plain text otherwise. The highlighter's
 * syntax tree is turned into DOM nodes by hast-util-to-dom, so no HTML string is ever built or parsed. Returns whether it highlighted.
 */
export function highlightInto(target: HTMLElement, code: string, info: string | null | undefined): boolean {
  const lang = languageOf(info);
  if (lang !== null && code.length <= MAX_HIGHLIGHT_CHARS && lowlight.registered(lang)) {
    try {
      const tree = lowlight.highlight(lang, code);
      target.replaceChildren(toDom(tree, { fragment: true }) as DocumentFragment);
      return true;
    } catch {
      /* fall through to plain text */
    }
  }
  target.textContent = code;
  return false;
}

/** A fenced code block: a pre with the highlighted code. The language is a data attribute (set as an attribute value, never as markup). */
export const codeBlockView: NodeViewConstructor = (node) => {
  const dom = document.createElement('pre');
  dom.className = 'rmd-code';
  dom.setAttribute('data-node', 'code_block');
  dom.contentEditable = 'false';
  const lang = languageOf(String(node.attrs.language ?? ''));
  if (lang !== null) dom.setAttribute('data-lang', lang);
  const code = document.createElement('code');
  highlightInto(code, node.textContent, String(node.attrs.language ?? ''));
  dom.append(code);
  return { dom, stopEvent: () => true, ignoreMutation: () => true };
};

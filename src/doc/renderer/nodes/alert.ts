import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { ALERT_KINDS } from '../schema';

const TITLES: Record<string, string> = { note: 'Note', tip: 'Tip', important: 'Important', warning: 'Warning', caution: 'Caution' };

/** `> [!NOTE]` and friends: a callout with a title; the content inside stays ordinary blocks. */
export const alertView: NodeViewConstructor = (node) => {
  const kind = (ALERT_KINDS as readonly string[]).includes(String(node.attrs.kind)) ? String(node.attrs.kind) : 'note';
  const dom = document.createElement('div');
  dom.className = 'rmd-alert';
  dom.setAttribute('data-node', 'alert');
  dom.setAttribute('data-kind', kind);
  const title = document.createElement('div');
  title.className = 'rmd-alert-title';
  title.contentEditable = 'false';
  title.textContent = TITLES[kind] ?? 'Note';
  const contentDOM = document.createElement('div');
  contentDOM.className = 'rmd-alert-body';
  dom.append(title, contentDOM);
  return { dom, contentDOM };
};

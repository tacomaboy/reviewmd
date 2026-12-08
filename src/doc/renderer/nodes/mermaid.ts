import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { sourceBlock } from './chip';

/** Draws a diagram into `host`. Implemented by the sandboxed frames (Task 18); until then the app passes a stub that answers 'error'. */
export type MermaidRenderer = {
  render(host: HTMLElement, source: string, theme: 'light' | 'dark'): Promise<'rendered' | 'error' | 'over_limit' | 'timeout'>;
};

/** The renderer until the sandboxed frames exist: every diagram shows as its source. */
export const noMermaid: MermaidRenderer = { render: async () => 'error' };

const NOTES: Record<'error' | 'over_limit' | 'timeout', string> = {
  error: "This diagram couldn't be drawn. Its source is shown instead.",
  over_limit: "This document has too many diagrams to draw them all, so this one's source is shown instead.",
  timeout: 'This diagram took too long to draw. Its source is shown instead.',
};

/**
 * A placeholder handed to the renderer. If the diagram cannot be drawn, its source is shown as code with a plain note.
 * R115: the editor is built off the page, so the renderer is called only once `attached` resolves (its host is then in
 * the page; a frame-based renderer needs that).
 */
export function mermaidView(o: { mermaid: MermaidRenderer; theme: 'light' | 'dark'; attached?: Promise<void> }): NodeViewConstructor {
  return (node) => {
    const source = String(node.attrs.value);
    const dom = document.createElement('div');
    dom.className = 'rmd-mermaid';
    dom.setAttribute('data-node', 'mermaid');
    dom.contentEditable = 'false';
    const host = document.createElement('div');
    host.setAttribute('data-role', 'mermaid-host');
    const status = document.createElement('p');
    status.className = 'muted';
    status.textContent = 'Drawing the diagram…';
    dom.append(host, status);

    let gone = false;
    const fallback = (why: keyof typeof NOTES) => {
      if (gone) return;
      status.remove();
      host.replaceChildren();
      const box = document.createElement('div');
      box.setAttribute('data-role', 'mermaid-fallback');
      const note = document.createElement('p');
      note.className = 'muted';
      note.textContent = NOTES[why];
      box.append(note, sourceBlock(source));
      dom.replaceChildren(box);
    };
    (o.attached ?? Promise.resolve()).then(() => (gone ? 'error' : o.mermaid.render(host, source, o.theme))).then(
      (result) => {
        if (gone) return;
        if (result === 'rendered') status.remove();
        else fallback(result);
      },
      () => fallback('error'),
    );
    return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: () => { gone = true; } };
  };
}

import type { NodeViewConstructor } from '@milkdown/kit/prose/view';
import { sourceBlock } from './chip';

/** Draws a diagram into `host` using a sandboxed frame. */
export type MermaidRenderer = {
  render(host: HTMLElement, source: string, theme: 'light' | 'dark', options?: {
    force?: boolean;
    /** Called if a drawn diagram later fails to draw again. */
    onLost?: () => void;
  }): Promise<'rendered' | 'error' | 'over_limit' | 'timeout'>;
};

/** Shows every diagram as source. */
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
      host.replaceChildren();
      const box = document.createElement('div');
      box.setAttribute('data-role', 'mermaid-fallback');
      const note = document.createElement('p');
      note.className = 'muted';
      note.textContent = NOTES[why];
      box.append(note);
      if (why === 'over_limit') {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Draw this diagram';
        button.addEventListener('click', () => {
          if (gone) return;
          dom.replaceChildren(host, status);
          void draw(true);
        }, { once: true });
        box.append(button);
      }
      box.append(sourceBlock(source));
      dom.replaceChildren(box);
    };
    // A drawn diagram that was unloaded and then failed to draw again would leave an empty box.
    const onLost = () => { if (!gone) fallback('error'); };
    const draw = async (force = false) => {
      if (gone) return;
      try {
        const result = await o.mermaid.render(host, source, o.theme, force ? { force: true, onLost } : { onLost });
        if (gone) return;
        if (result === 'rendered') status.remove();
        else fallback(result);
      } catch {
        fallback('error');
      }
    };
    void (o.attached ?? Promise.resolve()).then(() => draw());
    return { dom, stopEvent: () => true, ignoreMutation: () => true, destroy: () => { gone = true; } };
  };
}

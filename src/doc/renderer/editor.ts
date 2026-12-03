// The read-only document editor: Milkdown's parser and ProseMirror's view, with ReviewMD's schema (schema.ts) and node
// views (nodes/*). Not editable in M1. Every piece of text reaches the page through the schema or through DOM calls;
// there is no HTML string anywhere on this path (spec 8.6).
import { defaultValueCtx, Editor, editorViewCtx, editorViewOptionsCtx, rootCtx } from '@milkdown/kit/core';
import { gfm } from '@milkdown/kit/preset/gfm';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { type DecorationSet, DecorationSet as Decorations, type EditorView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';
import { headingSlugs, type LinkContext } from '../links';
import { analyzeSource, parseMdast } from '../source';
import { buildSourceMap, type SourceMap } from '../sourcemap';
import { alertView } from './nodes/alert';
import { codeBlockView } from './nodes/code';
import { frontMatterView, mathBlockView } from './nodes/frontmatter';
import { htmlBlockView } from './nodes/html-block';
import { imageView } from './nodes/image';
import { linkView } from './nodes/link';
import { type MermaidRenderer, mermaidView } from './nodes/mermaid';
import { alertSchema, customNodes, frontMatterSchema, htmlBlockSchema, mathBlockSchema, mermaidSchema, reviewCommonmark, reviewRemark, safeImageSchema, safeLinkSchema } from './schema';
import { codeBlockSchema } from '@milkdown/kit/preset/commonmark';

export type { MermaidRenderer };
export { noMermaid } from './nodes/mermaid';

export type ReviewEditor = {
  view: EditorView;
  doc: PmNode;
  sourceMap: SourceMap;
  /** Replaces the highlights and earmarks drawn over the document (comment ranges, selections). */
  setDecorations(d: DecorationSet): void;
  destroy(): void;
};

export type ReviewEditorOptions = {
  markdown: string;
  theme: 'light' | 'dark';
  mermaid: MermaidRenderer;
  /** Where relative links go: the file on GitHub at the PR's head commit. Without it, relative links are plain text. */
  links?: LinkContext;
};

const decorationsKey = new PluginKey<DecorationSet>('rmd-decorations');

/** Clicking `[x](#some-heading)` scrolls to that heading; it never changes the address bar. */
function scrollToFragment(view: EditorView, fragment: string): void {
  let wanted: string;
  try { wanted = decodeURIComponent(fragment).toLowerCase(); } catch { return; }
  const heads: { pos: number; text: string }[] = [];
  view.state.doc.descendants((n, pos) => {
    if (n.type.name === 'heading') heads.push({ pos, text: n.textContent });
    return n.isBlock && n.type.name !== 'alert' && n.type.name !== 'blockquote' ? false : undefined;
  });
  const slugs = headingSlugs(heads.map((h) => h.text));
  const i = slugs.indexOf(wanted);
  const el = i === -1 ? null : view.nodeDOM(heads[i]!.pos);
  if (el instanceof HTMLElement) el.scrollIntoView({ block: 'start' });
}

/** A fragment link (no href; see nodes/link.ts) was clicked, or Enter or Space was pressed on it: scroll, never navigate. */
function followFragment(view: EditorView, event: Event): boolean {
  const a = event.target instanceof Element ? event.target.closest('[data-fragment]') : null;
  if (!a || !view.dom.contains(a)) return false;
  event.preventDefault();
  scrollToFragment(view, a.getAttribute('data-fragment') ?? '');
  return true;
}

export async function createReviewEditor(el: HTMLElement, o: ReviewEditorOptions): Promise<ReviewEditor> {
  const info = analyzeSource(o.markdown);
  const decorations = $prose(() => new Plugin<DecorationSet>({
    key: decorationsKey,
    state: {
      init: () => Decorations.empty,
      apply: (tr, value) => {
        const next = tr.getMeta(decorationsKey) as DecorationSet | undefined;
        return next ?? value.map(tr.mapping, tr.doc);
      },
    },
    props: {
      decorations: (state) => decorationsKey.getState(state),
      handleDOMEvents: {
        click: (view, event) => followFragment(view, event),
        keydown: (view, event) => (event.key === 'Enter' || event.key === ' ' ? followFragment(view, event) : false),
      },
    },
  }));

  const views = [
    $view(frontMatterSchema.node, () => frontMatterView),
    $view(htmlBlockSchema.node, () => htmlBlockView(o.links)),
    $view(mathBlockSchema.node, () => mathBlockView),
    $view(alertSchema.node, () => alertView),
    $view(mermaidSchema.node, () => mermaidView({ mermaid: o.mermaid, theme: o.theme })),
    $view(codeBlockSchema.node, () => codeBlockView),
    $view(safeImageSchema.node, () => imageView),
    $view(safeLinkSchema.mark, () => linkView(o.links)),
  ];

  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, el);
      ctx.set(defaultValueCtx, info.text);
      ctx.update(editorViewOptionsCtx, (prev) => ({ ...prev, editable: () => false }));
    })
    .use(reviewRemark)
    .use(reviewCommonmark)
    .use(gfm)
    .use(customNodes)
    .use(views)
    .use(decorations);
  await editor.create();

  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  const doc = view.state.doc;
  const sourceMap = buildSourceMap(info, parseMdast(info.text), doc);
  return {
    view,
    doc,
    sourceMap,
    setDecorations: (d) => { view.dispatch(view.state.tr.setMeta(decorationsKey, d)); },
    destroy: () => { void editor.destroy(); },
  };
}

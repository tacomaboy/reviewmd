// The read-only document editor: ProseMirror's view over the document the parse Worker built (R109), with Review-MD's
// schema (schema.ts) and node views (nodes/*). The page never parses Markdown: Milkdown materializes the Worker's JSON
// with Node.fromJSON, and doc.check() (every attribute validator, every content and mark rule) runs before anything is
// drawn; the page then counts the drawn weight itself (R116). Not editable in M1. Every piece of text reaches the page
// through the schema or through DOM calls; there is no HTML string anywhere on this path (spec 8.6).
//
// R115: the editor is built on a holder that is not in the page and attached exactly once, when it is finished. Built in
// the page, every document was laid out twice: ProseMirror reads the selection while it constructs the view (a forced
// layout), then Milkdown moves the view into its own container and ProseMirror's observer reads the selection again (a
// second full layout, on some text far slower than the first). Off the page neither read lays anything out, and the
// browser lays the document out once, in its own rendering step after the attach.
import { defaultValueCtx, Editor, editorStateOptionsCtx, editorViewCtx, editorViewOptionsCtx, rootCtx } from '@milkdown/kit/core';
import { Node as PmNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey, Selection } from '@milkdown/kit/prose/state';
import { type DecorationSet, DecorationSet as Decorations, type EditorView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';
import type { Gateway, PrRef } from '../../../shared/gateway/types';
import { ImageLoader } from '../images';
import type { LinkContext } from '../links';
import type { GuardedText } from '../parse-guard';
import { analyzeSource } from '../source';
import type { SourceMap } from '../sourcemap';
import { htmlBlocksOf } from '../code-blocks';
import { DRAW_BUDGET, MAX_DOC_DEPTH } from '../guard-protocol';
import { drawnWeight } from '../weights';
import { buildDocument, type BuiltDocument } from './build';
import { alertView } from './nodes/alert';
import { codeBlockView } from './nodes/code';
import { frontMatterView, mathBlockView } from './nodes/frontmatter';
import { htmlBlockView } from './nodes/html-block';
import { imageView } from './nodes/image';
import { linkView, markdownFragmentLinks } from './nodes/link';
import { type MermaidRenderer, mermaidView } from './nodes/mermaid';
import {
  alertSchema, customNodes, frontMatterSchema, hljsMarkSchema, hljsOnlyInCode, htmlBlockSchema, mathBlockSchema, mermaidSchema, readOnlyCommonmark,
  readOnlyGfm, reviewRemark, safeImageSchema, safeLinkSchema,
} from './schema';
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
  /**
   * The document as the parse guard handed it over (R95, R109): the Worker's document, its source map, the highlighting
   * plan (checked against this document, caps included; if it does not fit, code stays plain) and which raw HTML blocks
   * were cleared for preview (anything that does not match the document's blocks previews nothing). Nothing else can
   * build the editor.
   */
  doc: GuardedText;
  /** The theme when the editor is built. Later theme changes are CSS only; nothing is rebuilt (R96). Diagrams draw
   * again in a new theme through their renderer (DocumentView calls MermaidFrames.setTheme, §7.14). */
  theme: 'light' | 'dark';
  mermaid: MermaidRenderer;
  /** Where relative links go: the file on GitHub at the PR's head commit. Without it, relative links are plain text. */
  links?: LinkContext;
  /**
   * Task 17: where images come from (with `links`, which names the commit and the file). The editor owns one image loader
   * and destroys it with itself. Without it, nothing is fetched and each image shows its description.
   */
  images?: { gateway: Gateway; pr: PrRef };
};

const decorationsKey = new PluginKey<DecorationSet>('rmd-decorations');
const DOCUMENT_REFUSED = 'The document could not be built';

/**
 * R116: the document the page materialized does not weigh what the Worker said, or is over the drawn-element budget or
 * the depth cap. It is not drawn; DocumentView shows the "too complicated" notice.
 */
export class DocumentTooComplex extends Error {
  constructor() {
    super('The document is too complicated to draw');
    this.name = 'DocumentTooComplex';
  }
}

/**
 * Clicking `[x](#some-heading)` scrolls to that heading; it never changes the address bar. After a plain click (`caret`)
 * the caret goes to the heading first. ProseMirror's mousedown put it in the link, using Selection.modify, and Firefox
 * answers Selection.modify by scrolling the caret into view at its next frame. That frame usually came after this click,
 * and it took the page back to the link (R115, Firefox on CI). With the caret at the heading, that scroll keeps the
 * heading in view. A selection the reader made is kept, and Enter or Space on the link leaves the caret alone: neither
 * goes through that caret.
 */
function scrollToFragment(view: EditorView, headings: ReadonlyMap<string, number>, fragment: string, caret: boolean): void {
  let wanted: string;
  try { wanted = decodeURIComponent(fragment).toLowerCase(); } catch { return; }
  const pos = headings.get(wanted);
  if (pos === undefined) return;
  const el = view.nodeDOM(pos);
  if (!(el instanceof HTMLElement)) return;
  if (caret) view.dispatch(view.state.tr.setSelection(Selection.near(view.state.doc.resolve(pos + 1))));
  el.scrollIntoView({ block: 'start' });
}

/**
 * A Markdown fragment link (no href; see nodes/link.ts) was clicked, or Enter or Space was pressed on it: scroll, never
 * navigate. Only the link mark view's own elements count (N3): anything inside a raw HTML preview, or any other element
 * that merely carries data-fragment, is left alone.
 */
function followFragment(view: EditorView, headings: ReadonlyMap<string, number>, event: Event): boolean {
  const a = event.target instanceof Element ? event.target.closest('[data-fragment]') : null;
  if (!a || !markdownFragmentLinks.has(a) || a.closest('[data-role="html-preview"]') || !view.dom.contains(a)) return false;
  event.preventDefault();
  scrollToFragment(view, headings, a.getAttribute('data-fragment') ?? '', event.type === 'click' && view.state.selection.empty);
  return true;
}

/** The raw HTML blocks the Worker cleared (R103), matched up by walking the document as the Worker did; none if the counts differ. */
function previewableBlocks(doc: PmNode, cleared: boolean[] | null | undefined): WeakSet<PmNode> {
  const out = new WeakSet<PmNode>();
  const blocks = htmlBlocksOf(doc);
  if (!Array.isArray(cleared) || cleared.length !== blocks.length) return out;
  blocks.forEach((node, i) => { if (cleared[i] === true) out.add(node); });
  return out;
}

export async function createReviewEditor(el: HTMLElement, o: ReviewEditorOptions): Promise<ReviewEditor> {
  const guarded = o.doc;
  // R115: everything is built here, off the page; `el` gets the finished editor in one step at the end.
  const holder = document.createElement('div');
  let attach!: () => void;
  const attached = new Promise<void>((resolve) => { attach = resolve; });
  // R101: the Worker's document is finished (highlight marks, heading ids) in one linear pass before the view exists.
  let built: BuiltDocument | null = null;
  let refused: unknown = null;
  let previewable = new WeakSet<PmNode>();
  const headings = () => built?.headings ?? new Map<string, number>();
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
        click: (view, event) => followFragment(view, headings(), event),
        keydown: (view, event) => (event.key === 'Enter' || event.key === ' ' ? followFragment(view, headings(), event) : false),
      },
    },
  }));

  const loader = o.images !== undefined && o.links !== undefined ? new ImageLoader(o.images.gateway, o.images.pr, o.links.headOid, o.links.path) : undefined;
  const views = [
    $view(frontMatterSchema.node, () => frontMatterView),
    $view(htmlBlockSchema.node, () => htmlBlockView(o.links, (node) => previewable.has(node), undefined, loader)),
    $view(mathBlockSchema.node, () => mathBlockView),
    $view(alertSchema.node, () => alertView),
    $view(mermaidSchema.node, () => mermaidView({ mermaid: o.mermaid, theme: o.theme, attached })),
    $view(codeBlockSchema.node, () => codeBlockView),
    $view(safeImageSchema.node, () => imageView(loader)),
    $view(safeLinkSchema.mark, () => linkView(o.links)),
  ];

  const editor = Editor.make()
    .config((ctx) => {
      ctx.set(rootCtx, holder);
      // R109: Milkdown's Markdown parser never runs. Its default value is an empty JSON document, which the state
      // options below replace with the Worker's document, materialized with Node.fromJSON and checked by the schema.
      ctx.set(defaultValueCtx, { type: 'json', value: { type: 'doc', content: [] } });
      ctx.update(editorStateOptionsCtx, (prev) => (options) => {
        const base = prev(options);
        try {
          const doc = PmNode.fromJSON(base.schema!, guarded.doc);
          // Every attribute validator, content rule and mark rule of the schema: a document it refuses is never drawn.
          doc.check();
          // R116: the page's own count of what it is about to draw (pure, linear), against the Worker's and the limits.
          const drawn = drawnWeight(doc);
          if (drawn.weight !== guarded.drawn || drawn.weight > DRAW_BUDGET || drawn.depth > MAX_DOC_DEPTH) throw new DocumentTooComplex();
          built = buildDocument(doc, guarded.highlight);
          previewable = previewableBlocks(built.doc, guarded.html);
          return { ...base, doc: built.doc };
        } catch (e) {
          refused = e; // thrown once the editor exists (a throw here would leave Milkdown waiting forever)
          return base;
        }
      });
      ctx.update(editorViewOptionsCtx, (prev) => ({ ...prev, editable: () => false }));
    })
    .use(reviewRemark)
    .use(readOnlyCommonmark)
    .use(readOnlyGfm)
    .use(customNodes)
    .use(hljsMarkSchema)
    .use(hljsOnlyInCode)
    .use(views)
    .use(decorations);
  let failed: unknown = null;
  try {
    await editor.create();
  } catch (e) {
    failed = e;
  }
  if (failed !== null || refused !== null || built === null) {
    // Fail closed: a document the schema refuses is not shown (DocumentView offers the source instead).
    loader?.destroy();
    await editor.destroy(true).catch(() => {});
    el.replaceChildren();
    throw failed ?? refused ?? new Error(DOCUMENT_REFUSED);
  }

  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  // §7.17: Milkdown marks every editor role="textbox", but this document is read-only, so it is a named document (Task 25).
  view.dom.setAttribute('role', 'document');
  view.dom.setAttribute('aria-label', o.links?.path ?? 'Document');
  // R115: the one attach. Milkdown's container (div.milkdown, holding the view) moves from the holder into the page;
  // nothing here reads layout, so the document is laid out once, when the browser next renders.
  el.replaceChildren(...Array.from(holder.childNodes));
  attach(); // diagrams are handed to their renderer only now that their hosts are in the page
  const doc = view.state.doc;
  // The Worker's source map over the same document (marks and ids do not move positions), with the page's own line table.
  const sourceMap: SourceMap = { ...guarded.map, info: analyzeSource(guarded.text) };
  return {
    view,
    doc,
    sourceMap,
    setDecorations: (d) => { view.dispatch(view.state.tr.setMeta(decorationsKey, d)); },
    destroy: () => { loader?.destroy(); void editor.destroy(); },
  };
}

// The read-only document editor: Milkdown's parser and ProseMirror's view, with ReviewMD's schema (schema.ts) and node
// views (nodes/*). Not editable in M1. Every piece of text reaches the page through the schema or through DOM calls;
// there is no HTML string anywhere on this path (spec 8.6).
import { createTimer, type MilkdownPlugin } from '@milkdown/kit/ctx';
import {
  defaultValueCtx, Editor, editorStateTimerCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, ParserReady, rootCtx, SchemaReady, schemaCtx,
} from '@milkdown/kit/core';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { type DecorationSet, DecorationSet as Decorations, type EditorView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';
import type { HighlightPlan } from '../guard-protocol';
import type { LinkContext } from '../links';
import type { GuardedText } from '../parse-guard';
import { analyzeSource, parseMdast } from '../source';
import { buildSourceMap, type SourceMap } from '../sourcemap';
import { htmlBlocksOf } from '../code-blocks';
import { buildDocument, type BuiltDocument } from './build';
import { alertView } from './nodes/alert';
import { codeBlockView } from './nodes/code';
import { frontMatterView, mathBlockView } from './nodes/frontmatter';
import { htmlBlockView } from './nodes/html-block';
import { imageView } from './nodes/image';
import { linkView, markdownFragmentLinks } from './nodes/link';
import { type MermaidRenderer, mermaidView } from './nodes/mermaid';
import {
  alertSchema, customNodes, DROPPED_CONTENT, frontMatterSchema, hljsMarkSchema, hljsOnlyInCode, htmlBlockSchema, mathBlockSchema, mermaidSchema, readOnlyCommonmark,
  readOnlyGfm, reviewRemark, safeImageSchema, safeLinkSchema, trackDrops,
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
  /** The file's text, as the parse guard handed it over (R95): nothing else can build the editor. */
  markdown: GuardedText;
  /** The theme when the editor is built. Later theme changes are CSS only; nothing is rebuilt (R96). */
  theme: 'light' | 'dark';
  /** The parse Worker's highlighting plan. It is checked against this document, caps included; if it does not fit, code stays plain. */
  highlight?: HighlightPlan | null;
  /** R103: which raw HTML blocks the parse Worker cleared for preview, in document order. Anything that does not match the document's blocks previews nothing. */
  html?: boolean[] | null;
  mermaid: MermaidRenderer;
  /** Where relative links go: the file on GitHub at the PR's head commit. Without it, relative links are plain text. */
  links?: LinkContext;
};

const decorationsKey = new PluginKey<DecorationSet>('rmd-decorations');

/** Clicking `[x](#some-heading)` scrolls to that heading; it never changes the address bar. */
function scrollToFragment(view: EditorView, headings: ReadonlyMap<string, number>, fragment: string): void {
  let wanted: string;
  try { wanted = decodeURIComponent(fragment).toLowerCase(); } catch { return; }
  const pos = headings.get(wanted);
  const el = pos === undefined ? null : view.nodeDOM(pos);
  if (el instanceof HTMLElement) el.scrollIntoView({ block: 'start' });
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
  scrollToFragment(view, headings, a.getAttribute('data-fragment') ?? '');
  return true;
}

const Built = createTimer('ReviewMdDocumentBuilt');

/** The raw HTML blocks the Worker cleared (R103), matched up by walking the document as the Worker did; none if the counts differ. */
function previewableBlocks(doc: PmNode, cleared: boolean[] | null | undefined): WeakSet<PmNode> {
  const out = new WeakSet<PmNode>();
  const blocks = htmlBlocksOf(doc);
  if (!Array.isArray(cleared) || cleared.length !== blocks.length) return out;
  blocks.forEach((node, i) => { if (cleared[i] === true) out.add(node); });
  return out;
}

export async function createReviewEditor(el: HTMLElement, o: ReviewEditorOptions): Promise<ReviewEditor> {
  const info = analyzeSource(o.markdown);
  // R101: the parsed document is finished (highlight marks, heading ids) in one linear pass before the view exists.
  let built: BuiltDocument | null = null;
  let previewable = new WeakSet<PmNode>();
  const headings = () => built?.headings ?? new Map<string, number>();
  const buildOnce: MilkdownPlugin = (ctx) => {
    ctx.record(Built);
    ctx.update(editorStateTimerCtx, (timers) => [...timers, Built]);
    return async () => {
      await ctx.wait(ParserReady);
      const parse = ctx.get(parserCtx);
      ctx.set(parserCtx, ((markdown: string) => {
        built = buildDocument(parse(markdown), o.highlight);
        previewable = previewableBlocks(built.doc, o.html);
        return built.doc;
      }) as typeof parse);
      ctx.done(Built);
      return () => { ctx.clearTimer(Built); };
    };
  };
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

  // R98: count the nodes Milkdown cannot create while it builds this document. Installed as soon as the schema exists,
  // which is before the editor parses its text.
  let drops: ReturnType<typeof trackDrops> | null = null;
  const dropGuard: MilkdownPlugin = (ctx) => async () => {
    await ctx.wait(SchemaReady);
    drops = trackDrops(ctx.get(schemaCtx));
  };

  const views = [
    $view(frontMatterSchema.node, () => frontMatterView),
    $view(htmlBlockSchema.node, () => htmlBlockView(o.links, (node) => previewable.has(node))),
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
    .use(dropGuard)
    .use(reviewRemark)
    .use(readOnlyCommonmark)
    .use(readOnlyGfm)
    .use(customNodes)
    .use(hljsMarkSchema)
    .use(hljsOnlyInCode)
    .use(buildOnce)
    .use(views)
    .use(decorations);
  await editor.create();
  const tracked = drops as ReturnType<typeof trackDrops> | null;
  if (tracked === null || tracked.count() > 0) {
    // Fail closed: a document missing part of its content is not shown (DocumentView offers the source instead).
    await editor.destroy(true);
    el.replaceChildren();
    throw new Error(DROPPED_CONTENT);
  }

  const view = editor.action((ctx) => ctx.get(editorViewCtx));
  const doc = view.state.doc;
  // The source map re-parses the text (linear, but not free): let the page breathe between drawing and that pass, so the
  // two never add up to one long main-thread task (R96, hostile-input.spec.ts).
  await new Promise((r) => setTimeout(r, 0));
  const sourceMap = buildSourceMap(info, parseMdast(info.text), doc);
  return {
    view,
    doc,
    sourceMap,
    setDecorations: (d) => { view.dispatch(view.state.tr.setMeta(decorationsKey, d)); },
    destroy: () => { void editor.destroy(); },
  };
}

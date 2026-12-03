// The read-only document editor: Milkdown's parser and ProseMirror's view, with ReviewMD's schema (schema.ts) and node
// views (nodes/*). Not editable in M1. Every piece of text reaches the page through the schema or through DOM calls;
// there is no HTML string anywhere on this path (spec 8.6).
import type { MilkdownPlugin } from '@milkdown/kit/ctx';
import { defaultValueCtx, Editor, editorViewCtx, editorViewOptionsCtx, rootCtx, SchemaReady, schemaCtx } from '@milkdown/kit/core';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { Plugin, PluginKey } from '@milkdown/kit/prose/state';
import { Decoration, type DecorationSet, DecorationSet as Decorations, type EditorView } from '@milkdown/kit/prose/view';
import { $prose, $view } from '@milkdown/kit/utils';
import { codeBlocksOf } from '../code-blocks';
import { checkHighlightPlan, type HighlightPlan } from '../guard-protocol';
import { headingSlugs, type LinkContext } from '../links';
import type { GuardedText } from '../parse-guard';
import { analyzeSource, parseMdast } from '../source';
import { buildSourceMap, type SourceMap } from '../sourcemap';
import { alertView } from './nodes/alert';
import { codeBlockView } from './nodes/code';
import { frontMatterView, mathBlockView } from './nodes/frontmatter';
import { htmlBlockView } from './nodes/html-block';
import { imageView } from './nodes/image';
import { linkView } from './nodes/link';
import { type MermaidRenderer, mermaidView } from './nodes/mermaid';
import { alertSchema, customNodes, DROPPED_CONTENT, frontMatterSchema, htmlBlockSchema, mathBlockSchema, mermaidSchema, readOnlyCommonmark, readOnlyGfm, reviewRemark, safeImageSchema, safeLinkSchema, trackDrops } from './schema';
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
  /** The parse Worker's highlighting plan. It is checked against this document; if it does not fit, code stays plain. */
  highlight?: HighlightPlan | null;
  mermaid: MermaidRenderer;
  /** Where relative links go: the file on GitHub at the PR's head commit. Without it, relative links are plain text. */
  links?: LinkContext;
};

const decorationsKey = new PluginKey<DecorationSet>('rmd-decorations');
const highlightKey = new PluginKey<DecorationSet>('rmd-highlight');
type HeadingIds = { set: DecorationSet; bySlug: Map<string, number> };
const headingIdsKey = new PluginKey<HeadingIds>('rmd-heading-ids');

/**
 * Heading ids, GitHub-style and computed once in one pass (R96, sweep S4/S13/S15): `user-content-<slug>`, with repeats
 * numbered -1, -2, ... The prefix means no heading can take an id the app uses. Headings at the top level and inside
 * alerts and block quotes, as before (nested-heading targets are a later change).
 */
function headingIds(doc: PmNode): HeadingIds {
  const heads: { pos: number; node: PmNode }[] = [];
  doc.descendants((n, pos) => {
    if (n.type.name === 'heading') heads.push({ pos, node: n });
    return n.isBlock && n.type.name !== 'alert' && n.type.name !== 'blockquote' ? false : undefined;
  });
  const slugs = headingSlugs(heads.map((h) => h.node.textContent));
  const bySlug = new Map<string, number>();
  const decos = heads.map((h, i) => {
    if (!bySlug.has(slugs[i]!)) bySlug.set(slugs[i]!, h.pos);
    return Decoration.node(h.pos, h.pos + h.node.nodeSize, { id: `user-content-${slugs[i]}` });
  });
  return { set: Decorations.create(doc, decos), bySlug };
}

/**
 * The Worker's highlighting plan as inline decorations over the code blocks' text (R92). The plan is checked first,
 * linearly, against this document's own code blocks (count, lengths, ranges, hljs-* class names); if anything does not
 * fit, there is no highlighting at all.
 */
function highlightDecorations(doc: PmNode, plan: HighlightPlan | null | undefined): DecorationSet {
  if (plan === null || plan === undefined) return Decorations.empty;
  const blocks = codeBlocksOf(doc);
  if (!checkHighlightPlan(plan, blocks.map((b) => b.node.content.size))) return Decorations.empty;
  const decos: Decoration[] = [];
  plan.blocks.forEach((b, i) => {
    if (b === null) return;
    const start = blocks[i]!.pos + 1;
    for (const [from, to, c] of b.ranges) decos.push(Decoration.inline(start + from, start + to, { class: plan.classes[c]! }));
  });
  return Decorations.create(doc, decos);
}

/** Clicking `[x](#some-heading)` scrolls to that heading; it never changes the address bar. */
function scrollToFragment(view: EditorView, fragment: string): void {
  let wanted: string;
  try { wanted = decodeURIComponent(fragment).toLowerCase(); } catch { return; }
  const pos = headingIdsKey.getState(view.state)?.bySlug.get(wanted);
  const el = pos === undefined ? null : view.nodeDOM(pos);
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

  const highlight = $prose(() => new Plugin<DecorationSet>({
    key: highlightKey,
    state: {
      init: (_, state) => highlightDecorations(state.doc, o.highlight),
      apply: (tr, value) => (tr.docChanged ? Decorations.empty : value),
    },
    props: { decorations: (state) => highlightKey.getState(state) },
  }));
  const ids = $prose(() => new Plugin<HeadingIds>({
    key: headingIdsKey,
    state: {
      init: (_, state) => headingIds(state.doc),
      apply: (tr, value) => (tr.docChanged ? headingIds(tr.doc) : value),
    },
    props: { decorations: (state) => headingIdsKey.getState(state)?.set },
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
    .use(dropGuard)
    .use(reviewRemark)
    .use(readOnlyCommonmark)
    .use(readOnlyGfm)
    .use(customNodes)
    .use(views)
    .use(highlight)
    .use(ids)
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

// The document schema: Milkdown's commonmark + gfm presets plus Review-MD's source-preserving block nodes.
// Headless on purpose: no editor view, no node views, no DOM. The renderer (Task 16) adds those.
import { Clock, Container, createTimer, Ctx, type MilkdownPlugin } from '@milkdown/kit/ctx';
import {
  commands, config, init, InitReady, keymap, marksCtx, nodesCtx, parser, pasteRule, remarkCtx, remarkPluginsCtx, schema, schemaCtx, schemaTimerCtx, type Editor,
} from '@milkdown/kit/core';
import {
  commonmark, hardbreakClearMarkPlugin, hardbreakFilterPlugin, headingSchema, imageSchema, inlineNodesCursorPlugin, inputRules as commonmarkInputRules,
  keymap as commonmarkKeymap, linkSchema, markInputRules as commonmarkMarkInputRules, orderedListSchema, remarkPreserveEmptyLinePlugin, syncHeadingIdPlugin,
  syncListOrderPlugin,
} from '@milkdown/kit/preset/commonmark';
import {
  autoInsertSpanPlugin, columnResizingPlugin, gfm, inputRules as gfmInputRules, keepTableAlignPlugin, keymap as gfmKeymap,
  markInputRules as gfmMarkInputRules, pasteRules as gfmPasteRules, tableCellSchema, tableEditingPlugin, tableHeaderSchema,
} from '@milkdown/kit/preset/gfm';
import { ParserState } from '@milkdown/kit/transformer';
import type { DOMOutputSpec, Schema } from '@milkdown/kit/prose/model';
import { $markSchema, $nodeSchema } from '@milkdown/kit/utils';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import remarkFrontmatter from 'remark-frontmatter';
import remarkMath from 'remark-math';
import type { Root } from 'mdast';
import { HLJS_CLASS } from '../guard-protocol';
import { remarkLinearText } from '../linear-text';
import { EXTERNAL_REL } from '../links';
import { REMARK_MATH_OPTIONS } from '../source';
import { isAllowedUrl } from '../url';
import { githubShape } from './github-shape';

// Types of mdast nodes we rewrite into our own node types before Milkdown's parser sees them.
type AnyNode = { type: string; value?: string; lang?: string | null; children?: AnyNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

export const ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
// The marker must be the whole first line (R106): GitHub renders `> [!NOTE] text`, and `> [!NOTE] **text**`, as a plain
// block quote. The regular expression sees only the first text node, so a marker at the end of that node also needs the
// node to end the paragraph or be followed by a line break.
// A lone \r ends a line too (a CR-only file is still an alert, as on GitHub).
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r\n?|\n|$)/i;
// Containers whose children are blocks: an HTML node directly inside one is a block, not inline HTML. A blockquote is
// renamed 'alertBlock' before its children are visited, so that name is here too (R98: otherwise the HTML stays inline,
// the alert cannot be built, and Milkdown drops the whole alert).
const FLOW_PARENTS = new Set(['root', 'blockquote', 'alertBlock', 'listItem', 'footnoteDefinition']);

/**
 * Shapes tables and footnotes as GitHub draws them (R119, github-shape.ts), then rewrites front matter, block HTML,
 * mermaid fences, block math and alerts into source-preserving node types.
 */
function remarkReviewMd() {
  return (tree: Root, file: unknown) => {
    const source = String((file as { value?: unknown })?.value ?? '');
    githubShape(tree, source);
    const slice = (n: AnyNode) => {
      const s = n.position?.start.offset;
      const e = n.position?.end.offset;
      return s == null || e == null ? (n.value ?? '') : source.slice(s, e);
    };
    const visit = (node: AnyNode, parent: AnyNode | null, index: number) => {
      const replace = (next: AnyNode) => {
        if (parent?.children) parent.children[index] = next;
      };
      switch (node.type) {
        case 'yaml':
          replace({ type: 'frontMatter', value: node.value ?? '', ...{ source: slice(node) } } as AnyNode);
          return;
        case 'math':
          // `meta` is the text on the opening `$$` line, as the syntax tree has it (character references decoded).
          replace({ type: 'mathBlock', value: node.value ?? '', ...{ meta: (node as AnyNode & { meta?: string | null }).meta ?? '', source: slice(node) } } as AnyNode);
          return;
        case 'inlineMath':
          // Shown as written; a NUL becomes U+FFFD, as it does in every other text the syntax tree holds.
          replace({ type: 'text', value: slice(node).split('\u0000').join('\uFFFD') });
          return;
        case 'code':
          if (node.lang?.toLowerCase() === 'mermaid') {
            replace({ type: 'mermaidBlock', value: node.value ?? '', ...{ source: slice(node) } } as AnyNode);
          }
          return;
        case 'html':
          if (parent && FLOW_PARENTS.has(parent.type)) {
            replace({ type: 'htmlBlock', value: node.value ?? '', ...{ source: slice(node) } } as AnyNode);
          }
          return;
        case 'blockquote': {
          const first = node.children?.[0];
          const text = first?.type === 'paragraph' ? first.children?.[0] : undefined;
          const m = text?.type === 'text' ? ALERT_RE.exec(text.value ?? '') : null;
          const next = first?.children?.[1];
          const wholeLine = m !== null && (/[\r\n]$/.test(m[0]) || next === undefined || next.type === 'break');
          // R113 (drops #6): as on GitHub, only a top-level quote with something after its marker is an alert; a nested
          // or empty one stays a plain quote showing the marker.
          const more = m !== null && ((text!.value ?? '').slice(m[0].length).trim() !== '' || (first!.children?.length ?? 0) > 1 || (node.children?.length ?? 0) > 1);
          if (first && text && m && wholeLine && more && parent?.type === 'root') {
            text.value = (text.value ?? '').slice(m[0].length);
            if (text.value === '') first.children!.shift();
            if (first.children!.length === 0) node.children!.shift();
            if (node.children!.length === 0) node.children!.push({ type: 'paragraph', children: [] });
            node.type = 'alertBlock';
            (node as AnyNode & { kind: string; source: string }).kind = m[1].toLowerCase();
            (node as AnyNode & { source: string }).source = slice(node);
            // The marker line as the syntax tree had it (the reader sees the alert's title in its place).
            (node as AnyNode & { marker: string }).marker = m[0];
          }
          break;
        }
      }
      node.children?.forEach((child, i) => visit(child, node, i));
    };
    visit(tree as unknown as AnyNode, null, 0);
  };
}

// Atoms hold their original Markdown in `source`, so saving can copy it back unchanged.
const sourceAttrs = { source: { default: '', validate: 'string' } } as const;

function atomBlock(id: string, mdType: string, extra: Record<string, { default: string; validate: string }> = {}) {
  return $nodeSchema(id, () => ({
    group: 'block',
    atom: true,
    selectable: true,
    isolating: true,
    attrs: { ...sourceAttrs, ...extra },
    parseMarkdown: {
      match: (n) => n.type === mdType,
      runner: (state, n, type) => {
        const attrs: Record<string, string> = { source: (n as unknown as { source: string }).source };
        for (const key of Object.keys(extra)) attrs[key] = String((n as unknown as Record<string, unknown>)[key] ?? '');
        state.addNode(type, attrs);
      },
    },
    toMarkdown: {
      match: (n) => n.type.name === id,
      // Not a re-serialization: the original text goes back out untouched.
      runner: (state, n) => {
        state.addNode('html', undefined, n.attrs.source as string);
      },
    },
  }));
}

export const frontMatterSchema = atomBlock('front_matter', 'frontMatter', { value: { default: '', validate: 'string' } });
export const htmlBlockSchema = atomBlock('html_block', 'htmlBlock', { value: { default: '', validate: 'string' } });
export const mermaidSchema = atomBlock('mermaid', 'mermaidBlock', { value: { default: '', validate: 'string' } });
export const mathBlockSchema = atomBlock('math_block', 'mathBlock', { value: { default: '', validate: 'string' }, meta: { default: '', validate: 'string' } });

export const alertSchema = $nodeSchema('alert', () => ({
  group: 'block',
  content: 'block+',
  defining: true,
  attrs: { kind: { default: 'note', validate: 'string' }, marker: { default: '', validate: 'string' }, ...sourceAttrs },
  parseMarkdown: {
    match: (n) => n.type === 'alertBlock',
    runner: (state, n, type) => {
      const a = n as unknown as { kind: string; source: string; marker?: string; children: unknown[] };
      state.openNode(type, { kind: a.kind, source: a.source, marker: a.marker ?? '' });
      state.next(n.children);
      state.closeNode();
    },
  },
  toMarkdown: {
    match: (n) => n.type.name === 'alert',
    runner: (state, n) => {
      state.addNode('html', undefined, n.attrs.source as string);
    },
  },
}));

// Validators for every link and image attribute (spec 8.6/9.1). ProseMirror runs them when a node is checked or created from
// untrusted JSON or pasted content; they throw on anything the allow-list refuses.
const urlValidator = (kind: 'link' | 'image') => (value: unknown) => {
  if (typeof value !== 'string' || !isAllowedUrl(value, kind)) throw new RangeError(`Refused ${kind} address`);
};

type MdLinkLike = { url?: string; alt?: string | null; children?: unknown[] };

// Milkdown's own link and image, with validators and with refused addresses opening as plain text (a link keeps its words,
// an image keeps its alt text) instead of failing the whole file.
export const safeLinkSchema = linkSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  const runner = base.parseMarkdown.runner;
  return {
    ...base,
    attrs: { href: { validate: urlValidator('link') }, title: { default: null, validate: 'string|null' } },
    toDOM: (mark) => {
      const href = String(mark.attrs.href);
      // A fragment link carries no address (the app's router lives in the hash; see nodes/link.ts).
      const attrs: Record<string, string> = href.startsWith('#') ? { 'data-fragment': href.slice(1), role: 'link' } : { href };
      if (typeof mark.attrs.title === 'string') attrs.title = mark.attrs.title;
      if (/^[a-z][a-z0-9+.-]*:/i.test(href)) Object.assign(attrs, { target: '_blank', rel: EXTERNAL_REL });
      return ['a', attrs];
    },
    parseMarkdown: {
      ...base.parseMarkdown,
      runner: (state, node, markType) => {
        const n = node as unknown as MdLinkLike;
        if (typeof n.url !== 'string' || !isAllowedUrl(n.url, 'link')) {
          state.next(node.children);
          return;
        }
        runner(state, node, markType);
      },
    },
  };
});

export const safeImageSchema = imageSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  const runner = base.parseMarkdown.runner;
  return {
    ...base,
    attrs: { src: { default: '', validate: urlValidator('image') }, alt: { default: '', validate: 'string' }, title: { default: '', validate: 'string' } },
    // Task 17: the document's own address is never put on an img, on any path (copying uses toDOM): only the image loader's are.
    toDOM: (node) => ['img', { alt: String(node.attrs.alt), title: String(node.attrs.title) }],
    parseMarkdown: {
      ...base.parseMarkdown,
      runner: (state, node, type) => {
        const n = node as unknown as MdLinkLike;
        if (typeof n.url !== 'string' || !isAllowedUrl(n.url, 'image')) {
          if (n.alt) state.addText(n.alt);
          return;
        }
        runner(state, node, type);
      },
    },
  };
});

// Milkdown's heading writes an id made from the heading's text (and syncHeadingIdPlugin keeps it so). Document text must
// not set ids in the app's page (sweep S4/S13): the read-only editor sets each heading's `id` attribute to its GitHub slug
// while it builds the document (R101, renderer/build.ts), and the page shows it as `user-content-<slug>`.
export const reviewHeadingSchema = headingSchema.extendSchema((prev) => (ctx) => {
  const base = prev(ctx);
  return {
    ...base,
    toDOM: (node) => {
      const tag = `h${Math.min(6, Math.max(1, Math.trunc(Number(node.attrs.level)) || 1))}`;
      const id = node.attrs.id;
      return typeof id === 'string' && id !== '' ? [tag, { id: `user-content-${id}` }, 0] : [tag, 0];
    },
  };
});

const ALIGNMENTS: readonly unknown[] = [null, 'left', 'center', 'right'];
const alignmentAttr = {
  default: 'left',
  validate: (value: unknown) => {
    if (!ALIGNMENTS.includes(value)) throw new RangeError('Refused alignment');
  },
};
/**
 * Milkdown's table cells, with the one attribute its schema left unchecked: `alignment` is null, left, center or right
 * and nothing else, and it is drawn as a `data-align` attribute that doc.css styles. Never a `style` attribute: the
 * page's policy blocks inline styles, and a style built from a document value could say anything. Column and row spans
 * are not drawn (Markdown tables have none).
 */
const drawCell = (tag: 'td' | 'th') => (node: PmNode): DOMOutputSpec => {
  const a: unknown = node.attrs.alignment;
  return a === 'left' || a === 'center' || a === 'right' ? [tag, { 'data-align': a }, 0] : [tag, 0];
};
export const safeTableCellSchema = tableCellSchema.extendSchema((prev) => (ctx) => {
  const spec = prev(ctx);
  return { ...spec, attrs: { ...spec.attrs, alignment: alignmentAttr }, toDOM: drawCell('td') };
});
export const safeTableHeaderSchema = tableHeaderSchema.extendSchema((prev) => (ctx) => {
  const spec = prev(ctx);
  return { ...spec, attrs: { ...spec.attrs, alignment: alignmentAttr }, toDOM: drawCell('th') };
});

/** A list's first number, as Markdown allows it: a whole number of at most nine digits. */
export const MAX_LIST_ORDER = 999_999_999;
export const safeOrderedListSchema = orderedListSchema.extendSchema((prev) => (ctx) => {
  const spec = prev(ctx);
  return {
    ...spec,
    attrs: {
      ...spec.attrs,
      order: {
        default: 1,
        validate: (value: unknown) => {
          if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > MAX_LIST_ORDER) throw new RangeError('Refused list number');
        },
      },
    },
  };
});

/**
 * Code highlighting (R101): a mark with one hljs-* class, put on code block text only by renderer/build.ts from the parse
 * Worker's checked plan. Nothing parses it in: no parseDOM, and no Markdown matches it. A mark does not change positions,
 * so DOM selections and the source map inside code are unaffected.
 */
export const hljsMarkSchema = $markSchema('hljs', () => ({
  inclusive: false,
  attrs: {
    class: {
      validate: (value: unknown) => {
        if (typeof value !== 'string' || !HLJS_CLASS.test(value)) throw new RangeError('Refused highlight class');
      },
    },
  },
  parseDOM: [],
  toDOM: (mark) => ['span', { class: String(mark.attrs.class) }],
  parseMarkdown: { match: () => false, runner: () => {} },
  toMarkdown: { match: (mark) => mark.type.name === 'hljs', runner: () => {} },
}));

const HljsPlaced = createTimer('ReviewMdHljsPlaced');
/**
 * Allows the hljs mark inside code blocks and nowhere else: a code block takes only it, and every other node with inline
 * content takes every mark but it. Runs before the schema is built (it holds the schema back until it is done).
 */
export const hljsOnlyInCode: MilkdownPlugin = (ctx) => {
  ctx.record(HljsPlaced);
  ctx.update(schemaTimerCtx, (timers) => [...timers, HljsPlaced]);
  return async () => {
    await ctx.wait(InitReady);
    const others = ctx.get(marksCtx).map(([id]) => id).filter((id) => id !== 'hljs').join(' ');
    ctx.update(nodesCtx, (nodes) => nodes.map(([id, spec]) => {
      if (id === 'code_block') return [id, { ...spec, marks: 'hljs' }];
      if (spec.marks === undefined && /\b(inline|text)\b/.test(spec.content ?? '')) return [id, { ...spec, marks: others }];
      return [id, spec];
    }));
    ctx.done(HljsPlaced);
    return () => { ctx.clearTimer(HljsPlaced); };
  };
};

// R113 (drops #1): Milkdown's remarkPreserveEmptyLinePlugin empties a paragraph or table cell whose only content is a <br>,
// so an editor can keep empty lines. The view is read-only, and the emptied cell made the coverage check refuse ordinary
// tables; without it a lone <br> stays inline HTML, shown as text like any other.
const replaced = new Set<unknown>([...linkSchema, ...imageSchema, ...headingSchema, ...orderedListSchema, ...[remarkPreserveEmptyLinePlugin].flat()]);
/** Milkdown's commonmark preset with its link, image, heading and ordered list swapped for the ones above, without remarkPreserveEmptyLinePlugin. */
export const reviewCommonmark: MilkdownPlugin[] = [...commonmark.filter((p) => !replaced.has(p)), ...reviewHeadingSchema, ...safeLinkSchema, ...safeImageSchema, ...safeOrderedListSchema];
const replacedGfm = new Set<unknown>([...tableCellSchema, ...tableHeaderSchema]);
/** Milkdown's gfm preset with its table cells swapped for the validated ones above. */
export const reviewGfm: MilkdownPlugin[] = [...gfm.filter((p) => !replacedGfm.has(p)), ...safeTableCellSchema, ...safeTableHeaderSchema];

// Plugins that only matter while someone edits (input rules, key bindings, paste rules, and ProseMirror plugins that fix
// up the document after each change). The read-only editor leaves them out (R96, sweep S15): syncHeadingIdPlugin, for one,
// rewrote every heading in one transaction at startup, which took seconds on a file of many headings.
const EDITING_ONLY = new Set<unknown>([
  commonmarkInputRules, commonmarkMarkInputRules, commonmarkKeymap,
  hardbreakClearMarkPlugin, hardbreakFilterPlugin, inlineNodesCursorPlugin, syncHeadingIdPlugin, syncListOrderPlugin,
  gfmInputRules, gfmMarkInputRules, gfmPasteRules, gfmKeymap, keepTableAlignPlugin, autoInsertSpanPlugin, tableEditingPlugin, columnResizingPlugin,
].flat(2));
/** The commonmark plugins the read-only editor uses: schemas, commands and the remark plugins that shape parsing. */
export const readOnlyCommonmark: MilkdownPlugin[] = reviewCommonmark.filter((p) => !EDITING_ONLY.has(p));
/** The gfm plugins the read-only editor uses. */
export const readOnlyGfm: MilkdownPlugin[] = reviewGfm.filter((p) => !EDITING_ONLY.has(p));

/**
 * Counts the nodes this schema could not create. Milkdown's parser drops such a node (and everything in it) after a
 * console.error; with this, a parse can fail closed instead (R98). It wraps each node type's own createAndFill, looked
 * up on the prototype at call time, and the schema's text(): a null result or a throw (R113, drops #7) both count, and a
 * throw is passed on.
 */
export function trackDrops(s: Schema): { count(): number; reset(): void } {
  let n = 0;
  for (const type of Object.values(s.nodes)) {
    Object.defineProperty(type, 'createAndFill', {
      configurable: true,
      writable: true,
      value: function createAndFill(this: typeof type, ...args: unknown[]) {
        let made: unknown;
        try {
          made = (Object.getPrototypeOf(this).createAndFill as (...a: unknown[]) => unknown).apply(this, args);
        } catch (e) {
          n++;
          throw e;
        }
        if (made === null || made === undefined) n++;
        return made;
      },
    });
  }
  Object.defineProperty(s, 'text', {
    configurable: true,
    writable: true,
    value: function text(this: Schema, ...args: unknown[]) {
      try {
        return (Object.getPrototypeOf(this).text as (...a: unknown[]) => unknown).apply(this, args);
      } catch (e) {
        n++;
        throw e;
      }
    },
  });
  return { count: () => n, reset: () => { n = 0; } };
}

export const DROPPED_CONTENT = 'Part of this document could not be built';

export const customNodes: MilkdownPlugin[] = [frontMatterSchema, htmlBlockSchema, mermaidSchema, mathBlockSchema, alertSchema].flat();

/** The remark plugins that turn front matter, HTML blocks, math, Mermaid fences and alerts into this schema's nodes. */
export const reviewRemark: MilkdownPlugin = config((c) => {
  c.update(remarkPluginsCtx, (list) => [
    ...list,
    { plugin: remarkFrontmatter as never, options: ['yaml'] as never },
    { plugin: remarkMath as never, options: REMARK_MATH_OPTIONS as never },
    // R122: no tree changes; it keeps the parser's work on one long paragraph linear (linear-text.ts).
    { plugin: remarkLinearText as never, options: undefined as never },
    { plugin: remarkReviewMd as never, options: undefined as never },
  ]);
});

/** What the coverage check and the source map read of a syntax tree node (guard-work.ts, sourcemap.ts). */
export type MdLight = {
  type: string; value?: string; meta?: string | null; lang?: string | null; identifier?: string; label?: string;
  position?: { start: { offset?: number }; end: { offset?: number } }; children?: MdLight[];
};

/** A copy of the syntax tree with only those parts, made before the remark plugins rewrite the tree in place. */
function lightCopy(node: MdLight): MdLight {
  const out: MdLight = { type: node.type };
  if (typeof node.value === 'string') out.value = node.value;
  if (typeof node.meta === 'string') out.meta = node.meta;
  if (typeof node.lang === 'string') out.lang = node.lang;
  if (typeof node.identifier === 'string') out.identifier = node.identifier;
  if (typeof node.label === 'string') out.label = node.label;
  if (node.position) out.position = { start: { offset: node.position.start.offset }, end: { offset: node.position.end.offset } };
  if (node.children) out.children = node.children.map(lightCopy);
  return out;
}

/**
 * The Markdown to ProseMirror parser. `withTree` also hands back the syntax tree the document was built from, as it was
 * before the remark plugins rewrote it (R122: the Worker parses the Markdown once, not once for the document and once
 * more for the coverage check and the source map).
 */
export type DocParser = ((markdown: string) => PmNode) & { withTree(markdown: string): { doc: PmNode; root: MdLight } };

/**
 * Builds the Markdown to ProseMirror parser without an editor: the same plugins an Editor would load, run on a bare
 * context. Nothing here touches the DOM.
 */
export async function createDocParser(): Promise<DocParser> {
  const ctx = new Ctx(new Container(), new Clock());
  const plugins: MilkdownPlugin[] = [schema, parser, commands, keymap, pasteRule, init({} as Editor), reviewRemark, ...reviewCommonmark, ...reviewGfm, ...customNodes];
  const handlers = plugins.map((plugin) => plugin(ctx.produce()));
  await Promise.all(handlers.map((run) => run()));
  const drops = trackDrops(ctx.get(schemaCtx));
  // Milkdown's own parser is ParserState.create(schema, remark): parse the text, run the remark plugins on the tree,
  // build the document. This is the same, with the parse step done here so the tree can be copied first.
  const remark = ctx.get(remarkCtx);
  let parsed: unknown = null;
  const build = ParserState.create(ctx.get(schemaCtx), { parse: () => parsed, runSync: (tree: never, file: never) => remark.runSync(tree, file) } as never);
  const run = (markdown: string, keep: boolean): { doc: PmNode; root: MdLight | null } => {
    drops.reset();
    parsed = remark.parse(markdown);
    const root = keep ? lightCopy(parsed as MdLight) : null;
    let doc: PmNode;
    try { doc = build(markdown); } finally { parsed = null; }
    // R98: a node Milkdown could not create would be dropped silently; the parse fails instead.
    if (drops.count() > 0) throw new Error(DROPPED_CONTENT);
    return { doc, root };
  };
  const parse = ((markdown: string) => run(markdown, false).doc) as DocParser;
  parse.withTree = (markdown) => { const r = run(markdown, true); return { doc: r.doc, root: r.root! }; };
  return parse;
}

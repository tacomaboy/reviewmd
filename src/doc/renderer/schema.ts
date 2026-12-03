// The document schema: Milkdown's commonmark + gfm presets plus ReviewMD's source-preserving block nodes.
// Headless on purpose: no editor view, no node views, no DOM. The renderer (Task 16) adds those.
import { Clock, Container, Ctx, type MilkdownPlugin } from '@milkdown/kit/ctx';
import { commands, config, init, keymap, parser, parserCtx, pasteRule, remarkPluginsCtx, schema, type Editor } from '@milkdown/kit/core';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm } from '@milkdown/kit/preset/gfm';
import { $nodeSchema } from '@milkdown/kit/utils';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import remarkFrontmatter from 'remark-frontmatter';
import remarkMath from 'remark-math';
import type { Root } from 'mdast';
import { REMARK_MATH_OPTIONS } from '../source';

// Types of mdast nodes we rewrite into our own node types before Milkdown's parser sees them.
type AnyNode = { type: string; value?: string; lang?: string | null; children?: AnyNode[]; position?: { start: { offset?: number }; end: { offset?: number } } };

export const ALERT_KINDS = ['note', 'tip', 'important', 'warning', 'caution'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];
const ALERT_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)?/i;
// Containers whose children are blocks: an HTML node directly inside one is a block, not inline HTML.
const FLOW_PARENTS = new Set(['root', 'blockquote', 'listItem', 'footnoteDefinition']);

/** Rewrites front matter, block HTML, mermaid fences, block math and alerts into source-preserving node types. */
function remarkReviewMd() {
  return (tree: Root, file: unknown) => {
    const source = String((file as { value?: unknown })?.value ?? '');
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
          replace({ type: 'mathBlock', value: node.value ?? '', ...{ source: slice(node) } } as AnyNode);
          return;
        case 'inlineMath':
          replace({ type: 'text', value: slice(node) });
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
          if (first && text && m) {
            text.value = (text.value ?? '').slice(m[0].length);
            if (text.value === '') first.children!.shift();
            if (first.children!.length === 0) node.children!.shift();
            if (node.children!.length === 0) node.children!.push({ type: 'paragraph', children: [] });
            node.type = 'alertBlock';
            (node as AnyNode & { kind: string; source: string }).kind = m[1].toLowerCase();
            (node as AnyNode & { source: string }).source = slice(node);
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
export const mathBlockSchema = atomBlock('math_block', 'mathBlock', { value: { default: '', validate: 'string' } });

export const alertSchema = $nodeSchema('alert', () => ({
  group: 'block',
  content: 'block+',
  defining: true,
  attrs: { kind: { default: 'note', validate: 'string' }, ...sourceAttrs },
  parseMarkdown: {
    match: (n) => n.type === 'alertBlock',
    runner: (state, n, type) => {
      const a = n as unknown as { kind: string; source: string; children: unknown[] };
      state.openNode(type, { kind: a.kind, source: a.source });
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

const customNodes: MilkdownPlugin[] = [frontMatterSchema, htmlBlockSchema, mermaidSchema, mathBlockSchema, alertSchema].flat();

// Milkdown's timers signal through the global addEventListener/dispatchEvent. Browsers and Web Workers have them;
// plain Node (tests, scripts) does not, so give it an EventTarget to use.
function ensureGlobalEvents() {
  const g = globalThis as unknown as Record<string, unknown>;
  if (typeof g.dispatchEvent === 'function') return;
  const target = new EventTarget();
  g.addEventListener = target.addEventListener.bind(target);
  g.removeEventListener = target.removeEventListener.bind(target);
  g.dispatchEvent = target.dispatchEvent.bind(target);
}

/**
 * Builds the Markdown to ProseMirror parser without an editor: the same plugins an Editor would load, run on a bare
 * context. Nothing here touches the DOM.
 */
export async function createDocParser(): Promise<(markdown: string) => PmNode> {
  ensureGlobalEvents();
  const ctx = new Ctx(new Container(), new Clock());
  const remarkSetup = config((c) => {
    c.update(remarkPluginsCtx, (list) => [
      ...list,
      { plugin: remarkFrontmatter as never, options: ['yaml'] as never },
      { plugin: remarkMath as never, options: REMARK_MATH_OPTIONS as never },
      { plugin: remarkReviewMd as never, options: undefined as never },
    ]);
  });
  const plugins: MilkdownPlugin[] = [schema, parser, commands, keymap, pasteRule, init({} as Editor), remarkSetup, ...commonmark, ...gfm, ...customNodes];
  const handlers = plugins.map((plugin) => plugin(ctx.produce()));
  await Promise.all(handlers.map((run) => run()));
  return ctx.get(parserCtx);
}

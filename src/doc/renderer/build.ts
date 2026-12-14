// The document the page draws, finished in one linear pass over what Milkdown parsed (R101): code highlighting becomes
// `hljs` marks on code block text, and headings get their GitHub slug as their `id` attribute. Each node's content is
// rebuilt at most once, and only on the path down to a code block or heading that changed; everything else is shared
// as-is. No transactions and no DecorationSet: ProseMirror's DecorationSet.create costs (top-level blocks × decorations).
import { Fragment, type Mark, type Node as PmNode } from '@milkdown/kit/prose/model';
import { codeBlocksOf } from '../code-blocks';
import { checkHighlightPlan, type HighlightPlan } from '../guard-protocol';
import { createSlugger } from '../links';

export type BuiltDocument = {
  doc: PmNode;
  /** Each heading slug that has an id, and the position of its heading. */
  headings: Map<string, number>;
};

/**
 * Applies the parse Worker's highlighting plan (checked first against this document's own code blocks, with every cap
 * re-applied; if anything does not fit, no code is highlighted) and gives headings their ids. Linear in the document.
 */
export function buildDocument(parsed: PmNode, plan: HighlightPlan | null | undefined): BuiltDocument {
  const schema = parsed.type.schema;
  const hljs = schema.marks.hljs;
  let usable: HighlightPlan | null = null;
  if (plan && hljs) {
    const texts = codeBlocksOf(parsed).map((b) => b.node.textContent);
    if (checkHighlightPlan(plan, texts)) usable = plan;
  }
  const marks: Mark[] = [];
  const markFor = (c: number) => (marks[c] ??= hljs!.create({ class: usable!.classes[c] }));
  const slug = createSlugger();
  const headings = new Map<string, number>();
  let codeIndex = 0;

  const highlighted = (node: PmNode): PmNode => {
    const block = usable?.blocks[codeIndex++] ?? null;
    if (block === null || block.ranges.length === 0) return node;
    const text = node.textContent;
    const parts: PmNode[] = [];
    let at = 0;
    for (const [from, to, c] of block.ranges) {
      if (from > at) parts.push(schema.text(text.slice(at, from)));
      parts.push(schema.text(text.slice(from, to), [markFor(c)]));
      at = to;
    }
    if (at < text.length) parts.push(schema.text(text.slice(at)));
    return node.type.create(node.attrs, Fragment.fromArray(parts), node.marks);
  };

  // build-marks #2: every heading, wherever it is (list items included), counts toward GitHub's numbering and gets its id.
  const visit = (node: PmNode, pos: number): PmNode => {
    const name = node.type.name;
    if (name === 'code_block') return highlighted(node);
    if (name === 'heading') {
      const s = slug(node.textContent);
      headings.set(s, pos);
      return node.type.create({ ...node.attrs, id: s }, node.content, node.marks);
    }
    if (node.isTextblock || node.isLeaf) return node;
    const kids: PmNode[] = [];
    let changed = false;
    let at = name === 'doc' ? 0 : pos + 1;
    node.forEach((child) => {
      const next = visit(child, at);
      if (next !== child) changed = true;
      kids.push(next);
      at += child.nodeSize;
    });
    return changed ? node.copy(Fragment.fromArray(kids)) : node;
  };

  return { doc: visit(parsed, -1), headings };
}

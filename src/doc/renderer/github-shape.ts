// R119: the Markdown syntax tree, shaped as GitHub draws it, before the document is built from it. GFM drops table cells
// beyond the header's count and pads short rows; GitHub drops footnote definitions nothing refers to and never nests one
// definition inside another. The parse Worker applies this to the tree the document is built from and to the tree the
// coverage check and the source map read (guard-work.ts), so text GitHub hides is neither drawn nor missed. It stays
// readable in the Source view. No imports: plain tree surgery, linear in the tree.
type Md = { type: string; identifier?: unknown; label?: unknown; children?: Md[] };

const idOf = (n: Md): string => String(n.identifier ?? n.label ?? '');

/** Every footnote definition nested inside `def`, removed from where it stood, in document order. */
function takeNested(def: Md, out: Md[]): void {
  const walk = (node: Md) => {
    if (!node.children) return;
    const kept: Md[] = [];
    for (const child of node.children) {
      if (child.type === 'footnoteDefinition') {
        out.push(child);
        walk(child); // its own nested definitions follow it
      } else {
        kept.push(child);
        walk(child);
      }
    }
    node.children = kept;
  };
  walk(def);
}

function normalizeTable(table: Md): void {
  const rows = table.children ?? [];
  const width = rows[0]?.children?.length ?? 0;
  for (const row of rows) {
    const cells = row.children ?? [];
    if (cells.length > width) cells.length = width;
    while (cells.length < width) cells.push({ type: 'tableCell', children: [] });
    row.children = cells;
  }
}

/**
 * Shapes `root` in place:
 * - every table row has exactly as many cells as the header row (excess cells dropped, short rows padded with empty cells);
 * - a footnote definition nested inside another is hoisted to follow the outermost definition that held it, in document
 *   order;
 * - a footnote definition that no footnote reference anywhere in the document points to is dropped. (Referenced
 *   definitions stay where they are; GitHub moves them to the end.)
 */
export function githubShape(root: unknown): void {
  const tree = root as Md;
  const referenced = new Set<string>();
  const all: Md[] = [tree];
  while (all.length > 0) {
    const n = all.pop()!;
    if (n.type === 'footnoteReference') referenced.add(idOf(n));
    if (n.children) for (const c of n.children) all.push(c);
  }
  const visit = (node: Md) => {
    if (node.type === 'table') normalizeTable(node);
    if (!node.children) return;
    const next: Md[] = [];
    for (const child of node.children) {
      if (child.type !== 'footnoteDefinition') {
        next.push(child);
        continue;
      }
      const group = [child];
      takeNested(child, group);
      for (const def of group) if (referenced.has(idOf(def))) next.push(def);
    }
    node.children = next;
    for (const child of next) visit(child);
  };
  visit(tree);
}

// R119: the Markdown syntax tree, shaped as GitHub draws it, before the document is built from it. GFM drops table cells
// beyond the header's count and pads short rows; GitHub drops footnote definitions nothing refers to, keeps one
// definition per label (R125) and never nests one definition inside another. The parse Worker applies this to the tree
// the document is built from and to the tree the coverage check and the source map read (guard-work.ts), so text GitHub
// hides is neither drawn nor missed. It stays readable in the Source view. No imports: plain tree surgery, linear in the
// tree and the text.
type Md = { type: string; identifier?: unknown; label?: unknown; children?: Md[]; position?: { start: { offset?: number }; end: { offset?: number } } };

const idOf = (n: Md): string => String(n.identifier ?? n.label ?? '');

/**
 * A footnote label as the syntax tree writes a definition's `identifier` (micromark's normalizeIdentifier, then lower
 * case): runs of Markdown white space become one space, one space is trimmed from each end, and the case is folded
 * through upper case (so `ß` and `ss` meet).
 */
export const footnoteIdentifier = (label: string): string => label.replace(/[\t\n\r ]+/g, ' ').replace(/^ | $/g, '').toLowerCase().toUpperCase().toLowerCase();

/**
 * R125: every footnote call `[^label]` written in `source` between `from` and `to`, added to `into` as an identifier.
 * The syntax tree keeps an image's description only as flat text, so a call inside one leaves no reference node, yet
 * GitHub (cmark-gfm) counts it and draws the definition. This is deliberately wider than the grammar (a label may
 * hold spaces here): keeping a definition GitHub would drop draws more, never less. A `[` inside a label starts the
 * scan again from there and a backslash skips the next character, so the scan only ever moves forward. Linear.
 */
function callsIn(source: string, from: number, to: number, into: Set<string>): void {
  let at = from;
  while (at < to) {
    const open = source.indexOf('[^', at);
    if (open === -1 || open + 2 > to) return;
    let i = open + 2;
    let closed = false;
    for (; i < to; i++) {
      const c = source.charCodeAt(i);
      if (c === 92 /* \ */) i++;
      else if (c === 93 /* ] */) { closed = true; break; }
      else if (c === 91 /* [ */) break;
    }
    if (closed && i > open + 2) into.add(footnoteIdentifier(source.slice(open + 2, i)));
    // After a closed call, carry on behind it; at a `[`, from that bracket; at the end of the slice, stop.
    at = closed ? i + 1 : i;
  }
}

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
 * Shapes `root` in place (`source` is the text it was parsed from):
 * - every table row has exactly as many cells as the header row (excess cells dropped, short rows padded with empty
 *   cells). R125: this comes first, so a footnote call in a cell GitHub drops does not count as a reference;
 * - a footnote definition nested inside another is hoisted to follow the outermost definition that held it, in document
 *   order;
 * - a footnote definition that no footnote reference anywhere in the document points to is dropped. (Referenced
 *   definitions stay where they are; GitHub moves them to the end.) R125: a call inside an image's description counts
 *   as a reference (see callsIn);
 * - R125: of several definitions with the same label (compared as identifiers, so `[^x]`, `[^X]` and `[^ss]`, `[^ß]`
 *   are the same), only the one cmark-gfm keeps is drawn. It records a definition when the definition ends and keeps
 *   the earliest record, so that is the first definition in the document, unless a duplicate is nested inside it:
 *   then the nested one ends first, and wins.
 */
export function githubShape(root: unknown, source = ''): void {
  const tree = root as Md;
  const referenced = new Set<string>();
  const winner = new Map<string, Md>();
  const collect = (node: Md) => {
    // Before its rows are walked: what is in a dropped cell is never seen.
    if (node.type === 'table') normalizeTable(node);
    if (node.type === 'footnoteReference') referenced.add(idOf(node));
    else if (node.type === 'image' || node.type === 'imageReference') {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (typeof from === 'number' && typeof to === 'number') callsIn(source, from, Math.min(to, source.length), referenced);
    }
    if (node.children) for (const child of node.children) collect(child);
    // On the way out, as cmark-gfm does: a definition nested in this one has already been recorded.
    if (node.type === 'footnoteDefinition' && !winner.has(idOf(node))) winner.set(idOf(node), node);
  };
  collect(tree);
  const visit = (node: Md) => {
    if (!node.children) return;
    const next: Md[] = [];
    for (const child of node.children) {
      if (child.type !== 'footnoteDefinition') {
        next.push(child);
        continue;
      }
      const group = [child];
      takeNested(child, group);
      for (const def of group) if (referenced.has(idOf(def)) && winner.get(idOf(def)) === def) next.push(def);
    }
    node.children = next;
    for (const child of next) visit(child);
  };
  visit(tree);
}

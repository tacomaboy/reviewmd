// R119: the Markdown syntax tree, shaped as GitHub draws it, before the document is built from it. GFM drops table cells
// beyond the header's count and pads short rows; GitHub drops footnote definitions nothing refers to, keeps one
// definition per label (R125) and never nests one definition inside another. The parse Worker applies this to the tree
// the document is built from and to the tree the coverage check and the source map read (guard-work.ts), so text GitHub
// hides is neither drawn nor missed. It stays readable in the Source view. No imports: plain tree surgery, linear in the
// tree and the text.
type Md = { type: string; identifier?: unknown; label?: unknown; children?: Md[]; position?: { start: { offset?: number }; end: { offset?: number } } };

/**
 * F-3: a footnote label as cmark-gfm compares labels: runs of white space become one space, white space is trimmed from
 * both ends, and the case is folded as Unicode case folding does. Folding through upper case gives the same classes as
 * Unicode case folding (so `ß` meets `ss` and the Kelvin sign meets `k`) for every code point but one: the dotless `ı`,
 * whose upper case is `I`, while case folding keeps it apart from `i`. The syntax tree's `identifier` merges the two,
 * so labels are keyed on this, never on `identifier`.
 */
export const footnoteKey = (label: string): string =>
  label
    .replace(/[\t\n\v\f\r ]+/g, ' ')
    .replace(/^ | $/g, '')
    .split('ı')
    .map((part) => part.toLowerCase().toUpperCase().toLowerCase())
    .join('ı');

const keyOf = (n: Md): string => footnoteKey(String(n.label ?? n.identifier ?? ''));

/**
 * R125, F-2: every footnote call `[^label]` written in `source` between `from` and `to`, added to `into` by its key.
 * micromark takes no label with white space at either end as a call, and keeps an image's description only as flat
 * text, so neither leaves a reference node, yet cmark-gfm trims the label (and reads image descriptions), counts the
 * call and draws the definition. This is deliberately wider than the grammar (a label may hold anything but brackets,
 * and code spans are not skipped): keeping a definition GitHub would drop draws more, never less. A label broken over
 * lines of a block quote is also added with the quote markers taken out, as cmark-gfm reads it. A `[` inside a label
 * starts the scan again from there and a backslash skips the next character, so the scan only ever moves forward, and
 * it never reads outside `from`..`to`. Linear in the slice.
 */
function callsIn(source: string, from: number, to: number, into: Set<string>): void {
  let at = from;
  while (at < to - 1) {
    if (source.charCodeAt(at) !== 91 /* [ */ || source.charCodeAt(at + 1) !== 94 /* ^ */) {
      at++;
      continue;
    }
    const open = at;
    let i = open + 2;
    let closed = false;
    for (; i < to; i++) {
      const c = source.charCodeAt(i);
      if (c === 92 /* \ */) i++;
      else if (c === 93 /* ] */) { closed = true; break; }
      else if (c === 91 /* [ */) break;
    }
    if (closed && i > open + 2) {
      const label = source.slice(open + 2, i);
      for (const key of new Set([footnoteKey(label), footnoteKey(label.replace(/[\r\n][\t >]*/g, ' '))])) if (key !== '') into.add(key);
    }
    // After a closed call, carry on behind it; at a `[`, from that bracket; at the end of the slice, stop.
    at = closed ? i + 1 : i;
  }
}

/**
 * F-2: the nodes whose source is scanned for calls. Every inline sits in a paragraph, a heading or a table cell, and none
 * of these holds another, so each character is scanned at most once. A math block is read too: cmark-gfm has no math,
 * so a call in one is a call to it.
 */
const SCANNED = new Set(['paragraph', 'heading', 'tableCell', 'math']);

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
 *   definitions stay where they are; GitHub moves them to the end.) R125, F-2: a call cmark-gfm makes counts as a
 *   reference even where the tree has only text, as in an image's description or a label GitHub trims (see callsIn);
 * - R125: of several definitions with the same label (compared by footnoteKey, so `[^x]`, `[^X]` and `[^ss]`, `[^ß]`
 *   are the same, and F-3: `[^i]` and `[^ı]` are not), only the one cmark-gfm keeps is drawn. It records a
 *   definition when the definition ends and keeps the earliest record, so that is the first definition in the
 *   document, unless a duplicate is nested inside it: then the nested one ends first, and wins.
 */
export function githubShape(root: unknown, source = ''): void {
  const tree = root as Md;
  const referenced = new Set<string>();
  const winner = new Map<string, Md>();
  const collect = (node: Md) => {
    // Before its rows are walked: what is in a dropped cell is never seen.
    if (node.type === 'table') normalizeTable(node);
    if (node.type === 'footnoteReference') referenced.add(keyOf(node));
    else if (SCANNED.has(node.type)) {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      if (typeof from === 'number' && typeof to === 'number') callsIn(source, from, Math.min(to, source.length), referenced);
    }
    if (node.children) for (const child of node.children) collect(child);
    // On the way out, as cmark-gfm does: a definition nested in this one has already been recorded.
    if (node.type === 'footnoteDefinition' && !winner.has(keyOf(node))) winner.set(keyOf(node), node);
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
      for (const def of group) if (referenced.has(keyOf(def)) && winner.get(keyOf(def)) === def) next.push(def);
    }
    node.children = next;
    for (const child of next) visit(child);
  };
  visit(tree);
}

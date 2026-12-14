// R292, R294: the grid slots a table asks the browser to build, counted the same way for a document's previews (on
// parse5's tree, in the parse worker) and for comment bodies (on the sanitized tree, on the page). It imports nothing:
// each side reads its own tree through a TableTree.

/** How the count reads a tree: a node's children, its tag name when it is an HTML element, and an element's attribute. */
export type TableTree<N> = {
  children(node: N): Iterable<N>;
  /** The node's tag name if it is an element in the HTML namespace, otherwise null. */
  htmlTag(node: N): string | null;
  attr(element: N, name: string): string | null | undefined;
};

/**
 * R292: an attribute read by the HTML standard's rules for parsing non-negative integers (leading whitespace, a sign,
 * then digits up to the first other character), or null where those rules give an error.
 */
function nonNegative(value: string | null | undefined): number | null {
  const m = value == null ? null : /^[\t\n\f\r ]*([+-]?)(\d+)/.exec(value);
  if (m === null) return null;
  const n = Number(m[2]);
  return m[1] === '-' && n !== 0 ? null : n;
}

/**
 * R292: the grid one table asks the browser to build: its rows, where a rowspan past the last row of its group adds rows
 * (as Firefox and WebKit build them), times its columns. A row is as wide as its cells' colspans and the rowspans from
 * rows above still covering it, which bounds where the standard's table algorithm places its cells. Colspan is 1 to
 * 1,000; rowspan up to 65,534, and 0 spans to the end of its row group, at least two rows (as Firefox counts it). The
 * values are read as DOMPurify leaves them on the page: it trims every attribute (String.prototype.trim, which also
 * removes non-ASCII spaces such as U+00A0 and U+3000) before the browser reads the number.
 */
function tableGrid<N>(tree: TableTree<N>, table: N): number {
  const is = (node: N, ...names: string[]) => {
    const tag = tree.htmlTag(node);
    return tag !== null && names.includes(tag);
  };
  const groups: N[][] = [];
  let loose: N[] = []; // rows directly in the table: the parser wraps them in a tbody, so this is a safeguard
  for (const child of tree.children(table)) {
    if (is(child, 'tr')) { loose.push(child); continue; }
    if (loose.length > 0) { groups.push(loose); loose = []; }
    if (is(child, 'thead', 'tbody', 'tfoot')) groups.push([...tree.children(child)].filter((row) => is(row, 'tr')));
  }
  if (loose.length > 0) groups.push(loose);
  let rows = 0;
  let width = 0;
  for (const group of groups) {
    let height = group.length;
    let spans: Array<{ end: number; width: number }> = [];
    group.forEach((tr, y) => {
      spans = spans.filter((s) => s.end > y);
      let rowWidth = spans.reduce((sum, s) => sum + s.width, 0);
      for (const cell of tree.children(tr)) {
        if (!is(cell, 'td', 'th')) continue;
        const colspan = Math.min(Math.max(spanOf(tree, cell, 'colspan') ?? 1, 1), 1000);
        const asked = spanOf(tree, cell, 'rowspan');
        const rowspan = asked === null ? 1 : asked === 0 ? Math.max(2, group.length - y) : Math.min(asked, 65_534);
        rowWidth += colspan;
        height = Math.max(height, y + rowspan);
        if (rowspan > 1) spans.push({ end: y + rowspan, width: colspan });
      }
      width = Math.max(width, rowWidth);
    });
    rows += height;
  }
  return rows * width;
}

/** R292: a cell's colspan or rowspan attribute as the page's browser will read it (see tableGrid). */
const spanOf = <N>(tree: TableTree<N>, cell: N, name: 'colspan' | 'rowspan') => nonNegative(tree.attr(cell, name)?.trim());

/** R292: the grid slots of every table below `node`, nested tables included. */
export function tableSlots<N>(tree: TableTree<N>, node: N): number {
  let slots = 0;
  for (const child of tree.children(node)) {
    if (tree.htmlTag(child) === 'table') slots += tableGrid(tree, child);
    slots += tableSlots(tree, child);
  }
  return slots;
}

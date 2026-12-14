// R294: a pull request comment's body is GitHub's HTML, drawn in a card beside the document, and it can hold the table
// that took a Firefox tab past 15 GB (R292). Its tables are counted on the tree the sanitizer returns, before the card
// appends it, and the comments on a page share a budget the size of one document's previews.
import { attributeOf, firstChildOf, localNameOf, namespaceOf, nextSiblingOf, nodeTypeOf } from '../doc/dom-read';
import { HTML_TABLE_SLOTS } from '../doc/guard-protocol';
import { tableSlots, type TableTree } from '../doc/table-grid';

const XHTML = 'http://www.w3.org/1999/xhtml';
const ELEMENT_NODE = 1;

/** The sanitized tree, read through the prototype's getters (dom-read), as the sanitizer's own checks read it. */
const DOM_TABLES: TableTree<Node> = {
  *children(node) {
    for (let child = firstChildOf(node); child !== null; child = nextSiblingOf(child)) yield child;
  },
  htmlTag: (node) => (nodeTypeOf(node) === ELEMENT_NODE && namespaceOf(node as Element) === XHTML ? localNameOf(node as Element) : null),
  attr: (node, name) => attributeOf(node as Element, name),
};

/** The grid slots of the tables in a sanitized comment body (see table-grid), nested tables included. */
export const commentTableSlots = (body: DocumentFragment): number => tableSlots(DOM_TABLES, body);

/** What is left of the grid slots the comment bodies on one page may draw. */
export type TableBudget = {
  /** Takes `slots` if that many are left, and says so; otherwise takes nothing. */
  take(slots: number): boolean;
  /** Gives back what a body took, once its tables are off the page. */
  give(slots: number): void;
};

/** One page's budget: HTML_TABLE_SLOTS, the size of one document's (R292), shared by all its comment bodies. */
export function tableBudget(): TableBudget {
  let left = HTML_TABLE_SLOTS;
  return {
    take(slots) {
      if (slots > left) return false;
      left -= slots;
      return true;
    },
    give(slots) {
      left = Math.min(HTML_TABLE_SLOTS, left + slots);
    },
  };
}

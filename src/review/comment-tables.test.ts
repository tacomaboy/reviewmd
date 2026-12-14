// @vitest-environment jsdom
import { describe, expect, test } from 'vitest';
import { HTML_TABLE_SLOTS } from '../doc/guard-protocol';
import { sanitizeHtml } from '../doc/sanitize';
import { commentTableSlots, tableBudget } from './comment-tables';

// R294: a pull request comment can hold the table that took a Firefox tab past 15 GB (R292): its body is GitHub's HTML,
// drawn in a card. Its tables are counted on the tree the sanitizer returns, the one the card appends, the same way a
// document's previews are counted.
const slots = (html: string) => commentTableSlots(sanitizeHtml(html)!);
const table = (rows: string) => '<table>' + rows + '</table>';

describe('the grid slots of a comment body\'s tables, as the page will build them (R294)', () => {
  test('rows times columns, rowspans included, as in documents', () => {
    expect(slots('<p>No table.</p>')).toBe(0);
    expect(slots(table('<tr><th>a<th>b<th>c' + '<tr><td>1<td>2<td>3'.repeat(200)))).toBe(603);
    expect(slots(table('<tr><td colspan=1000 rowspan=1200>x'))).toBe(1_200_000);
    expect(slots(table('<tr><td colspan=1000>x' + '<tr>'.repeat(1_199)))).toBe(1_200_000);
    expect(slots(table('<tr>' + '<td colspan=1000 rowspan=65534>x'.repeat(624)))).toBe(624_000 * 65_534);
  });

  test('rowspan 0 spans to the end of its row group, at least two rows, and a cell beside a rowspan starts after it', () => {
    expect(slots(table('<tr><td colspan=1000 rowspan=0>x<tr><td colspan=1000>y' + '<tr>'.repeat(598)))).toBe(600 * 2_000);
    expect(slots(table('<tr>' + '<td colspan=1000 rowspan=0>'.repeat(600)))).toBe(2 * 600_000);
    expect(slots(table('<tr><td colspan=1000 rowspan=600>x<tr><td colspan=1000>y'))).toBe(600 * 2_000);
  });

  test('spans are read as the HTML standard reads them: colspan 1 to 1,000, rowspan up to 65,534', () => {
    expect(slots(table('<tr><td colspan=5000 rowspan=1200>x'))).toBe(1_200_000);
    expect(slots(table('<tr><td colspan=18 rowspan=99999999>x'))).toBe(18 * 65_534);
    expect(slots(table('<tr><td colspan=" +1000x" rowspan="\t1201.5">x'))).toBe(1_201_000);
    for (const readAsOne of ['-1201', '1e9', 'x', '']) expect(slots(table(`<tr><td colspan=1000 rowspan="${readAsOne}">x`)), readAsOne).toBe(1_000);
    expect(slots(table('<tr><td colspan=0 rowspan=65534>x'))).toBe(65_534);
  });

  test('a span after any space DOMPurify trims away is counted, as the page will read it', () => {
    for (const space of [' ', '&nbsp;', '\v', '　', '﻿', ' ', ' ', ' ']) {
      expect(slots(table(`<tr><td colspan="${space}1000" rowspan="${space}1201">x`)), JSON.stringify(space)).toBe(1_201_000);
    }
  });

  test('each row group adds its rows, nested tables add their own grid, and a table anywhere in the body counts', () => {
    expect(slots(table('<thead><tr><td colspan=1000 rowspan=600>x<tbody><tr><td colspan=1000 rowspan=601>x'))).toBe(1_201_000);
    expect(slots(table('<tr><td>' + table('<tr><td colspan=1000 rowspan=1200>x') + '<td>'))).toBe(1_200_002);
    expect(slots('<details><summary>More</summary><blockquote>' + table('<tr><td colspan=10 rowspan=10>x') + '</blockquote></details>')).toBe(100);
    expect(slots(table('<tr><td>a') + '<p>Between</p>' + table('<tr><td colspan=3>b'))).toBe(4);
  });
});

describe('the comments on a page share one table budget (R294)', () => {
  test('it is the size of a document\'s; a take past what is left is refused and takes nothing', () => {
    const budget = tableBudget();
    expect(budget.take(HTML_TABLE_SLOTS - 10)).toBe(true);
    expect(budget.take(11)).toBe(false);
    expect(budget.take(10)).toBe(true);
    expect(budget.take(1)).toBe(false);
    expect(budget.take(0)).toBe(true);
  });

  test('what is given back can be taken again, and never more than the whole', () => {
    const budget = tableBudget();
    expect(budget.take(HTML_TABLE_SLOTS)).toBe(true);
    budget.give(500);
    expect(budget.take(501)).toBe(false);
    expect(budget.take(500)).toBe(true);
    budget.give(HTML_TABLE_SLOTS);
    budget.give(HTML_TABLE_SLOTS);
    expect(budget.take(HTML_TABLE_SLOTS + 1)).toBe(false);
    expect(budget.take(HTML_TABLE_SLOTS)).toBe(true);
  });
});

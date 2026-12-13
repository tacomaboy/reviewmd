// @vitest-environment happy-dom
// R113: the coverage check must not refuse ordinary Markdown, nested and empty alerts render as GitHub renders them, and a
// node whose creation throws counts as a drop.
import { NodeType, Schema } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { parseChecked } from '../guard-work';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from './editor';
import { createDocParser } from './schema';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); vi.restoreAllMocks(); });
const ok = async (md: string) => parseChecked(await createDocParser(), md).ok;
async function open(md: string) {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: { render: async () => 'error' } });
  opened.push(ed);
  return el;
}

/** The shape of type-fest's readme: list items holding tab-indented <details> blocks. */
const TYPE_FEST = [
  '# type-fest-like', '', '## Types', '',
  '- [`Primitive`](source/primitive.d.ts) - Matches any primitive value.',
  '\t<details>', '\t<summary>', '\t\tExample', '\t</summary>', '', '\t```ts', '\timport type {Primitive} from "x";', '\t```', '\t</details>', '',
  '- [`Class`](source/basic.d.ts) - Matches a class.', '', '\t<details>', '\t<summary>More</summary>', '', '\tBody text.', '', '\t</details>', '',
].join('\n');

describe('R113 (drops #0–#2): ordinary Markdown is never refused', () => {
  test.each([
    ['a tab-indented HTML block in a list item', '- a\n\n\t<div>x</div>\n'],
    ['a tab-indented HTML block in a quote', '>\t<div>x</div>\n'],
    ['a tab-indented comment in an ordered item', '1. step\n\t<!-- note -->\n'],
    ['<details> with tab continuation', '- <details>\n\t<summary>More</summary>\n\n\tBody.\n\n\t</details>\n'],
    ['tab-indented math with text on the opening line', '- $$ m\n\tx\n\t$$\n'],
    ['a NUL in an HTML block', '<div>a\u0000b</div>\n'],
    ['the type-fest readme shape', TYPE_FEST],
    ['a table cell holding only <br>', '| a | b |\n| - | - |\n| x | <br> |\n'],
    ['<br/>, <BR> and <br /> cells', '| a | b | c |\n| - | - | - |\n| <br/> | <BR> | <br /> |\n'],
    ['a <br>-only header cell', '| <br> | b |\n| - | - |\n| x | y |\n'],
    ['a spacer row', '| a | b | c |\n| - | - | - |\n| <br> | | |\n| x | y | z |\n'],
    ['a task item holding only <br>', '- [ ] <br>\n- [x] done\n'],
    ['an alert after an empty > line', 'Intro\n\n>\n> [!NOTE]\n> Useful information.\n\nOutro\n'],
    ['an alert after a > line of spaces', '>   \n> [!TIP]\n> Helpful advice.\n'],
    ['the same inside a list', '- >\n  > [!NOTE]\n  > x\n'],
  ])('%s', async (_what, md) => {
    expect(await ok(md)).toBe(true);
  });

  test('a <br>-only cell is drawn (its <br> shown as text, like other inline HTML), and the table keeps its rows', async () => {
    const el = await open('| a | b |\n| - | - |\n| x | <br> |\n');
    expect(el.querySelectorAll('tr')).toHaveLength(2);
    expect(el.querySelectorAll('td')[1]!.textContent).toBe('<br>');
  });

  test('an alert whose quote starts with an empty > line is an alert, as on GitHub', async () => {
    const el = await open('Intro\n\n>\n> [!NOTE]\n> Useful information.\n\nOutro\n');
    const alert = el.querySelector('[data-node="alert"][data-kind="note"]');
    expect(alert).not.toBeNull();
    expect(alert!.textContent).toContain('Useful information.');
  });
});

describe('R113 (drops #6): nested and empty alerts are plain quotes with the literal marker, as on GitHub', () => {
  test.each([
    ['in a list', '- > [!TIP]\n  > ZQ43 in list\n', '[!TIP]'],
    ['in a quote', '> > [!NOTE]\n> > ZQ42 nested\n', '[!NOTE]'],
    ['with nothing after the marker', '> [!NOTE]\n', '[!NOTE]'],
    ['with only an empty line after the marker', '> [!WARNING]\n>\n', '[!WARNING]'],
  ])('%s', async (_where, md, marker) => {
    const el = await open(md);
    expect(el.querySelector('[data-node="alert"]')).toBeNull();
    expect(el.querySelector('blockquote')!.textContent).toContain(marker);
  });

  test('an alert inside an alert: the outer one is an alert, the inner one a plain quote', async () => {
    const el = await open('> [!NOTE]\n> outer\n>\n> > [!TIP]\n> > alert inside alert\n');
    expect(el.querySelectorAll('[data-node="alert"]')).toHaveLength(1);
    expect(el.querySelector('[data-node="alert"] blockquote')!.textContent).toContain('[!TIP]');
  });
});

describe('R113 (drops #7): a node whose creation throws is a drop', () => {
  test.each([
    ['image', 'Logo ![ZQ4 company logo](https://example.com/logo.png) here\n'],
    ['hr', 'a\n\n---\n\nb\n'],
    ['footnote_reference', 'Note[^1] here.\n\n[^1]: the note\n'],
  ])('%s', async (name, md) => {
    const parser = await createDocParser();
    const real = NodeType.prototype.createAndFill;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(NodeType.prototype, 'createAndFill').mockImplementation(function (this: NodeType, ...a: Parameters<NodeType['createAndFill']>) {
      if (this.name === name) throw new RangeError('forced');
      return real.apply(this, a);
    });
    expect(parseChecked(parser, md).ok).toBe(false);
  });

  test('a dropped paragraph is not masked by a Mermaid fence\'s info string, which the reader never sees', async () => {
    const parser = await createDocParser();
    const real = Schema.prototype.text;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Schema.prototype, 'text').mockImplementation(function (this: Schema, ...a: Parameters<Schema['text']>) {
      if (a[0] === 'ZQ10 approve only after rotating the key') throw new RangeError('forced');
      return real.apply(this, a);
    });
    expect(parseChecked(parser, 'ZQ10 approve only after rotating the key\n\n```mermaid ZQ10 approve only after rotating the key\ngraph TD\n```\n').ok).toBe(false);
  });
});

// Fix round 4, folded minor 3 (refusals-drops #0): the coverage check matches a math block's opening line and an alert's
// marker as the syntax tree has them (character references decoded, NUL as U+FFFD), so these are not refused.
describe('fix 4: character references and NUL in math and alert markers are not refused', () => {
  test.each([
    ['a character reference on a display-math opening line', '# Bounds\n\n$$ 0 &lt; \\epsilon\n$$\n\nSome text after.\n'],
    ['&le; on the opening line', 'Let\n\n$$ x &le; y \\quad \\text{for all } x\n$$\n\ndone\n'],
    ['&eacute; on the opening line', '$$ caf&eacute;\nx\n$$\n'],
    ['&copy; on the opening line', '$$ &copy; 2024\nE = mc^2\n$$\n'],
    ['NUL on the opening line', '$$ a\u0000b\nx\n$$\n'],
    ['a reference on the opening line whose character comes later', '$$ 0 &lt; \\epsilon \\le 1\n$$\n\n```js\na < b\n```\n'],
    ['NUL in inline math', 'Text $$a\u0000b$$ text\n'],
    ['an alert marker written with a character reference', '> [&#33;NOTE]\n> text\n'],
    ['an alert marker whose bracket is a character reference', '> &#91;!NOTE]\n> text\n'],
    ['a lower-case alert marker', '> [!note]\n> text\n'],
    ['a CR-only alert', '>\r> [!NOTE]\r> ZQ8 text\r'],
  ])('no false refusal: %s', async (_n, md) => {
    expect(await ok(md)).toBe(true);
  });
});

/**
 * F-22: Milkdown turns a line ending, and the spaces and tabs just before it, into one line break (remarkLineBreak), so
 * those spaces never reach the document. A character reference makes such a line ending (or such a space) inside a text
 * node, so the coverage check must drop them the same way before it compares.
 */
const LINE_END_SPACE_CASES: Array<[string, string]> = [
  ['a space before &#10;', 'a &#10;b\n'],
  ['a tab before &#10;', 'a\t&#10;b\n'],
  ['spaces around &#13;', 'a &#13; b\n'],
  ['&#32; before a line ending', 'a&#32;\nb\n'],
  ['&#9; before a line ending', 'a&#9;\nb\n'],
  ['inside emphasis', '*a &#10; b*\n'],
  ['in a table cell', '| h |\n| - |\n| x &#10; y |\n'],
  ['in a table header cell', '| x &#10; y |\n| - |\n| z |\n'],
  ['between words', 'Line one &#10; line two\n'],
  ['at the end of a paragraph', 'use &#10;\n'],
  ['in a heading', '# Head &#10; x\n'],
  ['in a block quote', '> quote &#10; x\n'],
  ['&#32; at the end of a wrapped line', 'text&#32;\nmore\n'],
  ['several spaces and tabs before &#10;', 'a \t \t&#10;b\n'],
  ['&#32;&#32; before a line ending', 'a&#32;&#32;\nb\n'],
  ['in a link', '[a &#10; b](https://example.com)\n'],
  ['in a list item', '- a &#10; b\n'],
  ['inline math over two lines', 'Text $$a \nb$$ text\n'],
  ['inline math with a tab before its line ending', 'Text $$a\t\nb$$ text\n'],
  ['inline math in a block quote', '> Text $$a \n> b$$ text\n'],
];

describe('F-22: a space or tab before a line ending is never refused', () => {
  test.each(LINE_END_SPACE_CASES)('no false refusal: %s', async (_n, md) => {
    expect(await ok(md)).toBe(true);
  });

  test.each([
    ['a&#10;b', 'a&#10;b\n'], ['a&#13;b', 'a&#13;b\n'], ['a&#xA;b', 'a&#xA;b\n'], ['a&NewLine;b', 'a&NewLine;b\n'], ['a&#10; b', 'a&#10; b\n'],
    ['&#10;b', '&#10;b\n'], ['a&#10;&#10;b', 'a&#10;&#10;b\n'], ['a&nbsp; before a line ending', 'a&nbsp;\nb\n'], ['a code span', '`a &#10;b`\n'],
    ['a link title', '[a](https://example.com "t &#10;u")\n'], ['an image description', '![a &#10;b](https://example.com/i.png)\n'],
  ])('still fine: %s', async (_n, md) => {
    expect(await ok(md)).toBe(true);
  });
});

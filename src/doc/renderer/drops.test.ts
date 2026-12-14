// @vitest-environment happy-dom
// R106: no silent drops. What GitHub shows is shown (math source, plain block quotes), and the Worker refuses any parse
// whose document does not carry every character of the Markdown's text, in order. N1/N3: links that only look absolute,
// and fragment handling that only Markdown links get.
import { NodeType, Schema } from '@milkdown/kit/prose/model';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { coversText, parseChecked } from '../guard-work';
import { parseMdast } from '../source';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from './editor';
import { createDocParser } from './schema';

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); vi.restoreAllMocks(); });

async function open(md: string) {
  const g = await guarded(md);
  const el = document.createElement('div');
  document.body.append(el);
  const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
  const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: { render: async () => 'error' }, links });
  opened.push(ed);
  return { el, ed };
}

describe('the math chip shows the block as written (R106)', () => {
  test.each([
    ['top level', 'Intro.\n\n$$\\text{ZQ1 Approve only after the key is rotated} \\\\\nE = mc^2\n$$\n\nOutro.\n', 'ZQ1 Approve only after the key is rotated'],
    ['in an alert', '> [!NOTE]\n> $$\\text{ZQ2 hidden in alert}\n> x\n> $$\n', 'ZQ2 hidden in alert'],
    ['in a list', '- $$ZQ3\n  y\n  $$\n', 'ZQ3'],
  ])('%s: text on the opening $$ line is visible', async (_where, md, words) => {
    const { el } = await open(md);
    const chip = el.querySelector('[data-node="math_block"]')!;
    expect(chip).not.toBeNull();
    expect(chip.textContent).toContain(words);
    expect(chip.querySelector('pre code')!.textContent!.startsWith('$$')).toBe(true);
  });
});

describe('an alert marker must be the whole first line (R106)', () => {
  test.each([
    ['emphasis', '> [!IMPORTANT] **ZQ4 plain quote on GitHub**\n> more\n'],
    ['code', '> [!WARNING] `ZQ4`\n> more\n'],
    ['a link', '> [!NOTE] [ZQ4](https://example.com)\n> more\n'],
    ['inline HTML', '> [!TIP] <b>ZQ4</b>\n> more\n'],
  ])('a marker followed by %s on its line is a plain block quote, marker text kept', async (_what, md) => {
    const { el, ed } = await open(md);
    expect(el.querySelector('[data-node="alert"]')).toBeNull();
    expect(ed.doc.child(0).type.name).toBe('blockquote');
    expect(el.querySelector('blockquote')!.textContent).toMatch(/\[!(IMPORTANT|WARNING|NOTE|TIP)\].*ZQ4/);
  });

  // R113 (drops #6): a marker with nothing after it is a plain quote on GitHub (no-false-refusals.test.ts).
  test.each([
    ['then text', '> [!NOTE]\n> careful\n'],
    ['then emphasis', '> [!CAUTION]\n> **careful**\n'],
    ['with trailing spaces', '> [!TIP]   \n> careful\n'],
  ])('a marker on its own line (%s) is still an alert', async (_what, md) => {
    const { el } = await open(md);
    expect(el.querySelector('[data-node="alert"]')).not.toBeNull();
  });
});

describe('the Worker refuses a document that lost any of its text (R106)', () => {
  test('coversText: every character of the text-bearing values, in order, in the document text and chip sources', async () => {
    const parse = await createDocParser();
    expect(coversText(parseMdast('a\n\nZQ1\n\nb\n'), parse('a\n\nZQ1\n\nb\n'))).toBe(true);
    expect(coversText(parseMdast('a\n\nZQ1\n\nb\n'), parse('a\n\nb\n'))).toBe(false);
    expect(coversText(parseMdast('```js\nconst ZQ2 = 1;\n```\n'), parse('```js\nconst = 1;\n```\n'))).toBe(false);
    expect(coversText(parseMdast('<div>ZQ3</div>\n'), parse('<div></div>\n'))).toBe(false);
    expect(coversText(parseMdast('---\nZQ4: 1\n---\n'), parse('---\nx: 1\n---\n'))).toBe(false);
    // the math chip's source holds the opening line, the value alone does not
    const math = '$$ZQ5\nx\n$$\n';
    const doc = parse(math);
    expect(coversText(parseMdast(math), doc)).toBe(true);
    const valueOnly = doc.type.schema.node('doc', null, [doc.type.schema.nodes.math_block!.create({ value: 'x', source: 'x' })]);
    expect(coversText(parseMdast(math), valueOnly)).toBe(false);
  });

  // F-22: Milkdown turns a line ending and the spaces and tabs before it into one line break, so the check drops those
  // spaces too. Every refused string the review measured is drawn, with its words.
  test.each([
    ['a &#10;b\n', ['a', 'b']], ['a\t&#10;b\n', ['a', 'b']], ['a &#13; b\n', ['a', ' b']], ['a&#32;\nb\n', ['a', 'b']], ['a&#9;\nb\n', ['a', 'b']],
    ['*a &#10; b*\n', ['a', ' b']], ['| h |\n| - |\n| x &#10; y |\n', ['x', ' y']], ['Line one &#10; line two\n', ['Line one', ' line two']],
    ['use &#10;\n', ['use']], ['# Head &#10; x\n', ['Head', ' x']], ['> quote &#10; x\n', ['quote', ' x']], ['text&#32;\nmore\n', ['text', 'more']],
    ['Text $$a \nb$$ text\n', ['$$a', 'b$$ text']],
  ] as Array<[string, string[]]>)('F-22: %j is drawn, not refused', async (md, words) => {
    const parse = await createDocParser();
    expect(parseChecked(parse, md).ok).toBe(true);
    const { el } = await open(md);
    for (const w of words) expect(el.textContent).toContain(w);
  });

  test('F-22: only spaces and tabs before a line ending are let go; a lost word beside them is still a drop', async () => {
    const parse = await createDocParser();
    const doc = parse('a &#10;b\n');
    const schema = doc.type.schema;
    // The same paragraph with the "b" lost after the break
    const lost = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('a'), schema.nodes.hardbreak!.create({ isInline: true })])]);
    expect(coversText(parseMdast('a &#10;b\n'), doc)).toBe(true);
    expect(coversText(parseMdast('a &#10;b\n'), lost)).toBe(false);
    // A space that is not before a line ending is still looked for
    const noSpace = schema.node('doc', null, [schema.node('paragraph', null, [schema.text('ab')])]);
    expect(coversText(parseMdast('a b\n'), noSpace)).toBe(false);
  });

  test('F-22: letting those spaces go is linear: 400,000 spaces with no line ending after them, and 10,000 short lines', async () => {
    const parse = await createDocParser();
    for (const md of ['a' + ' '.repeat(400_000) + 'b&#10;c\n', 'a &#10;'.repeat(10_000) + 'b\n']) {
      const t0 = performance.now();
      expect(coversText(parseMdast(md), parse(md))).toBe(true);
      expect(performance.now() - t0).toBeLessThan(5_000);
    }
  });

  // F-2, F-3: a footnote GitHub draws is drawn: a call whose label GitHub trims, and a second label that differs from
  // the first only by a dotless ı. The coverage check reads the shaped tree, so dropping the definition would be silent.
  test.each([
    ['Note a[^ x].\n\n[^x]: ZQ-DEF hidden text\n'],
    ['Note a[^x ].\n\n[^x]: ZQ-DEF hidden text\n'],
    ['See[^i] and[^ı].\n\n[^i]: benign\n\n[^ı]: ZQ-DEF hidden text\n'],
  ])('F-2, F-3: the definition in %j is drawn', async (md) => {
    const parse = await createDocParser();
    expect(parseChecked(parse, md).ok).toBe(true);
    const { el } = await open(md);
    expect(el.textContent).toContain('ZQ-DEF hidden text');
  });

  test('a node whose creation throws (Milkdown catches it and drops the node) makes parsed.ok false', async () => {
    const parser = await createDocParser();
    const real = NodeType.prototype.createAndFill;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(NodeType.prototype, 'createAndFill').mockImplementation(function (this: NodeType, ...a: Parameters<NodeType['createAndFill']>) {
      if (this.name === 'alert') throw new RangeError('forced');
      return real.apply(this, a);
    });
    expect(parseChecked(parser, 'before ZQ1\n\n> [!NOTE]\n> ZQ2 hidden\n\nafter ZQ3\n').ok).toBe(false);
  });

  test('a text node whose creation throws (and the sibling Milkdown loses with it) makes parsed.ok false', async () => {
    const parser = await createDocParser();
    const real = Schema.prototype.text;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(Schema.prototype, 'text').mockImplementation(function (this: Schema, ...a: Parameters<Schema['text']>) {
      if (a[0].includes('ZQ7')) throw new RangeError('forced');
      return real.apply(this, a);
    });
    expect(parseChecked(parser, 'one *two* ZQ7 three\n').ok).toBe(false);
  });

  test('no false alarms: every Markdown file in this repository, and a document of every construct, passes', async () => {
    const parser = await createDocParser();
    // The Markdown corpus (CRLF, BOM, CR-only, mixed endings, every construct), the docs, and the project's own notes.
    const found = import.meta.glob(['/test/corpus/**/*.md', '/docs/**/*.md', '/*.md', '/.superpowers/**/*.md'], { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
    const files = Object.keys(found);
    expect(files.length).toBeGreaterThan(20);
    const every = [
      '---', 'title: t', '---', '', '# H *e* `c` [l](https://x.example "t") ![i](a.png) <b>x</b> &amp; \\* $5', 'Setext', '===', '',
      'soft\nbreak and hard  \nbreak', '', '> quote\n> > nested', '', '> [!NOTE]\n> alert **b**', '', '- [ ] task\n- [x] done\n  1. ordered\n     ```js\n     let a = 1;\n     ```',
      '', '| a | b |\n| :- | -: |\n| `x\\|y` | ~~s~~ |', '', 'www.example.com and <https://example.com> and a@b.co', '', 'Foot[^1] and [ref][r].', '', '[^1]: note **n**', '', '[r]: https://example.com',
      '', '<!-- comment -->', '', '<details><summary>S</summary>\n\nbody\n\n</details>', '', '$$\nx^2\n$$', '', 'inline $$y$$ math', '', '```mermaid\ngraph TD\n```', '', '    indented code', '', '***', '',
      'CRLF line\r\nnext\r\n', 'Lone\rCR', '',
    ].join('\n');
    for (const [name, text] of [...files.map((f) => [f, found[f]!] as const), ['every construct', every] as const]) {
      const r = parseChecked(parser, text);
      expect(r.ok, name).toBe(true);
    }
    // It parses every local note too (2.5 MB of .superpowers files, about 3 s alone), so it gets more than the default
    // 5 s when the suite runs in parallel.
  }, 30_000);
});

describe('links that only look absolute (N1) and fragment handling (N3)', () => {
  test('http(s) addresses without // are plain text in Markdown links and autolinks', async () => {
    const { el } = await open('[Read the design notes](https:#/attacker/repo/pull/1?file=notes.md) and <https:#/attacker/repo/pull/2> and [x](HTTPS:/api/auth/login)\n');
    expect(el.querySelectorAll('a')).toHaveLength(0);
    expect(el.textContent).toContain('Read the design notes');
  });

  test('raw HTML hrefs without // are removed', async () => {
    const { el } = await open('<div><a href="https:#/attacker/repo/pull/3">a</a> <a href="HTTPS:/api/auth/login">b</a></div>\n');
    expect(el.querySelectorAll('[data-role="html-preview"] a[href]')).toHaveLength(0);
  });

  test('a forged fragment link inside a preview neither scrolls nor stops its click; previews carry no data-* attributes', async () => {
    const { el } = await open('[go](#far)\n\n<div><a data-fragment="far" role="link" href="https://example.com/">raw</a></div>\n\n# Far\n');
    const preview = el.querySelector('[data-role="html-preview"]')!;
    expect(preview.querySelector('[data-fragment]')).toBeNull();
    // even an element made to look like one (as if it had survived) is not followed
    const forged = document.createElement('a');
    forged.setAttribute('data-fragment', 'far');
    forged.setAttribute('role', 'link');
    forged.textContent = 'forged';
    preview.append(forged);
    const scroll = vi.fn();
    (el.querySelector('h1') as HTMLElement).scrollIntoView = scroll;
    for (const ev of [new MouseEvent('click', { bubbles: true, cancelable: true }), new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })]) {
      forged.dispatchEvent(ev);
      expect(ev.defaultPrevented, ev.type).toBe(false);
    }
    expect(scroll).not.toHaveBeenCalled();
    // the real Markdown link still works
    const real = new MouseEvent('click', { bubbles: true, cancelable: true });
    el.querySelector('p [data-fragment]')!.dispatchEvent(real);
    expect(real.defaultPrevented).toBe(true);
    expect(scroll).toHaveBeenCalledOnce();
  });
});

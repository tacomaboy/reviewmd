/// <reference types="node" />
import { beforeAll, describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { analyzeSource, parseMdast } from './source';
import { buildSourceMap, lineToPos, locateQuote, posToLine, type BlockRange } from './sourcemap';
import { createDocParser } from './renderer/schema';

const CORPUS = new URL('../../test/corpus/markdown/', import.meta.url);
let parse: (markdown: string) => PmNode;

beforeAll(async () => {
  parse = await createDocParser();
});

function build(text: string) {
  const info = analyzeSource(text);
  const root = parseMdast(info.text);
  const doc = parse(info.text);
  return { info, root, doc, map: buildSourceMap(info, root, doc) };
}

function walk(blocks: BlockRange[], fn: (b: BlockRange) => void) {
  for (const b of blocks) {
    fn(b);
    if (b.children) walk(b.children, fn);
  }
}

const corpusFiles = readdirSync(CORPUS).filter((f) => f.endsWith('.md'));

function checkNoOverlap(blocks: BlockRange[]) {
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    expect(b.from).toBeLessThan(b.to);
    expect(b.startLine).toBeLessThanOrEqual(b.endLine);
    if (i > 0) {
      expect(b.from).toBeGreaterThanOrEqual(blocks[i - 1].to);
      expect(b.pmPos).toBeGreaterThanOrEqual(blocks[i - 1].pmPos + blocks[i - 1].pmSize);
    }
    if (b.children) {
      for (const c of b.children) {
        expect(c.from).toBeGreaterThanOrEqual(b.from);
        expect(c.to).toBeLessThanOrEqual(b.to);
        expect(c.pmPos).toBeGreaterThan(b.pmPos);
        expect(c.pmPos + c.pmSize).toBeLessThanOrEqual(b.pmPos + b.pmSize);
      }
      checkNoOverlap(b.children);
    }
  }
}

describe('document parser (schema)', () => {
  test('front matter, raw HTML, alert, mermaid and block math become source-preserving nodes', () => {
    const md = '---\ntitle: T\n---\n\n<div>raw</div>\n\n> [!NOTE]\n> careful\n\n```mermaid\ngraph TD; A-->B\n```\n\n$$\nx^2\n$$\n\ntext with <b>inline</b> html and $5 and $10\n';
    const doc = parse(md);
    expect(doc.content.content.map((n) => n.type.name)).toEqual(['front_matter', 'html_block', 'alert', 'mermaid', 'math_block', 'paragraph']);
    expect(doc.child(0).attrs.source).toBe('---\ntitle: T\n---');
    expect(doc.child(1).attrs.source).toBe('<div>raw</div>');
    expect(doc.child(2).attrs.kind).toBe('note');
    expect(doc.child(2).textContent).toBe('careful');
    expect(doc.child(3).attrs.source).toBe('```mermaid\ngraph TD; A-->B\n```');
    expect(doc.child(4).attrs.source).toBe('$$\nx^2\n$$');
    expect(doc.child(5).textContent).toContain('$5 and $10');
  });

  test('a plain blockquote that is not an alert stays a blockquote', () => {
    expect(parse('> [!UNKNOWN]\n> hi\n').child(0).type.name).toBe('blockquote');
  });
});

describe('buildSourceMap', () => {
  test('every corpus doc maps 1:1 or reports coarse; no block ranges overlap', () => {
    expect(corpusFiles.length).toBeGreaterThanOrEqual(20);
    let mapped = 0;
    for (const f of corpusFiles) {
      const { map, root, doc, info } = build(readFileSync(new URL(f, CORPUS)).toString('utf8'));
      if (map.coarse) {
        expect(map.blocks).toEqual([]);
        continue;
      }
      mapped++;
      expect(map.blocks.length, f).toBe(root.children.length);
      expect(map.blocks.length, f).toBe(doc.childCount);
      checkNoOverlap(map.blocks);
      walk(map.blocks, (b) => {
        expect(b.endLine, f).toBeLessThanOrEqual(info.lineCount);
        expect(b.startLine, f).toBeGreaterThanOrEqual(1);
      });
    }
    expect(mapped).toBeGreaterThanOrEqual(corpusFiles.length - 6);
  });

  test('CR-only files are coarse', () => {
    const { map } = build(readFileSync(new URL('21-cr-only.md', CORPUS)).toString('utf8'));
    expect(map.coarse).toBe(true);
  });

  test('a lone CR inside an LF file is coarse (parser and GitHub would disagree on lines)', () => {
    expect(build('a\nb\rc\n\nd\n').map.coarse).toBe(true);
  });

  test('CRLF and BOM files keep GitHub line numbers', () => {
    const lf = build('# T\n\npara\n\n- a\n- b\n');
    const crlf = build('\uFEFF# T\r\n\r\npara\r\n\r\n- a\r\n- b\r\n');
    expect(crlf.map.coarse).toBe(false);
    expect(crlf.map.blocks.map((b) => [b.startLine, b.endLine])).toEqual(lf.map.blocks.map((b) => [b.startLine, b.endLine]));
    expect(crlf.map.blocks.map((b) => [b.startLine, b.endLine])).toEqual([[1, 1], [3, 3], [5, 6]]);
    expect(crlf.info.text.slice(crlf.map.blocks[1].from, crlf.map.blocks[1].to)).toBe('para');
  });

  test('mdast/PM count mismatch is reported as coarse', () => {
    const info = analyzeSource('a\n\nb\n');
    const root = parseMdast(info.text);
    const doc = parse('a\n');
    expect(buildSourceMap(info, root, doc).coarse).toBe(true);
  });

  test('list items and table rows get child ranges; block quote children too', () => {
    const { map, info } = build('- one\n- two\n  - nested\n\n| a | b |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |\n\n> q1\n>\n> q2\n');
    expect(map.coarse).toBe(false);
    const [list, table, quote] = map.blocks;
    expect(list.children?.map((c) => [c.startLine, c.endLine])).toEqual([[1, 1], [2, 3]]);
    expect(info.text.slice(list.children![1].from, list.children![1].to)).toBe('- two\n  - nested');
    expect(list.children![1].children?.length).toBe(2);
    expect(table.children?.map((c) => c.startLine)).toEqual([5, 7, 8]);
    expect(quote.children?.map((c) => c.startLine)).toEqual([10, 12]);
  });

  test('lineToPos/posToLine round-trip on block starts for every corpus doc', () => {
    for (const f of corpusFiles) {
      const { map, doc } = build(readFileSync(new URL(f, CORPUS)).toString('utf8'));
      walk(map.blocks, (b) => {
        const pos = lineToPos(map, doc, b.startLine);
        expect(pos, f).not.toBeNull();
        expect(posToLine(map, pos!), `${f} line ${b.startLine}`).toBe(b.startLine);
      });
    }
  });

  test('lineToPos handles blank lines, out-of-range lines and code lines', () => {
    const { map, doc } = build('para\n\n```ts\nconst a = 1;\nconst b = 2;\n```\n');
    expect(lineToPos(map, doc, 0)).toBeNull();
    expect(lineToPos(map, doc, 99)).toBeNull();
    expect(lineToPos(map, doc, 2)).toBe(map.blocks[1].pmPos);
    const code = map.blocks[1];
    const second = lineToPos(map, doc, 5)!;
    expect(doc.textBetween(second, second + 12)).toBe('const b = 2;');
    expect(code.startLine).toBe(3);
    expect(posToLine(map, -1)).toBeNull();
  });

  test('analysing and mapping the largest corpus doc stays under 200 ms', () => {
    const f = corpusFiles.map((n) => ({ n, s: readFileSync(new URL(n, CORPUS)).length })).sort((a, b) => b.s - a.s)[0].n;
    const text = readFileSync(new URL(f, CORPUS)).toString('utf8');
    parse(text); // warm up
    const t0 = performance.now();
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = parse(info.text);
    buildSourceMap(info, root, doc);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});

describe('locateQuote', () => {
  const text = 'Alpha beta gamma.\n\nsecond paragraph with a repeated word beta here.\n\nthird paragraph\nwrapped over lines with beta again.\n\n' + 'filler\n\n'.repeat(12) + 'far paragraph with unique-far-word.\n';
  const q = (exact: string, prefix = '', suffix = ''): { exact: string; prefix: string; suffix: string } => ({ exact, prefix, suffix });

  test('finds the quote on its own line, using prefix/suffix as tie-breakers', () => {
    const { map, doc } = build(text);
    const r = locateQuote(doc, map, 3, q('beta', 'repeated word ', ' here'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('beta');
    expect(doc.textBetween(r.from - 14, r.to + 5)).toBe('repeated word beta here');
    const first = locateQuote(doc, map, 1, q('beta', 'Alpha ', ' gamma'))!;
    expect(first.from).toBeLessThan(r.from);
  });

  test('falls back within ±5 lines, nearest first', () => {
    const { map, doc } = build(text);
    // quote lives on line 3, anchored at line 5 (wrapped para starts at 5)
    const r = locateQuote(doc, map, 5, q('repeated word'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('repeated word');
    // "beta": line 6 holds one; asked from line 7... nearest wins over line 1 and 3 ones
    const near = locateQuote(doc, map, 6, q('beta'))!;
    expect(doc.textBetween(near.from - 10, near.to)).toContain('with beta');
  });

  test('returns null rather than guessing when the quote is missing or too far away', () => {
    const { map, doc } = build(text);
    expect(locateQuote(doc, map, 3, q('does not appear'))).toBeNull();
    expect(locateQuote(doc, map, 1, q('unique-far-word'))).toBeNull();
    expect(locateQuote(doc, map, 3, q(''))).toBeNull();
  });

  test('coarse maps search the whole document and refuse ambiguous quotes', () => {
    const { map, doc } = build('x beta y\rbeta z\r');
    expect(map.coarse).toBe(true);
    expect(locateQuote(doc, map, 1, q('beta'))).toBeNull();
    const r = locateQuote(doc, map, 1, q('beta', 'x ', ' y'));
    expect(r).not.toBeNull();
  });

  test('returns positions inside inline-formatted text and lists', () => {
    const { map, doc } = build('- item with **bold phrase** inside\n- second item\n');
    const r = locateQuote(doc, map, 1, q('bold phrase inside'))!;
    expect(doc.textBetween(r.from, r.to)).toBe('bold phrase inside');
  });
});


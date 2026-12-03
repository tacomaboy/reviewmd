/// <reference types="node" />
import { describe, expect, test } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { analyzeSource, parseMdast } from './source';

const CORPUS = new URL('../../test/corpus/markdown/', import.meta.url);

describe('analyzeSource', () => {
  test('plain LF text', () => {
    const info = analyzeSource('a\nb\nc\n');
    expect(info).toMatchObject({ bom: false, eol: 'lf', lineCount: 3, lineStarts: [0, 2, 4] });
  });

  test('no final newline still counts the last line', () => {
    const info = analyzeSource('a\nb');
    expect(info.lineCount).toBe(2);
    expect(info.lineStarts).toEqual([0, 2]);
  });

  test('CRLF: lines are split on \\n only and the \\r stays at the end of its line', () => {
    const info = analyzeSource('one\r\ntwo\r\nthree\r\n');
    expect(info.eol).toBe('crlf');
    expect(info.lineCount).toBe(3);
    expect(info.lineStarts).toEqual([0, 5, 10]);
  });

  test('BOM is recorded and excluded from offsets, like GitHub shows lines', () => {
    const info = analyzeSource('\uFEFFhello\nworld\n');
    expect(info.bom).toBe(true);
    expect(info.text).toBe('hello\nworld\n');
    expect(info.lineStarts).toEqual([0, 6]);
  });

  test('mixed endings', () => {
    const info = analyzeSource('a\r\nb\nc\r\n');
    expect(info.eol).toBe('mixed');
    expect(info.lineCount).toBe(3);
  });

  test('CR-only: eol is cr and the whole text is one line', () => {
    const info = analyzeSource('a\rb\rc\r');
    expect(info.eol).toBe('cr');
    expect(info.lineCount).toBe(1);
  });

  test('empty text has no lines and counts as lf', () => {
    expect(analyzeSource('')).toMatchObject({ eol: 'lf', lineCount: 0, lineStarts: [], bom: false });
  });

  test('line numbers match GitHub for CRLF/BOM/mixed/CR (corpus bytes)', () => {
    const crlf = readFileSync(new URL('03-crlf-runbook.md', CORPUS)).toString('utf8');
    const info = analyzeSource(crlf);
    const lines = crlf.split('\n');
    expect(info.eol).toBe('crlf');
    const seventh = info.text.slice(info.lineStarts[6], info.lineStarts[7] ?? info.text.length);
    expect(seventh).toBe(lines[6] + (lines.length > 7 ? '\n' : ''));

    const bom = analyzeSource(readFileSync(new URL('04-bom-readme.md', CORPUS)).toString('utf8'));
    expect(bom.bom).toBe(true);
    expect(bom.text.startsWith('\uFEFF')).toBe(false);
    expect(bom.lineStarts[0]).toBe(0);

    const cr = analyzeSource(readFileSync(new URL('21-cr-only.md', CORPUS)).toString('utf8'));
    expect(cr.eol).toBe('cr');
    expect(cr.lineCount).toBe(1);

    const mixed = analyzeSource(readFileSync(new URL('22-mixed-eol.md', CORPUS)).toString('utf8'));
    expect(mixed.eol).toBe('mixed');
  });
});

describe('corpus bytes survive checkout (.gitattributes test/corpus/** -text)', () => {
  test('the CRLF fixture keeps its \\r\\n bytes and the BOM fixture its EF BB BF', () => {
    const crlf = readFileSync(new URL('03-crlf-runbook.md', CORPUS));
    expect(crlf.includes(Buffer.from('\r\n'))).toBe(true);
    expect(crlf.toString('latin1').replace(/\r\n/g, '').includes('\n')).toBe(false);
    const bom = readFileSync(new URL('04-bom-readme.md', CORPUS));
    expect([...bom.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(readFileSync(new URL('21-cr-only.md', CORPUS)).includes(Buffer.from('\n'))).toBe(false);
  });

  test('the corpus has at least 20 documents', () => {
    expect(readdirSync(CORPUS).filter((f) => f.endsWith('.md')).length).toBeGreaterThanOrEqual(20);
  });
});

describe('parseMdast', () => {
  test('front matter becomes a yaml node', () => {
    const root = parseMdast('---\ntitle: x\n---\n\n# Hi\n');
    expect(root.children.map((c) => c.type)).toEqual(['yaml', 'heading']);
  });

  test('GFM tables, task lists and footnotes parse', () => {
    const root = parseMdast('| a | b |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n\nText[^1]\n\n[^1]: note\n');
    expect(root.children.map((c) => c.type)).toEqual(['table', 'list', 'paragraph', 'footnoteDefinition']);
  });

  test('block $$ math is math; $5 and $10 stays prose', () => {
    const root = parseMdast('$$\nx = 1\n$$\n\nIt costs $5 and $10 today.\n');
    expect(root.children.map((c) => c.type)).toEqual(['math', 'paragraph']);
    const para = root.children[1];
    expect(JSON.stringify(para)).not.toContain('inlineMath');
  });
});

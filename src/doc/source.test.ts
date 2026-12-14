import { describe, expect, test } from 'vitest';
import { analyzeSource, parseMdast } from './source';
import { corpusBytes, corpusNames, corpusText } from '../../test/support/corpus.mjs';

function hasBytes(haystack: Uint8Array, needle: number[]): boolean {
  for (let i = 0; i + needle.length <= haystack.length; i++) {
    if (needle.every((b, j) => haystack[i + j] === b)) return true;
  }
  return false;
}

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
    const crlf = corpusText('03-crlf-runbook.md');
    const info = analyzeSource(crlf);
    const lines = crlf.split('\n');
    expect(info.eol).toBe('crlf');
    const seventh = info.text.slice(info.lineStarts[6], info.lineStarts[7] ?? info.text.length);
    expect(seventh).toBe(lines[6] + (lines.length > 7 ? '\n' : ''));

    const bomText = corpusText('04-bom-readme.md');
    expect(bomText.charCodeAt(0)).toBe(0xfeff);
    const bom = analyzeSource(bomText);
    expect(bom.bom).toBe(true);
    expect(bom.text).toBe(bomText.slice(1));
    // Line 2 starts right after the first newline; with the mark gone that offset is one less than in the stored text.
    const firstNewline = bomText.indexOf('\n');
    expect(bom.lineStarts[1]).toBe(firstNewline);
    expect(bom.text.slice(0, bom.lineStarts[1])).toBe(bomText.slice(1, firstNewline + 1));

    const cr = analyzeSource(corpusText('21-cr-only.md'));
    expect(cr.eol).toBe('cr');
    expect(cr.lineCount).toBe(1);

    const mixed = analyzeSource(corpusText('22-mixed-eol.md'));
    expect(mixed.eol).toBe('mixed');
  });
});

describe('corpus bytes survive checkout (.gitattributes test/corpus/** -text)', () => {
  test('the CRLF fixture keeps its \\r\\n bytes and the BOM fixture its EF BB BF', () => {
    const crlf = corpusBytes('03-crlf-runbook.md');
    expect(hasBytes(crlf, [0x0d, 0x0a])).toBe(true);
    // Every LF byte is preceded by a CR byte.
    expect(crlf.every((b, i) => b !== 0x0a || crlf[i - 1] === 0x0d)).toBe(true);
    expect([...corpusBytes('04-bom-readme.md').subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(corpusBytes('21-cr-only.md').includes(0x0a)).toBe(false);
  });

  test('the corpus has at least 20 documents', () => {
    expect(corpusNames().length).toBeGreaterThanOrEqual(20);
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

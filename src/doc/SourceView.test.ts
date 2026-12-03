// @vitest-environment happy-dom
import { language, syntaxTree } from '@codemirror/language';
import { describe, expect, test } from 'vitest';
import { analyzeSource } from './source';
import { sourceState } from './SourceView';

const make = (text: string) => sourceState(analyzeSource(text));

describe('SourceView state', () => {
  test('is read-only, with the file text and no byte-order mark', () => {
    const s = make('﻿a\nb\n');
    expect(s.readOnly).toBe(true);
    expect(s.doc.toString()).toBe('a\nb\n');
  });

  test('LF files: lines match GitHub (a final newline does not start another line)', () => {
    const t = 'one\ntwo\nthree\n';
    const s = make(t);
    expect(s.lineBreak).toBe('\n');
    expect(s.doc.lines).toBe(analyzeSource(t).lineCount + 1); // CodeMirror shows the empty last line; GitHub does not number it
    expect(s.doc.line(3).text).toBe('three');
  });

  test('CRLF files: the line separator is CRLF, so every CodeMirror line is a GitHub line', () => {
    const t = 'one\r\ntwo\r\nthree';
    const s = make(t);
    expect(s.lineBreak).toBe('\r\n');
    expect(s.doc.lines).toBe(3);
    expect(s.doc.line(2).text).toBe('two');
    expect(analyzeSource(t).lineCount).toBe(3);
  });

  test('CR-only files are one line, as GitHub counts them, and keep their carriage returns', () => {
    const t = 'one\rtwo\rthree';
    const s = make(t);
    expect(s.doc.lines).toBe(1);
    expect(s.doc.toString()).toBe(t);
  });

  test('mixed line endings use default splitting and stay read-only', () => {
    const t = 'one\r\ntwo\nthree\r\nfour';
    const s = make(t);
    expect(s.readOnly).toBe(true);
    expect(s.doc.lines).toBe(4);
    expect(s.doc.line(2).text).toBe('two');
  });

  test('Markdown syntax only when the Worker cleared it (R96); plain text otherwise, with the same lines and gutters', () => {
    const info = analyzeSource('# a\n\n[](x)\n');
    const plain = sourceState(info);
    expect(plain.facet(language)).toBeNull();
    expect(syntaxTree(plain).length).toBe(0);
    const md = sourceState(info, { syntax: true });
    expect(md.facet(language)?.name).toBe('markdown');
    expect(md.doc.lines).toBe(plain.doc.lines);
    expect(sourceState(info, { syntax: false }).facet(language)).toBeNull();
  });
});

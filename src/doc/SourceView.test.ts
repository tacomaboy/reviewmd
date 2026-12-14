// @vitest-environment happy-dom
import { language, syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { RangeSet } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker } from '@codemirror/view';
import { describe, expect, test, vi } from 'vitest';
import { makeEarmark } from '../review/earmarks';
import type { GuardedSource } from './parse-guard';
import { analyzeSource } from './source';
import { sourceDocument, sourceInput, sourceOffset, sourcePosition, sourceState } from './source-state';
import { createSourceEditor } from './SourceView';

/** The guard's Source input for `text` (tests stand in for the guard, so they may make one). */
const source = (text: string, syntax: boolean) => ({ info: sourceInput(text), syntax }) as unknown as GuardedSource;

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

  test.each(['\n', '\r\n', '\r'])('the shared document preserves Source positions for %j line endings', (eol) => {
    const info = sourceInput(`one${eol}two${eol}three${eol}`);
    const doc = sourceDocument(info);
    const stateDoc = sourceState(info).doc;
    expect(doc.length).toBe(stateDoc.length);
    expect(doc.lines).toBe(stateDoc.lines);
    expect(doc.toJSON()).toEqual(stateDoc.toJSON());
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

// R105: a cleared Source view finishes its syntax tree once, when it is created, so scrolling never starts a parse again.
describe('createSourceEditor', () => {
  test('the Source editor is a tab stop with a drawn caret and selection, and stays read-only', () => {
    const host = document.createElement('div');
    const { view } = createSourceEditor(host, source('one', false), { theme: 'light' });
    try {
      expect(view.state.readOnly).toBe(true);
      expect(view.contentDOM.tabIndex).toBe(0);
      expect(view.contentDOM.getAttribute('aria-readonly')).toBe('true');
      expect(view.contentDOM.getAttribute('contenteditable')).toBe('false');
      expect(view.contentDOM.getAttribute('spellcheck')).toBe('false');
      expect(view.contentDOM.getAttribute('autocorrect')).toBe('off');
      expect(view.dom.querySelector('.cm-cursorLayer')).not.toBeNull();
      expect(view.dom.querySelector('.cm-selectionLayer')).not.toBeNull();
      view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true }));
      expect(view.state.doc.toString()).toBe('one');
    } finally {
      view.destroy();
    }
  });

  test('draws the initial earmark and highlight without dispatching, and skips the same review', () => {
    const host = document.createElement('div');
    document.body.append(host);
    const marker = new class extends GutterMarker {
      toDOM() { return makeEarmark('filled', 1, 'thread'); }
    }();
    const review = {
      markers: RangeSet.of(marker.range(0)),
      decorations: Decoration.set([Decoration.mark({ class: 'rmd-hl' }).range(0, 4)]),
    };
    const dispatch = vi.spyOn(EditorView.prototype, 'dispatch');
    const editor = createSourceEditor(host, source('line\n', false), { theme: 'light', review });
    try {
      expect(host.shadowRoot?.querySelector('.cm-earmark-gutter .rmd-earmark')?.getAttribute('aria-label')).toBe('1 comment');
      expect(host.shadowRoot?.querySelector('.rmd-hl')?.textContent).toBe('line');
      editor.setReview(review);
      expect(dispatch).not.toHaveBeenCalled();
    } finally {
      editor.view.destroy();
      host.remove();
      dispatch.mockRestore();
    }
  });

  test('with syntax, the tree covers the whole document as soon as the view exists', () => {
    const text = '# a\n\n' + 'para [x](y) *z*\n\n'.repeat(2_000);
    const host = document.createElement('div');
    document.body.append(host);
    const { view } = createSourceEditor(host, source(text, true), { theme: 'light' });
    try {
      expect(view.state.doc.length).toBeGreaterThan(30_000);
      expect(syntaxTreeAvailable(view.state, view.state.doc.length)).toBe(true); // the parse is finished: nothing left to do on scroll
    } finally {
      view.destroy();
      host.remove();
    }
  });

  test('F-49: in a mixed file with a bare CR the gutter shows GitHub\'s line numbers', () => {
    // GitHub's lines: 1 "one", 2 "two\rstill two" (a bare CR does not end a line there), 3 "three\r", 4 "four", 5 "five".
    const text = 'one\ntwo\rstill two\nthree\r\nfour\nfive\n';
    const numbers = (t: string) => {
      const host = document.createElement('div');
      document.body.append(host);
      const { view } = createSourceEditor(host, source(t, false), { theme: 'light' });
      try {
        const gutter = host.shadowRoot!.querySelector('.cm-lineNumbers')!;
        // the first element is CodeMirror's hidden spacer, which sizes the gutter for the widest number
        return [...gutter.querySelectorAll('.cm-gutterElement')].slice(1).map((e) => e.textContent);
      } finally {
        view.destroy();
        host.remove();
      }
    };
    // CodeMirror still ends a line at the bare CR (the parse Worker counts lines the same way, R112); that line has no
    // number of its own, like a wrapped line, and every other line has GitHub's. The empty line after the last line
    // break is numbered as in any other file.
    expect(numbers(text)).toEqual(['1', '2', '', '3', '4', '5', '6']);
    expect(numbers('a\r\nb\nc\n')).toEqual(['1', '2', '3', '4']);
    expect(numbers('a\nb\rc\r')).toEqual(['1', '2', '', '']);
  });

  test('without syntax there is no tree to build', () => {
    const host = document.createElement('div');
    const { view } = createSourceEditor(host, source('# a\n', false), { theme: 'dark' });
    expect(syntaxTree(view.state).length).toBe(0);
    view.destroy();
  });
});

describe('Task 21: sourceOffset inverts sourcePosition', () => {
  test.each([
    ['LF', 'one\ntwo\n\nfour'],
    ['CRLF', 'one\r\ntwo\r\n\r\nfour\r\n'],
    ['mixed with bare CR', 'a\r\nb\rc\nd\r\n\r\re\r\n'],
    ['mixed, CRLF at the start and end', '\r\nx\ny\r\n'],
    ['CR only', 'a\rb\rc'],
  ])('%s: every offset that is not the LF of a CRLF maps to a CodeMirror position and back', (_name, text) => {
    const info = analyzeSource(text);
    const toPos = sourcePosition(info);
    const toOffset = sourceOffset(info);
    const doc = sourceDocument(info);
    for (let offset = 0; offset <= info.text.length; offset++) {
      const insideCrlf = info.text[offset - 1] === '\r' && info.text[offset] === '\n';
      if (insideCrlf) continue;
      const pos = toPos(offset);
      expect(pos, `offset ${offset}`).toBeLessThanOrEqual(doc.length);
      expect(toOffset(pos), `offset ${offset}`).toBe(offset);
    }
    // and every CodeMirror position maps to an offset that maps back to it
    for (let pos = 0; pos <= doc.length; pos++) expect(toPos(toOffset(pos)), `pos ${pos}`).toBe(pos);
  });
});

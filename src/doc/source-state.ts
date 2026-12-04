// The Source view's CodeMirror state, in one place and without the DOM: the page's Source view and the parse Worker both
// build it through `sourceState`, so the Worker clears exactly the text CodeMirror will parse, split into lines exactly as
// CodeMirror splits them (R105).
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, gutter, lineNumbers } from '@codemirror/view';
import { analyzeSource, type SourceInfo } from './source';
import { sourceMarkdown } from './source-language';

/**
 * R112: the exact input the Source view holds for a file's text, made the same way on both sides: the page builds its
 * CodeMirror state from this, and the parse Worker clears syntax on this, from the same raw text (one byte-order mark
 * dropped, as GitHub does; a second one stays in the text). The line separator follows from the text (sourceState).
 */
export function sourceInput(raw: string): SourceInfo {
  return analyzeSource(raw);
}

export type SourceStateOptions = {
  /** Markdown syntax (the Lezer parser) only when the parse Worker finished it in time on this state (R105); otherwise plain text. */
  syntax?: boolean;
  extra?: Extension[];
};

/**
 * The state behind Source view. The line separator is the file's own, so CodeMirror's lines are GitHub's lines.
 * A CR-only file has no \n, so it is one line on GitHub: it uses \n here, which keeps the \r characters in that line.
 * Mixed files use CodeMirror's default splitting. Everything is read-only. Line numbers, gutters and wrapping are the
 * same with or without syntax.
 */
export function sourceState(info: SourceInfo, o: SourceStateOptions = {}): EditorState {
  const extensions: Extension[] = [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    ...(o.syntax === true ? [sourceMarkdown(), syntaxHighlighting(defaultHighlightStyle)] : []),
    // Earmarks (comment markers) get their own gutter, left of the line numbers; later tasks add markers to it.
    gutter({ class: 'cm-earmark-gutter' }),
    lineNumbers(),
    EditorView.theme({
      '&': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '0.875rem' },
      '.cm-content': { fontFamily: 'inherit' },
      '.cm-earmark-gutter': { minWidth: '1.25rem' },
    }),
    ...(o.extra ?? []),
  ];
  if (info.eol === 'crlf') extensions.push(EditorState.lineSeparator.of('\r\n'));
  else if (info.eol === 'lf' || info.eol === 'cr') extensions.push(EditorState.lineSeparator.of('\n'));
  return EditorState.create({ doc: info.text, extensions });
}

// The Source view's CodeMirror state, in one place and without the DOM: the page's Source view and the parse Worker both
// build it through `sourceState`, so the Worker clears exactly the text CodeMirror will parse, split into lines exactly as
// CodeMirror splits them (R105).
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorSelection, EditorState, RangeSet, StateEffect, StateField, Text, type Extension, type SelectionRange } from '@codemirror/state';
import { drawSelection, EditorView, gutter, keymap, lineNumbers, type GutterMarker } from '@codemirror/view';
import { analyzeSource, hasLoneCr, lineOfOffset, type SourceInfo } from './source';
import { sourceMarkdown } from './source-language';

export const setSourceMarkers = StateEffect.define<RangeSet<GutterMarker>>();
const sourceMarkers = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update: (markers, tr) => tr.effects.find((effect) => effect.is(setSourceMarkers))?.value ?? markers.map(tr.changes),
});

// A non-editable content element has no native keyboard caret. Use CodeMirror's selection and movement commands.
const sourceKeys = keymap.of([
  cursorKey('ArrowLeft', (view, range) => view.moveByChar(range, false), 'from'),
  cursorKey('ArrowRight', (view, range) => view.moveByChar(range, true), 'to'),
  cursorKey('ArrowUp', (view, range) => view.moveVertically(range, false)),
  cursorKey('ArrowDown', (view, range) => view.moveVertically(range, true)),
  cursorKey('Home', (view, range) => view.moveToLineBoundary(range, false)),
  cursorKey('End', (view, range) => view.moveToLineBoundary(range, true)),
  { key: 'Mod-a', run(view) {
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    return true;
  } },
]);

function cursorKey(key: string, move: (view: EditorView, range: SelectionRange) => SelectionRange, collapse?: 'from' | 'to') {
  return {
    key,
    run(view: EditorView) {
      const range = view.state.selection.main;
      const selection = collapse && !range.empty ? EditorSelection.cursor(range[collapse]) : move(view, range);
      view.dispatch({ selection, scrollIntoView: true });
      return true;
    },
    shift(view: EditorView) {
      const range = view.state.selection.main;
      const head = move(view, range);
      view.dispatch({ selection: EditorSelection.range(range.anchor, head.head, head.goalColumn, head.bidiLevel ?? undefined),
        scrollIntoView: true });
      return true;
    },
  };
}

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
  markers?: RangeSet<GutterMarker>;
  onGutterClick?: (pos: number, event: MouseEvent) => boolean;
  keyboard?: boolean;
  extra?: Extension[];
};

const sourceLineSeparator = (info: SourceInfo) => info.eol === 'crlf' ? '\r\n' : info.eol === 'mixed' ? undefined : '\n';

/** The Source document, including GitHub's single line for CR-only files. */
export function sourceDocument(info: SourceInfo): Text {
  return Text.of(info.text.split(sourceLineSeparator(info) ?? /\r\n?|\n/));
}

/** Convert offsets in SourceInfo.text to CodeMirror positions. Each CRLF occupies one position. */
export function sourcePosition(info: SourceInfo): (offset: number) => number {
  const { text } = info;
  if (!text.includes('\r\n')) return (offset) => offset;
  const positions = new Uint32Array(text.length + 1);
  for (let i = 0; i < text.length; i++) {
    positions[i + 1] = positions[i] + (text[i] === '\r' && text[i + 1] === '\n' ? 0 : 1);
  }
  return (offset) => positions[offset];
}

/** Inverse of sourcePosition. Each CodeMirror line break covers both characters of its original CRLF. */
export function sourceOffset(info: SourceInfo): (pos: number) => number {
  if (info.eol !== 'crlf' && info.eol !== 'mixed') return (pos) => pos;
  const afterBreak: number[] = [];
  for (let cr = info.text.indexOf('\r\n'); cr !== -1; cr = info.text.indexOf('\r\n', cr + 2)) {
    afterBreak.push(cr + 1 - afterBreak.length);
  }
  return (pos) => {
    let lo = 0;
    let hi = afterBreak.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (afterBreak[mid] <= pos) lo = mid + 1;
      else hi = mid;
    }
    return pos + lo;
  };
}

/**
 * F-49: the gutter's number for each Source line, as GitHub numbers it, for a mixed file that holds a bare CR. CodeMirror
 * ends a line at a bare CR there (and the parse Worker counts lines the same way, R112), but GitHub does not: the line
 * after one shows no number, like a wrapped line, and every other line shows GitHub's. Undefined for every other file,
 * whose lines are GitHub's already.
 */
export function githubLineNumbers(info: SourceInfo): ((line: number, state: EditorState) => string) | undefined {
  if (info.eol !== 'mixed' || !hasLoneCr(info.text)) return undefined;
  const { text } = info;
  let toOffset: ((pos: number) => number) | undefined;
  return (line, state) => {
    // CodeMirror also asks for a number past the last line (a run of nines) to size the gutter.
    if (line > state.doc.lines) return String(line);
    toOffset ??= sourceOffset(info);
    const offset = toOffset(state.doc.line(line).from);
    if (text[offset - 1] === '\r') return '';
    // The empty line after a final line break, which GitHub does not show, is numbered as in any other file.
    return String(offset < text.length ? lineOfOffset(info, offset) : info.lineCount + 1);
  };
}

/**
 * The state behind Source view. LF and CRLF use the file's own separator.
 * A CR-only file has no \n, so it is one line on GitHub: it uses \n here, which keeps the \r characters in that line.
 * Mixed files use CodeMirror's default splitting, and their gutter shows GitHub's numbers (githubLineNumbers).
 * Everything is read-only. Line numbers, gutters and wrapping are the same with or without syntax.
 */
export function sourceState(info: SourceInfo, o: SourceStateOptions = {}): EditorState {
  const { markers, onGutterClick } = o;
  const numbers = githubLineNumbers(info);
  const extensions: Extension[] = [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    ...(o.keyboard ? [EditorView.contentAttributes.of({ tabindex: '0', 'aria-label': 'Source text' }), sourceKeys, drawSelection()] : []),
    ...(o.syntax === true ? [sourceMarkdown(), syntaxHighlighting(defaultHighlightStyle)] : []),
    markers === undefined ? sourceMarkers : sourceMarkers.init(() => markers),
    gutter({ class: 'cm-earmark-gutter', markers: (view) => view.state.field(sourceMarkers),
      domEventHandlers: onGutterClick && {
        click: (_view, line, event) => event instanceof MouseEvent && onGutterClick(line.from, event),
      },
    }),
    lineNumbers(numbers ? { formatNumber: numbers } : {}),
    EditorView.theme({
      '&': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '0.875rem' },
      '.cm-content': { fontFamily: 'inherit' },
      '.cm-earmark-gutter': { minWidth: '1.25rem' },
    }),
    ...(o.extra ?? []),
  ];
  const separator = sourceLineSeparator(info);
  if (separator !== undefined) extensions.push(EditorState.lineSeparator.of(separator));
  return EditorState.create({ doc: sourceDocument(info), extensions });
}

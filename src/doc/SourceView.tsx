import { ensureSyntaxTree } from '@codemirror/language';
import { Compartment, RangeSet, StateEffect, StateField, type Extension } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type GutterMarker } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import type { GuardedSource } from './parse-guard';
import { putAway } from './put-away';
import { setSourceMarkers, sourceOffset, sourceState } from './source-state';

export { sourceInput, sourceState, type SourceStateOptions } from './source-state';

const themeExtension = (theme: 'light' | 'dark'): Extension => [
  EditorView.darkTheme.of(theme === 'dark'),
  EditorView.theme({ '&': { color: theme === 'dark' ? '#e6edf3' : '#1f2328', backgroundColor: 'transparent' }, '.cm-gutters': { backgroundColor: 'transparent', color: theme === 'dark' ? '#9198a1' : '#59636e', border: 'none' } }, { dark: theme === 'dark' }),
];

const setHighlights = StateEffect.define<DecorationSet>();
const highlights = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update: (marks, tr) => tr.effects.find((effect) => effect.is(setHighlights))?.value ?? marks.map(tr.changes),
  provide: (field) => EditorView.decorations.from(field),
});
const reviewTheme = EditorView.baseTheme({
  '.rmd-hl': { backgroundColor: 'var(--notice-bg)', cursor: 'pointer' },
  '.rmd-hl-active': { boxShadow: 'inset 0 -2px var(--notice-border)' },
  '.rmd-earmark': { display: 'inline-flex', gap: '0.2em', color: 'var(--notice-border)', cursor: 'pointer', font: '0.75rem/1.5 system-ui, sans-serif', userSelect: 'none' },
  '.rmd-earmark-grey': { color: 'var(--muted)' },
  '.rmd-earmark-filled::before': { content: '"◆"' },
  '.rmd-earmark-outlined::before': { content: '"◇"' },
  '.rmd-earmark-grey::before': { content: '"↶"' },
  '.rmd-earmark-file::before': { content: '"▣"' },
  '.rmd-earmark[data-count]::after': { content: 'attr(data-count)' },
});

/**
 * How long the page lets a cleared Source view finish its syntax tree when it is created. The Worker already finished the
 * same tree within 150 ms (R105), so this is only a ceiling for a much slower machine; past it, parsing goes on in the
 * background as CodeMirror normally does.
 */
const FINISH_TREE_MS = 1000;

export type SourceReview = { markers: RangeSet<GutterMarker>; decorations: DecorationSet };

/**
 * Builds the read-only CodeMirror view in `host`'s shadow root, from the parse guard's Source input only (R112): its
 * text is exactly what the Worker measured, and it has syntax only if the Worker cleared that same text. With syntax,
 * the syntax tree is finished once, here, so scrolling never starts a parse again.
 */
export function createSourceEditor(host: HTMLElement, source: GuardedSource, o: {
  theme: 'light' | 'dark'; review?: SourceReview | null; onGutterClick?: (pos: number, event: MouseEvent) => boolean;
}) {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.replaceChildren(mount);
  const themes = new Compartment();
  const syntax = source.syntax === true;
  const initialReview = o.review ?? null;
  let review = initialReview;
  const listeners = new Set<() => void>();
  // Index GitHub's lines once so the first caret change does no whole-file work.
  const offset = sourceOffset(source.info);
  const blankLines = new Set<number>();
  const blank = /[^\S\n]*(?:\n|$)/y;
  source.info.lineStarts.forEach((from, i) => {
    blank.lastIndex = from;
    if (blank.test(source.info.text)) blankLines.add(i + 1);
  });
  const state = sourceState(source.info, {
    syntax, keyboard: true, markers: initialReview?.markers, onGutterClick: o.onGutterClick,
    extra: [
      themes.of(themeExtension(o.theme)), initialReview ? highlights.init(() => initialReview.decorations) : highlights, reviewTheme,
      EditorView.updateListener.of((update) => {
        if (update.selectionSet && !update.startState.selection.eq(update.state.selection)) {
          for (const listener of listeners) listener();
        }
      }),
    ],
  });
  const view = new EditorView({ root: shadow, parent: mount, state });
  if (syntax) ensureSyntaxTree(view.state, view.state.doc.length, FINISH_TREE_MS);
  return {
    source, view, themes, host, offset, blankLines,
    onSelectionChange(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    lineTop: (pos: number) => view.documentTop + view.lineBlockAt(pos).top,
    setReview: (next: SourceReview | null) => {
      if (next === review) return;
      view.dispatch({ effects: [setSourceMarkers.of(next?.markers ?? RangeSet.empty), setHighlights.of(next?.decorations ?? Decoration.none)] });
      review = next;
    },
  };
}

export type SourceEditor = ReturnType<typeof createSourceEditor>;
export type SourceViewProps = {
  source: GuardedSource; theme: 'light' | 'dark'; review?: SourceReview | null; hidden?: boolean;
  onEditor?: (editor: SourceEditor | null) => void;
  onGutterClick?: (pos: number, event: MouseEvent) => boolean;
};

/**
 * Read-only CodeMirror 6 over the file's text. CodeMirror is mounted in a shadow root: there it adds its styles as a
 * constructable stylesheet, which the page's `style-src 'self'` allows, where a <style> element would be blocked.
 * The view is built once per guarded file and kept, with its layout, while it is not shown (R105, R112, R126: `hidden`
 * puts it away with a class, not the hidden attribute); a theme change reconfigures one compartment and never rebuilds
 * it (R96).
 */
export function SourceView({ source, theme, review, hidden, onEditor, onGutterClick }: SourceViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<SourceEditor | null>(null);
  const report = useRef(onEditor);
  report.current = onEditor;
  const themeNow = useRef(theme);
  themeNow.current = theme;
  const reviewNow = useRef(review);
  reviewNow.current = review;
  const gutterClick = useRef(onGutterClick);
  gutterClick.current = onGutterClick;
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const made = createSourceEditor(el, source, {
      theme: themeNow.current, review: reviewNow.current,
      onGutterClick: (pos, event) => gutterClick.current?.(pos, event) ?? false,
    });
    view.current = made;
    report.current?.(made);
    return () => { view.current = null; report.current?.(null); made.view.destroy(); };
  }, [source]);
  useEffect(() => {
    const cur = view.current;
    if (cur && cur.view.state.facet(EditorView.darkTheme) !== (theme === 'dark')) {
      cur.view.dispatch({ effects: cur.themes.reconfigure(themeExtension(theme)) });
    }
  }, [theme]);
  return <div data-role="source-view" data-syntax={source.syntax ? 'markdown' : 'plain'} {...putAway(hidden === true)} ref={host} />;
}

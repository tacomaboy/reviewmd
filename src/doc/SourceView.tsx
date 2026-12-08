import { ensureSyntaxTree } from '@codemirror/language';
import { Compartment, type Extension } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import type { GuardedSource } from './parse-guard';
import { putAway } from './put-away';
import { sourceState } from './source-state';

export { sourceInput, sourceState, type SourceStateOptions } from './source-state';

const themeExtension = (theme: 'light' | 'dark'): Extension => [
  EditorView.darkTheme.of(theme === 'dark'),
  EditorView.theme({ '&': { color: theme === 'dark' ? '#e6edf3' : '#1f2328', backgroundColor: 'transparent' }, '.cm-gutters': { backgroundColor: 'transparent', color: theme === 'dark' ? '#9198a1' : '#59636e', border: 'none' } }, { dark: theme === 'dark' }),
];

/**
 * How long the page lets a cleared Source view finish its syntax tree when it is created. The Worker already finished the
 * same tree within 150 ms (R105), so this is only a ceiling for a much slower machine; past it, parsing goes on in the
 * background as CodeMirror normally does.
 */
const FINISH_TREE_MS = 1000;

/**
 * Builds the read-only CodeMirror view in `host`'s shadow root, from the parse guard's Source input only (R112): its
 * text is exactly what the Worker measured, and it has syntax only if the Worker cleared that same text. With syntax,
 * the syntax tree is finished once, here, so scrolling never starts a parse again.
 */
export function createSourceEditor(host: HTMLElement, source: GuardedSource, o: { theme: 'light' | 'dark' }): { view: EditorView; themes: Compartment } {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
  const mount = document.createElement('div');
  shadow.replaceChildren(mount);
  const themes = new Compartment();
  const syntax = source.syntax === true;
  const view = new EditorView({ root: shadow, parent: mount, state: sourceState(source.info, { syntax, extra: [themes.of(themeExtension(o.theme))] }) });
  if (syntax) ensureSyntaxTree(view.state, view.state.doc.length, FINISH_TREE_MS);
  return { view, themes };
}

export type SourceViewProps = { source: GuardedSource; theme: 'light' | 'dark'; hidden?: boolean };

/**
 * Read-only CodeMirror 6 over the file's text. CodeMirror is mounted in a shadow root: there it adds its styles as a
 * constructable stylesheet, which the page's `style-src 'self'` allows, where a <style> element would be blocked.
 * The view is built once per guarded file and kept, with its layout, while it is not shown (R105, R112, R126: `hidden`
 * puts it away with a class, not the hidden attribute); a theme change reconfigures one compartment and never rebuilds
 * it (R96).
 */
export function SourceView({ source, theme, hidden }: SourceViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<{ view: EditorView; themes: Compartment } | null>(null);
  const themeNow = useRef(theme);
  themeNow.current = theme;
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const made = createSourceEditor(el, source, { theme: themeNow.current });
    view.current = made;
    return () => { view.current = null; made.view.destroy(); };
  }, [source]);
  useEffect(() => {
    const cur = view.current;
    if (cur) cur.view.dispatch({ effects: cur.themes.reconfigure(themeExtension(theme)) });
  }, [theme]);
  return <div data-role="source-view" data-syntax={source.syntax ? 'markdown' : 'plain'} {...putAway(hidden === true)} ref={host} />;
}

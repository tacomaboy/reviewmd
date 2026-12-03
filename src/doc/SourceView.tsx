import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { EditorView, gutter, lineNumbers } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { analyzeSource, type SourceInfo } from './source';
import { sourceMarkdown } from './source-language';

export type SourceStateOptions = {
  /** Markdown syntax (the Lezer parser) only when the parse Worker ran it in time on this text (R96); otherwise plain text. */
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

const themeExtension = (theme: 'light' | 'dark'): Extension => [
  EditorView.darkTheme.of(theme === 'dark'),
  EditorView.theme({ '&': { color: theme === 'dark' ? '#e6edf3' : '#1f2328', backgroundColor: 'transparent' }, '.cm-gutters': { backgroundColor: 'transparent', color: theme === 'dark' ? '#9198a1' : '#59636e', border: 'none' } }, { dark: theme === 'dark' }),
];

export type SourceViewProps = { text: string; theme: 'light' | 'dark'; syntax: boolean };

/**
 * Read-only CodeMirror 6 over the file's text. CodeMirror is mounted in a shadow root: there it adds its styles as a
 * constructable stylesheet, which the page's `style-src 'self'` allows, where a <style> element would be blocked.
 * A theme change reconfigures one compartment; the view (and its parse) is never rebuilt for it (R96).
 */
export function SourceView({ text, theme, syntax }: SourceViewProps) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<{ view: EditorView; themes: Compartment } | null>(null);
  const themeNow = useRef(theme);
  themeNow.current = theme;
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadow.replaceChildren(mount);
    const themes = new Compartment();
    const v = new EditorView({ root: shadow, parent: mount, state: sourceState(analyzeSource(text), { syntax, extra: [themes.of(themeExtension(themeNow.current))] }) });
    view.current = { view: v, themes };
    return () => { view.current = null; v.destroy(); };
  }, [text, syntax]);
  useEffect(() => {
    const cur = view.current;
    if (cur) cur.view.dispatch({ effects: cur.themes.reconfigure(themeExtension(theme)) });
  }, [theme]);
  return <div data-role="source-view" data-syntax={syntax ? 'markdown' : 'plain'} ref={host} />;
}

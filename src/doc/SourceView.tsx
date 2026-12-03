import { markdown } from '@codemirror/lang-markdown';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { EditorState, type Extension } from '@codemirror/state';
import { EditorView, gutter, lineNumbers } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { analyzeSource, type SourceInfo } from './source';

/**
 * The state behind Source view. The line separator is the file's own, so CodeMirror's lines are GitHub's lines.
 * A CR-only file has no \n, so it is one line on GitHub: it uses \n here, which keeps the \r characters in that line.
 * Mixed files use CodeMirror's default splitting. Everything is read-only.
 */
export function sourceState(info: SourceInfo, extra: Extension[] = []): EditorState {
  const extensions: Extension[] = [
    EditorState.readOnly.of(true),
    EditorView.editable.of(false),
    markdown(),
    syntaxHighlighting(defaultHighlightStyle),
    // Earmarks (comment markers) get their own gutter, left of the line numbers; later tasks add markers to it.
    gutter({ class: 'cm-earmark-gutter' }),
    lineNumbers(),
    EditorView.theme({
      '&': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace', fontSize: '0.875rem' },
      '.cm-content': { fontFamily: 'inherit' },
      '.cm-earmark-gutter': { minWidth: '1.25rem' },
    }),
    ...extra,
  ];
  if (info.eol === 'crlf') extensions.push(EditorState.lineSeparator.of('\r\n'));
  else if (info.eol === 'lf' || info.eol === 'cr') extensions.push(EditorState.lineSeparator.of('\n'));
  return EditorState.create({ doc: info.text, extensions });
}

export type SourceViewProps = { text: string; theme: 'light' | 'dark' };

/**
 * Read-only CodeMirror 6 over the file's text. CodeMirror is mounted in a shadow root: there it adds its styles as a
 * constructable stylesheet, which the page's `style-src 'self'` allows, where a <style> element would be blocked.
 */
export function SourceView({ text, theme }: SourceViewProps) {
  const host = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const shadow = el.shadowRoot ?? el.attachShadow({ mode: 'open' });
    const mount = document.createElement('div');
    shadow.replaceChildren(mount);
    const view = new EditorView({
      root: shadow,
      parent: mount,
      state: sourceState(analyzeSource(text), [EditorView.darkTheme.of(theme === 'dark'), EditorView.theme({ '&': { color: theme === 'dark' ? '#e6edf3' : '#1f2328', backgroundColor: 'transparent' }, '.cm-gutters': { backgroundColor: 'transparent', color: theme === 'dark' ? '#9198a1' : '#59636e', border: 'none' } }, { dark: theme === 'dark' })]),
    });
    return () => view.destroy();
  }, [text, theme]);
  return <div data-role="source-view" ref={host} />;
}

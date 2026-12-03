import { useCallback, useEffect, useRef, useState } from 'react';
import type { Gateway, PrRef } from '../../shared/gateway/types';
import './doc.css';
import { EXTERNAL_REL, githubFileUrl } from './links';
import { guardParse } from './parse-guard';
import { createReviewEditor, type MermaidRenderer, noMermaid, type ReviewEditor } from './renderer/editor';
import { SourceView } from './SourceView';

export type DocumentViewProps = {
  gateway: Gateway;
  pr: PrRef;
  /** The PR's head commit: the file is read at exactly this commit. */
  headOid: string;
  path: string;
  /** Draws Mermaid diagrams. Until the sandboxed frames exist, diagrams show as their source. */
  mermaid?: MermaidRenderer;
  /** For tests. */
  deps?: { guard?: typeof guardParse; createEditor?: typeof createReviewEditor };
};

type Phase =
  | { s: 'loading' }
  | { s: 'error' }
  | { s: 'blocked'; why: 'too_large' | 'timeout' }
  | { s: 'ready'; text: string };

const appTheme = (): 'light' | 'dark' => (document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light');

/** The theme the app is showing now, following later changes. */
function useAppTheme(): 'light' | 'dark' {
  const [theme, setTheme] = useState(appTheme);
  useEffect(() => {
    const mo = new MutationObserver(() => setTheme(appTheme()));
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    setTheme(appTheme());
    return () => mo.disconnect();
  }, []);
  return theme;
}

export function DocumentView({ gateway, pr, headOid, path, mermaid, deps }: DocumentViewProps) {
  const [phase, setPhase] = useState<Phase>({ s: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered');
  const [drawFailed, setDrawFailed] = useState(false);
  const theme = useAppTheme();
  const body = useRef<HTMLDivElement>(null);
  const guard = deps?.guard ?? guardParse;
  const createEditor = deps?.createEditor ?? createReviewEditor;
  const gitHubUrl = githubFileUrl({ owner: pr.owner, repo: pr.repo, headOid, path });

  // Load the file at the head commit, then check it parses in time, before anything touches it on this thread.
  useEffect(() => {
    let live = true;
    setPhase({ s: 'loading' });
    void (async () => {
      const res = await gateway.call({ op: 'getFileText', pr, vars: { ref: headOid, path } });
      if (!live) return;
      if (!res.ok) {
        // 'invalid' is what a file GitHub will not hand over (too large) comes back as.
        setPhase(res.error.code === 'invalid' ? { s: 'blocked', why: 'too_large' } : { s: 'error' });
        return;
      }
      const verdict = await guard(res.data.text);
      if (!live) return;
      setPhase(verdict === 'ok' ? { s: 'ready', text: res.data.text } : { s: 'blocked', why: verdict });
    })();
    return () => { live = false; };
    // pr is an object; its parts are what identify it
  }, [gateway, pr.owner, pr.repo, pr.number, headOid, path, attempt]);

  const text = phase.s === 'ready' ? phase.text : null;
  const renderer = mermaid ?? noMermaid;
  useEffect(() => {
    const el = body.current;
    if (text === null || !el) return;
    let live = true;
    let editor: ReviewEditor | null = null;
    setDrawFailed(false);
    createEditor(el, { markdown: text, theme, mermaid: renderer, links: { owner: pr.owner, repo: pr.repo, headOid, path } }).then(
      (e) => { if (live) editor = e; else e.destroy(); },
      () => { if (live) setDrawFailed(true); },
    );
    return () => { live = false; editor?.destroy(); el.replaceChildren(); };
  }, [text, theme, renderer, createEditor, pr.owner, pr.repo, headOid, path]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  if (phase.s === 'loading') return <p className="muted" role="status">Opening the document…</p>;
  if (phase.s === 'error') {
    return (
      <div className="panel" role="alert">
        <p>ReviewMD couldn't load this file.</p>
        <button type="button" onClick={retry}>Try again</button>
      </div>
    );
  }
  if (phase.s === 'blocked') {
    return (
      <div className="panel" role="alert" data-role="doc-notice">
        <p>{phase.why === 'too_large' ? 'This file is too large to show here.' : 'This file is too complicated to show here.'}</p>
        <p><a href={gitHubUrl} target="_blank" rel={EXTERNAL_REL}>Open it on GitHub</a></p>
      </div>
    );
  }
  return (
    <div className="doc" data-theme={theme}>
      <div className="doc-toolbar" role="group" aria-label="How to show this file">
        <button type="button" aria-pressed={mode === 'rendered'} onClick={() => setMode('rendered')}>Rendered</button>
        <button type="button" aria-pressed={mode === 'source'} onClick={() => setMode('source')}>Source</button>
      </div>
      {drawFailed ? <p role="alert">ReviewMD couldn't draw this document. <button type="button" onClick={() => setMode('source')}>Show the source</button></p> : null}
      <div data-role="doc-body" ref={body} hidden={mode !== 'rendered'} />
      {mode === 'source' ? <SourceView text={phase.text} theme={theme} /> : null}
    </div>
  );
}

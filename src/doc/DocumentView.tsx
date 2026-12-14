import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { buildLineIndex, parsePatch } from '../../shared/diff/hunks';
import type { Gateway, PrRef } from '../../shared/gateway/types';
import { MermaidFrames } from '../mermaid/frame-manager';
import { drawRenderedReview, drawSourceHighlights, renderedReview, settlePlacements, sourceReview } from '../review/earmarks';
import { renderedTops } from '../review/geometry';
import { Margin, useShowResolved, type ReviewGeometry } from '../review/Margin';
import type { CommentActions } from '../review/ThreadCard';
import { placeThreads, type ReviewThread } from '../review/threads';
import type { AddToPendingReview } from '../review/use-pending-review';
import type { UserKey } from '../storage/prefs';
import './doc.css';
import { DocumentComments, type CommentGutter } from './DocumentComments';
import { MAX_AUTO_DIAGRAMS } from './guard-protocol';
import { EXTERNAL_REL, githubFileUrl } from './links';
import { guardParse, plainSource, type GuardedSource, type GuardedText } from './parse-guard';
import { putAway } from './put-away';
import { createReviewEditor, DocumentTooComplex, type MermaidRenderer, type ReviewEditor } from './renderer/editor';
import { SourceView, type SourceEditor, type SourceReview } from './SourceView';

export type DocumentViewProps = {
  gateway: Gateway;
  pr: PrRef;
  /** The PR's head commit: the file is read at exactly this commit. */
  headOid: string;
  path: string;
  threads: ReviewThread[] | null;
  /** Provided when the page allows commenting. */
  commenting?: Pick<CommentActions, 'participants' | 'hasPending' | 'refreshThreads'> & {
    blobSha: string; patch: string | null; add: AddToPendingReview; forceFile: boolean;
    /** F-15: the pending review started on newer commits than the version shown. */
    newerReview?: boolean;
    /** R289: what the comments write through (with your own key, it sends the page's account); `gateway` when left out. */
    writer?: Gateway;
  };
  userKey?: UserKey | null;
  /**
   * R188: how this file could be shown, once known: `too_large` when the parse guard refused it, `coarse` when its
   * source map is coarse, `ok` otherwise. Called again if that changes (a retry, or a drawing that proves too complex or
   * fails: then `too_large`, R200).
   */
  onOutcome?: (report: { path: string; headOid: string; outcome: DocumentOutcome }) => void;
  /** Overrides the sandboxed diagram renderer in tests. */
  mermaid?: MermaidRenderer;
  /** For tests. */
  deps?: { guard?: typeof guardParse; createEditor?: typeof createReviewEditor };
};

export type DocumentOutcome = 'ok' | 'coarse' | 'too_large';

type Phase =
  | { s: 'loading' }
  | { s: 'error' }
  // ci-lazy-e2e #0: the parse Worker's script did not load (after a deploy its old address is gone): only a reload helps.
  | { s: 'stale' }
  | { s: 'blocked'; why: 'too_large' }
  // R114: a file that cannot be drawn is still readable as plain text. R122: a parse that ran out of time may be tried again.
  // F-52: `long` when the file was refused only for the drawn-element budget (it is too long to show, not too complicated).
  | { s: 'blocked'; why: 'complicated'; source: GuardedSource; again: boolean; blobSha: string; long: boolean }
  // N6: which file (and commit) the guarded text belongs to, so a switch never builds one file's text with another's links.
  | { s: 'ready'; path: string; headOid: string; doc: GuardedText; source: GuardedSource; blobSha: string };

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

const scrollToText = (top: number) => window.scrollBy({ top: top - window.innerHeight / 3 });
const NO_ANCHORS = new Map<string, number>();

export function DocumentView({ gateway, pr, headOid, path, threads, commenting, userKey, onOutcome, mermaid, deps }: DocumentViewProps) {
  const [phase, setPhase] = useState<Phase>({ s: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [mode, setMode] = useState<'rendered' | 'source'>('rendered');
  const [drawFailed, setDrawFailed] = useState(false);
  const [showResolved, setShowResolved] = useShowResolved(userKey);
  const [selected, setSelected] = useState<{ source: GuardedSource | null; id: string } | null>(null);
  const [rendered, setRendered] = useState<{ guarded: GuardedText; editor: ReviewEditor; isLive: () => boolean } | null>(null);
  const [sourceEditor, setSourceEditor] = useState<SourceEditor | null>(null);
  const theme = useAppTheme();
  // The editor is built with the theme of the moment; later changes are CSS only, never a rebuild (R96), except that
  // diagrams draw again in the new theme (§7.14, R255).
  const themeNow = useRef(theme);
  themeNow.current = theme;
  /** This document's diagram frames, so a theme change reaches them (§7.14). */
  const framesNow = useRef<MermaidFrames | null>(null);
  useEffect(() => { framesNow.current?.setTheme(theme); }, [theme]);
  const body = useRef<HTMLDivElement>(null);
  // Read when an outcome is known, so a new callback never reloads the file.
  const reportOutcome = useRef(onOutcome);
  reportOutcome.current = onOutcome;
  const guard = deps?.guard ?? guardParse;
  const createEditor = deps?.createEditor ?? createReviewEditor;
  const gitHubUrl = githubFileUrl({ owner: pr.owner, repo: pr.repo, headOid, path });
  const prUrl = `https://github.com/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/pull/${pr.number}`;

  // Load the file at the head commit, then check it parses in time, before anything touches it on this thread.
  useEffect(() => {
    let live = true;
    // R112: leaving the file, switching files or unmounting stops this file's guard Worker at once.
    const stop = new AbortController();
    setPhase({ s: 'loading' });
    const report = (outcome: DocumentOutcome) => reportOutcome.current?.({ path, headOid, outcome });
    void (async () => {
      const res = await gateway.call({ op: 'getFileText', pr, vars: { ref: headOid, path } });
      if (!live) return;
      if (!res.ok) {
        // 'invalid' is what a file GitHub will not hand over (too large) comes back as.
        setPhase(res.error.code === 'invalid' ? { s: 'blocked', why: 'too_large' } : { s: 'error' });
        if (res.error.code === 'invalid') report('too_large');
        return;
      }
      const r = await guard(res.data.text, { signal: stop.signal });
      if (!live || r.status === 'aborted') return;
      if (r.status === 'ok') {
        setPhase({ s: 'ready', path, headOid, doc: r.doc, source: r.source, blobSha: res.data.blobSha });
        report(r.doc.map.coarse ? 'coarse' : 'ok');
      }
      // The Worker never loaded in time (slow network): the same "couldn't load" state, with Try again.
      else if (r.status === 'load_failed') setPhase({ s: 'error' });
      else if (r.status === 'script_failed') setPhase({ s: 'stale' });
      else if (r.status === 'too_large') {
        setPhase({ s: 'blocked', why: 'too_large' });
        report('too_large');
      } else if ('source' in r) {
        // Refused by the guard, so only the plain text is shown: not reviewed as drawn.
        setPhase({ s: 'blocked', why: 'complicated', source: r.source, again: r.status === 'timeout', blobSha: res.data.blobSha, long: r.status === 'too_complex' && r.long === true });
        report('too_large');
      }
    })();
    return () => { live = false; stop.abort(); };
    // pr is an object; its parts are what identify it
  }, [gateway, pr.owner, pr.repo, pr.number, headOid, path, attempt]);

  // Until the file now asked for has been guarded, nothing of the previous one is built (N6).
  const ready = phase.s === 'ready' && phase.path === path && phase.headOid === headOid ? phase : null;
  const doc = ready?.doc ?? null;
  const source = ready?.source ?? null;
  const readyBlob = ready?.blobSha ?? '';
  // R105/R112: the Source view is built the first time it is asked for, then kept (put away, R126) for this guarded file. Each
  // guard answer is a new object, so reopening a file (or another file with the same text) builds nothing until asked.
  const [sourceFor, setSourceFor] = useState<GuardedSource | null>(null);
  // R114: the notice's "Show the source", remembered for the notice it was asked on (another file starts closed).
  const [noticeSource, setNoticeSource] = useState<GuardedSource | null>(null);
  useEffect(() => {
    if (mode === 'source' && source !== null) setSourceFor(source);
  }, [mode, source]);
  useEffect(() => {
    const el = body.current;
    if (doc === null || !el) return;
    let live = true;
    let editor: ReviewEditor | null = null;
    setDrawFailed(false);
    // Task 17: the editor's image loader fetches through the same gateway (by content hash, or through GitHub's image proxy).
    const images = { gateway, pr: { owner: pr.owner, repo: pr.repo, number: pr.number } };
    const frames = new MermaidFrames({ sandboxUrl: '/sandbox/mermaid', maxDiagrams: MAX_AUTO_DIAGRAMS, timeoutMs: 10_000 });
    frames.setTheme(themeNow.current);
    framesNow.current = frames;
    createEditor(el, { doc, theme: themeNow.current, mermaid: mermaid ?? frames, links: { owner: pr.owner, repo: pr.repo, headOid, path }, images }).then(
      (e) => {
        if (live) { editor = e; setRendered({ guarded: doc, editor: e, isLive: () => live }); }
        else e.destroy();
      },
      (e: unknown) => {
        if (!live) return;
        // R116: the page's own count says this document is over the limits: the same notice, with the source on offer.
        if (e instanceof DocumentTooComplex && source !== null) {
          setPhase({ s: 'blocked', why: 'complicated', source: plainSource(source), again: false, blobSha: readyBlob, long: false });
          reportOutcome.current?.({ path, headOid, outcome: 'too_large' });
        } else {
          // R200: Review-MD did not show this document drawn, so it was not reviewed here, whatever the guard said.
          setDrawFailed(true);
          reportOutcome.current?.({ path, headOid, outcome: 'too_large' });
        }
      },
    );
    return () => {
      live = false;
      setRendered(null);
      if (framesNow.current === frames) framesNow.current = null;
      frames.disposeAll();
      editor?.destroy();
      el.replaceChildren();
    };
    // `source` and `readyBlob` belong to the same guard answer as `doc`
  }, [doc, mermaid, createEditor, gateway, pr.owner, pr.repo, pr.number, headOid, path]);

  const shownNoticeSource = phase.s === 'blocked' && phase.why === 'complicated' && phase.source === noticeSource ? noticeSource : null;
  const reviewSource = source ?? shownNoticeSource;
  const mountedSource = source !== null && (mode === 'source' || sourceFor === source) ? source : shownNoticeSource;
  const lineCount = reviewSource?.info.lineCount;
  // F-39: the blob of the file on screen, so a file comment written on another version of it is placed by its text.
  const shownBlob = ready ? ready.blobSha : phase.s === 'blocked' && phase.why === 'complicated' ? phase.blobSha : null;
  const placed = useMemo(() => threads === null ? null : lineCount === undefined ? [] : placeThreads(threads, { path, lineCount, blobSha: shownBlob }), [threads, path, lineCount, shownBlob]);
  const active = selected !== null && selected.source === reviewSource ? selected.id : null;
  const select = useCallback((id: string) => setSelected((previous) => (
    previous?.source === reviewSource && previous.id === id ? previous : { source: reviewSource, id }
  )), [reviewSource]);
  const editor = rendered?.guarded === doc && rendered.isLive() ? rendered.editor : null;
  const cm = sourceEditor?.source === reviewSource ? sourceEditor : null;
  const renderedMarks = useMemo(() => editor && placed?.length ? renderedReview(placed, { doc: editor.doc, map: editor.sourceMap, showResolved }) : null, [editor, placed, showResolved]);
  // Without a drawing to search, file comments on a changed file are looked for in the Markdown text instead.
  const searchSource = !renderedMarks && (drawFailed || phase.s === 'blocked') ? reviewSource?.info : undefined;
  const settled = useMemo(() => placed && settlePlacements(placed, renderedMarks, searchSource), [placed, renderedMarks, searchSource]);
  const placements = settled?.placements ?? null;
  const sourceReviewInfo = placements?.length ? mountedSource?.info : undefined;
  const quotes = settled?.quotes;
  const sourceMarks = useMemo(() => sourceReviewInfo && placements ? sourceReview(placements, showResolved, sourceReviewInfo, quotes) : null, [sourceReviewInfo, placements, quotes, showResolved]);
  const review = useMemo<SourceReview | null>(() => sourceMarks ? {
    markers: sourceMarks.markers, decorations: drawSourceHighlights(sourceMarks.highlights, active),
  } : null, [sourceMarks, active]);
  useLayoutEffect(() => {
    if (editor) editor.setDecorations(drawRenderedReview(editor.doc, renderedMarks, active));
  }, [editor, renderedMarks, active]);
  useLayoutEffect(() => {
    cm?.setReview(review);
  }, [cm, review]);
  const showingSource = mode === 'source' || phase.s === 'blocked';
  const geometry = useMemo<ReviewGeometry | undefined>(() => {
    if (showingSource && cm) return {
      host: cm.host,
      readTops: (positions) => new Map(Array.from(positions, (pos) => [pos, cm.lineTop(pos)])),
      scrollTo: (pos) => scrollToText(cm.lineTop(pos)),
    };
    if (!showingSource && editor && renderedMarks && rendered) return {
      host: editor.view.dom,
      // Cleanup can run before the margin's pending frame is cancelled.
      readTops: (positions) => rendered.isLive() ? renderedTops(editor.view, positions) : new Map(),
      scrollTo: (pos) => { if (rendered.isLive()) scrollToText(editor.view.coordsAtPos(pos).top); },
    };
  }, [showingSource, cm, editor, renderedMarks, rendered]);
  const showSource = useCallback(() => setMode('source'), []);
  const { participants, hasPending, refreshThreads, patch, writer } = commenting ?? {};
  const actions = useMemo<CommentActions | undefined>(() => {
    if (!participants || hasPending === undefined || !refreshThreads) return;
    const ref = { owner: pr.owner, repo: pr.repo, number: pr.number };
    return {
      gateway: writer ?? gateway, pr: ref, participants, hasPending, refreshThreads, keep: userKey ? { userKey, pr: ref } : undefined,
      async searchMentionable(query) {
        const result = await gateway.call({ op: 'searchMentionable', pr: ref, vars: { query } });
        return result.ok ? result.data.users.map(({ login }) => login) : null;
      },
    };
  }, [gateway, writer, pr.owner, pr.repo, pr.number, participants, hasPending, refreshThreads, userKey]);
  const lineIndex = useMemo(() => buildLineIndex(patch == null ? null : parsePatch(patch)), [patch, path, headOid]);
  const gutter = useRef<CommentGutter>(null);
  const clickGutter = (pos: number, event: MouseEvent) => gutter.current?.click(pos, event) ?? false;
  const margin = (content: ReactNode, toolbar?: ReactNode) => (
    <Margin placements={placements} prUrl={prUrl} showResolved={showResolved} onShowResolved={setShowResolved}
      active={active} onActive={select} actions={actions}
      anchors={showingSource ? sourceMarks?.anchors : renderedMarks?.anchors ?? (drawFailed ? NO_ANCHORS : undefined)}
      geometry={geometry} onShowSource={showingSource ? undefined : showSource} toolbar={toolbar}>
      {content}
      {commenting && actions && <DocumentComments key={`${headOid}:${path}:${attempt}`} editor={showingSource ? null : editor}
        source={showingSource ? cm : null} actions={actions} path={path} blobSha={commenting.blobSha} lineIndex={lineIndex}
        add={commenting.add} forceFile={commenting.forceFile} newerReview={commenting.newerReview} userKey={userKey} onShowSource={showSource} gutter={gutter} />}
    </Margin>
  );

  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  if (phase.s === 'loading' || (phase.s === 'ready' && ready === null)) return <p className="muted" role="status">Opening the document…</p>;
  if (phase.s === 'error') {
    return (
      <div className="panel" role="alert">
        <p>Review-MD couldn't load this file.</p>
        <button type="button" onClick={retry}>Try again</button>
      </div>
    );
  }
  if (phase.s === 'stale') {
    return (
      <div className="panel" role="alert">
        <p>Review-MD couldn't load this file. Review-MD may have been updated since you opened it.</p>
        <button type="button" onClick={() => window.location.reload()}>Reload the page</button>
      </div>
    );
  }
  if (phase.s === 'blocked') {
    const plain = phase.why === 'complicated' ? phase.source : null;
    return (
      <>
        <div className="panel" role="alert" data-role="doc-notice">
          <p>{phase.why === 'too_large' ? 'This file is too large to show here.'
            : phase.long ? 'This file is too long to show here. You can still read it as plain text.'
              : 'This file is too complicated to show here. You can still read it as plain text.'}</p>
          <p className="doc-notice-actions">
            {phase.why === 'complicated' && phase.again ? <button type="button" onClick={retry}>Try again</button> : null}
            {plain !== null && shownNoticeSource === null ? <button type="button" onClick={() => setNoticeSource(plain)}>Show the source</button> : null}
            <a href={gitHubUrl} target="_blank" rel={EXTERNAL_REL}>Open it on GitHub</a>
          </p>
        </div>
        {shownNoticeSource !== null ? <div className="doc" data-theme={theme}>{margin(<SourceView source={shownNoticeSource} theme={theme}
          review={review} onEditor={setSourceEditor} onGutterClick={clickGutter} />)}</div> : null}
      </>
    );
  }
  return (
    <div className="doc" data-theme={theme}>
      {margin(<>
        {drawFailed ? <p role="alert">Review-MD couldn't draw this document. <button type="button" onClick={showSource}>Show the source</button></p> : null}
        <div data-role="doc-body" ref={body} {...putAway(mode !== 'rendered')} />
        {mountedSource !== null ? <SourceView source={mountedSource} theme={theme} review={review} hidden={mode !== 'source'}
          onEditor={setSourceEditor} onGutterClick={clickGutter} /> : null}
      </>, <div className="doc-toolbar" role="group" aria-label="How to show this file">
        <button type="button" aria-pressed={mode === 'rendered'} onClick={() => setMode('rendered')}>Rendered</button>
        <button type="button" aria-pressed={mode === 'source'} onClick={showSource}>Source</button>
      </div>)}
    </div>
  );
}

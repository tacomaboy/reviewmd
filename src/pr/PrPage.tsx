import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentType, type ReactNode } from 'react';
import type { Gateway, GatewayError, PrRef } from '../../shared/gateway/types';
import type { VaultStatus } from '../../shared/vault-protocol';
import { hashForPr } from '../routes';
import type { DocumentViewProps } from '../doc/DocumentView';
import { visibleControls } from '../doc/url';
import type { FileOutcome } from '../review/submit-rules';
import { SubmitReview } from '../review/SubmitPanel';
import type { ReviewThread } from '../review/threads';
import { usePendingReview } from '../review/use-pending-review';
import type { UserKey } from '../storage/prefs';
import { FileList } from './FileList';
import { InstallBanner, InstallLinks } from './InstallBanner';
import { StateBanner } from './StateBanner';
import { markdownFiles, prStates, type TokenKind } from './states';
import { usePullRequest, type PrData } from './use-pull-request';
import { writesAs } from '../gateway/write-queue';

export type PrPageProps = {
  gateway: Gateway;
  userKey?: UserKey | null;
  mode: 'worker' | 'vault';
  pr: PrRef;
  /** The file named in the address, if any. Only used if it is one of the PR's openable Markdown files. */
  file?: string;
  /** Your own key only: what the vault last said about the saved keys. */
  vault: VaultStatus | null;
  /** The GitHub App's name for its install page; null when unknown. */
  appSlug: string | null;
  /** Called from the click, so the Keys window opens as a popup from a user action. */
  onOpenKeys(o: { owner: string; pr: PrRef }): void;
  /** Called once each time the PR has loaded, including read-only opens. */
  onLoaded?(pr: PrRef): void;
};

function ErrorPanel({ error, p, retry }: { error: GatewayError; p: PrPageProps; retry(): void }) {
  const { owner } = p.pr;
  const keysButton = (label: string) => <button type="button" className="primary" onClick={() => p.onOpenKeys({ owner, pr: p.pr })}>{label}</button>;

  if (p.mode === 'worker' && error.code === 'not_found' && error.owner !== undefined) {
    // The app is installed on this owner, so the link is the likely problem. Nothing is said about whether the repository exists.
    return (
      <div className="panel" role="alert">
        <p>This pull request could not be found. Check the link, or ask the repository's owner to give Review-MD access to it.</p>
      </div>
    );
  }
  if (p.mode === 'worker' && (error.code === 'not_installed' || error.code === 'not_found')) {
    // GitHub answers the same way for a private repository the app cannot see and one that is not there, so say neither.
    return (
      <div className="panel" role="alert">
        <p>Review-MD must be installed on {owner} before this pull request can open.</p>
        <p className="muted">If the repository is public, check the link. If it is private, an owner of {owner} needs to install Review-MD first.</p>
        <InstallLinks appSlug={p.appSlug} />
      </div>
    );
  }
  if (p.mode === 'vault' && error.code === 'locked') {
    return (
      <div className="panel" role="alert">
        <p>{p.vault?.locked ? 'Your keys are locked.' : `Review-MD has no key for ${owner} yet.`}</p>
        {keysButton(p.vault?.locked ? 'Unlock your keys' : `Add your own key for ${owner}`)}
      </div>
    );
  }
  if (p.mode === 'vault' && (error.code === 'unauthorized' || error.code === 'token_expired')) {
    return (
      <div className="panel" role="alert">
        <p>GitHub didn't accept your key for {owner}. It may have expired or been revoked.</p>
        {keysButton(`Add your own key for ${owner}`)}
        <button type="button" onClick={retry}>Try again</button>
      </div>
    );
  }
  if (p.mode === 'vault' && (error.code === 'not_found' || error.code === 'not_installed' || error.code === 'forbidden')) {
    return (
      <div className="panel" role="alert">
        <p>{owner}'s key can't see this pull request. Check the link, or add a key that can read this repository.</p>
        {keysButton(`Add your own key for ${owner}`)}
        <button type="button" onClick={retry}>Try again</button>
      </div>
    );
  }
  const copy =
    error.code === 'rate_limited'
      ? `GitHub asked Review-MD to slow down. Try again in ${error.retryAfterSec !== undefined && error.retryAfterSec > 0 ? `${Math.ceil(error.retryAfterSec)} seconds` : 'a moment'}.`
    : error.code === 'upstream' ? "GitHub didn't answer as expected. Try again in a moment."
    : "Review-MD couldn't open this pull request.";
  return (
    <div className="panel" role="alert">
      <p>{copy}</p>
      <button type="button" onClick={retry}>Try again</button>
    </div>
  );
}

// R93: the document view (Milkdown, ProseMirror, CodeMirror, DOMPurify) is its own chunk under /assets/, loaded only
// when a file is opened. A fresh lazy component per attempt, because React keeps a failed import's error.

/** The document view's code could not be loaded (N9): a newer deploy may have removed it, so only a reload can help. */
class ChunkLoadError extends Error {}

/**
 * Loads the document view's chunk. Any failure of the import, or a `vite:preloadError` (one of the files the chunk needs
 * failed to load) while it loads, is a ChunkLoadError.
 */
const loadDocumentView = () => lazy(async () => {
  let preloadFailed = false;
  const onPreloadError = () => { preloadFailed = true; };
  window.addEventListener('vite:preloadError', onPreloadError);
  try {
    const m = await import('../doc/DocumentView');
    if (preloadFailed) throw new ChunkLoadError('A file the document view needs did not load');
    return { default: m.DocumentView };
  } catch (e) {
    throw e instanceof ChunkLoadError ? e : new ChunkLoadError('The document view did not load', { cause: e });
  } finally {
    window.removeEventListener('vite:preloadError', onPreloadError);
  }
});

/**
 * Tells a chunk that failed to load (offer a reload: Try again would ask for the same, possibly removed, file) from a
 * document view that failed while drawing (Try again builds it afresh).
 */
class ChunkBoundary extends Component<{ onRetry(): void; children: ReactNode }, { failed: 'chunk' | 'render' | null }> {
  state: { failed: 'chunk' | 'render' | null } = { failed: null };
  static getDerivedStateFromError(e: unknown) { return { failed: e instanceof ChunkLoadError ? 'chunk' : 'render' }; }
  render() {
    if (this.state.failed === null) return this.props.children;
    if (this.state.failed === 'chunk') {
      return (
        <div className="panel" role="alert">
          <p>Review-MD couldn't load this file. Review-MD may have been updated since you opened it.</p>
          <button type="button" onClick={() => window.location.reload()}>Reload the page</button>
        </div>
      );
    }
    return (
      <div className="panel" role="alert">
        <p>Review-MD couldn't show this file.</p>
        <button type="button" onClick={this.props.onRetry}>Try again</button>
      </div>
    );
  }
}

function LazyDocumentView(props: DocumentViewProps) {
  const [attempt, setAttempt] = useState(0);
  const [View, setView] = useState<ComponentType<DocumentViewProps>>(() => loadDocumentView());
  const retry = useCallback(() => { setView(() => loadDocumentView()); setAttempt((n) => n + 1); }, []);
  return (
    <ChunkBoundary key={attempt} onRetry={retry}>
      <Suspense fallback={<p className="muted" role="status">Opening the document…</p>}>
        <View {...props} />
      </Suspense>
    </ChunkBoundary>
  );
}

function OpenFile({ gateway, pr, file, data, userKey, commenting, onOutcome }: {
  gateway: Gateway; pr: PrRef; file: string; data: PrData; userKey?: UserKey | null;
  commenting?: Omit<NonNullable<DocumentViewProps['commenting']>, 'blobSha' | 'patch'>;
  onOutcome: NonNullable<DocumentViewProps['onOutcome']>;
}) {
  const opened = markdownFiles(data.files).openable.find((f) => f.path === file);
  return (
    <section data-role="open-file">
      {opened ? (
        <>
          <h2>{visibleControls(file)}</h2>
          {/* ci-lazy-e2e #2: keyed by file, so a failure panel never outlives a switch to another file. */}
          <LazyDocumentView key={`${data.info.headOid}:${file}`} gateway={gateway} pr={pr} headOid={data.info.headOid} path={file} threads={data.threads} userKey={userKey} onOutcome={onOutcome}
            commenting={commenting && { ...commenting, blobSha: opened.blobSha, patch: opened.patch }} />
        </>
      ) : (
        <p>{visibleControls(file)} isn't one of this pull request's Markdown files.</p>
      )}
      <p><a href={hashForPr(pr)}>Back to the file list</a></p>
    </section>
  );
}

const NO_OUTCOMES: ReadonlyMap<string, FileOutcome> = new Map();

/** Draft comments in the loaded threads: the N of "Submit review (N)". */
function countPending(threads: ReviewThread[] | null): number {
  let n = 0;
  for (const t of threads ?? []) for (const c of t.comments) if (c.state === 'PENDING') n++;
  return n;
}

export function PrPage(p: PrPageProps) {
  const { pr, gateway, onLoaded } = p;
  // Only what changes who can read the PR reloads it: the keys locking or unlocking, or a key for this owner coming or going.
  const hasKey = p.vault?.owners.some((o) => o.owner.toLowerCase() === pr.owner.toLowerCase()) ?? false;
  // Who the key for this owner signs in as is part of it (F-6): a key from another account sees another pull request
  // (other pending comments, other rights), so the page is read again rather than left showing the last account's.
  const keyLogin = p.vault?.owners.find((o) => o.owner.toLowerCase() === pr.owner.toLowerCase())?.login.toLowerCase() ?? '';
  const quietKey = `${p.vault?.locked ?? 'none'}:${hasKey}:${keyLogin}`;
  const { load, reload, refreshThreads, newHead, loadedAs } = usePullRequest(gateway, pr, quietKey, p.mode === 'worker', p.userKey ?? null, keyLogin);
  const headOid = load.status === 'ready' ? load.data.info.headOid : undefined;
  // R289: with your own key, what writes gets a gateway that sends, with every write, the account whose key read what the
  // page shows. During the quiet reload after a key change that is still the old account, so a write made then is refused
  // and sent again once the page shows the new one. Loading keeps the plain gateway, so a key change reloads quietly.
  const writer = useMemo(() => (loadedAs ? writesAs(gateway, loadedAs) : gateway), [gateway, loadedAs]);
  // The pending review belongs to the same account, so it changes once, with the data, when the page shows the new one.
  const { reviewId, hasPending, forceFile, newerReview, add, forget, recheck, draftCount: reviewDrafts } = usePendingReview(writer, pr, headOid, loadedAs ? `${p.userKey ?? ''}:${loadedAs}` : p.userKey);
  // R188: what each opened file turned out to be, for this PR at this head, in memory only.
  const prKey = `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();
  const [outcomes, setOutcomes] = useState<{ key: string; map: ReadonlyMap<string, FileOutcome> }>(() => ({ key: '', map: NO_OUTCOMES }));
  const reportOutcome = useCallback(({ path, headOid: at, outcome }: { path: string; headOid: string; outcome: FileOutcome }) => {
    // Only the head the page shows: a late report about another head must not replace this head's facts.
    if (at !== headOid) return;
    const key = `${prKey}@${at}`;
    setOutcomes((previous) => {
      const base = previous.key === key ? previous.map : NO_OUTCOMES;
      return base.get(path) === outcome ? previous : { key, map: new Map(base).set(path, outcome) };
    });
  }, [prKey, headOid]);
  const fileOutcomes = headOid !== undefined && outcomes.key === `${prKey}@${headOid}` ? outcomes.map : NO_OUTCOMES;
  const loadedThreads = load.status === 'ready' ? load.data.threads : null;
  const draftCount = useMemo(() => countPending(loadedThreads), [loadedThreads]);
  // F-42: drafts in the threads while the page believes there is no pending review (added elsewhere): read it again.
  // With the threads not loaded, the pending review's own count stands in, and is read again with each refresh.
  const threadsMissing = load.status === 'ready' && load.data.threads === null;
  useEffect(() => {
    if (hasPending === false && draftCount > 0) recheck();
  }, [hasPending, draftCount, recheck]);
  useEffect(() => {
    if (threadsMissing) recheck();
  }, [threadsMissing, load, recheck]);
  const shownDrafts = threadsMissing ? reviewDrafts : draftCount;
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterReload = useRef<{ prKey: string; gateway: Gateway } | null>(null);
  function showLatest() {
    focusAfterReload.current = { prKey, gateway };
    reload();
  }
  useEffect(() => {
    const requested = focusAfterReload.current;
    if (requested === null) return;
    if (requested.prKey !== prKey || requested.gateway !== gateway || load.status === 'error') {
      focusAfterReload.current = null;
    } else if (load.status === 'ready') {
      focusAfterReload.current = null;
      heading.current?.focus();
    }
  }, [prKey, gateway, load.status]);
  // While the load is in error, ANY vault event may be the fix (a replaced key for the same owner), so it reloads once per event.
  // While loaded, ordinary events do not reload: only the quiet key above (locking, a key for this owner coming or going, or signing in as someone else) does, and the hook handles that itself.
  const seenVault = useRef(p.vault);
  const seenQuiet = useRef(quietKey);
  const failed = load.status === 'error';
  useEffect(() => {
    if (seenVault.current === p.vault) return;
    seenVault.current = p.vault;
    if (seenQuiet.current !== quietKey) { seenQuiet.current = quietKey; return; }
    if (failed) reload();
  }, [p.vault, quietKey, failed, reload]);

  const loaded = load.status === 'ready';
  useEffect(() => {
    if (loaded) onLoaded?.({ owner: pr.owner, repo: pr.repo, number: pr.number });
  }, [loaded, onLoaded, pr.owner, pr.repo, pr.number]);

  const title = `${pr.owner}/${pr.repo}#${pr.number}`;
  const info = load.status === 'ready' ? load.data.info : null;
  let content: ReactNode;
  if (load.status === 'loading') {
    content = <p className="muted" role="status">Opening this pull request…</p>;
  } else if (load.status === 'error') {
    content = (
      <>
        <ErrorPanel error={load.error} p={p} retry={reload} />
        <p><a href="#/">Back to start</a></p>
      </>
    );
  } else {
    const { data } = load;
    const tokenKind: TokenKind | null = p.mode === 'vault' ? (p.vault?.owners.find((o) => o.owner.toLowerCase() === pr.owner.toLowerCase())?.kind ?? null) : null;
    const states = prStates(data.info, data.access, { mode: p.mode, tokenKind });
    const pending = hasPending === true || draftCount > 0;
    content = (
      <>
        {states.canComment ? <SubmitReview gateway={writer} pr={pr} headOid={data.info.headOid} viewerDidAuthor={data.info.viewerDidAuthor}
          files={data.files} incomplete={data.incomplete} outcomes={fileOutcomes} draftCount={shownDrafts} hasPending={pending}
          reviewId={reviewId} forget={forget} refreshThreads={refreshThreads} userKey={p.userKey} /> : null}
        {states.reasons.includes('app_not_installed') ? <InstallBanner owner={pr.owner} appSlug={p.appSlug} /> : null}
        <StateBanner reasons={states.reasons} />
        {p.file !== undefined ? (
          <OpenFile gateway={gateway} pr={pr} file={p.file} data={data} userKey={p.userKey} onOutcome={reportOutcome} commenting={states.canComment ? {
            add, forceFile, newerReview, refreshThreads, participants: data.info.participants, hasPending: pending, writer,
          } : undefined} />
        ) : (
          <FileList pr={pr} files={data.files} counts={data.counts} incomplete={data.incomplete} />
        )}
        <p><a href="#/">Back to start</a></p>
      </>
    );
  }

  return (
    <section className="pr">
      <h1 ref={heading} tabIndex={-1}><bdi>{info?.title ?? title}</bdi></h1>
      {info !== null ? <p className="muted">{title}{info.author ? ` · by ${info.author}` : ''}{info.isDraft ? ' · Draft' : ''}</p> : null}
      <div className={newHead === null ? undefined : 'panel'} data-role="new-commits">
        <p role="status" style={newHead === null ? { margin: 0 } : undefined}>
          {newHead === null ? null : 'This pull request has new commits since you opened it.'}
        </p>
        {newHead !== null ? <button type="button" className="primary" onClick={showLatest}>Show the latest version</button> : null}
      </div>
      {content}
    </section>
  );
}

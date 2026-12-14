import { useCallback, useEffect, useState } from 'react';
import type { Gateway, GatewayError, OpResult, PrFile, PrRef, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';
import { parseReviewMdMeta } from '../../shared/metadata';
import { digestChange, POLL_INTERVAL_MS, startSharedPoller, threadDigest, type DigestBase } from '../live/poller';
import { commentTotal, type ReviewComment, type ReviewThread } from '../review/threads';

/** The catalog allows page 1 to 30 of the file list. */
export const MAX_FILE_PAGES = 30;
/** 50 threads a page: a safety stop for a PR with an absurd number of threads, not a real limit. */
const MAX_THREAD_PAGES = 100;
const MAX_COMMENT_CHARS = 16_000_000;

export type PrData = {
  info: PullRequestInfo;
  /** Null when GitHub would not say what the viewer may do; the PR still opens. */
  access: WriteAccess | null;
  files: PrFile[];
  /** The file list may be missing files (the page cap was hit, or a later page failed). */
  incomplete: boolean;
  threads: ReviewThread[] | null;
  /** Comments per path (every thread on the path, resolved or not). Null when the threads could not all be read. */
  counts: Record<string, number> | null;
};

export type PrLoad = { status: 'loading' } | { status: 'error'; error: GatewayError } | { status: 'ready'; data: PrData };

async function readFiles(gw: Gateway, pr: PrRef, signal?: AbortSignal): Promise<{ files: PrFile[]; incomplete: boolean } | GatewayError> {
  const files: PrFile[] = [];
  let page = 1;
  for (let i = 0; i < MAX_FILE_PAGES; i++) {
    if (signal?.aborted) return { files, incomplete: true };
    const r = await gw.call({ op: 'listPrFiles', pr, vars: { page } });
    if (!r.ok) return i === 0 ? r.error : { files, incomplete: true };
    files.push(...r.data.files);
    if (r.data.nextPage === null) return { files, incomplete: false };
    // A page number that does not move forward would loop forever.
    if (r.data.nextPage <= page) return { files, incomplete: true };
    page = r.data.nextPage;
  }
  return { files, incomplete: true };
}

const sameOid = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Every review thread. GitHub gives a LINE thread's line numbers for the PR's head at the time of the read, so a line
 * thread read from a page that names another head than `head` (the one on screen) is marked as on a newer version (F-16).
 */
async function readThreads(gw: Gateway, pr: PrRef, head: string, signal?: AbortSignal): Promise<ReviewThread[] | null> {
  const threads: ReviewThread[] = [];
  let chars = 0;
  let after: string | null = null;
  for (let i = 0; i < MAX_THREAD_PAGES; i++) {
    if (signal?.aborted) return null;
    const r: OpResult<'listThreads'> = await gw.call({ op: 'listThreads', pr, vars: { after } });
    if (signal?.aborted || !r.ok) return null;
    const pageHead = r.data.headOid ?? null;
    const newer = pageHead !== null && !sameOid(pageHead, head);
    for (const read of r.data.threads) {
      const thread: ReviewThread = newer && read.subjectType === 'LINE' ? { ...read, newerVersion: true } : read;
      const comments = thread.comments.map((comment): ReviewComment => {
        chars += comment.body.length + comment.bodyHtml.length;
        return chars <= MAX_COMMENT_CHARS ? comment : { ...comment, body: '', bodyHtml: '', bodyOmitted: true };
      });
      if (chars <= MAX_COMMENT_CHARS) {
        threads.push(thread);
        continue;
      }
      const omittedBodyMeta = comments[0]?.bodyOmitted ? parseReviewMdMeta(thread.comments[0].body, thread.path) : null;
      threads.push({ ...thread, comments, ...(omittedBodyMeta ? { omittedBodyMeta } : {}) });
    }
    if (!r.data.hasNextPage) return threads;
    if (r.data.endCursor === null || r.data.endCursor === after) return null;
    after = r.data.endCursor;
  }
  return null;
}

/**
 * F-16: after the head moved, a thread already on screen keeps the position it has there, and only its comments, resolved
 * state and permissions are taken from the new read. A line thread GitHub placed on the newer version stays marked.
 */
function keepPositions(previous: ReviewThread[] | null, fresh: ReviewThread[]): ReviewThread[] {
  if (!fresh.some((t) => t.newerVersion)) return fresh;
  const before = new Map(previous?.map((t) => [t.id, t]));
  return fresh.map((t) => {
    const old = t.newerVersion ? before.get(t.id) : undefined;
    if (!old) return t;
    const { path, subjectType, line, startLine, originalLine, diffSide, startDiffSide, isOutdated, newerVersion } = old;
    return { ...t, path, subjectType, line, startLine, originalLine, diffSide, startDiffSide, isOutdated, newerVersion };
  });
}

function countComments(threads: ReviewThread[]): Record<string, number> {
  const counts = Object.create(null) as Record<string, number>;
  for (const t of threads) counts[t.path] = (counts[t.path] ?? 0) + commentTotal(t);
  return counts;
}

/**
 * Everything the PR page needs. `cancelled` means the caller stopped waiting: the result is not to be used.
 * The gateway takes no abort signal, so a cancelled load simply stops asking for more pages.
 * `installCheck` (the signed-in site only): when the PR is not found, also ask whether the app is installed on its owner; the error's `owner` is set if so.
 */
export async function loadPullRequest(gw: Gateway, pr: PrRef, signal?: AbortSignal, installCheck = false): Promise<Exclude<PrLoad, { status: 'loading' }> | { status: 'cancelled' }> {
  const first = await gw.call({ op: 'getPullRequest', pr, vars: {} });
  if (signal?.aborted) return { status: 'cancelled' };
  if (!first.ok) {
    if (installCheck && first.error.code === 'not_found') {
      const w = await gw.call({ op: 'getWriteAccess', pr, vars: {} });
      if (signal?.aborted) return { status: 'cancelled' };
      if (!w.ok && w.error.code === 'not_found' && w.error.owner !== undefined) return { status: 'error', error: { ...first.error, owner: w.error.owner } };
    }
    return { status: 'error', error: first.error };
  }
  const [access, files, threads] = await Promise.all([
    gw.call({ op: 'getWriteAccess', pr, vars: {} }),
    readFiles(gw, pr, signal),
    readThreads(gw, pr, first.data.headOid, signal),
  ]);
  if (signal?.aborted) return { status: 'cancelled' };
  if ('code' in files) return { status: 'error', error: files };
  const counts = threads === null ? null : countComments(threads);
  return {
    status: 'ready',
    data: { info: first.data, access: access.ok ? access.data : null, files: files.files, incomplete: files.incomplete, counts, threads },
  };
}

type RefreshThreads = (fromDigest?: boolean) => Promise<boolean>;

/**
 * Loads the PR whenever the gateway, the PR or `reloadKey` changes, or `reload` is called.
 * The result is kept with the PR it belongs to, so a different PR reads as loading on the very first render (never the last PR's data).
 * While loaded, it polls the PR (R204): changed threads are read again in place, and a new head is reported as `newHead`.
 */
export function usePullRequest(gateway: Gateway | null, pr: PrRef, reloadKey?: string, installCheck = false, userKey?: string | null, readAs?: string): {
  load: PrLoad; reload(): void; refreshThreads(): void; newHead: string | null;
  /** R289: `readAs` as it was when the load on screen was read (with your own key, the account whose key read it). */
  loadedAs: string | undefined;
} {
  const [done, setDone] = useState<{
    id: string; gateway: Gateway; result: Exclude<PrLoad, { status: 'loading' }>; refreshThreads: RefreshThreads; readAs: string | undefined;
  } | null>(null);
  const [attempt, setAttempt] = useState(0);
  /** The new head the poller saw, kept with the load it was seen for (that load's refreshThreads). */
  const [moved, setMoved] = useState<{ load: RefreshThreads; oid: string } | null>(null);
  const { owner, repo, number } = pr;
  const id = `${owner}/${repo}#${number}`.toLowerCase();

  useEffect(() => {
    if (!gateway) return;
    const ctl = new AbortController();
    const ref = { owner, repo, number };
    let refreshing = false;
    let queued = false;
    let lastDigestRefresh = -Infinity;
    /** The head this load shows, once known. */
    let headOnScreen: string | null = null;

    const refreshThreads: RefreshThreads = async (fromDigest = false) => {
      if (ctl.signal.aborted) return false;
      if (refreshing) {
        // Manual refreshes coalesce. Polling keeps the read owed and tries on the next digest.
        if (!fromDigest) queued = true;
        return false;
      }
      if (fromDigest) {
        const now = Date.now();
        if (now - lastDigestRefresh < POLL_INTERVAL_MS) return false;
        lastDigestRefresh = now;
      }

      refreshing = true;
      try {
        const head = headOnScreen;
        if (head === null) return false;
        const read = await readThreads(gateway, ref, head, ctl.signal).catch(() => null);
        if (ctl.signal.aborted || read === null) return false;
        setDone((current) => {
          if (current?.refreshThreads !== refreshThreads || current.result.status !== 'ready') return current;
          const threads = keepPositions(current.result.data.threads, read);
          return { ...current, result: { status: 'ready', data: { ...current.result.data, threads, counts: countComments(threads) } } };
        });
        return true;
      } finally {
        refreshing = false;
        if (queued) {
          queued = false;
          void refreshThreads();
        }
      }
    };

    void loadPullRequest(gateway, ref, ctl.signal, installCheck).then((r) => {
      if (r.status === 'ready') headOnScreen = r.data.info.headOid;
      if (!ctl.signal.aborted && r.status !== 'cancelled') setDone({ id, gateway, result: r, refreshThreads, readAs });
    });
    return () => ctl.abort();
  }, [gateway, owner, repo, number, id, reloadKey, attempt, installCheck, readAs]);

  const reload = useCallback(() => { setDone(null); setMoved(null); setAttempt((n) => n + 1); }, []);
  const current = done !== null && done.id === id && done.gateway === gateway ? done : null;
  const load: PrLoad = current?.result ?? { status: 'loading' };
  const ready = current !== null && current.result.status === 'ready' ? { refresh: current.refreshThreads, data: current.result.data } : null;
  // Stable for one load: a thread refresh replaces the data but not the load's refreshThreads.
  const loadToken = ready?.refresh ?? null;
  const loadedHead = ready?.data.info.headOid ?? null;
  const refreshThreads = useCallback(() => { void loadToken?.(); }, [loadToken]);

  // R204: one shared poller while loaded. The baseline is built once per load (R206), then follows each digest.
  useEffect(() => {
    if (!gateway || ready === null || loadToken === null || loadedHead === null) return;
    const refresh = loadToken;
    const head = loadedHead;
    let base: DigestBase = { updatedAt: null, threads: ready.data.threads ? threadDigest(ready.data.threads) : [] };
    let shown = moved?.load === refresh ? moved.oid.toLowerCase() : null;
    let refreshOwed = false;
    let threadRevision = 0;
    const ref = { owner, repo, number };
    return startSharedPoller({
      key: `${userKey ?? 'anon'}|${id}`,
      tick: () => gateway.call({ op: 'pollPr', pr: ref, vars: {} }),
      onDigest: (d) => {
        const change = digestChange(base, d, head);
        base = { updatedAt: d.updatedAt, threads: d.threads };
        if (change.threads) { refreshOwed = true; threadRevision++; }
        if (refreshOwed) {
          const revision = threadRevision;
          void refresh(true).then((success) => {
            if (success && revision === threadRevision) refreshOwed = false;
          });
        }
        const oid = change.headMoved;
        const next = oid?.toLowerCase() ?? null;
        if (next !== shown) {
          shown = next;
          setMoved(oid === null ? null : { load: refresh, oid });
        }
      },
    });
    // Read `ready` and `moved` when the poller starts; subsequent changes are tracked by its digest handler.
  }, [gateway, owner, repo, number, id, userKey, loadToken, loadedHead]);

  const newHead = moved !== null && loadToken !== null && moved.load === loadToken ? moved.oid : null;
  return { load, reload, refreshThreads, newHead, loadedAs: current?.readAs };
}

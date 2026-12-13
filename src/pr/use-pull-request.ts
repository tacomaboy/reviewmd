import { useCallback, useEffect, useState } from 'react';
import type { Gateway, GatewayError, OpResult, PrFile, PrRef, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';
import { parseReviewMdMeta } from '../../shared/metadata';
import { digestChange, POLL_INTERVAL_MS, startSharedPoller, threadDigest, type DigestBase } from '../live/poller';
import type { ReviewComment, ReviewThread } from '../review/threads';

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

async function readThreads(gw: Gateway, pr: PrRef, signal?: AbortSignal): Promise<ReviewThread[] | null> {
  const threads: ReviewThread[] = [];
  let chars = 0;
  let after: string | null = null;
  for (let i = 0; i < MAX_THREAD_PAGES; i++) {
    if (signal?.aborted) return null;
    const r: OpResult<'listThreads'> = await gw.call({ op: 'listThreads', pr, vars: { after } });
    if (signal?.aborted || !r.ok) return null;
    for (const thread of r.data.threads) {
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

function countComments(threads: ReviewThread[]): Record<string, number> {
  const counts = Object.create(null) as Record<string, number>;
  for (const t of threads) counts[t.path] = (counts[t.path] ?? 0) + t.comments.length;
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
    readThreads(gw, pr, signal),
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
export function usePullRequest(gateway: Gateway | null, pr: PrRef, reloadKey?: string, installCheck = false, userKey?: string | null): {
  load: PrLoad; reload(): void; refreshThreads(): void; newHead: string | null;
} {
  const [done, setDone] = useState<{
    id: string; gateway: Gateway; result: Exclude<PrLoad, { status: 'loading' }>; refreshThreads: RefreshThreads;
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
        const threads = await readThreads(gateway, ref, ctl.signal).catch(() => null);
        if (ctl.signal.aborted || threads === null) return false;
        const counts = countComments(threads);
        setDone((current) => current?.refreshThreads === refreshThreads && current.result.status === 'ready'
          ? { ...current, result: { status: 'ready', data: { ...current.result.data, threads, counts } } }
          : current);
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
      if (!ctl.signal.aborted && r.status !== 'cancelled') setDone({ id, gateway, result: r, refreshThreads });
    });
    return () => ctl.abort();
  }, [gateway, owner, repo, number, id, reloadKey, attempt, installCheck]);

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
  return { load, reload, refreshThreads, newHead };
}

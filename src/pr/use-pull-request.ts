import { useCallback, useEffect, useState } from 'react';
import type { Gateway, GatewayError, OpResult, PrFile, PrRef, PullRequestInfo, Thread, WriteAccess } from '../../shared/gateway/types';

/** The catalog allows page 1 to 30 of the file list. */
export const MAX_FILE_PAGES = 30;
/** 50 threads a page: a safety stop for a PR with an absurd number of threads, not a real limit. */
const MAX_THREAD_PAGES = 100;

export type PrData = {
  info: PullRequestInfo;
  /** Null when GitHub would not say what the viewer may do; the PR still opens. */
  access: WriteAccess | null;
  files: PrFile[];
  /** The file list may be missing files (the page cap was hit, or a later page failed). */
  incomplete: boolean;
  /** Comments per path (every thread on the path, resolved or not). Null when the threads could not all be read. */
  counts: Record<string, number> | null;
};

export type PrLoad = { status: 'loading' } | { status: 'error'; error: GatewayError } | { status: 'ready'; data: PrData };

async function readFiles(gw: Gateway, pr: PrRef): Promise<{ files: PrFile[]; incomplete: boolean } | GatewayError> {
  const files: PrFile[] = [];
  let page = 1;
  for (let i = 0; i < MAX_FILE_PAGES; i++) {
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

async function readCounts(gw: Gateway, pr: PrRef): Promise<Record<string, number> | null> {
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  let after: string | null = null;
  for (let i = 0; i < MAX_THREAD_PAGES; i++) {
    const r: OpResult<'listThreads'> = await gw.call({ op: 'listThreads', pr, vars: { after } });
    if (!r.ok) return null;
    for (const t of r.data.threads as Thread[]) counts[t.path] = (counts[t.path] ?? 0) + t.comments.length;
    if (!r.data.hasNextPage) return counts;
    if (r.data.endCursor === null || r.data.endCursor === after) return null;
    after = r.data.endCursor;
  }
  return null;
}

/** Everything the PR page needs. `cancelled` means the caller stopped waiting: the result is not to be used. */
export async function loadPullRequest(gw: Gateway, pr: PrRef, signal?: AbortSignal): Promise<Exclude<PrLoad, { status: 'loading' }> | { status: 'cancelled' }> {
  const first = await gw.call({ op: 'getPullRequest', pr, vars: {} });
  if (signal?.aborted) return { status: 'cancelled' };
  if (!first.ok) return { status: 'error', error: first.error };
  const [access, files, counts] = await Promise.all([
    gw.call({ op: 'getWriteAccess', pr, vars: {} }),
    readFiles(gw, pr),
    readCounts(gw, pr),
  ]);
  if (signal?.aborted) return { status: 'cancelled' };
  if ('code' in files) return { status: 'error', error: files };
  return {
    status: 'ready',
    data: { info: first.data, access: access.ok ? access.data : null, files: files.files, incomplete: files.incomplete, counts },
  };
}

/** Loads the PR whenever the gateway, the PR or `refreshKey` changes (a vault event, for example), or `reload` is called. */
export function usePullRequest(gateway: Gateway | null, pr: PrRef, refreshKey?: unknown): { load: PrLoad; reload(): void } {
  const [load, setLoad] = useState<PrLoad>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const { owner, repo, number } = pr;

  useEffect(() => {
    if (!gateway) return;
    const ctl = new AbortController();
    setLoad({ status: 'loading' });
    void loadPullRequest(gateway, { owner, repo, number }, ctl.signal).then((r) => {
      if (r.status !== 'cancelled') setLoad(r);
    });
    return () => ctl.abort();
  }, [gateway, owner, repo, number, refreshKey, attempt]);

  const reload = useCallback(() => setAttempt((n) => n + 1), []);
  return { load, reload };
}

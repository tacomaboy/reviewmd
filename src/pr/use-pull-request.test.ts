// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, GatewayErrorCode, OpData, OpName, OpRequest, OpResult, PollDigest, PrFile, PrRef, PullRequestInfo, Thread, WriteAccess } from '../../shared/gateway/types';
import { encodeAnchorComment } from '../../shared/metadata';
import { threadDigest } from '../live/poller';
import { placeThreads } from '../review/threads';
import { loadPullRequest, MAX_FILE_PAGES, usePullRequest } from './use-pull-request';

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'A change', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), participants: [],
};
const access: WriteAccess = { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE' };
const f = (path: string): PrFile => ({ path, previousPath: null, status: 'modified', patch: '', blobSha: 'c'.repeat(40), binary: false });
const thread = (id: string, path: string, comments: number): Thread => ({
  id, path, subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, isResolved: false, isOutdated: false,
  diffSide: 'RIGHT', startDiffSide: null,
  viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true,
  comments: Array.from({ length: comments }, (_, i) => ({
    id: `${id}-${i}`, author: null, association: 'NONE', body: '', bodyHtml: '', createdAt: '', updatedAt: '', state: 'SUBMITTED' as const, editor: null,
  })),
});
const err = (code: GatewayErrorCode): OpResult<never> => ({ ok: false, error: { code, message: 'x' } });

type Handlers = { [N in OpName]?: (req: OpRequest<N>) => OpResult<N> | Promise<OpResult<N>> };
function gateway(h: Handlers): { gw: Gateway; calls: OpRequest[] } {
  const calls: OpRequest[] = [];
  const gw: Gateway = {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      calls.push(req);
      const fn = h[req.op] as Handlers[N];
      if (!fn) throw new Error(`unexpected ${req.op}`);
      return fn(req);
    },
  };
  return { gw, calls };
}
const ok = <N extends OpName>(data: OpData[N]): OpResult<N> => ({ ok: true, data });

const base: Handlers = {
  getPullRequest: () => ok<'getPullRequest'>(info),
  getWriteAccess: () => ok<'getWriteAccess'>(access),
  listPrFiles: () => ok<'listPrFiles'>({ files: [f('docs/a.md')], nextPage: null }),
  listThreads: () => ok<'listThreads'>({ threads: [], endCursor: null, hasNextPage: false }),
};

describe('loadPullRequest', () => {
  test('loads the PR, access, files and per-path comment counts (every thread on the path, resolved or not)', async () => {
    const { gw } = gateway({
      ...base,
      listThreads: () => ok<'listThreads'>({
        threads: [thread('t1', 'docs/a.md', 2), { ...thread('t2', 'docs/a.md', 1), isResolved: true, isOutdated: true }, thread('t3', 'docs/b.md', 4)],
        endCursor: null, hasNextPage: false,
      }),
    });
    const r = await loadPullRequest(gw, PR);
    expect(r.status).toBe('ready');
    if (r.status !== 'ready') return;
    expect(r.data.info).toEqual(info);
    expect(r.data.access).toEqual(access);
    expect(r.data.files.map((x) => x.path)).toEqual(['docs/a.md']);
    expect(r.data.counts).toEqual({ 'docs/a.md': 3, 'docs/b.md': 4 });
    expect(r.data.incomplete).toBe(false);
  });

  test('follows listPrFiles nextPage to the end and listThreads cursors', async () => {
    const pages: number[] = [];
    const afters: Array<string | null> = [];
    const { gw } = gateway({
      ...base,
      listPrFiles: (req) => {
        pages.push(req.vars.page);
        return ok<'listPrFiles'>({ files: [f(`docs/p${req.vars.page}.md`)], nextPage: req.vars.page < 3 ? req.vars.page + 1 : null });
      },
      listThreads: (req) => {
        afters.push(req.vars.after);
        return req.vars.after === null
          ? ok<'listThreads'>({ threads: [thread('t1', 'docs/p1.md', 1)], endCursor: 'CUR1', hasNextPage: true })
          : ok<'listThreads'>({ threads: [thread('t2', 'docs/p1.md', 1)], endCursor: null, hasNextPage: false });
      },
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(pages).toEqual([1, 2, 3]);
    expect(r.data.files.map((x) => x.path)).toEqual(['docs/p1.md', 'docs/p2.md', 'docs/p3.md']);
    expect(afters).toEqual([null, 'CUR1']);
    expect(r.data.threads).toEqual([thread('t1', 'docs/p1.md', 1), thread('t2', 'docs/p1.md', 1)]);
    expect(r.data.counts).toEqual({ 'docs/p1.md': 2 });
    expect(r.data.incomplete).toBe(false);
  });

  test('R293: replies a thread read skipped still count for its path', async () => {
    const { gw } = gateway({
      ...base,
      listThreads: () => ok<'listThreads'>({ threads: [{ ...thread('t1', 'docs/a.md', 101), skippedReplies: 29 }, thread('t2', 'docs/a.md', 2)], endCursor: null, hasNextPage: false }),
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error(r.status);
    expect(r.data.counts).toEqual({ 'docs/a.md': 132 });
  });

  test('caps the combined body text across thread pages and retains counts, metadata and placement', async () => {
    const path = 'docs/a.md';
    const kept = thread('kept', path, 50);
    for (const comment of kept.comments) {
      comment.body = 'x'.repeat(60_000);
      comment.bodyHtml = 'y'.repeat(260_000);
    }
    const dropped = thread('dropped', path, 2);
    const quote = { exact: 'needle', prefix: '', suffix: '' };
    dropped.comments[0].body = encodeAnchorComment('The comment', { v: 1, path, line: 1, blobSha: 'a'.repeat(40), quote }, { visibleQuote: false });
    dropped.comments[0].bodyHtml = '<p>The comment</p>';
    dropped.comments[1].body = 'A short reply';
    const { gw } = gateway({
      ...base,
      listThreads: ({ vars }) => vars.after === null
        ? ok<'listThreads'>({ threads: [kept], endCursor: 'CUR1', hasNextPage: true })
        : ok<'listThreads'>({ threads: [dropped], endCursor: null, hasNextPage: false }),
    });
    const result = await loadPullRequest(gw, PR);
    if (result.status !== 'ready' || !result.data.threads) throw new Error('threads missing');
    const [first, second] = result.data.threads;
    expect(first.comments.reduce((sum, c) => sum + c.body.length + c.bodyHtml.length, 0)).toBe(16_000_000);
    expect(second).toMatchObject({ ...dropped, comments: dropped.comments.map((c) => ({ ...c, body: '', bodyHtml: '', bodyOmitted: true })) });
    expect(result.data.counts).toEqual({ [path]: 52 });
    expect(placeThreads([second], { path, lineCount: 1 })).toMatchObject([{ kind: 'anchored', line: 1, quote }]);
    expect(dropped.comments[1].body).toBe('A short reply');
  });

  test('stops at the page cap and says the list may be incomplete', async () => {
    let n = 0;
    const { gw } = gateway({
      ...base,
      listPrFiles: (req) => { n++; return ok<'listPrFiles'>({ files: [f(`d/${req.vars.page}.md`)], nextPage: req.vars.page + 1 }); },
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(MAX_FILE_PAGES).toBe(30);
    expect(n).toBe(30);
    expect(r.data.files).toHaveLength(30);
    expect(r.data.incomplete).toBe(true);
  });

  test('a later file page that fails leaves the pages already read, marked incomplete', async () => {
    const { gw } = gateway({
      ...base,
      listPrFiles: (req) => (req.vars.page === 1 ? ok<'listPrFiles'>({ files: [f('docs/a.md')], nextPage: 2 }) : err('upstream')),
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(r.data.files.map((x) => x.path)).toEqual(['docs/a.md']);
    expect(r.data.incomplete).toBe(true);
  });

  test('F-16: threads read after a push during the load are marked as on a newer version (line threads only)', async () => {
    const fileThread = { ...thread('file', 'docs/a.md', 1), subjectType: 'FILE' as const, line: null, originalLine: null };
    const { gw } = gateway({
      ...base,
      listThreads: (req) => req.vars.after === null
        ? ok<'listThreads'>({ threads: [thread('same', 'docs/a.md', 1)], endCursor: 'C', hasNextPage: true, headOid: info.headOid })
        : ok<'listThreads'>({ threads: [thread('later', 'docs/a.md', 1), fileThread], endCursor: null, hasNextPage: false, headOid: 'e'.repeat(40) }),
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(r.data.threads).toEqual([thread('same', 'docs/a.md', 1), { ...thread('later', 'docs/a.md', 1), newerVersion: true }, fileThread]);
  });

  test('a failed thread load still shows the list, with counts null', async () => {
    const { gw } = gateway({ ...base, listThreads: () => err('upstream') });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(r.data.counts).toBeNull();
    expect(r.data.threads).toBeNull();
    expect(r.data.files).toHaveLength(1);
  });

  test('a thread page that fails after the first leaves counts null (never a partial count)', async () => {
    const { gw } = gateway({
      ...base,
      listThreads: (req) => (req.vars.after === null ? ok<'listThreads'>({ threads: [thread('t1', 'docs/a.md', 1)], endCursor: 'C', hasNextPage: true }) : err('upstream')),
    });
    const r = await loadPullRequest(gw, PR);
    if (r.status !== 'ready') throw new Error('not ready');
    expect(r.data.counts).toBeNull();
    expect(r.data.threads).toBeNull();
  });

  test('getPullRequest failing is an error carrying the gateway error, and nothing else is asked', async () => {
    for (const code of ['not_installed', 'locked', 'unauthorized'] as const) {
      const { gw, calls } = gateway({ getPullRequest: () => err(code) });
      const r = await loadPullRequest(gw, PR);
      expect(r).toMatchObject({ status: 'error', error: { code } });
      expect(calls.map((c) => c.op)).toEqual(['getPullRequest']);
    }
  });

  test('the first file page failing is an error', async () => {
    const { gw } = gateway({ ...base, listPrFiles: () => err('not_found') });
    expect(await loadPullRequest(gw, PR)).toMatchObject({ status: 'error', error: { code: 'not_found' } });
  });

  test('write access that cannot be read (for any reason) leaves access null and the PR still opens', async () => {
    const a = await loadPullRequest(gateway({ ...base, getWriteAccess: () => err('upstream') }).gw, PR);
    expect(a).toMatchObject({ status: 'ready', data: { access: null } });
    const b = await loadPullRequest(gateway({ ...base, getWriteAccess: () => err('not_installed') }).gw, PR);
    expect(b).toMatchObject({ status: 'ready', data: { access: null } });
  });

  test('rate limiting on the PR itself is an error with the wait kept', async () => {
    const { gw } = gateway({ getPullRequest: () => ({ ok: false, error: { code: 'rate_limited', message: 'x', retryAfterSec: 30 } }) });
    expect(await loadPullRequest(gw, PR)).toMatchObject({ status: 'error', error: { code: 'rate_limited', retryAfterSec: 30 } });
  });

  test('a cancelled load says so instead of returning stale data', async () => {
    const ctl = new AbortController();
    const { gw } = gateway(base);
    ctl.abort();
    expect(await loadPullRequest(gw, PR, ctl.signal)).toEqual({ status: 'cancelled' });
  });

  test('not_found with the install check on: an installed owner is reported on the error (and nothing else is asked)', async () => {
    const { gw, calls } = gateway({
      getPullRequest: () => err('not_found'),
      getWriteAccess: () => ({ ok: false, error: { code: 'not_found', message: 'x', owner: 'acme' } }),
    });
    expect(await loadPullRequest(gw, PR, undefined, true)).toMatchObject({ status: 'error', error: { code: 'not_found', owner: 'acme' } });
    expect(calls.map((c) => c.op)).toEqual(['getPullRequest', 'getWriteAccess']);
  });

  test('not_found with the install check on but the owner not installed: the plain error', async () => {
    const { gw } = gateway({ getPullRequest: () => err('not_found'), getWriteAccess: () => err('not_found') });
    const r = await loadPullRequest(gw, PR, undefined, true);
    expect(r).toMatchObject({ status: 'error', error: { code: 'not_found' } });
    expect(r.status === 'error' && r.error.owner).toBeUndefined();
  });

  test('not_found without the install check asks nothing more', async () => {
    const { gw, calls } = gateway({ getPullRequest: () => err('not_found') });
    await loadPullRequest(gw, PR);
    expect(calls.map((c) => c.op)).toEqual(['getPullRequest']);
  });

  test('a load that is aborted while reading stops asking for more pages', async () => {
    const ctl = new AbortController();
    const pages: number[] = [];
    const { gw } = gateway({
      ...base,
      listPrFiles: (req) => { pages.push(req.vars.page); if (req.vars.page === 2) ctl.abort(); return ok<'listPrFiles'>({ files: [f(`d/${req.vars.page}.md`)], nextPage: req.vars.page + 1 }); },
    });
    expect(await loadPullRequest(gw, PR, ctl.signal)).toEqual({ status: 'cancelled' });
    expect(pages).toEqual([1, 2]);
  });
});

describe('usePullRequest thread refresh', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: Root;
  let current: ReturnType<typeof usePullRequest>;
  const path = 'docs/a.md';
  const old = thread('old', path, 1);
  const fresh = thread('fresh', path, 2);
  const page = (threads: Thread[], cursor: string | null = null) => ok<'listThreads'>({
    threads, endCursor: cursor, hasNextPage: cursor !== null,
  });

  function Probe({ gw, pr }: { gw: Gateway; pr: PrRef }) {
    current = usePullRequest(gw, pr);
    return null;
  }

  beforeEach(() => { root = createRoot(document.createElement('div')); });
  afterEach(() => { act(() => root.unmount()); });

  const render = (gw: Gateway, pr = PR) => act(async () => { root.render(createElement(Probe, { gw, pr })); });
  const refresh = () => act(() => { current.refreshThreads(); });

  test('keeps current data on screen, updates threads and counts together, and coalesces refreshes', async () => {
    let finishFirst!: (r: OpResult<'listThreads'>) => void;
    let finishLast!: (r: OpResult<'listThreads'>) => void;
    const first = new Promise<OpResult<'listThreads'>>((resolve) => { finishFirst = resolve; });
    const last = new Promise<OpResult<'listThreads'>>((resolve) => { finishLast = resolve; });
    const afters: Array<string | null> = [];
    const { gw, calls } = gateway({
      ...base,
      listThreads: ({ vars: { after } }) => {
        afters.push(after);
        if (afters.length === 1) return page([old]);
        if (afters.length === 2) return first;
        if (afters.length === 3) return page([thread('second', 'docs/b.md', 3)]);
        return last;
      },
    });
    await render(gw);
    const initial = current.load;
    refresh();
    refresh();
    refresh();
    expect(current.load).toBe(initial);
    expect(afters).toEqual([null, null]);

    await act(async () => { finishFirst(page([fresh], 'NEXT')); });
    expect(afters).toEqual([null, null, 'NEXT', null]);
    expect(current.load).toMatchObject({ status: 'ready', data: { info, access, threads: [fresh, thread('second', 'docs/b.md', 3)], counts: { [path]: 2, 'docs/b.md': 3 } } });

    await act(async () => { finishLast(page([])); });
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [], counts: {} } });
    expect(afters).toHaveLength(4);
    expect(calls.filter((c) => c.op !== 'listThreads').map((c) => c.op)).toEqual(['getPullRequest', 'getWriteAccess', 'listPrFiles']);
  });

  test('a failed refresh keeps the old data and still runs a queued refresh', async () => {
    let finish!: (r: OpResult<'listThreads'>) => void;
    const read = new Promise<OpResult<'listThreads'>>((resolve) => { finish = resolve; });
    let reads = 0;
    const { gw } = gateway({
      ...base,
      listThreads: () => {
        reads++;
        if (reads === 1) return page([old]);
        if (reads === 2) return page([fresh], 'NEXT');
        if (reads === 3) return err('upstream');
        return read;
      },
    });
    await render(gw);
    const initial = current.load;
    await act(async () => { current.refreshThreads(); current.refreshThreads(); });
    expect(current.load).toBe(initial);
    expect(reads).toBe(4);
    await act(async () => { finish(page([fresh])); });
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [fresh], counts: { [path]: 2 } } });
  });

  test.each(['PR', 'gateway'])('a %s change discards the in-flight refresh and its queued read', async (change) => {
    let finish!: (r: OpResult<'listThreads'>) => void;
    const read = new Promise<OpResult<'listThreads'>>((resolve) => { finish = resolve; });
    let reads = 0;
    const { gw, calls } = gateway({ ...base, listThreads: () => (++reads === 2 ? read : page([old])) });
    await render(gw);
    const refreshOld = current.refreshThreads;
    refresh();
    refresh();

    if (change === 'PR') await render(gw, { ...PR, number: 2 });
    else await render(gateway(base).gw);
    const updated = current.load;
    await act(async () => { finish(page([fresh], 'NEXT')); refreshOld(); });
    expect(current.load).toBe(updated);
    expect(calls.filter((c) => c.op === 'listThreads' && c.pr.number === PR.number)).toHaveLength(2);
  });

  test('F-16: a re-read after the head moved keeps the positions on screen and takes only replies and resolved state', async () => {
    const newer = 'e'.repeat(40);
    const placed = { ...thread('placed', path, 1), line: 4, startLine: 2, startDiffSide: 'RIGHT' as const, originalLine: 4 };
    const fileThread = { ...thread('file', path, 1), subjectType: 'FILE' as const, line: null, originalLine: null };
    let reads = 0;
    const { gw } = gateway({
      ...base,
      listThreads: () => {
        reads++;
        if (reads === 1) return ok<'listThreads'>({ threads: [placed, fileThread], endCursor: null, hasNextPage: false, headOid: info.headOid });
        // GitHub answers for the new head: 30 lines were added above, one thread is outdated there, and a reply came in.
        const moved = { ...thread('placed', path, 2), line: 34, startLine: 32, startDiffSide: 'RIGHT' as const, originalLine: 4, isResolved: true, isOutdated: true };
        const added = { ...thread('added', path, 1), line: 40, originalLine: 40 };
        const addedFile = { ...thread('added-file', path, 1), subjectType: 'FILE' as const, line: null, originalLine: null };
        return ok<'listThreads'>({ threads: [moved, fileThread, added, addedFile], endCursor: null, hasNextPage: false, headOid: newer });
      },
    });
    await render(gw);
    await act(async () => { current.refreshThreads(); });
    if (current.load.status !== 'ready') throw new Error('not ready');
    const [kept, file, added, addedFile] = current.load.data.threads!;
    expect(kept).toMatchObject({ id: 'placed', line: 4, startLine: 2, originalLine: 4, isOutdated: false, isResolved: true, comments: thread('placed', path, 2).comments });
    expect(kept.newerVersion).toBeUndefined();
    expect(file).toEqual(fileThread);
    // A thread written on the newer version has no place in the text on screen yet.
    expect(added).toMatchObject({ id: 'added', newerVersion: true });
    expect(addedFile.newerVersion).toBeUndefined();
    expect(current.load.data.counts).toEqual({ [path]: 5 });
    expect(placeThreads(current.load.data.threads!, { path, lineCount: 50 }).map((p) => [p.thread.id, p.kind])).toEqual([
      ['placed', 'line'], ['file', 'file'], ['added', 'newer'], ['added-file', 'file'],
    ]);
  });

  test('F-16: the same head takes GitHub\'s positions as they are', async () => {
    let reads = 0;
    const { gw } = gateway({
      ...base,
      listThreads: () => ok<'listThreads'>({ threads: [{ ...thread('t', path, 1), line: ++reads === 1 ? 4 : 6 }], endCursor: null, hasNextPage: false, headOid: info.headOid.toUpperCase() }),
    });
    await render(gw);
    await act(async () => { current.refreshThreads(); });
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [{ id: 't', line: 6 }] } });
  });
});

describe('usePullRequest live updates (R204)', () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  let root: Root;
  let current: ReturnType<typeof usePullRequest>;
  let renders = 0;
  const path = 'docs/a.md';
  const loaded = thread('t1', path, 1); // its one comment's updatedAt is ''
  const same: PollDigest = { headOid: info.headOid, updatedAt: 'U1', threads: [{ id: 't1', isResolved: false, commentCount: 1, lastUpdated: '' }] };

  function Probe({ gw }: { gw: Gateway }) {
    current = usePullRequest(gw, PR, undefined, false, 'gh:1');
    renders++;
    return null;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    // No Web Locks and no other tabs: this tab leads. The tab is visible.
    vi.stubGlobal('navigator', { userAgent: 'test', language: 'en-US', languages: ['en-US'] });
    vi.stubGlobal('BroadcastChannel', undefined);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
    root = createRoot(document.createElement('div'));
    renders = 0;
  });
  afterEach(() => {
    act(() => root.unmount());
    Reflect.deleteProperty(document, 'visibilityState');
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const render = (gw: Gateway) => act(async () => { root.render(createElement(Probe, { gw })); });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

  test('a changed digest refreshes the threads once; an equal one does not', async () => {
    let digest = same;
    let reads = 0;
    const { gw, calls } = gateway({
      ...base,
      listThreads: () => { reads++; return ok<'listThreads'>({ threads: [loaded], endCursor: null, hasNextPage: false }); },
      pollPr: () => ok<'pollPr'>(digest),
    });
    await render(gw);
    expect(reads).toBe(1);
    await wait(29_999);
    expect(calls.filter((c) => c.op === 'pollPr')).toHaveLength(0);
    await wait(1);
    expect(calls.filter((c) => c.op === 'pollPr')).toEqual([{ op: 'pollPr', pr: PR, vars: {} }]);
    expect(reads).toBe(1); // equal to what loaded

    digest = { ...same, threads: [{ id: 't1', isResolved: false, commentCount: 2, lastUpdated: 'T2' }] };
    await wait(30_000);
    expect(reads).toBe(2);
    // The baseline moved forward: the same digest again (the refresh still shows one comment) is no change.
    await wait(30_000);
    expect(calls.filter((c) => c.op === 'pollPr')).toHaveLength(3);
    expect(reads).toBe(2);
    expect(current.newHead).toBeNull();
    expect(calls.filter((c) => c.op === 'getPullRequest')).toHaveLength(1);
  });

  test('the first matching digest at the cap establishes updatedAt without a new thread read', async () => {
    const threads = Array.from({ length: 100 }, (_, i) => thread(`t${i}`, path, 1));
    let digest = { ...same, threads: threadDigest(threads) };
    const { gw, calls } = gateway({
      ...base,
      listThreads: () => ok<'listThreads'>({ threads, endCursor: null, hasNextPage: false }),
      pollPr: () => ok<'pollPr'>(digest),
    });
    await render(gw);
    await wait(30_000);
    expect(calls.filter((c) => c.op === 'listThreads')).toHaveLength(1);

    digest = { ...digest, updatedAt: 'U2' };
    await wait(30_000);
    expect(calls.filter((c) => c.op === 'listThreads')).toHaveLength(2);
  });

  test('a failed thread refresh is retried by the next unchanged digest', async () => {
    const fresh = thread('t1', path, 2);
    let reads = 0;
    const { gw } = gateway({
      ...base,
      listThreads: () => {
        reads++;
        if (reads === 2) return err('upstream');
        return ok<'listThreads'>({ threads: [reads === 1 ? loaded : fresh], endCursor: null, hasNextPage: false });
      },
      pollPr: () => ok<'pollPr'>({ ...same, threads: threadDigest([fresh]) }),
    });
    await render(gw);
    await wait(30_000);
    expect(reads).toBe(2);
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [loaded] } });

    await wait(30_000);
    expect(reads).toBe(3);
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [fresh] } });
    await wait(30_000);
    expect(reads).toBe(3);
  });

  test('two changed digests within one interval keep the second refresh owed', async () => {
    const channel = Object.assign(new EventTarget(), { close: vi.fn(), postMessage: vi.fn() });
    vi.stubGlobal('BroadcastChannel', vi.fn(function () { return channel; }));
    const receive = (d: PollDigest) => act(async () => {
      channel.dispatchEvent(new MessageEvent('message', { data: { type: 'digest', digest: d, at: Date.now() } }));
    });
    const first = thread('t1', path, 2);
    const latest = thread('t1', path, 3);
    const latestDigest = { ...same, threads: threadDigest([latest]) };
    let finish!: (r: OpResult<'listThreads'>) => void;
    const read = new Promise<OpResult<'listThreads'>>((resolve) => { finish = resolve; });
    let reads = 0;
    const { gw } = gateway({
      ...base,
      listThreads: () => {
        reads++;
        if (reads === 2) return read;
        return ok<'listThreads'>({ threads: [reads === 1 ? loaded : latest], endCursor: null, hasNextPage: false });
      },
      pollPr: () => ok<'pollPr'>(latestDigest),
    });
    await render(gw);
    await receive({ ...same, threads: threadDigest([first]) });
    await wait(1000);
    await receive(latestDigest);
    await act(async () => { finish(ok<'listThreads'>({ threads: [first], endCursor: null, hasNextPage: false })); });

    await wait(28_999);
    await receive(latestDigest);
    expect(reads).toBe(2);
    await wait(1);
    await receive(latestDigest);
    expect(reads).toBe(3);
    expect(current.load).toMatchObject({ status: 'ready', data: { threads: [latest] } });
  });

  test('a new head is reported once, and reload clears it', async () => {
    const moved = 'f'.repeat(40);
    let head = info.headOid;
    const { gw, calls } = gateway({
      ...base,
      getPullRequest: () => ok<'getPullRequest'>({ ...info, headOid: head }),
      listThreads: () => ok<'listThreads'>({ threads: [loaded], endCursor: null, hasNextPage: false }),
      pollPr: () => ok<'pollPr'>({ ...same, headOid: moved }),
    });
    await render(gw);
    expect(current.newHead).toBeNull();
    await wait(30_000);
    expect(current.newHead).toBe(moved);
    const seen = renders;
    await wait(60_000);
    expect(renders).toBe(seen); // the same new head again changes nothing
    expect(calls.filter((c) => c.op === 'pollPr')).toHaveLength(3);

    head = moved;
    await act(async () => { current.reload(); });
    expect(current.newHead).toBeNull();
    expect(current.load).toMatchObject({ status: 'ready', data: { info: { headOid: moved } } });
    await wait(30_000);
    expect(current.newHead).toBeNull(); // the page now shows that head
  });

  test('unmounting stops polling', async () => {
    const { gw, calls } = gateway({ ...base, pollPr: () => ok<'pollPr'>({ ...same, threads: [] }) });
    await render(gw);
    act(() => root.unmount());
    root = createRoot(document.createElement('div'));
    await wait(120_000);
    expect(calls.filter((c) => c.op === 'pollPr')).toHaveLength(0);
  });
});

import { describe, expect, test } from 'vitest';
import * as Q from './queries';
import { CATALOG } from './catalog';
import { createExecutor } from './execute';
import { decodeResponse } from './decode';
import { gwError } from './errors';
import { WriteLimiter } from './limiter';
import type { BoundPr, GatewayError, OpName, OpRequest, OpResult, PrRef } from './types';

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 7 };
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const OLD = 'c'.repeat(40);
const API = 'https://api.github.com';
const NOW = 1_700_000_000_000;

type Call = { url: string; method: string; headers: Record<string, string>; body: string | undefined; redirect: string | undefined; query: string | null; variables: Record<string, unknown> | null };

const QUERY_NAMES = new Map<string, string>(
  Object.entries(Q).filter(([k, v]) => k.startsWith('RMD_') && typeof v === 'string').map(([k, v]) => [v as string, k]),
);

function json(data: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' }, ...init });
}
const gql = (data: unknown, errors?: unknown[], init?: ResponseInit) => json(errors ? { data, errors } : { data }, init);

/** Records every upstream call and routes by persisted query name (e.g. 'RMD_getViewer') or 'METHOD /path'. */
type Routes = Record<string, (c: Call) => Response | Promise<Response>>;

function stub(routes: Routes) {
  const calls: Call[] = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const body = typeof init?.body === 'string' ? init.body : undefined;
    let parsed: { query?: string; variables?: Record<string, unknown> } | null;
    try { parsed = body ? JSON.parse(body) : null; } catch { parsed = null; }
    const query = parsed?.query ?? null;
    const call: Call = { url, method: init?.method ?? 'GET', headers, body, redirect: init?.redirect, query, variables: parsed?.variables ?? null };
    calls.push(call);
    const key = query ? QUERY_NAMES.get(query) ?? 'UNKNOWN_QUERY' : `${call.method} ${new URL(url).pathname}`;
    const h = routes[key];
    if (!h) return json({ message: `no route for ${key}` }, { status: 599 });
    return h(call);
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

function pullRequestData(over: Record<string, unknown> = {}) {
  return {
    repository: {
      isArchived: false,
      pullRequest: {
        id: 'PR_node1', title: 'Add docs', state: 'OPEN', isDraft: false, locked: false, isCrossRepository: false,
        viewerDidAuthor: false, headRefName: 'feat', headRefOid: HEAD, baseRefOid: BASE,
        headRef: { id: 'REF1' }, headRepository: { name: 'docs', owner: { login: 'acme' } },
        author: { login: 'alice' },
        reviews: { nodes: [{ author: { login: 'bob' } }, { author: { login: 'alice' } }, { author: null }] },
        reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'carol' } }, { requestedReviewer: { __typename: 'Team', slug: 'core' } }] },
        comments: { nodes: [{ author: { login: 'dave' } }, { author: { login: 'bob' } }] },
        assignees: { nodes: [{ login: 'erin' }] },
        ...over,
      },
    },
  };
}

const PR_ROUTE = { RMD_getPullRequest: () => gql(pullRequestData()) };

function executor(routes: Routes, opts: Record<string, unknown> = {}) {
  const s = stub(routes);
  const x = createExecutor({
    fetch: s.fetch,
    getToken: async () => 'tok_secret',
    apiOrigin: API,
    userAgent: 'Review-MD/0.1.0',
    limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 1000, sleep: async () => {} }),
    appMode: false,
    now: () => NOW,
    ...opts,
  });
  return { ...s, x };
}

const bound: BoundPr = { nodeId: 'PR_node1', headRepo: { owner: 'acme', repo: 'docs' }, headRef: 'feat', headOid: HEAD, baseOid: BASE, viewerDidAuthor: false };
const R = <N extends OpName>(op: N, vars: OpRequest<N>['vars']): OpRequest<N> => ({ op, pr: PR, vars });
const err = (r: OpResult): GatewayError => { if (r.ok) throw new Error('expected an error, got ' + JSON.stringify(r.data)); return r.error; };

function nodeData(typename: string, extra: Record<string, unknown> = {}, prId = 'PR_node1') {
  return { repository: { pullRequest: { id: 'PR_node1' } }, node: { __typename: typename, pullRequest: { id: prId }, ...extra } };
}

function pendingReview(pending: boolean) {
  const nodes = pending ? [{ id: 'PRR_1', viewerDidAuthor: true, commit: { oid: HEAD }, comments: { totalCount: 0 } }] : [];
  return gql({ repository: { pullRequest: { reviews: { nodes } } } });
}

describe('request shape', () => {
  test('sends only persisted query text, pinned API version header, User-Agent, redirect manual', async () => {
    const { x, calls } = executor({ RMD_getViewer: () => gql({ viewer: { login: 'me', databaseId: 5, avatarUrl: 'u' } }) });
    const r = await x.call(R('getViewer', {}));
    expect(r).toEqual({ ok: true, data: { login: 'me', id: 5, avatarUrl: 'u' } });
    expect(calls).toHaveLength(1);
    const c = calls[0]!;
    expect(c.url).toBe(`${API}/graphql`);
    expect(c.method).toBe('POST');
    expect(c.redirect).toBe('manual');
    expect(c.headers['x-github-api-version']).toBe('2026-03-10');
    expect(c.headers['user-agent']).toBe('Review-MD/0.1.0');
    expect(c.headers['authorization']).toBe('Bearer tok_secret');
    expect(c.headers['accept']).toBe('application/vnd.github+json');
    const body = JSON.parse(c.body!);
    expect(Object.keys(body).sort()).toEqual(['query', 'variables']);
    expect(body.query).toBe(Q.RMD_getViewer);
  });

  test('every GraphQL query that the executor sends is a stored RMD_ constant', async () => {
    const { x, calls } = executor({
      ...PR_ROUTE,
      RMD_listThreads: () => gql({ repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [] } } } }),
      RMD_pollPr: () => gql({ repository: { pullRequest: { headRefOid: HEAD, updatedAt: 't', reviewThreads: { nodes: [] } } } }),
    });
    await x.call(R('getPullRequest', {}));
    await x.call(R('listThreads', { after: null }));
    await x.call(R('pollPr', {}));
    for (const c of calls) {
      expect(c.query).not.toBeNull();
      expect(QUERY_NAMES.has(c.query!), c.query!).toBe(true);
    }
  });

  test('every stored document is one query or mutation that declares exactly the variables it uses', () => {
    for (const [text, name] of QUERY_NAMES.entries()) {
      expect(/^(query|mutation) \w+/.test(text), name).toBe(true);
      expect((text.match(/\b(query|mutation) \w+/g) ?? []).length, name).toBe(1);
      const header = /^[^{]*/.exec(text)![0];
      const declared = new Set([...header.matchAll(/\$(\w+)\s*:/g)].map((m) => m[1]));
      const used = new Set([...text.slice(header.length).matchAll(/\$(\w+)/g)].map((m) => m[1]));
      expect([...used].sort(), name).toEqual([...declared].sort());
    }
    const gqlOps = (Object.keys(CATALOG) as OpName[]).filter((o) => CATALOG[o].gql).map((o) => 'RMD_' + o);
    expect([...QUERY_NAMES.values()].sort()).toEqual([...gqlOps, 'RMD_node'].sort());
  });

  test('REST calls use fixed templates, encode each path segment, and send the op Accept', async () => {
    const { x, calls } = executor({
      ...PR_ROUTE,
      'GET /repos/acme/docs/contents/dir%20x/a%23b.md': () => json({ type: 'file', encoding: 'base64', content: btoa('hi'), sha: 'S', size: 2 }),
    });
    const r = await x.call(R('getFileText', { ref: HEAD, path: 'dir x/a#b.md' }));
    expect(r).toEqual({ ok: true, data: { text: 'hi', blobSha: 'S', size: 2 } });
    const c = calls.at(-1)!;
    expect(c.url).toBe(`${API}/repos/acme/docs/contents/dir%20x/a%23b.md?ref=${HEAD}`);
    expect(c.method).toBe('GET');
    expect(c.redirect).toBe('manual');
    expect(c.headers['x-github-api-version']).toBe('2026-03-10');
    expect(c.body).toBeUndefined();
  });

  test('compareHeads uses the PR repo and a freshly bound head even when an older head was cached', async () => {
    let headRefOid = OLD;
    const path = `/repos/acme/docs/compare/${OLD}...${HEAD}`;
    const { x, calls } = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ headRefOid, headRepository: { name: 'fork', owner: { login: 'contributor' } } })),
      [`GET ${path}`]: () => json({ status: 'ahead', total_commits: 1, commits: [{ sha: HEAD, author: { login: 'alice' }, commit: { message: 'One more change' } }], files: [] }),
    });
    expect((await x.bindPr(PR)).headOid).toBe(OLD);
    headRefOid = HEAD;
    expect(await x.call(R('compareHeads', { fromOid: OLD }))).toEqual({
      ok: true, data: { status: 'ahead', totalCommits: 1, commits: [{ oid: HEAD, author: 'alice', headline: 'One more change' }], files: [], filesTruncated: false },
    });
    expect(calls.map((c) => c.url)).toEqual([`${API}/graphql`, `${API}/graphql`, `${API}${path}`]);
    expect(calls.at(-1)).toMatchObject({
      method: 'GET', redirect: 'manual', body: undefined,
      headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2026-03-10', 'user-agent': 'Review-MD/0.1.0' },
    });
  });

  test('upstream origin comes from the apiOrigin option', async () => {
    const { x, calls } = executor({ RMD_getViewer: () => gql({ viewer: { login: 'me', databaseId: 5, avatarUrl: 'u' } }) }, { apiOrigin: 'https://ghe.example.test/api/' });
    await x.call(R('getViewer', {}));
    expect(calls[0]!.url).toBe('https://ghe.example.test/api/graphql');
  });

  test('a 3xx response maps to upstream and the redirect is not followed', async () => {
    const { x, calls } = executor({ RMD_getViewer: () => new Response(null, { status: 302, headers: { location: 'https://evil.test/' } }) });
    expect(err(await x.call(R('getViewer', {}))).code).toBe('upstream');
    expect(calls).toHaveLength(1);
  });

  test('a network failure maps to upstream with a generic message', async () => {
    const x = createExecutor({
      fetch: (async () => { throw new TypeError('connect ECONNREFUSED 10.0.0.1 tok_secret'); }) as unknown as typeof fetch,
      getToken: async () => 'tok_secret', apiOrigin: API, userAgent: 'UA', appMode: false,
      limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 10 }),
    });
    const e = err(await x.call(R('getViewer', {})));
    expect(e.code).toBe('upstream');
    expect(JSON.stringify(e)).not.toContain('tok_secret');
    expect(JSON.stringify(e)).not.toContain('10.0.0.1');
  });

  test('no token → unauthorized naming the owner, with no upstream call', async () => {
    const s = stub({});
    const x = createExecutor({ fetch: s.fetch, getToken: async () => null, apiOrigin: API, userAgent: 'UA', appMode: false, limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 10 }) });
    expect(err(await x.call(R('getViewer', {})))).toMatchObject({ code: 'unauthorized', owner: 'acme' });
    expect(s.calls).toHaveLength(0);
  });
});

describe('validation at the door', () => {
  test('rejects unknown op, extra vars keys, bad owner, path traversal with code invalid', async () => {
    const { x, calls } = executor({});
    const bad: unknown[] = [
      { op: 'nope', pr: PR, vars: {} },
      { op: 'getViewer', pr: PR, vars: { extra: 1 } },
      { op: 'getViewer', pr: { ...PR, owner: '../x' }, vars: {} },
      { op: 'getFileText', pr: PR, vars: { ref: HEAD, path: '../../etc/passwd' } },
    ];
    for (const b of bad) expect(err(await x.call(b as OpRequest)).code).toBe('invalid');
    expect(calls).toHaveLength(0);
  });
});

describe('PR binding', () => {
  test('bindPr reads the PR once and caches it for 30 s per token', async () => {
    let t = NOW;
    const { x, calls } = executor(PR_ROUTE, { now: () => t });
    const b1 = await x.bindPr(PR);
    expect(b1).toEqual(bound);
    await x.bindPr(PR);
    expect(calls).toHaveLength(1);
    t += 29_000;
    await x.bindPr(PR);
    expect(calls).toHaveLength(1);
    t += 2_000;
    await x.bindPr(PR);
    expect(calls).toHaveLength(2);
    await x.bindPr(PR, { fresh: true });
    expect(calls).toHaveLength(3);
  });

  test('a different token does not reuse another account’s cached binding', async () => {
    let tok = 'one';
    const { x, calls } = executor(PR_ROUTE, { getToken: async () => tok });
    await x.bindPr(PR);
    tok = 'two';
    await x.bindPr(PR);
    expect(calls).toHaveLength(2);
  });

  test('F-40: a cached binding older than the head the page just loaded is read again once before refusing', async () => {
    let headRefOid = OLD;
    const { x, calls } = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ headRefOid })),
      [`GET /repos/acme/docs/contents/a.md`]: () => json({ type: 'file', encoding: 'base64', size: 2, sha: 'd'.repeat(40), content: 'aGk=' }),
      RMD_createPendingReview: () => gql({ addPullRequestReview: { pullRequestReview: { id: 'PRR_new' } } }),
    });
    expect((await x.bindPr(PR)).headOid).toBe(OLD);
    headRefOid = HEAD; // the author pushes; the page reloads at the new head within 30 s
    expect(await x.call(R('getFileText', { ref: HEAD, path: 'a.md' }))).toMatchObject({ ok: true, data: { text: 'hi' } });
    expect(await x.call(R('createPendingReview', { commitOid: HEAD }))).toEqual({ ok: true, data: { reviewId: 'PRR_new' } });
    // The fresh read is cached in turn: one extra read in all.
    expect(calls.filter((c) => c.query === Q.RMD_getPullRequest)).toHaveLength(2);
    // A head that really is not the PR's is still refused, after one fresh read.
    expect(err(await x.call(R('getFileText', { ref: OLD, path: 'a.md' }))).code).toBe('forbidden');
    expect(err(await x.call(R('createPendingReview', { commitOid: OLD }))).code).toBe('head_moved');
    expect(calls.filter((c) => c.query === Q.RMD_getPullRequest)).toHaveLength(4);
  });

  test('F-40 holds for image lookups too: a page that just moved to the new head reads its images there', async () => {
    let headRefOid = OLD;
    const entries = [{ name: 'a.png', mode: 33188, type: 'blob', oid: 'o1', object: { byteSize: 5 } }];
    const { x, calls } = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ headRefOid })),
      RMD_resolvePath: () => gql({ repository: { object: { entries } } }),
    });
    expect((await x.bindPr(PR)).headOid).toBe(OLD);
    headRefOid = HEAD;
    expect(await x.call(R('resolvePath', { ref: HEAD, path: 'a.png' }))).toEqual({ ok: true, data: { kind: 'file', blobSha: 'o1', size: 5 } });
    expect(calls.at(-1)!.variables).toMatchObject({ expression: `${HEAD}:` });
    expect(calls.filter((c) => c.query === Q.RMD_getPullRequest)).toHaveLength(2);
  });

  test('ledger 173: an expired binding is dropped, and each account keeps its own', async () => {
    let t = NOW;
    let tok = 'one';
    const { x, calls } = executor(PR_ROUTE, { now: () => t, getToken: async () => tok });
    await x.bindPr(PR);
    tok = 'two';
    await x.bindPr(PR);
    tok = 'one';
    await x.bindPr(PR);
    expect(calls).toHaveLength(2);
    t += 31_000;
    await x.bindPr({ ...PR, number: 8 });
    await x.bindPr(PR);
    expect(calls).toHaveLength(4);
  });

  test('head repo and branch come from GitHub (fork PR), and fall back to the base repo if the fork is gone', async () => {
    const fork = executor({ RMD_getPullRequest: () => gql(pullRequestData({ headRepository: { name: 'docs-fork', owner: { login: 'zed' } }, isCrossRepository: true })) });
    expect((await fork.x.bindPr(PR)).headRepo).toEqual({ owner: 'zed', repo: 'docs-fork' });
    const gone = executor({ RMD_getPullRequest: () => gql(pullRequestData({ headRepository: null, headRef: null })) });
    const b = await gone.x.bindPr(PR);
    expect(b.headRepo).toEqual({ owner: 'acme', repo: 'docs' });
    expect(b.headRef).toBe('');
  });

  test('getFileText reads from the PR’s head repo, not from the request', async () => {
    const { x, calls } = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ headRepository: { name: 'docs-fork', owner: { login: 'zed' } } })),
      'GET /repos/zed/docs-fork/contents/a.md': () => json({ type: 'file', encoding: 'base64', content: btoa('x'), sha: 'S', size: 1 }),
    });
    expect((await x.call(R('getFileText', { ref: HEAD, path: 'a.md' }))).ok).toBe(true);
    expect(calls.at(-1)!.url.startsWith(`${API}/repos/zed/docs-fork/contents/`)).toBe(true);
  });

  test('getFileText refuses a ref that is neither head nor merge-base of the bound PR', async () => {
    const { x, calls } = executor({ ...PR_ROUTE });
    for (const ref of [OLD, BASE]) {
      expect(err(await x.call(R('getFileText', { ref, path: 'a.md' }))).code).toBe('forbidden');
    }
    expect(calls.every((c) => c.query === Q.RMD_getPullRequest)).toBe(true); // only the PR read went out
  });

  test('a ref differing only in letter case from the head SHA is accepted', async () => {
    const head = 'abcdef0123'.repeat(4);
    const { x } = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ headRefOid: head })),
      'GET /repos/acme/docs/contents/a.md': () => json({ type: 'file', encoding: 'base64', content: '', sha: 'S', size: 0 }),
    });
    expect((await x.call(R('getFileText', { ref: head.toUpperCase(), path: 'a.md' }))).ok).toBe(true);
  });

  test('createPendingReview with a commit other than the head returns head_moved', async () => {
    const { x, calls } = executor({ ...PR_ROUTE });
    expect(err(await x.call(R('createPendingReview', { commitOid: OLD }))).code).toBe('head_moved');
    expect(calls.some((c) => c.query === Q.RMD_createPendingReview)).toBe(false);
  });

  test('createPendingReview sends the bound PR node id and the commit', async () => {
    const { x, calls } = executor({ ...PR_ROUTE, RMD_createPendingReview: () => gql({ addPullRequestReview: { pullRequestReview: { id: 'PRR_1' } } }) });
    expect(await x.call(R('createPendingReview', { commitOid: HEAD }))).toEqual({ ok: true, data: { reviewId: 'PRR_1' } });
    expect(calls.at(-1)!.variables).toEqual({ prId: 'PR_node1', commitOid: HEAD });
  });

  test('submitReview with expectedHeadOid != bound headOid returns head_moved, binding fresh each time', async () => {
    const { x, calls } = executor({ ...PR_ROUTE, RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })) });
    const submit = R('submitReview', { reviewId: 'PRR_1', event: 'COMMENT', body: '', expectedHeadOid: OLD });
    expect(err(await x.call(submit)).code).toBe('head_moved');
    expect(err(await x.call(submit)).code).toBe('head_moved');
    expect(calls.filter((c) => c.query === Q.RMD_getPullRequest)).toHaveLength(2); // never served from the cache
    expect(calls.some((c) => c.query === Q.RMD_submitReview)).toBe(false);
  });

  test('submitReview: the PR author cannot APPROVE or REQUEST_CHANGES their own PR, but can COMMENT', async () => {
    const own = executor({
      RMD_getPullRequest: () => gql(pullRequestData({ viewerDidAuthor: true })),
      RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_submitReview: () => gql({ submitPullRequestReview: { pullRequestReview: { state: 'COMMENTED' } } }),
    });
    for (const event of ['APPROVE', 'REQUEST_CHANGES'] as const) {
      expect(err(await own.x.call(R('submitReview', { reviewId: 'PRR_1', event, body: '', expectedHeadOid: HEAD }))).code).toBe('forbidden');
    }
    expect(await own.x.call(R('submitReview', { reviewId: 'PRR_1', event: 'COMMENT', body: 'x', expectedHeadOid: HEAD }))).toEqual({ ok: true, data: { state: 'COMMENTED' } });
  });
});

describe('ownership (Own) checks', () => {
  test('resolveThread refuses a thread id not belonging to the PR', async () => {
    const { x, calls } = executor({ RMD_node: () => gql(nodeData('PullRequestReviewThread', {}, 'PR_other')) });
    expect(err(await x.call(R('resolveThread', { threadId: 'PRRT_foreign' }))).code).toBe('forbidden');
    expect(calls.some((c) => c.query === Q.RMD_resolveThread)).toBe(false);
  });

  test('a node of the wrong kind, or no node at all, is forbidden', async () => {
    const wrong = executor({ RMD_node: () => gql(nodeData('Issue')) });
    expect(err(await wrong.x.call(R('resolveThread', { threadId: 'PRRT_x' }))).code).toBe('forbidden');
    const none = executor({ RMD_node: () => gql({ repository: { pullRequest: { id: 'PR_node1' } }, node: null }) });
    expect(err(await none.x.call(R('resolveThread', { threadId: 'PRRT_x' }))).code).toBe('forbidden');
  });

  test('resolveThread / unresolveThread on an owned thread go through', async () => {
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
      RMD_unresolveThread: () => gql({ unresolveReviewThread: { thread: { isResolved: false } } }),
    });
    expect(await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).toEqual({ ok: true, data: { isResolved: true } });
    expect(await x.call(R('unresolveThread', { threadId: 'PRRT_1' }))).toEqual({ ok: true, data: { isResolved: false } });
    expect(calls.at(-1)!.variables).toEqual({ threadId: 'PRRT_1' });
  });

  test('replyToThread forbids a foreign thread before reading the pending review', async () => {
    const { x, calls } = executor({ RMD_node: () => gql(nodeData('PullRequestReviewThread', {}, 'PR_other')) });
    expect(err(await x.call(R('replyToThread', { threadId: 'PRRT_f', body: 'x', expectedPending: false }))).code).toBe('forbidden');
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node]);
  });

  test.each([true, false])('replyToThread sends when the pending review matches (%s)', async (expectedPending) => {
    const state = expectedPending ? 'PENDING' : 'SUBMITTED';
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_getPendingReview: () => pendingReview(expectedPending),
      RMD_replyToThread: () => gql({ addPullRequestReviewThreadReply: { comment: { id: 'PRRC_9', state } } }),
    });
    expect(await x.call(R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending }))).toEqual({ ok: true, data: { commentId: 'PRRC_9', state } });
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_getPendingReview, Q.RMD_replyToThread]);
    expect(calls[2].variables).toEqual({ threadId: 'PRRT_1', body: 'x' });
  });

  test.each([true, false])('replyToThread refuses a mismatch before sending (expected %s)', async (expectedPending) => {
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_getPendingReview: () => pendingReview(!expectedPending),
    });
    expect(await x.call(R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending }))).toEqual({ ok: false, error: gwError('conflict') });
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_getPendingReview]);
  });

  test('a queued reply checks timing after a preceding submission finishes', async () => {
    let pending = true;
    let started!: () => void;
    let finish!: () => void;
    let checked!: () => void;
    const submitting = new Promise<void>((resolve) => { started = resolve; });
    const submit = new Promise<void>((resolve) => { finish = resolve; });
    const checkingThread = new Promise<void>((resolve) => { checked = resolve; });
    const { x, calls } = executor({
      ...PR_ROUTE,
      RMD_node: (c) => {
        if (c.variables?.id === 'PRR_1') return gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' }));
        checked();
        return gql(nodeData('PullRequestReviewThread'));
      },
      RMD_submitReview: async () => {
        started();
        await submit;
        pending = false;
        return gql({ submitPullRequestReview: { pullRequestReview: { state: 'COMMENTED' } } });
      },
      RMD_getPendingReview: () => pendingReview(pending),
    });
    const earlier = x.call(R('submitReview', { reviewId: 'PRR_1', event: 'COMMENT', body: '', expectedHeadOid: HEAD }));
    await submitting;
    const reply = x.call(R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending: true }));
    await checkingThread;
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(calls.map((c) => c.query)).not.toContain(Q.RMD_getPendingReview);
    } finally {
      finish();
    }
    expect((await earlier).ok).toBe(true);
    expect(err(await reply).code).toBe('conflict');
    // R291: the submission reads the head again when its turn comes, just before it is sent.
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_getPullRequest, Q.RMD_node, Q.RMD_getPullRequest, Q.RMD_submitReview, Q.RMD_node, Q.RMD_getPendingReview]);
  });

  test('a retried reply rechecks timing after a rate limit', async () => {
    let pending = false;
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_getPendingReview: () => pendingReview(pending),
      RMD_replyToThread: () => json({}, { status: 429, headers: { 'retry-after': '1' } }),
    });
    const request = R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending: false });
    expect(err(await x.call(request)).code).toBe('rate_limited');
    pending = true;
    expect(err(await x.call(request)).code).toBe('conflict');
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_getPendingReview, Q.RMD_replyToThread, Q.RMD_node, Q.RMD_getPendingReview]);
  });

  test('discardReview / addDraftThread: foreign or someone else’s review → forbidden', async () => {
    const otherPr = executor({ ...PR_ROUTE, RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' }, 'PR_other')) });
    expect(err(await otherPr.x.call(R('discardReview', { reviewId: 'PRR_f' }))).code).toBe('forbidden');
    expect(err(await otherPr.x.call(R('addDraftThread', { reviewId: 'PRR_f', path: 'a.md', body: 'x', subjectType: 'FILE' }))).code).toBe('forbidden');
    const notMine = executor({ ...PR_ROUTE, RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: false, state: 'PENDING' })) });
    expect(err(await notMine.x.call(R('discardReview', { reviewId: 'PRR_f' }))).code).toBe('forbidden');
    const submitted = executor({ ...PR_ROUTE, RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'APPROVED' })) });
    expect(err(await submitted.x.call(R('discardReview', { reviewId: 'PRR_f' }))).code).toBe('forbidden');
  });

  test('updateDraft / deleteDraft: foreign comment → forbidden; someone else’s comment → forbidden; own → ok', async () => {
    const foreign = executor({ RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state: 'PENDING' }, 'PR_other')) });
    expect(err(await foreign.x.call(R('updateDraft', { commentId: 'PRRC_f', body: 'x' }))).code).toBe('forbidden');
    expect(err(await foreign.x.call(R('deleteDraft', { commentId: 'PRRC_f' }))).code).toBe('forbidden');
    const theirs = executor({ RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: false, state: 'SUBMITTED' })) });
    expect(err(await theirs.x.call(R('deleteDraft', { commentId: 'PRRC_t' }))).code).toBe('forbidden');
    const mine = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_updateDraft: () => gql({ updatePullRequestReviewComment: { pullRequestReviewComment: { id: 'PRRC_1' } } }),
      RMD_deleteDraft: () => gql({ deletePullRequestReviewComment: { clientMutationId: null } }),
    });
    expect(await mine.x.call(R('updateDraft', { commentId: 'PRRC_1', body: 'x' }))).toEqual({ ok: true, data: {} });
    expect(await mine.x.call(R('deleteDraft', { commentId: 'PRRC_1' }))).toEqual({ ok: true, data: {} });
  });

  test.each([false, true])('draft edits and deletes check live state with known IDs enabled: %s', async (cache) => {
    const commentId = 'PRRC_1';
    const knownIds = cache ? { threads: new Set<string>(), reviews: new Set<string>() } : undefined;
    let state = 'PENDING';
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state })),
      RMD_updateDraft: () => gql({ updatePullRequestReviewComment: { pullRequestReviewComment: { id: commentId } } }),
      RMD_deleteDraft: () => gql({ deletePullRequestReviewComment: { clientMutationId: null } }),
    }, { knownIds });
    const update = R('updateDraft', { commentId, body: 'x' });
    const remove = R('deleteDraft', { commentId });
    expect(await x.call(update)).toEqual({ ok: true, data: {} });
    expect(await x.call(remove)).toEqual({ ok: true, data: {} });
    state = 'SUBMITTED';
    for (const request of [update, remove]) {
      expect(await x.call(request)).toEqual({ ok: false, error: gwError('conflict') });
    }
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_updateDraft, Q.RMD_node, Q.RMD_deleteDraft, Q.RMD_node, Q.RMD_node]);
  });

  test('listThreads remembers threads, and a draft submitted since that read cannot be edited or deleted', async () => {
    const knownIds = { threads: new Set<string>(), reviews: new Set<string>() };
    const thread = (id: string, comments: { id: string; state: string }[]) => ({
      id, path: 'a.md', subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, isResolved: false, isOutdated: false,
      viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true,
      comments: { totalCount: comments.length, nodes: comments.map((c) => ({ id: c.id, author: { login: 'a', avatarUrl: 'u' }, authorAssociation: 'MEMBER', body: 'b', bodyHTML: '<p>b</p>', createdAt: 't', updatedAt: 't', state: c.state, editor: null })) },
    });
    const { x, calls } = executor({
      RMD_listThreads: () => gql({ repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [thread('PRRT_1', [{ id: 'PRRC_pending', state: 'PENDING' }, { id: 'PRRC_other', state: 'SUBMITTED' }])] } } } }),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
      RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state: 'SUBMITTED' })),
    }, { knownIds });
    await x.call(R('listThreads', { after: null }));
    expect([...knownIds.threads]).toEqual(['PRRT_1']);
    expect((await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).ok).toBe(true);
    expect(calls.some((c) => c.query === Q.RMD_node)).toBe(false);
    const commentId = 'PRRC_pending';
    expect(err(await x.call(R('updateDraft', { commentId, body: 'x' }))).code).toBe('conflict');
    expect(err(await x.call(R('deleteDraft', { commentId }))).code).toBe('conflict');
    expect(calls.slice(2).map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_node]);
  });

  test('a queued edit checks the draft after a preceding write has submitted it', async () => {
    const limiter = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 2 });
    let state = 'PENDING';
    let submit!: () => void;
    const submitted = new Promise<void>((resolve) => { submit = resolve; });
    const before = limiter.run(async () => { await submitted; state = 'SUBMITTED'; });
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state })),
    }, { limiter });
    const edit = x.call(R('updateDraft', { commentId: 'PRRC_1', body: 'x' }));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    submit();
    await before;
    expect(err(await edit).code).toBe('conflict');
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node]);
  });

  test('the knownIds cache never carries IDs from one PR over to another', async () => {
    const knownIds = { threads: new Set(['PRRT_from_pr7']), reviews: new Set<string>() };
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread', {}, 'PR_other')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
    }, { knownIds });
    expect((await x.call(R('resolveThread', { threadId: 'PRRT_from_pr7' }))).ok).toBe(true); // first PR seen: cache is trusted
    const other = { op: 'resolveThread' as const, pr: { ...PR, number: 8 }, vars: { threadId: 'PRRT_from_pr7' } };
    expect(err(await x.call(other)).code).toBe('forbidden'); // different PR: cache dropped, node query decides
    expect(calls.filter((c) => c.query === Q.RMD_node)).toHaveLength(1);
  });

  test('F1: a slow call on PR A cannot add its IDs to the cache that PR B trusts', async () => {
    const knownIds = { threads: new Set<string>(), reviews: new Set<string>() };
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const threadA = { id: 'PRRT_of_A', path: 'a.md', subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, isResolved: false, isOutdated: false,
      viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true, comments: { totalCount: 0, nodes: [] } };
    const { x, calls } = executor({
      RMD_listThreads: () => gate.then(() => gql({ repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [threadA] } } } })) as unknown as Response,
      RMD_getViewer: () => gql({ viewer: { login: 'me', databaseId: 1, avatarUrl: 'u' } }),
      RMD_node: () => gql(nodeData('PullRequestReviewThread', {}, 'PR_other')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
    }, { knownIds });
    const prB = { ...PR, number: 8 };
    const slowA = x.call(R('listThreads', { after: null }));
    await new Promise((r) => setTimeout(r, 0));
    await x.call({ op: 'getViewer', pr: prB, vars: {} }); // PR B takes over the cache scope while A is in flight
    release();
    expect((await slowA).ok).toBe(true);
    const r = await x.call({ op: 'resolveThread', pr: prB, vars: { threadId: 'PRRT_of_A' } });
    expect(err(r).code).toBe('forbidden');
    expect(calls.some((c) => c.query === Q.RMD_node)).toBe(true);
    expect(calls.some((c) => c.query === Q.RMD_resolveThread)).toBe(false);
  });

  test('F1: the cache is dropped when the token changes', async () => {
    let token = 'tok_one';
    const knownIds = { threads: new Set(['PRRT_1']), reviews: new Set<string>() };
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread', {}, 'PR_other')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
    }, { knownIds, getToken: async () => token });
    expect((await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).ok).toBe(true);
    token = 'tok_two';
    expect(err(await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).code).toBe('forbidden');
    expect(calls.filter((c) => c.query === Q.RMD_node)).toHaveLength(1);
  });

  test('F2: addDraftThread variables for a single-line, multi-line and file thread', async () => {
    const { x, calls } = executor({
      ...PR_ROUTE,
      RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_addDraftThread: () => gql({ addPullRequestReviewThread: { thread: { id: 'PRRT_n', comments: { nodes: [{ id: 'PRRC_n' }] } } } }),
    });
    const sent = () => calls.filter((c) => c.query === Q.RMD_addDraftThread).at(-1)!.variables;
    const base = { reviewId: 'PRR_1', path: 'a.md', body: 'x' };
    await x.call(R('addDraftThread', { ...base, subjectType: 'LINE', line: 5 }));
    expect(sent()).toEqual({ ...base, subjectType: 'LINE', line: 5, side: 'RIGHT' });
    await x.call(R('addDraftThread', { ...base, subjectType: 'LINE', line: 5, startLine: 3 }));
    expect(sent()).toEqual({ ...base, subjectType: 'LINE', line: 5, startLine: 3, side: 'RIGHT', startSide: 'RIGHT' });
    await x.call(R('addDraftThread', { ...base, subjectType: 'FILE' }));
    expect(sent()).toEqual({ ...base, subjectType: 'FILE' });
    expect(Q.RMD_addDraftThread).not.toContain('side: RIGHT');
  });

  test('addDraftThread sends RIGHT sides, decodes ids, and a null thread maps to invalid', async () => {
    const own = { ...PR_ROUTE, RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })) };
    const ok = executor({ ...own, RMD_addDraftThread: () => gql({ addPullRequestReviewThread: { thread: { id: 'PRRT_n', comments: { nodes: [{ id: 'PRRC_n' }] } } } }) });
    const vars = { reviewId: 'PRR_1', path: 'a.md', body: 'x', subjectType: 'LINE' as const, line: 5, startLine: 3 };
    expect(await ok.x.call(R('addDraftThread', vars))).toEqual({ ok: true, data: { threadId: 'PRRT_n', commentId: 'PRRC_n' } });
    const sent = ok.calls.at(-1)!;
    expect(sent.variables).toMatchObject({ reviewId: 'PRR_1', path: 'a.md', body: 'x', subjectType: 'LINE', line: 5, startLine: 3 });
    expect(sent.variables).toMatchObject({ side: 'RIGHT', startSide: 'RIGHT' });
    const nul = executor({ ...own, RMD_addDraftThread: () => gql({ addPullRequestReviewThread: { thread: null } }) });
    expect(err(await nul.x.call(R('addDraftThread', vars))).code).toBe('invalid');
  });

  test('graphql thread:null on addDraftThread maps to invalid, even alongside an errors array', async () => {
    const { x } = executor({
      ...PR_ROUTE,
      RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_addDraftThread: () => gql({ addPullRequestReviewThread: { thread: null } }, [{ type: 'UNPROCESSABLE', message: 'Line must be part of the diff' }]),
    });
    const e = err(await x.call(R('addDraftThread', { reviewId: 'PRR_1', path: 'a.md', body: 'x', subjectType: 'LINE', line: 99 })));
    expect(e.code).toBe('invalid');
    expect(e.message).not.toContain('diff'); // upstream text is not echoed
  });
});

describe('writes go through the limiter', () => {
  test('a write over the cap is refused with write_cap and never reaches GitHub', async () => {
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
    }, { limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 1, now: () => NOW, sleep: async () => {} }) });
    expect((await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).ok).toBe(true);
    expect(err(await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).code).toBe('write_cap');
    expect(calls.filter((c) => c.query === Q.RMD_resolveThread)).toHaveLength(1);
  });

  test('rule rejections (head_moved, forbidden) do not use up write quota', async () => {
    const { x } = executor({ ...PR_ROUTE, RMD_createPendingReview: () => gql({ addPullRequestReview: { pullRequestReview: { id: 'PRR_1' } } }) },
      { limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 1, now: () => NOW, sleep: async () => {} }) });
    for (let i = 0; i < 3; i++) expect(err(await x.call(R('createPendingReview', { commitOid: OLD }))).code).toBe('head_moved');
    expect((await x.call(R('createPendingReview', { commitOid: HEAD }))).ok).toBe(true);
  });

  test('a queued write goes out only with the key it was admitted with: one locked away or replaced while it waited is refused', async () => {
    for (const later of [null, 'tok_other', 'tok_secret']) {
      const limiter = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 10 });
      let release!: () => void;
      const before = limiter.run(() => new Promise<void>((resolve) => { release = resolve; }));
      let token: string | null = 'tok_secret';
      const { x, calls } = executor({
        RMD_node: () => gql(nodeData('PullRequestReviewThread')),
        RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
      }, { limiter, getToken: async () => token });
      const write = x.call(R('resolveThread', { threadId: 'PRRT_1' }));
      // Admitted (the ownership check has run), so it now waits its turn behind the first write.
      for (let i = 0; i < 100 && !calls.some((c) => c.query === Q.RMD_node); i++) await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      token = later; // the vault locks, or the key is replaced, while it waits
      release();
      await before;
      const sent = () => calls.filter((c) => c.query === Q.RMD_resolveThread).length;
      if (later === 'tok_secret') {
        expect((await write).ok).toBe(true);
        expect(sent()).toBe(1);
      } else {
        expect(err(await write)).toEqual({ code: 'unauthorized', owner: 'acme', message: 'Your keys were locked or changed while this was waiting, so it was not sent. Try again.' });
        expect(sent()).toBe(0);
      }
    }
  });

  test('a queued write whose key is gone by its turn sends nothing more, not even its own check\'s read', async () => {
    const limiter = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 10 });
    let release!: () => void;
    const before = limiter.run(() => new Promise<void>((resolve) => { release = resolve; }));
    let token: string | null = 'tok_secret';
    const { x, calls } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_getPendingReview: () => pendingReview(false),
      RMD_replyToThread: () => gql({ addPullRequestReviewThreadReply: { comment: { id: 'PRRC_9', state: 'SUBMITTED' } } }),
    }, { limiter, getToken: async () => token });
    const reply = x.call(R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending: false }));
    for (let i = 0; i < 100 && !calls.some((c) => c.query === Q.RMD_node); i++) await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    token = null;
    release();
    await before;
    expect(err(await reply).code).toBe('unauthorized');
    expect(calls.map((c) => c.query)).toEqual([Q.RMD_node]);
  });

  test('the key is checked again after the write\'s own check, which asks GitHub first: locked meanwhile, nothing is sent', async () => {
    let token: string | null = 'tok_secret';
    const lockNow = (r: Response) => { token = null; return r; };
    const reply = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_getPendingReview: () => lockNow(pendingReview(false)),
      RMD_replyToThread: () => gql({ addPullRequestReviewThreadReply: { comment: { id: 'PRRC_9', state: 'SUBMITTED' } } }),
    }, { getToken: async () => token });
    expect(err(await reply.x.call(R('replyToThread', { threadId: 'PRRT_1', body: 'x', expectedPending: false }))).code).toBe('unauthorized');
    expect(reply.calls.map((c) => c.query)).toEqual([Q.RMD_node, Q.RMD_getPendingReview]);
    token = 'tok_secret';
    const edit = executor({
      RMD_node: () => lockNow(gql(nodeData('PullRequestReviewComment', { viewerDidAuthor: true, state: 'PENDING' }))),
      RMD_updateDraft: () => gql({ updatePullRequestReviewComment: { pullRequestReviewComment: { id: 'PRRC_1' } } }),
    }, { getToken: async () => token });
    expect(err(await edit.x.call(R('updateDraft', { commentId: 'PRRC_1', body: 'x' }))).code).toBe('unauthorized');
    expect(edit.calls.map((c) => c.query)).toEqual([Q.RMD_node]);
  });

  test('R291: a queued submitReview reads the head again when its turn comes: new commits while it waited, head_moved, nothing sent', async () => {
    for (const moved of [true, false]) {
      // Room for the write ahead of it and one more: a refusal at its turn must leave that one for the next write.
      const limiter = new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 2 });
      let release!: () => void;
      const before = limiter.run(() => new Promise<void>((resolve) => { release = resolve; }));
      let head = HEAD;
      const { x, calls } = executor({
        RMD_getPullRequest: () => gql(pullRequestData({ headRefOid: head })),
        RMD_node: (c) => c.variables?.id === 'PRRT_1'
          ? gql(nodeData('PullRequestReviewThread'))
          : gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
        RMD_submitReview: () => gql({ submitPullRequestReview: { pullRequestReview: { state: 'APPROVED' } } }),
        RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
      }, { limiter });
      const submit = x.call(R('submitReview', { reviewId: 'PRR_1', event: 'APPROVE', body: '', expectedHeadOid: HEAD }));
      // Admitted (bound to the head, ownership checked), so it now waits its turn behind the first write.
      for (let i = 0; i < 100 && !calls.some((c) => c.query === Q.RMD_node); i++) await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
      if (moved) head = 'e'.repeat(40); // someone pushes while it waits
      release();
      await before;
      const result = await submit;
      expect(calls.filter((c) => c.query === Q.RMD_getPullRequest)).toHaveLength(2);
      expect(calls.filter((c) => c.query === Q.RMD_submitReview)).toHaveLength(moved ? 0 : 1);
      if (moved) expect(err(result).code).toBe('head_moved');
      else expect(result.ok).toBe(true);
      const next = await x.call(R('resolveThread', { threadId: 'PRRT_1' }));
      if (moved) expect(next.ok).toBe(true); // the refused submission used none of the write budget
      else expect(err(next).code).toBe('write_cap');
    }
  });

  test('R289: callWithKey admits a call only with the key the caller read for the owner', async () => {
    const routes = {
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => gql({ resolveReviewThread: { thread: { isResolved: true } } }),
    };
    const { x, calls } = executor(routes, { getToken: async () => 'tok_bob' });
    expect(err(await x.callWithKey(R('resolveThread', { threadId: 'PRRT_1' }), 'tok_secret'))).toEqual({ code: 'unauthorized', owner: 'acme', message: 'Your keys were locked or changed while this was waiting, so it was not sent. Try again.' });
    expect(calls).toEqual([]);
    expect((await x.callWithKey(R('resolveThread', { threadId: 'PRRT_1' }), 'tok_bob')).ok).toBe(true);
    expect(calls.filter((c) => c.query === Q.RMD_resolveThread)).toHaveLength(1);
  });

  test('reads never touch the limiter', async () => {
    const { x } = executor({ RMD_getViewer: () => gql({ viewer: { login: 'me', databaseId: 1, avatarUrl: 'u' } }) },
      { limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 0, now: () => NOW, sleep: async () => {} }) });
    expect((await x.call(R('getViewer', {}))).ok).toBe(true);
  });
});

describe('error mapping', () => {
  const viewerWith = (res: () => Response) => executor({ RMD_getViewer: res });
  const callViewer = async (res: () => Response) => err(await viewerWith(res).x.call(R('getViewer', {})));

  test('maps 401 to unauthorized with owner, 404 to not_found, 403 resource-not-accessible to not_installed', async () => {
    expect(await callViewer(() => json({ message: 'Bad credentials' }, { status: 401 }))).toMatchObject({ code: 'unauthorized', owner: 'acme' });
    expect((await callViewer(() => json({ message: 'Not Found' }, { status: 404 }))).code).toBe('not_found');
    expect((await callViewer(() => json({ message: 'Resource not accessible by integration' }, { status: 403 }))).code).toBe('not_installed');
  });

  test('R9 403 variants: personal access token → forbidden naming the permission; other 403 → forbidden', async () => {
    const pat = await callViewer(() => json({ message: 'Resource not accessible by personal access token' }, { status: 403, headers: { 'x-accepted-github-permissions': 'pull_requests=write' } }));
    expect(pat.code).toBe('forbidden');
    expect(pat.message).toContain('pull requests');
    expect(pat.message).toContain('write');
    const patNoHeader = await callViewer(() => json({ message: 'Resource not accessible by personal access token' }, { status: 403 }));
    expect(patNoHeader.code).toBe('forbidden');
    expect((await callViewer(() => json({ message: 'Must have admin rights to Repository.' }, { status: 403 }))).code).toBe('forbidden');
  });

  test('the permission header is only echoed when it looks like a permission list', async () => {
    const e = await callViewer(() => json({ message: 'Resource not accessible by personal access token' }, { status: 403, headers: { 'x-accepted-github-permissions': '<script>alert(1)</script>' } }));
    expect(e.code).toBe('forbidden');
    expect(e.message).not.toContain('script');
  });

  test('rate limited maps to retryAfterSec', async () => {
    const reset = Math.floor(NOW / 1000) + 42;
    const primary = await callViewer(() => json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(reset) } }));
    expect(primary).toMatchObject({ code: 'rate_limited', retryAfterSec: 42 });
    const retry = await callViewer(() => json({ message: 'slow down' }, { status: 429, headers: { 'retry-after': '7' } }));
    expect(retry).toMatchObject({ code: 'rate_limited', retryAfterSec: 7 });
    const retry403 = await callViewer(() => json({ message: 'secondary' }, { status: 403, headers: { 'retry-after': '30' } }));
    expect(retry403).toMatchObject({ code: 'rate_limited', retryAfterSec: 30 });
    const past = await callViewer(() => json({}, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(NOW / 1000) - 100) } }));
    expect(past).toMatchObject({ code: 'rate_limited', retryAfterSec: 1 });
  });

  test('5xx and unreadable bodies map to upstream with a generic message', async () => {
    const e = await callViewer(() => new Response('<html>boom</html>', { status: 502 }));
    expect(e.code).toBe('upstream');
    expect(e.message).not.toContain('boom');
    expect((await callViewer(() => new Response('not json', { status: 200 }))).code).toBe('upstream');
  });

  test('graphql errors: NOT_FOUND → not_found, FORBIDDEN → forbidden, integration FORBIDDEN → not_installed, other → upstream', async () => {
    expect((await callViewer(() => gql(null, [{ type: 'NOT_FOUND', message: 'Could not resolve to a Repository' }]))).code).toBe('not_found');
    expect((await callViewer(() => gql(null, [{ type: 'FORBIDDEN', message: 'nope' }]))).code).toBe('forbidden');
    expect((await callViewer(() => gql(null, [{ type: 'FORBIDDEN', message: 'Resource not accessible by integration' }]))).code).toBe('not_installed');
    expect((await callViewer(() => gql(null, [{ type: 'INTERNAL', message: 'x' }]))).code).toBe('upstream');
    expect((await callViewer(() => gql(null, [{ type: 'RATE_LIMITED', message: 'x' }], { headers: { 'x-ratelimit-reset': String(Math.floor(NOW / 1000) + 9) } }))))
      .toMatchObject({ code: 'rate_limited', retryAfterSec: 9 });
  });

  test('a repository or pull request that comes back null is not_found', async () => {
    const { x } = executor({ RMD_getPullRequest: () => gql({ repository: { isArchived: false, pullRequest: null } }) });
    expect(err(await x.call(R('getPullRequest', {}))).code).toBe('not_found');
  });

  test('409/422 on a write is conflict carrying GitHub’s plain message; HTML and long text are cleaned up', async () => {
    const mk = (status: number, message: string) => executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => json({ message }, { status }),
    });
    const a = err(await mk(422, 'Validation <b>Failed</b>').x.call(R('resolveThread', { threadId: 'PRRT_1' })));
    expect(a.code).toBe('conflict');
    expect(a.message).toContain('Validation Failed');
    expect(a.message).not.toContain('<');
    const b = err(await mk(409, 'x'.repeat(1000)).x.call(R('resolveThread', { threadId: 'PRRT_1' })));
    expect(b.code).toBe('conflict');
    expect(b.message.length).toBeLessThan(400);
  });

  test('F4: GraphQL UNPROCESSABLE is conflict on a write (plain text, tags stripped, <= 300) and upstream on a read', async () => {
    const msg = 'Review <b>thread</b> cannot be resolved. ' + 'y'.repeat(600);
    const w = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => gql(null, [{ type: 'UNPROCESSABLE', message: msg }]),
    });
    const e = err(await w.x.call(R('resolveThread', { threadId: 'PRRT_1' })));
    expect(e.code).toBe('conflict');
    expect(e.message).toContain('Review thread cannot be resolved.');
    expect(e.message).not.toContain('<');
    expect(e.message.length).toBeLessThanOrEqual(300);
    const rd = executor({ RMD_getViewer: () => gql(null, [{ type: 'UNPROCESSABLE', message: 'nope' }]) });
    expect(err(await rd.x.call(R('getViewer', {}))).code).toBe('upstream');
  });

  test('a locked conversation on a write maps to locked', async () => {
    const { x } = executor({
      RMD_node: () => gql(nodeData('PullRequestReviewThread')),
      RMD_resolveThread: () => gql(null, [{ type: 'UNPROCESSABLE', message: 'Unable to create comment because issue is locked.' }]),
    });
    expect(err(await x.call(R('resolveThread', { threadId: 'PRRT_1' }))).code).toBe('locked');
  });

  test('client-facing messages never contain the token or the upstream body', async () => {
    const e = await callViewer(() => json({ message: 'secret tok_secret leak' }, { status: 500 }));
    expect(JSON.stringify(e)).not.toContain('tok_secret');
    expect(JSON.stringify(e)).not.toContain('leak');
  });
});

describe('op behaviour', () => {
  test('getPullRequest: participants are de-duplicated in author, reviewers, requested, commenters, assignees order', async () => {
    const { x } = executor(PR_ROUTE);
    const r = await x.call(R('getPullRequest', {}));
    expect(r).toEqual({
      ok: true,
      data: {
        nodeId: 'PR_node1', title: 'Add docs', state: 'OPEN', isDraft: false, locked: false, repoArchived: false,
        headRefDeleted: false, isCrossRepository: false, author: 'alice', viewerDidAuthor: false, headOid: HEAD, baseOid: BASE,
        participants: ['alice', 'bob', 'carol', 'dave', 'erin'],
      },
    });
  });

  test('getPullRequest: headRef null means headRefDeleted; deleted author is null', async () => {
    const { x } = executor({ RMD_getPullRequest: () => gql(pullRequestData({ headRef: null, author: null })) });
    const r = await x.call(R('getPullRequest', {}));
    expect(r.ok && r.data).toMatchObject({ headRefDeleted: true, author: null });
  });

  test('getFileText keeps a byte-order mark and decodes multi-byte text', async () => {
    const bytes = new TextEncoder().encode('﻿# Café ☕\r\nline');
    const content = btoa(String.fromCharCode(...bytes)).replace(/(.{60})/g, '$1\n');
    const { x } = executor({ ...PR_ROUTE, 'GET /repos/acme/docs/contents/a.md': () => json({ type: 'file', encoding: 'base64', content, sha: 'S', size: bytes.length }) });
    const r = await x.call(R('getFileText', { ref: HEAD, path: 'a.md' }));
    expect(r.ok && r.data.text).toBe('﻿# Café ☕\r\nline');
  });

  test('getFileText: too-large content (encoding none) and directories map to invalid; an empty file is fine', async () => {
    const mk = (body: unknown) => executor({ ...PR_ROUTE, 'GET /repos/acme/docs/contents/a.md': () => json(body) });
    const big = err(await mk({ type: 'file', encoding: 'none', content: '', sha: 'S', size: 5_000_000 }).x.call(R('getFileText', { ref: HEAD, path: 'a.md' })));
    expect(big.code).toBe('invalid');
    expect(big.message).toMatch(/too large/i);
    expect(err(await mk([{ type: 'file' }]).x.call(R('getFileText', { ref: HEAD, path: 'a.md' }))).code).toBe('invalid');
    expect(await mk({ type: 'file', encoding: 'base64', content: '', sha: 'S', size: 0 }).x.call(R('getFileText', { ref: HEAD, path: 'a.md' }))).toEqual({ ok: true, data: { text: '', blobSha: 'S', size: 0 } });
  });

  test('listPrFiles: maps files, binary rule, rename, and nextPage from the Link header', async () => {
    const { x, calls } = executor({
      'GET /repos/acme/docs/pulls/7/files': () => json([
        { sha: 's1', filename: 'a.md', status: 'modified', additions: 2, deletions: 1, patch: '@@ -1 +1 @@' },
        { sha: 's2', filename: 'img.png', status: 'added', additions: 0, deletions: 0 },
        { sha: 's3', filename: 'new.md', previous_filename: 'old.md', status: 'renamed', additions: 0, deletions: 0 },
        { sha: 's4', filename: 'x', status: 'weird', additions: 1, deletions: 0, patch: 'p' },
      ], { headers: { link: `<${API}/repositories/1/pulls/7/files?per_page=100&page=3>; rel="next", <${API}/repositories/1/pulls/7/files?per_page=100&page=9>; rel="last"` } }),
    });
    const r = await x.call(R('listPrFiles', { page: 2 }));
    expect(calls[0]!.url).toBe(`${API}/repos/acme/docs/pulls/7/files?per_page=100&page=2`);
    expect(r).toEqual({
      ok: true,
      data: {
        nextPage: 3,
        files: [
          { path: 'a.md', previousPath: null, status: 'modified', patch: '@@ -1 +1 @@', blobSha: 's1', binary: false },
          { path: 'img.png', previousPath: null, status: 'added', patch: null, blobSha: 's2', binary: true },
          { path: 'new.md', previousPath: 'old.md', status: 'renamed', patch: null, blobSha: 's3', binary: true },
          { path: 'x', previousPath: null, status: 'changed', patch: 'p', blobSha: 's4', binary: false },
        ],
      },
    });
  });

  test('listPrFiles: no next link → nextPage null', async () => {
    const { x } = executor({ 'GET /repos/acme/docs/pulls/7/files': () => json([]) });
    expect(await x.call(R('listPrFiles', { page: 1 }))).toEqual({ ok: true, data: { files: [], nextPage: null } });
  });

  test('getImageBlob strips newlines from the base64 and reports size', async () => {
    const sha = 'd'.repeat(40);
    const { x } = executor({ [`GET /repos/acme/docs/git/blobs/${sha}`]: () => json({ content: 'QUJD\nREVG\n', encoding: 'base64', size: 6, sha }) });
    expect(await x.call(R('getImageBlob', { sha }))).toEqual({ ok: true, data: { base64: 'QUJDREVG', size: 6 } });
  });

  test('renderMarkdown posts gfm text with the repo as context and returns the HTML text', async () => {
    const { x, calls } = executor({ 'POST /markdown': () => new Response('<p><img src="https://camo.example/x"></p>', { headers: { 'content-type': 'text/html' } }) });
    const r = await x.call(R('renderMarkdown', { text: '![a](https://e.test/a.png)' }));
    expect(r).toEqual({ ok: true, data: { html: '<p><img src="https://camo.example/x"></p>' } });
    expect(JSON.parse(calls[0]!.body!)).toEqual({ text: '![a](https://e.test/a.png)', mode: 'gfm', context: 'acme/docs' });
  });

  test('resolvePath: file, dir, symlink, submodule, missing — queried at headOid:parentDir', async () => {
    const entries = [
      { name: 'a.md', mode: 33188, type: 'blob', oid: 'o1', object: { byteSize: 12 } },
      { name: 'sub', mode: 16384, type: 'tree', oid: 'o2', object: {} },
      { name: 'link', mode: 40960, type: 'blob', oid: 'o3', object: { byteSize: 3 } },
      { name: 'mod', mode: 57344, type: 'commit', oid: 'o4', object: null },
    ];
    const { x, calls } = executor({ ...PR_ROUTE, RMD_resolvePath: () => gql({ repository: { object: { entries } } }) });
    const rp = (path: string) => x.call(R('resolvePath', { ref: HEAD, path }));
    expect(await rp('docs/a.md')).toEqual({ ok: true, data: { kind: 'file', blobSha: 'o1', size: 12 } });
    expect(calls.at(-1)!.variables).toMatchObject({ expression: `${HEAD}:docs` });
    expect(await rp('docs/sub')).toEqual({ ok: true, data: { kind: 'dir', blobSha: null, size: null } });
    expect(await rp('docs/link')).toEqual({ ok: true, data: { kind: 'symlink', blobSha: 'o3', size: 3 } });
    expect(await rp('docs/mod')).toEqual({ ok: true, data: { kind: 'submodule', blobSha: null, size: null } });
    expect(await rp('docs/none.md')).toEqual({ ok: true, data: { kind: 'missing', blobSha: null, size: null } });
    await rp('top.md');
    expect(calls.at(-1)!.variables).toMatchObject({ expression: `${HEAD}:` });
    const gone = executor({ ...PR_ROUTE, RMD_resolvePath: () => gql({ repository: { object: null } }) });
    expect(await gone.x.call(R('resolvePath', { ref: HEAD, path: 'nodir/a.md' }))).toEqual({ ok: true, data: { kind: 'missing', blobSha: null, size: null } });
    // The page names the commit it shows; only the PR's head is read, so a page left on an older commit is refused.
    const sent = calls.filter((c) => c.query === Q.RMD_resolvePath).length;
    expect(err(await x.call(R('resolvePath', { ref: OLD, path: 'docs/a.md' }))).code).toBe('forbidden');
    expect(calls.filter((c) => c.query === Q.RMD_resolvePath)).toHaveLength(sent); // refused before anything went to GitHub
    expect(await x.call(R('resolvePath', { ref: HEAD.toUpperCase(), path: 'docs/a.md' }))).toMatchObject({ ok: true, data: { kind: 'file' } });
  });

  test('getPendingReview returns the viewer’s pending review or null', async () => {
    const some = executor({ RMD_getPendingReview: () => gql({ repository: { pullRequest: { reviews: { nodes: [{ id: 'PRR_1', viewerDidAuthor: true, commit: { oid: HEAD }, comments: { totalCount: 3 } }] } } } }) });
    expect(await some.x.call(R('getPendingReview', {}))).toEqual({ ok: true, data: { reviewId: 'PRR_1', commitOid: HEAD, draftCount: 3 } });
    const none = executor({ RMD_getPendingReview: () => gql({ repository: { pullRequest: { reviews: { nodes: [] } } } }) });
    expect(await none.x.call(R('getPendingReview', {}))).toEqual({ ok: true, data: null });
  });

  test('pollPr maps the digest', async () => {
    const { x } = executor({ RMD_pollPr: () => gql({ repository: { pullRequest: { headRefOid: HEAD, updatedAt: 'T0', reviewThreads: { nodes: [
      { id: 'PRRT_1', isResolved: false, commentCount: { totalCount: 2 }, lastComment: { nodes: [{ updatedAt: 'T1' }] } },
      { id: 'PRRT_2', isResolved: true, commentCount: { totalCount: 1 }, lastComment: { nodes: [] } },
    ] } } } }) });
    expect(await x.call(R('pollPr', {}))).toEqual({ ok: true, data: { headOid: HEAD, updatedAt: 'T0', threads: [
      { id: 'PRRT_1', isResolved: false, commentCount: 2, lastUpdated: 'T1' },
      { id: 'PRRT_2', isResolved: true, commentCount: 1, lastUpdated: '' },
    ] } });
  });

  test('searchMentionable maps users and sends the query as a variable', async () => {
    const { x, calls } = executor({ RMD_searchMentionable: () => gql({ repository: { assignableUsers: { nodes: [{ login: 'bob', name: null, avatarUrl: 'u' }] } } }) });
    expect(await x.call(R('searchMentionable', { query: 'bo' }))).toEqual({ ok: true, data: { users: [{ login: 'bob', name: null, avatarUrl: 'u' }] } });
    expect(calls[0]!.variables).toMatchObject({ query: 'bo', owner: 'acme', repo: 'docs' });
  });

  test('submitReview sends the event and returns the review state', async () => {
    const { x, calls } = executor({
      ...PR_ROUTE,
      RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_submitReview: () => gql({ submitPullRequestReview: { pullRequestReview: { state: 'APPROVED' } } }),
    });
    expect(await x.call(R('submitReview', { reviewId: 'PRR_1', event: 'APPROVE', body: 'lgtm', expectedHeadOid: HEAD }))).toEqual({ ok: true, data: { state: 'APPROVED' } });
    expect(calls.at(-1)!.variables).toEqual({ reviewId: 'PRR_1', event: 'APPROVE', body: 'lgtm' });
  });

  test('discardReview works on an own pending review', async () => {
    const { x } = executor({
      ...PR_ROUTE,
      RMD_node: () => gql(nodeData('PullRequestReview', { viewerDidAuthor: true, state: 'PENDING' })),
      RMD_discardReview: () => gql({ deletePullRequestReview: { pullRequestReview: { id: 'PRR_1' } } }),
    });
    expect(await x.call(R('discardReview', { reviewId: 'PRR_1' }))).toEqual({ ok: true, data: {} });
  });
});

describe('getWriteAccess', () => {
  const wa = (over: Record<string, unknown> = {}) => gql({ repository: { viewerPermission: 'WRITE', pullRequest: { viewerCanEditFiles: true, headRef: { refUpdateRule: { viewerCanPush: true } } }, ...over } });

  test('token mode: appInstalled is null and no installations call is made', async () => {
    const { x, calls } = executor({ RMD_getWriteAccess: () => wa() });
    expect(await x.call(R('getWriteAccess', {}))).toEqual({ ok: true, data: { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: null, viewerPermission: 'WRITE' } });
    expect(calls).toHaveLength(1);
  });

  test('no branch rule means viewerCanPush null; no head ref is handled', async () => {
    const { x } = executor({ RMD_getWriteAccess: () => gql({ repository: { viewerPermission: null, pullRequest: { viewerCanEditFiles: false, headRef: null } } }) });
    expect(await x.call(R('getWriteAccess', {}))).toEqual({ ok: true, data: { viewerCanEditFiles: false, viewerCanPush: null, appInstalled: null, viewerPermission: null } });
  });

  test('app mode: appInstalled is true when an installation’s account matches the owner, case-insensitively, across pages', async () => {
    let page = 0;
    const { x, calls } = executor({
      RMD_getWriteAccess: () => wa(),
      'GET /user/installations': () => {
        page++;
        return page === 1
          ? json({ total_count: 2, installations: [{ account: { login: 'someone' } }] }, { headers: { link: `<${API}/user/installations?per_page=100&page=2>; rel="next"` } })
          : json({ total_count: 2, installations: [{ account: { login: 'ACME' } }] });
      },
    }, { appMode: true });
    const r = await x.call(R('getWriteAccess', {}));
    expect(r.ok && r.data.appInstalled).toBe(true);
    expect(calls.filter((c) => c.url.includes('/user/installations'))).toHaveLength(2);
  });

  test('app mode: appInstalled is false when no installation matches', async () => {
    const { x } = executor({ RMD_getWriteAccess: () => wa(), 'GET /user/installations': () => json({ total_count: 1, installations: [{ account: { login: 'other' } }] }) }, { appMode: true });
    const r = await x.call(R('getWriteAccess', {}));
    expect(r.ok && r.data.appInstalled).toBe(false);
  });
});

describe('getWriteAccess on a missing pull request (app mode)', () => {
  const missing = () => gql({ repository: { viewerPermission: 'WRITE', pullRequest: null } });

  test('an installed owner: not_found carries the owner, so the page can say "check the link"', async () => {
    const { x } = executor({ RMD_getWriteAccess: missing, 'GET /user/installations': () => json({ total_count: 1, installations: [{ account: { login: 'ACME' } }] }) }, { appMode: true });
    expect(await x.call(R('getWriteAccess', {}))).toMatchObject({ ok: false, error: { code: 'not_found', owner: 'acme' } });
  });

  test('an owner that is not installed: plain not_found, no owner', async () => {
    const { x } = executor({ RMD_getWriteAccess: missing, 'GET /user/installations': () => json({ total_count: 1, installations: [{ account: { login: 'other' } }] }) }, { appMode: true });
    const r = await x.call(R('getWriteAccess', {}));
    expect(r).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(!r.ok && r.error.owner).toBeUndefined();
  });

  test('token mode makes no installations call', async () => {
    const { x, calls } = executor({ RMD_getWriteAccess: missing });
    expect(await x.call(R('getWriteAccess', {}))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    expect(calls).toHaveLength(1);
  });
});

describe('prepare and decode are the pure halves', () => {
  test('prepare builds the request without any I/O and applies every sync rule', () => {
    const { x, calls } = executor({});
    const up = x.prepare(R('getFileText', { ref: HEAD, path: 'a b/c.md' }), bound);
    expect(up).toMatchObject({ method: 'GET', url: `${API}/repos/acme/docs/contents/a%20b/c.md?ref=${HEAD}` });
    expect(up.headers['X-GitHub-Api-Version']).toBe('2026-03-10');
    expect(up.headers['User-Agent']).toBe('Review-MD/0.1.0');
    expect(up.headers['Authorization']).toBeUndefined();
    expect(x.prepare(R('getFileText', { ref: HEAD, path: 'a.md' }), bound, 'tkn').headers['Authorization']).toBe('Bearer tkn');
    expect(() => x.prepare(R('getFileText', { ref: OLD, path: 'a.md' }), bound)).toThrowError(expect.objectContaining({ code: 'forbidden' }));
    expect(() => x.prepare(R('getFileText', { ref: HEAD, path: 'a.md' }), null)).toThrowError();
    expect(calls).toHaveLength(0);
  });

  test('decode of a raw body equals what the full executor returns for the same response', async () => {
    const sha = 'd'.repeat(40);
    const thread = {
      id: 'PRRT_1', path: 'a.md', subjectType: 'LINE', line: 4, startLine: null, originalLine: 4, isResolved: false, isOutdated: false,
      viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true,
      comments: { totalCount: 1, nodes: [{ id: 'PRRC_1', author: { login: 'bob', avatarUrl: 'u' }, authorAssociation: 'MEMBER', body: 'hi', bodyHTML: '<p>hi</p>', createdAt: 't0', updatedAt: 't1', state: 'SUBMITTED', editor: { login: 'ed' } }] },
    };
    const fixtures: Partial<Record<OpName, { vars: unknown; res: () => Response }>> = {
      getFileText: { vars: { ref: HEAD, path: 'a.md' }, res: () => json({ type: 'file', encoding: 'base64', content: btoa('hello'), sha: 'S', size: 5 }) },
      getImageBlob: { vars: { sha }, res: () => json({ content: 'QUJD', encoding: 'base64', size: 3, sha }) },
      listPrFiles: { vars: { page: 1 }, res: () => json([{ sha: 's', filename: 'a.md', status: 'added', additions: 1, deletions: 0, patch: 'p' }], { headers: { link: `<${API}/x?page=2>; rel="next"` } }) },
      listThreads: { vars: { after: null }, res: () => gql({ repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: 'CUR', hasNextPage: true }, nodes: [thread] } } } }) },
      pollPr: { vars: {}, res: () => gql({ repository: { pullRequest: { headRefOid: HEAD, updatedAt: 'T', reviewThreads: { nodes: [{ id: 'PRRT_1', isResolved: false, commentCount: { totalCount: 1 }, lastComment: { nodes: [{ updatedAt: 'T1' }] } }] } } } }) },
      renderMarkdown: { vars: { text: 'x' }, res: () => new Response('<p>x</p>') },
      searchMentionable: { vars: { query: 'b' }, res: () => gql({ repository: { assignableUsers: { nodes: [{ login: 'bob', name: 'Bob', avatarUrl: 'u' }] } } }) },
    };
    const streamOps = (Object.keys(CATALOG) as OpName[]).filter((op) => CATALOG[op].stream);
    expect(Object.keys(fixtures).sort()).toEqual([...streamOps].sort()); // a new stream op needs a fixture here

    for (const op of streamOps) {
      const f = fixtures[op]!;
      const routes: Record<string, (c: Call) => Response> = {
        ...PR_ROUTE,
        RMD_getFileText: f.res, RMD_listThreads: f.res, RMD_pollPr: f.res, RMD_searchMentionable: f.res,
        'GET /repos/acme/docs/contents/a.md': f.res,
        [`GET /repos/acme/docs/git/blobs/${sha}`]: f.res,
        'GET /repos/acme/docs/pulls/7/files': f.res,
        'POST /markdown': f.res,
      };
      const { x, calls } = executor(routes);
      const full = await x.call({ op, pr: PR, vars: f.vars } as OpRequest);
      expect(full.ok, op).toBe(true);

      // What the Worker does: prepare, fetch, hand the raw body to decode.
      const up = x.prepare({ op, pr: PR, vars: f.vars } as OpRequest, CATALOG[op].bind ? bound : null);
      const raw = f.res();
      const text = await raw.clone().text();
      const body = op === 'renderMarkdown' ? text : JSON.parse(text);
      const viaDecode = x.decode(op, { status: raw.status, headers: raw.headers, body }, { pr: PR, vars: f.vars });
      expect(viaDecode, op).toEqual(full);
      expect(decodeResponse(op, { status: raw.status, headers: raw.headers, body }, { pr: PR, vars: f.vars, now: NOW }), op).toEqual(full);
      expect(up.url.startsWith(API)).toBe(true);
      void calls;
    }
  });

  test('decode normalizes thread diff sides and preserves known sides', () => {
    const thread = {
      id: 'PRRT_1', path: 'a.md', subjectType: 'LINE', line: 4, startLine: 2, originalLine: 4,
      isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false,
      viewerCanReply: true, comments: { totalCount: 0, nodes: [] },
    };
    const reviewThreads = {
      pageInfo: { endCursor: null, hasNextPage: false },
      nodes: [
        thread,
        { ...thread, id: 'PRRT_2', diffSide: 'LEFT', startDiffSide: 'LEFT' },
        { ...thread, id: 'PRRT_3', diffSide: 'RIGHT', startDiffSide: 'RIGHT' },
        { ...thread, id: 'PRRT_4', diffSide: 'UNKNOWN', startDiffSide: 'UNKNOWN' },
      ],
    };
    const body = { data: pullRequestData({ reviewThreads }) };
    const result = decodeResponse('listThreads', { status: 200, headers: new Headers(), body }, {});
    expect(result.ok && result.data.threads.map(({ diffSide, startDiffSide }) => [diffSide, startDiffSide])).toEqual([
      ['RIGHT', null], ['LEFT', 'LEFT'], ['RIGHT', 'RIGHT'], ['RIGHT', null],
    ]);
  });

  test('decode maps errors from status and headers without any request', () => {
    const { x } = executor({});
    const h = (o: Record<string, string>) => new Headers(o);
    expect(x.decode('getViewer', { status: 401, headers: h({}), body: {} }, { pr: PR })).toEqual({ ok: false, error: expect.objectContaining({ code: 'unauthorized', owner: 'acme' }) });
    expect(x.decode('getViewer', { status: 429, headers: h({ 'retry-after': '7' }), body: {} }, { pr: PR })).toEqual({ ok: false, error: expect.objectContaining({ code: 'rate_limited', retryAfterSec: 7 }) });
  });
});

describe('F3: callStream runs the full pipeline', () => {
  const threadsOk = () => gql({ repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [] } } } });

  test('2xx returns the upstream Response with its body unread', async () => {
    const up = new Response('RAW-BODY', { status: 200, headers: { 'x-marker': '1' } });
    const { x, calls } = executor({ ['GET /repos/acme/docs/git/blobs/' + 'a'.repeat(40)]: () => up });
    const r = await x.callStream(R('getImageBlob', { sha: 'a'.repeat(40) }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.response).toBe(up);
    expect(r.response.bodyUsed).toBe(false);
    expect(await r.response.text()).toBe('RAW-BODY');
    expect(calls[0]!.headers['authorization']).toBe('Bearer tok_secret');
  });

  test('a non-stream op, an invalid request and a missing token are errors and reach nothing', async () => {
    const { x, calls } = executor({ RMD_getViewer: () => gql({}) });
    expect(await x.callStream(R('getViewer', {}))).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(await x.callStream({ op: 'listThreads', pr: PR, vars: { after: null, extra: 1 } })).toMatchObject({ ok: false, error: { code: 'invalid' } });
    expect(calls).toHaveLength(0);
    const noTok = executor({}, { getToken: async () => null });
    expect(await noTok.x.callStream(R('listThreads', { after: null }))).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
  });

  test('non-2xx maps through the same error rules', async () => {
    const { x } = executor({ RMD_listThreads: () => json({ message: 'Not Found' }, { status: 404 }) });
    expect(await x.callStream(R('listThreads', { after: null }))).toMatchObject({ ok: false, error: { code: 'not_found' } });
    const rl = executor({ RMD_listThreads: () => json({ message: 'x' }, { status: 429, headers: { 'retry-after': '7' } }) });
    expect(await rl.x.callStream(R('listThreads', { after: null }))).toMatchObject({ ok: false, error: { code: 'rate_limited', retryAfterSec: 7 } });
  });

  test('binds the PR first, so getFileText with a stale ref is refused before any file fetch', async () => {
    const { x, calls } = executor({ ...PR_ROUTE, 'GET /repos/acme/docs/contents/a.md': () => json({}) });
    const r = await x.callStream(R('getFileText', { ref: OLD, path: 'a.md' }));
    expect(r).toMatchObject({ ok: false, error: { code: 'forbidden' } });
    expect(calls.filter((c) => c.method === 'GET')).toHaveLength(0);
    const ok = await x.callStream(R('getFileText', { ref: HEAD, path: 'a.md' }));
    expect(ok.ok).toBe(true);
  });

  test('GraphQL stream ops return the raw response too', async () => {
    const { x } = executor({ RMD_listThreads: threadsOk });
    const r = await x.callStream(R('listThreads', { after: null }));
    expect(r.ok).toBe(true);
    if (r.ok) expect(((await r.response.json()) as { data: { repository: { pullRequest: { reviewThreads: { nodes: unknown[] } } } } }).data.repository.pullRequest.reviewThreads.nodes).toEqual([]);
  });
});

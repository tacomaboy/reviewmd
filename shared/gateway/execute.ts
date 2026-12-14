import { CATALOG, validateRequest } from './catalog';
import {
  decodeResponse, errorFromResponse, gqlEnvelopeError, nextPageFromLink, parseInstallations, parseNodeCheck, parsePullRequest,
  type DecodeCtx,
} from './decode';
import { GatewayFailure, KEY_CHANGED, fail, gwError } from './errors';
import * as Q from './queries';
import type { WriteLimiter } from './limiter';
import type {
  BoundPr, Gateway, GatewayError, OpData, OpName, OpRequest, OpResult, OpVars, PrRef, UpstreamRequest, UpstreamResponse,
} from './types';

export const API_VERSION = '2026-03-10';
const BIND_TTL_MS = 30_000;
const MAX_INSTALLATION_PAGES = 10;

export type KnownIds = { threads: Set<string>; reviews: Set<string> };

export type ExecutorOptions = {
  fetch: typeof fetch;
  getToken(pr: PrRef): Promise<string | null>;
  apiOrigin: string;
  userAgent: string;
  limiter: WriteLimiter;
  /** GitHub App mode: `getWriteAccess.appInstalled` is computed (null in token mode). */
  appMode: boolean;
  now?: () => number;
  /**
   * Optional IDs already known to belong to the open PR, so the vault can skip cacheable `node(id)` checks.
   * The executor refreshes it from the results it decodes and drops it when the PR changes.
   * Draft comments are never cached: their checks are live. The Worker is stateless and passes none.
   */
  knownIds?: KnownIds;
};

export type Executor = Gateway & {
  /**
   * `call`, admitted only with `key`: the key the caller read for the PR's owner, with the account it checked. Any other
   * key is refused as a changed key (R289: the vault reads a key and its account together, then runs the write with it).
   */
  callWithKey<N extends OpName>(req: OpRequest<N>, key: string): Promise<OpResult<N>>;
  /**
   * Same pipeline as `call` (validate, bind, ownership, write limiter, prepare, fetch) for ops whose catalog entry has
   * `stream: true`. A 2xx returns the upstream Response with its body unread; anything else is an error mapped by the
   * same rules as `call`. A non-stream op is `invalid`.
   */
  callStream(req: unknown): Promise<{ ok: true; response: Response } | { ok: false; error: GatewayError }>;
  /** Reads the PR fresh from GitHub (cached 30 s per PR and token; `fresh` skips the cache). */
  bindPr(pr: PrRef, opts?: { fresh?: boolean }): Promise<BoundPr>;
  /**
   * SERVERS MUST USE `call` / `callStream` ONLY. `prepare` and `decode` skip validation, ownership and the write
   * limiter; they are exported for tests and for the app-side `decode`.
   * Pure. Builds the upstream request and runs every synchronous rule (head match, review-event rules).
   * Throws `GatewayFailure` when a rule refuses. `token` adds the Authorization header.
   */
  prepare(req: OpRequest, bound?: BoundPr | null, token?: string): UpstreamRequest;
  /** Pure. Maps status, rate-limit headers, GraphQL errors and null results onto an OpResult. */
  decode<N extends OpName>(op: N, res: UpstreamResponse, ctx?: DecodeCtx): OpResult<N>;
};

const enc = encodeURIComponent;
const encPath = (p: string) => p.split('/').map(enc).join('/');


export function createExecutor(o: ExecutorOptions): Executor {
  const origin = o.apiOrigin.replace(/\/+$/, '');
  const now = o.now ?? (() => Date.now());

  function headers(accept: string, token?: string, json = false): Record<string, string> {
    const h: Record<string, string> = { Accept: accept, 'X-GitHub-Api-Version': API_VERSION, 'User-Agent': o.userAgent };
    if (json) h['Content-Type'] = 'application/json';
    if (token) h['Authorization'] = `Bearer ${token}`;
    return h;
  }

  /** The only way a GraphQL body is built: exactly { query, variables }. */
  function graphql(query: string, variables: Record<string, unknown>, token?: string): UpstreamRequest {
    return { url: `${origin}/graphql`, method: 'POST', headers: headers('application/vnd.github+json', token, true), body: JSON.stringify({ query, variables }) };
  }

  function rest(op: OpName, path: string, token?: string, post?: unknown): UpstreamRequest {
    const accept = CATALOG[op].accept;
    return post === undefined
      ? { url: `${origin}${path}`, method: 'GET', headers: headers(accept, token) }
      : { url: `${origin}${path}`, method: 'POST', headers: headers(accept, token, true), body: JSON.stringify(post) };
  }

  const prVars = (pr: PrRef) => ({ owner: pr.owner, repo: pr.repo, number: pr.number });

  function prepare(req: OpRequest, bound?: BoundPr | null, token?: string): UpstreamRequest {
    const { pr } = req;
    const needBound = (): BoundPr => (bound ? bound : fail('invalid'));
    const v = req.vars as unknown;
    switch (req.op) {
      case 'getViewer': return graphql(Q.RMD_getViewer, {}, token);
      case 'getPullRequest': return graphql(Q.RMD_getPullRequest, prVars(pr), token);
      case 'pollPr': return graphql(Q.RMD_pollPr, prVars(pr), token);
      case 'getPendingReview': return graphql(Q.RMD_getPendingReview, prVars(pr), token);
      case 'getWriteAccess': return graphql(Q.RMD_getWriteAccess, prVars(pr), token);
      case 'listThreads': return graphql(Q.RMD_listThreads, { ...prVars(pr), after: (v as OpVars['listThreads']).after }, token);
      case 'searchMentionable':
        return graphql(Q.RMD_searchMentionable, { owner: pr.owner, repo: pr.repo, query: (v as OpVars['searchMentionable']).query }, token);
      case 'listPrFiles':
        return rest('listPrFiles', `/repos/${enc(pr.owner)}/${enc(pr.repo)}/pulls/${pr.number}/files?per_page=100&page=${(v as OpVars['listPrFiles']).page}`, token);
      case 'compareHeads': {
        const { fromOid } = v as OpVars['compareHeads'];
        const { headOid } = needBound();
        return rest('compareHeads', `/repos/${enc(pr.owner)}/${enc(pr.repo)}/compare/${enc(fromOid)}...${enc(headOid)}`, token);
      }
      case 'getFileText': {
        const { ref, path } = v as OpVars['getFileText'];
        const b = needBound();
        // M1 reads the PR's head only; the head repo is whatever GitHub says it is (a fork, for fork PRs).
        if (ref.toLowerCase() !== b.headOid.toLowerCase()) fail('forbidden');
        return rest('getFileText', `/repos/${enc(b.headRepo.owner)}/${enc(b.headRepo.repo)}/contents/${encPath(path)}?ref=${enc(ref)}`, token);
      }
      case 'getImageBlob':
        return rest('getImageBlob', `/repos/${enc(pr.owner)}/${enc(pr.repo)}/git/blobs/${enc((v as OpVars['getImageBlob']).sha)}`, token);
      case 'resolvePath': {
        const { ref, path } = v as OpVars['resolvePath'];
        const b = needBound();
        // Only the PR's head is read. A page still showing an older commit gets placeholders, never images from a newer one.
        if (ref.toLowerCase() !== b.headOid.toLowerCase()) fail('forbidden');
        const parent = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        return graphql(Q.RMD_resolvePath, { owner: b.headRepo.owner, repo: b.headRepo.repo, expression: `${b.headOid}:${parent}` }, token);
      }
      case 'renderMarkdown':
        return rest('renderMarkdown', '/markdown', token, { text: (v as OpVars['renderMarkdown']).text, mode: 'gfm', context: `${pr.owner}/${pr.repo}` });
      case 'createPendingReview': {
        const { commitOid } = v as OpVars['createPendingReview'];
        const b = needBound();
        if (commitOid.toLowerCase() !== b.headOid.toLowerCase()) fail('head_moved');
        return graphql(Q.RMD_createPendingReview, { prId: b.nodeId, commitOid }, token);
      }
      case 'addDraftThread': {
        needBound();
        const a = v as OpVars['addDraftThread'];
        const vars: Record<string, unknown> = { reviewId: a.reviewId, path: a.path, body: a.body, subjectType: a.subjectType };
        // FILE threads send neither line nor side; startSide only goes with startLine.
        if (a.subjectType === 'LINE' && a.line !== undefined) { vars['line'] = a.line; vars['side'] = 'RIGHT'; }
        if (a.subjectType === 'LINE' && a.startLine !== undefined) { vars['startLine'] = a.startLine; vars['startSide'] = 'RIGHT'; }
        return graphql(Q.RMD_addDraftThread, vars, token);
      }
      case 'replyToThread': return graphql(Q.RMD_replyToThread, { threadId: (v as OpVars['replyToThread']).threadId, body: (v as OpVars['replyToThread']).body }, token);
      case 'updateDraft': return graphql(Q.RMD_updateDraft, { commentId: (v as OpVars['updateDraft']).commentId, body: (v as OpVars['updateDraft']).body }, token);
      case 'deleteDraft': return graphql(Q.RMD_deleteDraft, { commentId: (v as OpVars['deleteDraft']).commentId }, token);
      case 'submitReview': {
        const s = v as OpVars['submitReview'];
        const b = needBound();
        if (s.expectedHeadOid.toLowerCase() !== b.headOid.toLowerCase()) fail('head_moved');
        // GitHub refuses to let you approve or request changes on your own PR; say so before sending.
        if (b.viewerDidAuthor && s.event !== 'COMMENT') fail('forbidden');
        return graphql(Q.RMD_submitReview, { reviewId: s.reviewId, event: s.event, body: s.body }, token);
      }
      case 'discardReview': return graphql(Q.RMD_discardReview, { reviewId: (v as OpVars['discardReview']).reviewId }, token);
      case 'resolveThread': return graphql(Q.RMD_resolveThread, { threadId: (v as OpVars['resolveThread']).threadId }, token);
      case 'unresolveThread': return graphql(Q.RMD_unresolveThread, { threadId: (v as OpVars['unresolveThread']).threadId }, token);
    }
  }

  /** Sends one prepared request. Never follows redirects; never leaks a network error's text. */
  async function send(up: UpstreamRequest, asText: boolean): Promise<UpstreamResponse> {
    let res: Response;
    let text: string;
    try {
      res = await o.fetch(up.url, { method: up.method, headers: up.headers, body: up.body, redirect: 'manual' });
      text = await res.text();
    } catch {
      return fail('upstream');
    }
    let body: unknown = text;
    if (!(asText && res.status >= 200 && res.status < 300)) {
      try { body = JSON.parse(text); } catch { body = text; }
    }
    return { status: res.status, headers: res.headers, body };
  }

  const decode = <N extends OpName>(op: N, res: UpstreamResponse, ctx: DecodeCtx = {}): OpResult<N> =>
    decodeResponse(op, res, { now: now(), ...ctx });

  // ---------- PR binding ----------

  // Keyed by PR and by a hash of the token (ledger 173): a different account sees a different `viewerDidAuthor`, and the
  // cache never holds a token. Expired entries are dropped whenever a PR is bound.
  const bindCache = new Map<string, { at: number; bound: BoundPr }>();
  const prKey = (pr: PrRef) => `${pr.owner}/${pr.repo}#${pr.number}`.toLowerCase();

  /** `cached`: the binding came from the cache, so it may be up to 30 s old. */
  async function bind(pr: PrRef, token: string, account: string, fresh: boolean): Promise<{ bound: BoundPr; cached: boolean }> {
    const key = `${prKey(pr)}\0${account}`;
    const at = now();
    for (const [k, entry] of bindCache) if (at - entry.at >= BIND_TTL_MS) bindCache.delete(k);
    const hit = bindCache.get(key);
    if (!fresh && hit) return { bound: hit.bound, cached: true };
    const req: OpRequest = { op: 'getPullRequest', pr, vars: {} };
    const res = await send(prepare(req, null, token), false);
    const r = decode('getPullRequest', res, { pr });
    if (!r.ok) throw new GatewayFailure(r.error);
    const data = (res.body as { data: unknown }).data;
    const { bound } = parsePullRequest(data, pr);
    bindCache.set(key, { at: now(), bound });
    return { bound, cached: false };
  }

  /** Ledger 173: caches are keyed on a SHA-256 of the token, never the token itself. */
  async function accountOf(token: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token)));
    let hex = '';
    for (const b of digest) hex += b.toString(16).padStart(2, '0');
    return hex;
  }

  async function requireToken(pr: PrRef): Promise<string> {
    const t = await o.getToken(pr);
    if (!t) fail('unauthorized', { owner: pr.owner });
    return t;
  }

  // ---------- ownership ----------

  // The cache is only valid for one PR and one account. Concurrent calls can switch the scope while another call is
  // awaiting, so every read and write of the cache re-checks that the scope is still the caller's.
  let knownFor: string | null = null;
  let knownAccount: string | null = null;
  function scopeKnownIds(pr: PrRef, account: string): void {
    if (!o.knownIds) return;
    const key = prKey(pr);
    if ((knownFor !== null && knownFor !== key) || (knownAccount !== null && knownAccount !== account)) {
      o.knownIds.threads.clear(); o.knownIds.reviews.clear();
    }
    knownFor = key;
    knownAccount = account;
  }
  const inScope = (pr: PrRef, account: string) => knownFor === prKey(pr) && knownAccount === account;

  const KIND_TYPENAME = { review: 'PullRequestReview', thread: 'PullRequestReviewThread', comment: 'PullRequestReviewComment' } as const;

  async function checkOwnership(req: OpRequest, token: string, account: string): Promise<void> {
    const own = CATALOG[req.op].own;
    if (!own) return;
    const id = (req.vars as Record<string, string>)[own.field]!;
    // Draft comments (live checks) are never cached.
    const known = own.kind === 'review' ? o.knownIds?.reviews : own.kind === 'thread' ? o.knownIds?.threads : undefined;
    if (!own.liveDraft && inScope(req.pr, account) && known?.has(id)) return;
    const res = await send(graphql(Q.RMD_node, { id, ...prVars(req.pr) }, token), false);
    const ctx = { pr: req.pr, now: now() };
    const e = gqlEnvelopeError(res, false, ctx);
    if (e) throw new GatewayFailure(e.code === 'not_found' ? gwError('forbidden') : e);
    const n = parseNodeCheck((res.body as { data: unknown }).data);
    const sameNode = n.typename === KIND_TYPENAME[own.kind];
    const samePr = n.prId !== null && n.prId === n.requestedPrId;
    const mine = !own.mine || n.viewerDidAuthor === true;
    if (!sameNode || !samePr || !mine || (own.kind === 'review' && n.state !== 'PENDING')) fail('forbidden');
    if (own.liveDraft && n.state !== 'PENDING') fail('conflict');
  }

  async function checkReplyTiming(pr: PrRef, token: string, expectedPending: boolean): Promise<void> {
    const req: OpRequest<'getPendingReview'> = { op: 'getPendingReview', pr, vars: {} };
    const res = await send(prepare(req, null, token), false);
    const pending = decode('getPendingReview', res, { pr });
    if (!pending.ok) throw new GatewayFailure(pending.error);
    if ((pending.data !== null) !== expectedPending) fail('conflict');
  }

  function remember(req: OpRequest, account: string, data: unknown): void {
    const k = o.knownIds;
    if (!k || !inScope(req.pr, account)) return;
    switch (req.op) {
      case 'listThreads': for (const t of (data as OpData['listThreads']).threads) k.threads.add(t.id); break;
      case 'getPendingReview': { const d = data as OpData['getPendingReview']; if (d) k.reviews.add(d.reviewId); break; }
      case 'createPendingReview': k.reviews.add((data as OpData['createPendingReview']).reviewId); break;
      case 'addDraftThread': k.threads.add((data as OpData['addDraftThread']).threadId); break;
      case 'submitReview': case 'discardReview': k.reviews.delete((req.vars as OpVars['discardReview']).reviewId); break;
      default: break;
    }
  }

  // ---------- getWriteAccess in App mode ----------

  async function appInstalled(pr: PrRef, token: string): Promise<boolean | OpResult<'getWriteAccess'>> {
    for (let page = 1, i = 0; i < MAX_INSTALLATION_PAGES; i++) {
      const res = await send(rest('getWriteAccess', `/user/installations?per_page=100&page=${page}`, token), false);
      const e = errorFromResponse(res, false, { pr, now: now() });
      if (e) return { ok: false, error: e };
      try {
        if (parseInstallations(res.body, pr.owner)) return true;
      } catch {
        return { ok: false, error: gwError('upstream') };
      }
      const next = nextPageFromLink(res.headers);
      if (next === null) return false;
      page = next;
    }
    return false;
  }

  // ---------- the full executor ----------

  /** Validate -> token -> bind -> ownership -> prepare. The one front half of both `call` and `callStream`. */
  async function admit(raw: unknown, wantStream: boolean, key?: string): Promise<{ ok: false; error: GatewayError } | { ok: true; req: OpRequest; token: string; account: string; up: UpstreamRequest }> {
    const v = validateRequest(raw);
    if (!v.ok) return { ok: false, error: { code: 'invalid', message: v.message } };
    const req = v.req;
    const spec = CATALOG[req.op];
    if (wantStream && !spec.stream) return { ok: false, error: gwError('invalid') };
    const token = await requireToken(req.pr);
    if (key !== undefined && token !== key) fail('unauthorized', { owner: req.pr.owner, message: KEY_CHANGED });
    const account = await accountOf(token);
    scopeKnownIds(req.pr, account);
    const binding = spec.bind ? await bind(req.pr, token, account, req.op === 'submitReview' || req.op === 'compareHeads') : null;
    if (!spec.own?.liveDraft) await checkOwnership(req, token, account);
    let up: UpstreamRequest;
    try {
      up = prepare(req, binding?.bound, token);
    } catch (e) {
      // F-40: a cached binding can be older than the head the page just loaded. Read the PR again once before refusing.
      if (!binding?.cached || !(e instanceof GatewayFailure) || (e.code !== 'head_moved' && e.code !== 'forbidden')) throw e;
      up = prepare(req, (await bind(req.pr, token, account, true)).bound, token);
    }
    return { ok: true, req, token, account, up };
  }

  /**
   * What a write checks when its turn in the limiter comes. The key it was admitted with must still be the one in use:
   * in the vault, a write waiting behind others when the keys are locked, removed or replaced must not go out with the
   * old key. It is checked before the op's own rule (whose request must not go out with a key that is gone either) and
   * again after it, since that rule asks GitHub first: nothing is awaited between the last check and the send.
   * (A Worker request's key cannot change.)
   */
  function beforeSend(pr: PrRef, token: string, rule?: () => Promise<void>): () => Promise<void> {
    const sameKey = async () => {
      if ((await o.getToken(pr)) !== token) fail('unauthorized', { owner: pr.owner, message: KEY_CHANGED });
    };
    return async () => {
      await sameKey();
      if (rule) {
        await rule();
        await sameKey();
      }
    };
  }

  /** A refusal becomes its error; anything else thrown becomes `upstream`. */
  async function guarded(fn: () => Promise<OpResult>): Promise<OpResult> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof GatewayFailure) return { ok: false, error: e.toError() };
      return { ok: false, error: gwError('upstream') };
    }
  }

  async function run(raw: unknown, key?: string): Promise<OpResult> {
    const a = await admit(raw, false, key);
    if (!a.ok) return a;
    const { req, token, account } = a;
    let { up } = a;
    const exchange = async (): Promise<OpResult> => {
      const res = await send(up, req.op === 'renderMarkdown');
      const r = decode(req.op, res, { pr: req.pr, vars: req.vars });
      if (req.op === 'getWriteAccess' && o.appMode && !r.ok && r.error.code === 'not_found') {
        // A pull request that is not there, on an owner the app is installed on: say so (the owner field), so the page can say "check the link".
        const inst = await appInstalled(req.pr, token);
        return inst === true ? { ok: false, error: gwError('not_found', { owner: req.pr.owner }) } : r;
      }
      if (!r.ok || !(req.op === 'getWriteAccess' && o.appMode)) return r;
      const inst = await appInstalled(req.pr, token);
      if (typeof inst !== 'boolean') return inst;
      return { ok: true, data: { ...(r.data as OpData['getWriteAccess']), appInstalled: inst } };
    };
    const spec = CATALOG[req.op];
    // A preceding write can publish a draft or change whether a reply joins a pending review. R291: a review is sent only
    // on the head the reader saw, so the head is read again when its turn comes; a push while it waited is head_moved.
    const check = req.op === 'replyToThread'
      ? () => checkReplyTiming(req.pr, token, (req.vars as OpVars['replyToThread']).expectedPending)
      : req.op === 'submitReview'
        ? async () => { up = prepare(req, (await bind(req.pr, token, account, true)).bound, token); }
        : spec.own?.liveDraft ? () => checkOwnership(req, token, account) : undefined;
    const result = spec.write ? await o.limiter.run(exchange, beforeSend(req.pr, token, check)) : await exchange();
    if (result.ok) remember(req, account, result.data);
    return result;
  }

  type StreamResult = { ok: true; response: Response } | { ok: false; error: GatewayError };

  async function runStream(raw: unknown): Promise<StreamResult> {
    const a = await admit(raw, true);
    if (!a.ok) return a;
    const { req, token, up } = a;
    const exchange = async (): Promise<StreamResult> => {
      let res: Response;
      try {
        res = await o.fetch(up.url, { method: up.method, headers: up.headers, body: up.body, redirect: 'manual' });
      } catch {
        return { ok: false, error: gwError('upstream') };
      }
      if (res.status >= 200 && res.status < 300) return { ok: true, response: res }; // body left unread
      let body: unknown = null;
      try { const t = await res.text(); try { body = JSON.parse(t); } catch { body = t; } } catch { /* unreadable error body */ }
      const e = errorFromResponse({ status: res.status, headers: res.headers, body }, CATALOG[req.op].write, { pr: req.pr, now: now() });
      return { ok: false, error: e ?? gwError('upstream') };
    };
    return CATALOG[req.op].write ? o.limiter.run(exchange, beforeSend(req.pr, token)) : exchange();
  }

  return {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      return guarded(() => run(req)) as Promise<OpResult<N>>;
    },
    async callWithKey<N extends OpName>(req: OpRequest<N>, key: string): Promise<OpResult<N>> {
      return guarded(() => run(req, key)) as Promise<OpResult<N>>;
    },
    async callStream(req: unknown) {
      try {
        return await runStream(req);
      } catch (e) {
        if (e instanceof GatewayFailure) return { ok: false as const, error: e.toError() };
        return { ok: false as const, error: gwError('upstream') };
      }
    },
    async bindPr(pr, opts) {
      const token = await requireToken(pr);
      return (await bind(pr, token, await accountOf(token), opts?.fresh === true)).bound;
    },
    prepare,
    decode,
  };
}

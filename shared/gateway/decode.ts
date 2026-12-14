import { CATALOG } from './catalog';
import { GatewayFailure, fail, gwError, plainGithubMessage } from './errors';
import type {
  BoundPr, Comment, GatewayError, GatewayErrorCode, OpData, OpName, OpResult, PrFile, PrRef, PullRequestInfo,
  Thread, UpstreamResponse, WriteAccess,
} from './types';

export type DecodeCtx = {
  /** The request's PR: names the owner on `unauthorized`, and the base repo when the head fork is gone. */
  pr?: PrRef;
  /** The request's vars, for the few decoders that need them (resolvePath). */
  vars?: unknown;
  /** Epoch ms; only used to turn `x-ratelimit-reset` into seconds. */
  now?: number;
};

// ---------- tolerant readers: anything unexpected from upstream is a ShapeError -> `upstream` ----------

class ShapeError extends Error {}

type Rec = Record<string, unknown>;
const isRec = (x: unknown): x is Rec => typeof x === 'object' && x !== null && !Array.isArray(x);
const rec = (x: unknown): Rec => { if (!isRec(x)) throw new ShapeError('object expected'); return x; };
const arr = (x: unknown): unknown[] => { if (!Array.isArray(x)) throw new ShapeError('array expected'); return x; };
const str = (x: unknown): string => { if (typeof x !== 'string') throw new ShapeError('string expected'); return x; };
const num = (x: unknown): number => { if (typeof x !== 'number' || !Number.isFinite(x)) throw new ShapeError('number expected'); return x; };
const bool = (x: unknown): boolean => { if (typeof x !== 'boolean') throw new ShapeError('boolean expected'); return x; };
const strOrNull = (x: unknown): string | null => (x === null || x === undefined ? null : str(x));
const numOrNull = (x: unknown): number | null => (x === null || x === undefined ? null : num(x));
/** nodes of a GraphQL connection; a missing connection is an empty list. */
const nodes = (x: unknown): unknown[] => (x === null || x === undefined ? [] : arr(rec(x)['nodes']));
const field = (x: unknown, k: string): unknown => (isRec(x) ? x[k] : undefined);

function login(x: unknown): string | null {
  const l = field(x, 'login');
  return typeof l === 'string' ? l : null;
}

// ---------- HTTP and GraphQL error mapping ----------

function headerInt(h: Headers, name: string): number | null {
  const v = h.get(name);
  return v !== null && /^\d+$/.test(v.trim()) ? Number(v.trim()) : null;
}

function retryAfterSec(h: Headers, nowMs: number): number {
  const ra = headerInt(h, 'retry-after');
  if (ra !== null) return Math.max(1, ra);
  const reset = headerInt(h, 'x-ratelimit-reset');
  if (reset !== null) return Math.max(1, reset - Math.floor(nowMs / 1000));
  return 60;
}

function isRateLimit(status: number, h: Headers, message: string | null): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (h.has('retry-after') || h.get('x-ratelimit-remaining') === '0') return true;
  return message !== null && /rate limit/i.test(message);
}

/** "pull_requests=write; contents=read" -> "pull requests (write), contents (read)"; anything else is dropped. */
function neededPermissions(h: Headers): string | null {
  const raw = h.get('x-accepted-github-permissions');
  if (!raw) return null;
  const items = raw.split(/[;,]/).map((s) => s.trim()).filter((s) => /^[a-z_]{1,40}=(read|write|admin)$/.test(s));
  if (items.length === 0) return null;
  return items.map((s) => { const [p, lvl] = s.split('='); return `${p!.replace(/_/g, ' ')} (${lvl})`; }).join(', ');
}

function forbiddenFor(message: string | null, h: Headers): GatewayError {
  if (message && /not accessible by integration/i.test(message)) return gwError('not_installed');
  if (message && /not accessible by personal access token/i.test(message)) {
    const perms = neededPermissions(h);
    if (perms) return gwError('forbidden', { message: `Your key needs this permission: ${perms}.` });
  }
  return gwError('forbidden');
}

function httpError(status: number, h: Headers, body: unknown, write: boolean, ctx: DecodeCtx): GatewayError {
  const message = isRec(body) && typeof body['message'] === 'string' ? body['message'] : null;
  const now = ctx.now ?? Date.now();
  if (status >= 300 && status < 400) return gwError('upstream');
  if (status === 401) return gwError('unauthorized', ctx.pr ? { owner: ctx.pr.owner } : {});
  if (isRateLimit(status, h, message)) return gwError('rate_limited', { retryAfterSec: retryAfterSec(h, now) });
  if (status === 403) return forbiddenFor(message, h);
  if (status === 404) return gwError('not_found');
  if ((status === 409 || status === 422) && write) {
    const text = plainGithubMessage(message);
    return gwError('conflict', text ? { message: text } : {});
  }
  if (status === 422) return gwError('invalid');
  return gwError('upstream');
}

function graphqlError(errors: unknown[], h: Headers, write: boolean, ctx: DecodeCtx, nullResult: GatewayErrorCode | null): GatewayError {
  const list = errors.filter(isRec);
  const types = list.map((e) => (typeof e['type'] === 'string' ? e['type'] : ''));
  const messages = list.map((e) => (typeof e['message'] === 'string' ? e['message'] : ''));
  const i = types.findIndex((t) => t === 'NOT_FOUND' || t === 'FORBIDDEN' || t === 'RATE_LIMITED');
  if (i >= 0) {
    if (types[i] === 'NOT_FOUND') return gwError('not_found');
    if (types[i] === 'FORBIDDEN') return forbiddenFor(messages[i] ?? null, h);
    return gwError('rate_limited', { retryAfterSec: retryAfterSec(h, ctx.now ?? Date.now()) });
  }
  if (nullResult) return gwError(nullResult);
  if (write && messages.some((m) => /\blocked\b/i.test(m))) return gwError('locked');
  const u = types.indexOf('UNPROCESSABLE');
  if (write && u >= 0) {
    const text = plainGithubMessage(messages[u] ?? null);
    return gwError('conflict', text ? { message: text } : {});
  }
  return gwError('upstream');
}

// ---------- Link header ----------

export function nextPageFromLink(h: Headers): number | null {
  const link = h.get('link');
  if (!link) return null;
  const m = /<([^>]*)>\s*;[^,]*\brel="?next"?/i.exec(link);
  if (!m) return null;
  try {
    const page = Number(new URL(m[1]!).searchParams.get('page'));
    return Number.isSafeInteger(page) && page >= 2 ? page : null;
  } catch {
    return null;
  }
}

// ---------- per-op decoders: receive GraphQL `data`, or the REST body ----------

type Decoder<N extends OpName> = (data: unknown, res: UpstreamResponse, ctx: DecodeCtx) => OpData[N];

function repoNode(data: unknown): Rec {
  const r = field(data, 'repository');
  if (r === null || r === undefined) fail('not_found');
  return rec(r);
}
function prNode(data: unknown): Rec {
  const p = field(repoNode(data), 'pullRequest');
  if (p === null || p === undefined) fail('not_found');
  return rec(p);
}

/** getPullRequest and bindPr share this: one stored query, two views of it. */
export function parsePullRequest(data: unknown, pr: PrRef | undefined): { info: PullRequestInfo; bound: BoundPr } {
  const repo = repoNode(data);
  const p = prNode(data);
  const state = str(p['state']);
  if (state !== 'OPEN' && state !== 'CLOSED' && state !== 'MERGED') throw new ShapeError('state');
  const author = login(p['author']);
  const names: string[] = [];
  const add = (l: string | null) => { if (l && !names.includes(l)) names.push(l); };
  add(author);
  for (const n of [...nodes(p['reviews'])].reverse()) add(login(field(n, 'author')));
  for (const n of nodes(p['reviewRequests'])) {
    const rr = field(n, 'requestedReviewer');
    if (field(rr, '__typename') === 'User') add(login(rr));
  }
  for (const n of [...nodes(p['comments'])].reverse()) add(login(field(n, 'author')));
  for (const n of nodes(p['assignees'])) add(login(n));
  const headRepo = p['headRepository'];
  const headOid = str(p['headRefOid']);
  const baseOid = str(p['baseRefOid']);
  const viewerDidAuthor = bool(p['viewerDidAuthor']);
  const nodeId = str(p['id']);
  const info: PullRequestInfo = {
    nodeId, title: str(p['title']), state, isDraft: bool(p['isDraft']), locked: bool(p['locked']),
    repoArchived: bool(repo['isArchived']), headRefDeleted: p['headRef'] === null || p['headRef'] === undefined,
    isCrossRepository: bool(p['isCrossRepository']), author, viewerDidAuthor, headOid, baseOid, participants: names,
  };
  const ownerLogin = login(field(headRepo, 'owner'));
  const headName = field(headRepo, 'name');
  const bound: BoundPr = {
    nodeId,
    // A deleted fork has no head repository; its commits are still reachable through the base repo.
    headRepo: ownerLogin && typeof headName === 'string' ? { owner: ownerLogin, repo: headName } : { owner: pr?.owner ?? '', repo: pr?.repo ?? '' },
    headRef: typeof p['headRefName'] === 'string' && info.headRefDeleted === false ? p['headRefName'] : '',
    headOid, baseOid, viewerDidAuthor,
  };
  return { info, bound };
}

const FILE_STATUS = new Set(['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged']);

function decodeComment(x: unknown): Comment {
  const c = rec(x);
  const a = c['author'];
  const dbId = c['fullDatabaseId'];
  return {
    id: str(c['id']),
    author: isRec(a) ? { login: str(a['login']), avatarUrl: str(a['avatarUrl']) } : null,
    association: str(c['authorAssociation']),
    body: str(c['body']), bodyHtml: str(c['bodyHTML']), createdAt: str(c['createdAt']), updatedAt: str(c['updatedAt']),
    state: c['state'] === 'PENDING' ? 'PENDING' : 'SUBMITTED',
    editor: login(c['editor']),
    // Only GitHub's digits: the client puts it after its own pull request address (#discussion_r…).
    ...(typeof dbId === 'string' && /^[1-9]\d{0,19}$/.test(dbId) ? { fullDatabaseId: dbId } : {}),
  };
}

function decodeThread(x: unknown): Thread {
  const t = rec(x);
  const startDiffSide = t['startDiffSide'];
  // R293: the first comment and the latest 100, so a new reply is never the one left out. In a thread of up to 100 the
  // latest hold the first too. GitHub's total says how many replies between them this read skipped.
  const latest = nodes(t['comments']).map(decodeComment);
  const first = nodes(t['firstComment']).map(decodeComment)[0];
  const comments = first === undefined || latest.some((c) => c.id === first.id) ? latest : [first, ...latest];
  const skipped = num(field(t['comments'], 'totalCount')) - comments.length;
  return {
    id: str(t['id']), path: str(t['path']), subjectType: t['subjectType'] === 'FILE' ? 'FILE' : 'LINE',
    line: numOrNull(t['line']), startLine: numOrNull(t['startLine']), originalLine: numOrNull(t['originalLine']),
    diffSide: t['diffSide'] === 'LEFT' ? 'LEFT' : 'RIGHT',
    startDiffSide: startDiffSide === 'LEFT' || startDiffSide === 'RIGHT' ? startDiffSide : null,
    isResolved: bool(t['isResolved']), isOutdated: bool(t['isOutdated']),
    viewerCanResolve: bool(t['viewerCanResolve']), viewerCanUnresolve: bool(t['viewerCanUnresolve']),
    viewerCanReply: bool(t['viewerCanReply']),
    comments,
    ...(skipped > 0 ? { skippedReplies: skipped } : {}),
  };
}

const TOO_LARGE = { message: 'That file is too large to open here.' };

function base64Bytes(b64: string): Uint8Array {
  let bin: string;
  try { bin = atob(b64); } catch { throw new ShapeError('base64'); }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const PERMISSIONS = ['ADMIN', 'MAINTAIN', 'WRITE', 'TRIAGE', 'READ'] as const;

const DECODERS: { [N in OpName]: Decoder<N> } = {
  getViewer: (d) => {
    const v = rec(field(d, 'viewer'));
    return { login: str(v['login']), id: num(v['databaseId']), avatarUrl: str(v['avatarUrl']) };
  },
  getPullRequest: (d, _r, ctx) => parsePullRequest(d, ctx.pr).info,
  listPrFiles: (b, res) => {
    const files: PrFile[] = arr(b).map((x) => {
      const f = rec(x);
      const status = str(f['status']);
      const patch = typeof f['patch'] === 'string' ? f['patch'] : null;
      return {
        path: str(f['filename']), previousPath: strOrNull(f['previous_filename']),
        status: (FILE_STATUS.has(status) ? status : 'changed') as PrFile['status'],
        patch, blobSha: str(f['sha']),
        binary: patch === null && num(f['additions']) === 0 && num(f['deletions']) === 0,
      };
    });
    const next = nextPageFromLink(res.headers);
    return { files, nextPage: next !== null && next <= 30 ? next : null };
  },
  compareHeads: (b) => {
    const data = rec(b);
    const status = str(data['status']);
    if (status !== 'ahead' && status !== 'behind' && status !== 'diverged' && status !== 'identical') throw new ShapeError('status');
    const files = data['files'] === undefined ? [] : arr(data['files']);
    return {
      status, totalCommits: num(data['total_commits']),
      // GitHub returns commits in chronological order.
      commits: arr(data['commits']).slice(-50).map((x) => {
        const c = rec(x);
        const commit = rec(c['commit']);
        return {
          oid: str(c['sha']), author: login(c['author']) ?? strOrNull(field(commit['author'], 'name')),
          headline: /^[^\r\n]{0,200}/u.exec(str(commit['message']))![0],
        };
      }),
      files: files.slice(0, 300).map((x) => {
        const f = rec(x);
        return { path: str(f['filename']), status: str(f['status']) };
      }),
      // GitHub sends at most 300 files and does not report the full file count.
      filesTruncated: files.length >= 300,
    };
  },
  getFileText: (b) => {
    if (Array.isArray(b)) fail('invalid');
    const f = rec(b);
    if (f['type'] !== 'file') fail('invalid');
    const size = num(f['size']);
    const content = typeof f['content'] === 'string' ? f['content'] : '';
    if (f['encoding'] === 'none' || (content.trim() === '' && size > 0)) fail('invalid', TOO_LARGE);
    if (f['encoding'] !== 'base64') fail('invalid');
    // Bytes first, then a decoder that keeps the byte-order mark: line numbers must match GitHub's.
    const text = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true }).decode(base64Bytes(content));
    return { text, blobSha: str(f['sha']), size };
  },
  getImageBlob: (b) => {
    const f = rec(b);
    if (f['encoding'] !== 'base64') fail('invalid');
    return { base64: str(f['content']).replace(/\s+/g, ''), size: num(f['size']) };
  },
  resolvePath: (d, _r, ctx) => {
    const path = field(ctx.vars, 'path');
    if (typeof path !== 'string') throw new ShapeError('path');
    const name = path.slice(path.lastIndexOf('/') + 1);
    const missing = { kind: 'missing' as const, blobSha: null, size: null };
    const obj = repoNode(d)['object'];
    if (!isRec(obj) || !Array.isArray(obj['entries'])) return missing;
    const e = obj['entries'].map(rec).find((x) => x['name'] === name);
    if (!e) return missing;
    const mode = num(e['mode']);
    const oid = str(e['oid']);
    const size = numOrNull(field(e['object'], 'byteSize'));
    if (e['type'] === 'tree') return { kind: 'dir', blobSha: null, size: null };
    if (mode === 0o160000 || e['type'] === 'commit') return { kind: 'submodule', blobSha: null, size: null };
    if (mode === 0o120000) return { kind: 'symlink', blobSha: oid, size };
    return { kind: 'file', blobSha: oid, size };
  },
  renderMarkdown: (b) => ({ html: str(b) }),
  listThreads: (d) => {
    const p = prNode(d);
    const rt = rec(p['reviewThreads']);
    const info = rec(rt['pageInfo']);
    return {
      threads: nodes(rt).map(decodeThread),
      endCursor: strOrNull(info['endCursor']), hasNextPage: bool(info['hasNextPage']),
      headOid: strOrNull(p['headRefOid']),
    };
  },
  pollPr: (d) => {
    const p = prNode(d);
    return {
      headOid: str(p['headRefOid']), updatedAt: str(p['updatedAt']),
      threads: nodes(p['reviewThreads']).map((x) => {
        const t = rec(x);
        const last = nodes(t['lastComment'])[0];
        return {
          id: str(t['id']), isResolved: bool(t['isResolved']),
          commentCount: num(field(t['commentCount'], 'totalCount')),
          lastUpdated: last === undefined ? '' : str(field(last, 'updatedAt')),
        };
      }),
    };
  },
  getPendingReview: (d) => {
    const mine = nodes(prNode(d)['reviews']).map(rec).find((r) => r['viewerDidAuthor'] === true);
    if (!mine) return null;
    return { reviewId: str(mine['id']), commitOid: str(field(mine['commit'], 'oid')), draftCount: num(field(mine['comments'], 'totalCount')) };
  },
  createPendingReview: (d) => ({ reviewId: str(field(field(rec(d)['addPullRequestReview'], 'pullRequestReview'), 'id')) }),
  addDraftThread: (d) => {
    const thread = field(rec(d)['addPullRequestReviewThread'], 'thread');
    if (thread === null || thread === undefined) fail('invalid');
    return { threadId: str(field(thread, 'id')), commentId: str(field(nodes(field(thread, 'comments'))[0], 'id')) };
  },
  replyToThread: (d) => {
    const c = field(rec(d)['addPullRequestReviewThreadReply'], 'comment');
    if (c === null || c === undefined) throw new ShapeError('comment');
    return { commentId: str(field(c, 'id')), state: field(c, 'state') === 'PENDING' ? 'PENDING' : 'SUBMITTED' };
  },
  updateDraft: (d) => { rec(rec(d)['updatePullRequestReviewComment']); return {}; },
  deleteDraft: (d) => { rec(rec(d)['deletePullRequestReviewComment']); return {}; },
  submitReview: (d) => ({ state: str(field(field(rec(d)['submitPullRequestReview'], 'pullRequestReview'), 'state')) }),
  discardReview: (d) => { rec(rec(d)['deletePullRequestReview']); return {}; },
  resolveThread: (d) => ({ isResolved: bool(field(field(rec(d)['resolveReviewThread'], 'thread'), 'isResolved')) }),
  unresolveThread: (d) => ({ isResolved: bool(field(field(rec(d)['unresolveReviewThread'], 'thread'), 'isResolved')) }),
  searchMentionable: (d) => ({
    users: nodes(rec(repoNode(d)['assignableUsers'])).map((x) => {
      const u = rec(x);
      return { login: str(u['login']), name: strOrNull(u['name']), avatarUrl: str(u['avatarUrl']) };
    }),
  }),
  getWriteAccess: (d): WriteAccess => {
    const repo = repoNode(d);
    const p = field(repo, 'pullRequest');
    if (p === null || p === undefined) fail('not_found');
    const perm = repo['viewerPermission'];
    const push = field(field(field(p, 'headRef'), 'refUpdateRule'), 'viewerCanPush');
    return {
      viewerCanEditFiles: bool(field(p, 'viewerCanEditFiles')),
      viewerCanPush: typeof push === 'boolean' ? push : null,
      appInstalled: null, // filled in by the executor in App mode
      viewerPermission: (PERMISSIONS as readonly unknown[]).includes(perm) ? (perm as WriteAccess['viewerPermission']) : null,
    };
  },
};

/** The result of `node(id)`, for the ownership rule. */
export type NodeCheck = { typename: string; prId: string | null; viewerDidAuthor: boolean | null; state: string | null; requestedPrId: string | null };

export function parseNodeCheck(d: unknown): NodeCheck {
  const reqPr = field(field(field(d, 'repository'), 'pullRequest'), 'id');
  const n = field(d, 'node');
  if (!isRec(n)) return { typename: '', prId: null, viewerDidAuthor: null, state: null, requestedPrId: typeof reqPr === 'string' ? reqPr : null };
  const pid = field(n['pullRequest'], 'id');
  return {
    typename: typeof n['__typename'] === 'string' ? n['__typename'] : '',
    prId: typeof pid === 'string' ? pid : null,
    viewerDidAuthor: typeof n['viewerDidAuthor'] === 'boolean' ? n['viewerDidAuthor'] : null,
    state: typeof n['state'] === 'string' ? n['state'] : null,
    requestedPrId: typeof reqPr === 'string' ? reqPr : null,
  };
}

/** `GET /user/installations`: does one of this page's installations belong to `owner`? */
export function parseInstallations(body: unknown, owner: string): boolean {
  const want = owner.toLowerCase();
  return arr(rec(body)['installations']).some((i) => login(field(i, 'account'))?.toLowerCase() === want);
}

/** Maps any non-success upstream response to an error (also used for the executor's side requests). */
export function errorFromResponse(res: UpstreamResponse, write: boolean, ctx: DecodeCtx): GatewayError | null {
  if (res.status >= 200 && res.status < 300) return null;
  return httpError(res.status, res.headers, res.body, write, ctx);
}

/** Pure: status, rate-limit headers, GraphQL `errors` and null results -> OpResult. No I/O, no state. */
export function decodeResponse<N extends OpName>(op: N, res: UpstreamResponse, ctx: DecodeCtx = {}): OpResult<N> {
  const spec = CATALOG[op];
  const bad = errorFromResponse(res, spec.write, ctx);
  if (bad) return { ok: false, error: bad };
  try {
    let payload: unknown = res.body;
    if (spec.gql) {
      const b = rec(payload);
      const errors = b['errors'];
      if (Array.isArray(errors) && errors.length > 0) {
        const nullResult = op === 'addDraftThread' && field(rec(b['data'] ?? {})['addPullRequestReviewThread'], 'thread') === null ? 'invalid' : null;
        return { ok: false, error: graphqlError(errors, res.headers, spec.write, ctx, nullResult) };
      }
      payload = b['data'];
      if (payload === null || payload === undefined) throw new ShapeError('data');
    }
    return { ok: true, data: (DECODERS[op] as Decoder<N>)(payload, res, ctx) };
  } catch (e) {
    if (e instanceof GatewayFailure) return { ok: false, error: e.toError() };
    // ShapeError, or a TypeError from a shape we did not expect: upstream changed, not the caller's fault.
    return { ok: false, error: gwError('upstream') };
  }
}

/** HTTP-level and GraphQL-level errors for a GraphQL response (nothing about the data itself). */
export function gqlEnvelopeError(res: UpstreamResponse, write: boolean, ctx: DecodeCtx): GatewayError | null {
  const bad = errorFromResponse(res, write, ctx);
  if (bad) return bad;
  const errors = isRec(res.body) ? res.body['errors'] : undefined;
  return Array.isArray(errors) && errors.length > 0 ? graphqlError(errors, res.headers, write, ctx, null) : null;
}

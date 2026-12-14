// Test-only mock of GitHub. Answers exactly what the gateway catalog sends: the REST paths, and GraphQL matched by the
// operation name AND the exact stored query text. Anything else is a 404, so a request outside the catalog fails loudly.
// Never imported by src/, worker/, vault/ or shared/, and never part of a build.
import * as Q from '../../shared/gateway/queries.ts';
import { BASE_OID, CAMO_IMAGE, escapeHtml, HEAD_OID, IMAGE_BASE64, IMAGE_PR, IMAGE_SHA, INSTALLED_OWNERS, MAPPED_IMAGE, fixtureComparison, fixtureImageBlobs, fixturePrs, fixtureXssPrs, type FixtureComment, type FixtureFile, type FixturePr, type FixtureThread } from './fixtures.ts';
import { MOCK_APP, MOCK_VIEWER } from './app.ts';
import { XSS_REPO } from './xss-corpus.ts';

/** A fixture PR by its address. Test-only memory: never logged. */
export type MockPrKey = { owner: string; repo: string; number: number };
/** A review the mock submitted: which review, and the state its event gave it. No body is kept. */
export type MockSubmittedReview = { id: string; event: string; state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' };

export type RecordedRequest = {
  method: string; path: string; op: string | null; status: number;
  /**
   * The one PR the request read or changed, when there is one: from the REST path (`/pulls/<n>/files`), or from the
   * GraphQL variables, or the PR a mutation's id (review, thread, comment) belongs to. Absent for repository-level calls.
   */
  pr?: MockPrKey;
};

export type MockGitHub = {
  handle(req: Request): Promise<Response>;
  /** Every request seen, in order. Tokens, bodies and query strings are not kept. */
  requests: RecordedRequest[];
  reset(): void;
  /** The reviews submitted on one PR since the mock started (or since `restorePr`), oldest first. */
  reviews(pr: MockPrKey): MockSubmittedReview[];
  /** Puts one fixture PR's threads, comments, pending review and submitted reviews back to the fixture state. */
  restorePr(pr: MockPrKey): boolean;
};

const PAGE_SIZE = 100;
const THREAD_PAGE = 50;
const NOT_FOUND_MESSAGE = 'Not Found';
const COMPARE_PATH = /^\/repos\/([^/]+)\/([^/]+)\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/i;

// GraphQL: operation name -> the one query text the app sends for it.
const QUERIES = new Map<string, string>();
for (const value of Object.values(Q)) {
  if (typeof value !== 'string') continue;
  const m = /^(?:query|mutation)\s+(Rmd\w+)/.exec(value);
  if (m) QUERIES.set(m[1]!, value);
}
const opNameOf = (rmd: string) => rmd.slice(3, 4).toLowerCase() + rmd.slice(4); // RmdGetViewer -> getViewer

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const notFound = () => json(404, { message: NOT_FOUND_MESSAGE });
const badCredentials = () => json(401, { message: 'Bad credentials' });

const b64u = (bytes: Uint8Array) => {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const random = (n: number) => b64u(crypto.getRandomValues(new Uint8Array(n)));
const sha256b64u = async (s: string) => b64u(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s))));
const toBase64 = (text: string) => {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

/** What one request is recorded as, besides its method, path and status. */
type Note = { op: string | null; pr?: MockPrKey };
type Rec = Record<string, unknown>;
const isRec = (x: unknown): x is Rec => typeof x === 'object' && x !== null && !Array.isArray(x);
type HeadMove = { fromOid: string; headOid: string; commits: unknown[]; files: unknown[] };
type GqlResult = { data?: unknown; errors?: Array<{ type: string; message: string }> };
const gqlNotFound = (what: string): GqlResult => ({ data: { repository: null }, errors: [{ type: 'NOT_FOUND', message: `Could not resolve to a ${what}.` }] });
const gqlUnprocessable = (message: string): GqlResult => ({ data: null, errors: [{ type: 'UNPROCESSABLE', message }] });

const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;
/**
 * F-13: which hunk of `patch` holds new-side line `line` (0 for the first), or null when the line is not in the diff.
 * GitHub takes a line comment only on a line of the diff, and a range only inside one hunk. Read from the hunk headers
 * alone (the new side's start and count), so the mock does not share the app's own patch reader.
 */
export function commentableHunk(patch: string | undefined, line: number): number | null {
  if (patch === undefined) return null;
  let index = 0;
  for (const text of patch.split(/\r?\n/)) {
    const m = HUNK_HEADER.exec(text);
    if (!m) continue;
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (line >= start && line < start + count) return index;
    index++;
  }
  return null;
}

export type MockGitHubOptions = {
  /**
   * F-56, "your own key" runs: each owner's key. A request for a pull request, review, thread or comment of one owner is
   * answered 401 unless it carries that owner's key, and a request that names no owner (who am I, Markdown) unless it
   * carries one of these keys. Without a map (GitHub mode) any key but the refused ones is taken.
   */
  ownerTokens?: Record<string, string>;
};

export function createMockGitHub(options: MockGitHubOptions = {}): MockGitHub {
  const prs: FixturePr[] = fixturePrs();
  const ownerKeys = options.ownerTokens ? new Map(Object.entries(options.ownerTokens).map(([o, t]) => [o.toLowerCase(), t])) : null;
  const requests: RecordedRequest[] = [];
  const movedHeads = new Map<FixturePr, HeadMove>();
  const submitted = new Map<FixturePr, MockSubmittedReview[]>();
  const codes = new Map<string, { challenge: string; redirectUri: string }>();
  const refreshTokens = new Set<string>();
  const revoked = new Set<string>();
  let seq = 0;
  const nextId = (prefix: string) => `${prefix}_new_${++seq}`;

  // ---------- who sees what ----------

  const isAppToken = (token: string) => token.startsWith('ghu_');
  const installed = (owner: string) => INSTALLED_OWNERS.includes(owner.toLowerCase());
  let xssLoaded = false;
  const loadCorpus = (owner: string, repo: string) => {
    if (!xssLoaded && owner === XSS_REPO.owner && repo === XSS_REPO.repo) {
      prs.push(...fixtureXssPrs());
      xssLoaded = true;
    }
  };
  const findPr = (owner: unknown, repo: unknown, number?: unknown): FixturePr | undefined => {
    const ownerName = String(owner).toLowerCase();
    const repoName = String(repo).toLowerCase();
    loadCorpus(ownerName, repoName);
    return prs.find((p) => p.owner.toLowerCase() === ownerName && p.repo.toLowerCase() === repoName && (number === undefined || p.number === number));
  };
  /** A sign-in sees private repos only where the app is installed; your own key (any other token) sees what the fixture says. */
  const visible = (p: FixturePr, token: string) => !(isAppToken(token) && p.isPrivate && !installed(p.owner));
  const permission = (p: FixturePr, token: string): Pick<FixturePr, 'viewerPermission' | 'viewerCanEditFiles'> =>
    isAppToken(token) && !installed(p.owner) ? { viewerPermission: 'READ', viewerCanEditFiles: false } : p;

  // ---------- GraphQL ----------

  // R293: as GitHub answers RMD_listThreads: the first comment, the latest 100, and the total.
  const threadNode = (t: FixtureThread) => ({
    ...t, firstComment: { nodes: t.comments.slice(0, 1) }, comments: { totalCount: t.comments.length, nodes: t.comments.slice(-100) },
  });
  const allThreads = () => prs.flatMap((p) => p.threads.map((t) => ({ p, t })));
  const allComments = () => allThreads().flatMap(({ p, t }) => t.comments.map((c) => ({ p, t, c })));

  async function handleGql(op: string, v: Rec, token: string, note: Note): Promise<GqlResult> {
    /** Records which PR this request acted on (RecordedRequest.pr). */
    const touch = <T extends FixturePr | undefined>(p: T): T => {
      if (p) note.pr = { owner: p.owner, repo: p.repo, number: p.number };
      return p;
    };
    switch (op) {
      case 'RmdGetViewer': return { data: { viewer: { login: MOCK_VIEWER.login, databaseId: MOCK_VIEWER.id, avatarUrl: MOCK_VIEWER.avatarUrl } } };
      case 'RmdSearchMentionable': {
        const p = findPr(v['owner'], v['repo']);
        if (!p || !visible(p, token)) return gqlNotFound('Repository');
        const q = String(v['query'] ?? '').toLowerCase();
        const users = [['reviewer-a', 'Reviewer A'], ['writer-a', 'Writer A'], [MOCK_VIEWER.login, null]] as const;
        return { data: { repository: { assignableUsers: { nodes: users.filter(([l]) => l.includes(q)).map(([login, name]) => ({ login, name, avatarUrl: `https://example.invalid/${login}.png` })) } } } };
      }
      case 'RmdResolvePath': {
        const p = findPr(v['owner'], v['repo']);
        if (!p || !visible(p, token)) return gqlNotFound('Repository');
        const parent = String(v['expression']).split(':').slice(1).join(':');
        const prefix = parent === '' ? '' : `${parent}/`;
        const entries = new Map<string, Rec>();
        const addEntry = (path: string, sha: string, size: number) => {
          if (!path.startsWith(prefix)) return;
          const rest = path.slice(prefix.length);
          const slash = rest.indexOf('/');
          if (slash === -1) entries.set(rest, { name: rest, mode: 0o100644, type: 'blob', oid: sha, object: { byteSize: size } });
          else entries.set(rest.slice(0, slash), { name: rest.slice(0, slash), mode: 0o040000, type: 'tree', oid: '0'.repeat(40), object: null });
        };
        for (const f of p.files) {
          if (f.status !== 'removed') addEntry(f.filename, f.sha, (f.content ?? '').length);
        }
        if (p.owner === IMAGE_PR.owner && p.repo === IMAGE_PR.repo) {
          for (const blob of await fixtureImageBlobs()) addEntry(blob.path, blob.sha, blob.size);
        }
        return { data: { repository: { object: entries.size ? { __typename: 'Tree', entries: [...entries.values()] } : null } } };
      }
      case 'RmdNode': {
        const p = touch(findPr(v['owner'], v['repo'], v['number']));
        const id = String(v['id']);
        let node: Rec | null = null;
        if (p) {
          const t = p.threads.find((x) => x.id === id);
          const c = p.threads.flatMap((x) => x.comments).find((x) => x.id === id);
          if (t) node = { __typename: 'PullRequestReviewThread', pullRequest: { id: prId(p) } };
          else if (c) node = { __typename: 'PullRequestReviewComment', viewerDidAuthor: c.author?.login === MOCK_VIEWER.login, state: c.state, pullRequest: { id: prId(p) } };
          else if (p.pendingReview?.id === id) node = { __typename: 'PullRequestReview', viewerDidAuthor: true, state: 'PENDING', pullRequest: { id: prId(p) } };
        }
        return { data: { repository: { pullRequest: p ? { id: prId(p) } : null }, node } };
      }
      case 'RmdCreatePendingReview': {
        const p = touch(prs.find((x) => prId(x) === v['prId']));
        if (!p) return gqlNotFound('PullRequest');
        if (p.pendingReview) return gqlUnprocessable('User can only have one pending review per pull request');
        p.pendingReview = { id: nextId('PRR'), commitOid: String(v['commitOid']) };
        return { data: { addPullRequestReview: { pullRequestReview: { id: p.pendingReview.id } } } };
      }
      case 'RmdAddDraftThread': {
        const p = touch(prs.find((x) => x.pendingReview?.id === v['reviewId']));
        if (!p) return gqlNotFound('PullRequestReview');
        const file = v['subjectType'] === 'FILE';
        const line = typeof v['line'] === 'number' ? v['line'] : null;
        if (!file) {
          // F-13: GitHub takes a line comment only on lines of the file's diff, and a range only inside one hunk.
          const patch = p.files.find((f) => f.filename === v['path'])?.patch;
          const end = line === null ? null : commentableHunk(patch, line);
          const start = typeof v['startLine'] === 'number' ? commentableHunk(patch, v['startLine']) : end;
          if (end === null || start === null) return gqlUnprocessable('pull_request_review_thread.line must be part of the diff');
          if (start !== end) return gqlUnprocessable('pull_request_review_thread.start_line must be part of the same hunk as the line.');
        }
        const at = new Date().toISOString();
        const body = String(v['body']);
        const c: FixtureComment = {
          id: nextId('PRRC'), fullDatabaseId: String(5_000_000_000 + seq), author: { login: MOCK_VIEWER.login, avatarUrl: MOCK_VIEWER.avatarUrl }, authorAssociation: 'COLLABORATOR', body,
          bodyHTML: `<p>${escapeHtml(body)}</p>`, createdAt: at, updatedAt: at, state: 'PENDING', editor: null,
        };
        const t: FixtureThread = {
          id: nextId('PRRT'), path: String(v['path']), subjectType: file ? 'FILE' : 'LINE', line: file ? null : line,
          startLine: typeof v['startLine'] === 'number' ? v['startLine'] : null, originalLine: file ? null : line,
          diffSide: 'RIGHT', startDiffSide: v['startSide'] === 'RIGHT' ? 'RIGHT' : null,
          isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: true, viewerCanReply: true, comments: [c],
        };
        p.threads.push(t);
        return { data: { addPullRequestReviewThread: { thread: { id: t.id, comments: { nodes: [{ id: c.id }] } } } } };
      }
      case 'RmdReplyToThread': {
        const hit = allThreads().find(({ t }) => t.id === v['threadId']);
        if (!hit) return gqlNotFound('PullRequestReviewThread');
        touch(hit.p);
        const at = new Date().toISOString();
        const body = String(v['body']);
        const c: FixtureComment = {
          id: nextId('PRRC'), fullDatabaseId: String(5_000_000_000 + seq), author: { login: MOCK_VIEWER.login, avatarUrl: MOCK_VIEWER.avatarUrl }, authorAssociation: 'COLLABORATOR', body,
          bodyHTML: `<p>${escapeHtml(body)}</p>`, createdAt: at, updatedAt: at, state: hit.p.pendingReview ? 'PENDING' : 'SUBMITTED', editor: null,
        };
        hit.t.comments.push(c);
        return { data: { addPullRequestReviewThreadReply: { comment: { id: c.id, state: c.state } } } };
      }
      case 'RmdUpdateDraft': {
        const hit = allComments().find(({ c }) => c.id === v['commentId']);
        if (!hit || hit.c.state !== 'PENDING') return gqlNotFound('PullRequestReviewComment');
        touch(hit.p);
        hit.c.body = String(v['body']);
        hit.c.bodyHTML = `<p>${escapeHtml(hit.c.body)}</p>`;
        hit.c.updatedAt = new Date().toISOString();
        return { data: { updatePullRequestReviewComment: { pullRequestReviewComment: { id: hit.c.id } } } };
      }
      case 'RmdDeleteDraft': {
        const hit = allComments().find(({ c }) => c.id === v['commentId']);
        if (!hit || hit.c.state !== 'PENDING') return gqlNotFound('PullRequestReviewComment');
        touch(hit.p);
        hit.t.comments = hit.t.comments.filter((c) => c.id !== hit.c.id);
        if (hit.t.comments.length === 0) hit.p.threads = hit.p.threads.filter((t) => t.id !== hit.t.id);
        return { data: { deletePullRequestReviewComment: { clientMutationId: null } } };
      }
      case 'RmdSubmitReview': {
        const p = touch(prs.find((x) => x.pendingReview?.id === v['reviewId']));
        if (!p) return gqlNotFound('PullRequestReview');
        // F-13: GitHub's refusals. The review stays pending after each.
        const own = p.author === MOCK_VIEWER.login;
        if (own && v['event'] === 'APPROVE') return gqlUnprocessable('Review Can not approve your own pull request');
        if (own && v['event'] === 'REQUEST_CHANGES') return gqlUnprocessable('Review Can not request changes on your own pull request');
        if (v['event'] === 'REQUEST_CHANGES' && String(v['body'] ?? '').trim() === '') return gqlUnprocessable('Review body is required when requesting changes.');
        for (const t of p.threads) for (const c of t.comments) if (c.state === 'PENDING') c.state = 'SUBMITTED';
        const reviewId = p.pendingReview!.id;
        p.pendingReview = null;
        const state = v['event'] === 'APPROVE' ? 'APPROVED' : v['event'] === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
        submitted.set(p, [...(submitted.get(p) ?? []), { id: reviewId, event: String(v['event']), state }]);
        return { data: { submitPullRequestReview: { pullRequestReview: { state } } } };
      }
      case 'RmdDiscardReview': {
        const p = touch(prs.find((x) => x.pendingReview?.id === v['reviewId']));
        if (!p) return gqlNotFound('PullRequestReview');
        for (const t of p.threads) t.comments = t.comments.filter((c) => c.state !== 'PENDING');
        p.threads = p.threads.filter((t) => t.comments.length > 0);
        const id = p.pendingReview!.id;
        p.pendingReview = null;
        return { data: { deletePullRequestReview: { pullRequestReview: { id } } } };
      }
      case 'RmdResolveThread': case 'RmdUnresolveThread': {
        const hit = allThreads().find(({ t }) => t.id === v['threadId']);
        if (!hit) return gqlNotFound('PullRequestReviewThread');
        touch(hit.p);
        hit.t.isResolved = op === 'RmdResolveThread';
        const key = op === 'RmdResolveThread' ? 'resolveReviewThread' : 'unresolveReviewThread';
        return { data: { [key]: { thread: { isResolved: hit.t.isResolved } } } };
      }
    }

    // Everything left reads one repository and one PR.
    const p = findPr(v['owner'], v['repo']);
    if (!p || !visible(p, token)) return gqlNotFound('Repository');
    const pr = touch(findPr(v['owner'], v['repo'], v['number']));
    if (!pr) return { data: { repository: { isArchived: p.isArchived, viewerPermission: p.viewerPermission, pullRequest: null } }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest.' }] };
    switch (op) {
      case 'RmdGetPullRequest':
        return {
          data: {
            repository: {
              isArchived: pr.isArchived,
              pullRequest: {
                id: prId(pr), title: pr.title, state: pr.state, isDraft: pr.isDraft, locked: pr.locked, isCrossRepository: pr.isCrossRepository,
                viewerDidAuthor: pr.viewerDidAuthor, headRefName: 'topic', headRefOid: headOf(pr), baseRefOid: baseOf(pr),
                headRef: pr.headRefDeleted ? null : { id: `REF_${pr.number}` }, headRepository: { name: pr.repo, owner: { login: pr.owner } },
                author: { login: pr.author },
                reviews: { nodes: [{ author: { login: 'reviewer-a' } }] }, reviewRequests: { nodes: [] }, comments: { nodes: [] }, assignees: { nodes: [] },
              },
            },
          },
        };
      case 'RmdGetWriteAccess': {
        const perm = permission(pr, token);
        return {
          data: {
            repository: {
              viewerPermission: perm.viewerPermission,
              pullRequest: { viewerCanEditFiles: perm.viewerCanEditFiles, headRef: { refUpdateRule: { viewerCanPush: perm.viewerCanEditFiles } } },
            },
          },
        };
      }
      case 'RmdListThreads': {
        const after = typeof v['after'] === 'string' ? /^c_(\d+)$/.exec(v['after']) : null;
        const start = after ? Number(after[1]) : 0;
        const page = pr.threads.slice(start, start + THREAD_PAGE);
        const end = start + page.length;
        return {
          data: {
            repository: {
              pullRequest: {
                headRefOid: headOf(pr),
                reviewThreads: { pageInfo: { endCursor: end < pr.threads.length ? `c_${end}` : null, hasNextPage: end < pr.threads.length }, nodes: page.map(threadNode) },
              },
            },
          },
        };
      }
      case 'RmdPollPr':
        return {
          data: {
            repository: {
              pullRequest: {
                headRefOid: headOf(pr), updatedAt: '2026-12-01T12:00:00Z',
                reviewThreads: {
                  nodes: pr.threads.map((t) => ({
                    id: t.id, isResolved: t.isResolved, commentCount: { totalCount: t.comments.length },
                    lastComment: { nodes: t.comments.slice(-1).map((c) => ({ updatedAt: c.updatedAt })) },
                  })),
                },
              },
            },
          },
        };
      case 'RmdGetPendingReview': {
        const pending = pr.pendingReview;
        const count = pr.threads.reduce((n, t) => n + t.comments.filter((c) => c.state === 'PENDING').length, 0);
        return { data: { repository: { pullRequest: { reviews: { nodes: pending ? [{ id: pending.id, viewerDidAuthor: true, commit: { oid: pending.commitOid }, comments: { totalCount: count } }] : [] } } } } };
      }
    }
    return { errors: [{ type: 'INTERNAL', message: 'unhandled' }] };
  }

  const prId = (p: FixturePr) => `PR_${p.owner}_${p.repo}_${p.number}`;
  const headOf = (p: FixturePr) => movedHeads.get(p)?.headOid ?? HEAD_OID;
  const baseOf = (_p: FixturePr) => BASE_OID;

  // ---------- REST ----------

  const link = (url: URL, page: number) => { const u = new URL(url); u.searchParams.set('page', String(page)); return `<${u.toString()}>; rel="next"`; };
  const comparison = (status: 'ahead' | 'identical', commits: unknown[], files: unknown[]) =>
    json(200, { status, total_commits: commits.length, commits, files });

  async function handleRest(req: Request, url: URL, token: string, note: Note): Promise<Response | null> {
    const path = url.pathname;
    const method = req.method;
    if (method === 'GET' && path === '/user') return json(200, { id: MOCK_VIEWER.id, login: MOCK_VIEWER.login, avatar_url: MOCK_VIEWER.avatarUrl });
    if (method === 'GET' && path === '/user/installations') {
      return json(200, { total_count: INSTALLED_OWNERS.length, installations: INSTALLED_OWNERS.map((login, i) => ({ id: i + 1, account: { login } })) });
    }
    let m = /^\/repos\/([^/]+)\/([^/]+)\/pulls\/(\d+)\/files$/.exec(path);
    if (method === 'GET' && m) {
      const p = findPr(m[1], m[2], Number(m[3]));
      if (!p || !visible(p, token)) return notFound();
      note.pr = { owner: p.owner, repo: p.repo, number: p.number };
      const page = Math.max(1, Number(url.searchParams.get('page') ?? '1') || 1);
      const per = Math.min(PAGE_SIZE, Number(url.searchParams.get('per_page') ?? PAGE_SIZE) || PAGE_SIZE);
      const slice = p.files.slice((page - 1) * per, page * per);
      const body = slice.map((f: FixtureFile) => ({
        filename: f.filename, ...(f.previous_filename ? { previous_filename: f.previous_filename } : {}), status: f.status, sha: f.sha,
        additions: f.additions, deletions: f.deletions, changes: f.additions + f.deletions, ...(f.patch !== undefined ? { patch: f.patch } : {}),
      }));
      return json(200, body, page * per < p.files.length ? { link: link(url, page + 1) } : {});
    }
    m = COMPARE_PATH.exec(path);
    if (method === 'GET' && m) {
      const [, owner, repo, from, to] = m.map((part) => part.toLowerCase());
      for (const p of prs) {
        if (p.owner.toLowerCase() !== owner || p.repo.toLowerCase() !== repo || headOf(p) !== to || !visible(p, token)) continue;
        if (from === to) return comparison('identical', [], []);
        const move = movedHeads.get(p);
        if (move && from === move.fromOid) return comparison('ahead', move.commits, move.files);
        if (from === baseOf(p) && to === HEAD_OID) {
          const { commits, files } = fixtureComparison(p);
          return comparison('ahead', commits, files);
        }
      }
      return notFound();
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/contents\/(.+)$/.exec(path);
    if (method === 'GET' && m) {
      const wanted = m[3]!.split('/').map(decodeURIComponent).join('/');
      loadCorpus(m[1]!.toLowerCase(), m[2]!.toLowerCase());
      for (const p of prs) {
        if (p.owner.toLowerCase() !== m[1]!.toLowerCase() || p.repo.toLowerCase() !== m[2]!.toLowerCase() || !visible(p, token)) continue;
        if (url.searchParams.get('ref')?.toLowerCase() !== headOf(p).toLowerCase()) continue;
        const f = p.files.find((x) => x.filename === wanted && x.content !== undefined);
        if (f) {
          const b64 = toBase64(f.content!).replace(/(.{60})/g, '$1\n');
          return json(200, { type: 'file', encoding: 'base64', size: new TextEncoder().encode(f.content!).length, sha: f.sha, name: wanted.split('/').pop(), path: wanted, content: b64 });
        }
      }
      return notFound();
    }
    m = /^\/repos\/([^/]+)\/([^/]+)\/git\/blobs\/([0-9a-f]{40})$/i.exec(path);
    if (method === 'GET' && m) {
      const p = findPr(m[1], m[2]);
      if (!p || !visible(p, token)) return notFound();
      const sha = m[3]!.toLowerCase();
      if (p.owner === IMAGE_PR.owner && p.repo === IMAGE_PR.repo) {
        const blob = (await fixtureImageBlobs()).find((b) => b.sha === sha);
        return blob ? json(200, { sha, encoding: 'base64', content: blob.base64, size: blob.size }) : notFound();
      }
      if (sha !== IMAGE_SHA) return notFound();
      return json(200, { sha: IMAGE_SHA, encoding: 'base64', content: IMAGE_BASE64, size: atob(IMAGE_BASE64).length });
    }
    if (method === 'POST' && path === '/markdown') return null; // handled where the body is read
    return null;
  }

  // ---------- sign-in pages ----------

  async function handleWeb(req: Request, url: URL): Promise<Response | null> {
    if (req.method === 'GET' && url.pathname === '/login/oauth/authorize') {
      const q = url.searchParams;
      const redirect = q.get('redirect_uri') ?? '';
      let target: URL;
      try { target = new URL(redirect); } catch { return notFound(); }
      const local = target.hostname === 'localhost' || target.hostname === '127.0.0.1';
      if (q.get('client_id') !== MOCK_APP.clientId || !local || target.pathname !== '/api/auth/callback') return notFound();
      const state = q.get('state');
      const challenge = q.get('code_challenge');
      if (!state || !challenge || q.get('code_challenge_method') !== 'S256') return notFound();
      const code = `mockcode-${random(12)}`;
      codes.set(code, { challenge, redirectUri: redirect });
      target.searchParams.set('code', code);
      target.searchParams.set('state', state);
      return new Response(null, { status: 302, headers: { location: target.toString() } });
    }
    if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
      const form = new URLSearchParams(await req.text());
      const err = (error: string) => json(200, { error, error_description: error });
      if (form.get('client_id') !== MOCK_APP.clientId || form.get('client_secret') !== MOCK_APP.clientSecret) return err('incorrect_client_credentials');
      const issue = () => {
        const access = `ghu_${random(18)}`;
        const refresh = `ghr_${random(18)}`;
        refreshTokens.add(refresh);
        return json(200, { access_token: access, expires_in: 28800, refresh_token: refresh, refresh_token_expires_in: 15_811_200, token_type: 'bearer', scope: '' });
      };
      if (form.get('grant_type') === 'refresh_token') {
        const rt = form.get('refresh_token') ?? '';
        if (!refreshTokens.delete(rt)) return err('bad_refresh_token');
        return issue();
      }
      const code = form.get('code') ?? '';
      const entry = codes.get(code);
      codes.delete(code); // a code is spent by any attempt
      if (!entry) return err('bad_verification_code');
      const verifier = form.get('code_verifier') ?? '';
      if (form.get('redirect_uri') !== entry.redirectUri || (await sha256b64u(verifier)) !== entry.challenge) return err('bad_verification_code');
      return issue();
    }
    const m = /^\/applications\/([^/]+)\/(token|grant)$/.exec(url.pathname);
    if (req.method === 'DELETE' && m) {
      const expected = `Basic ${btoa(`${MOCK_APP.clientId}:${MOCK_APP.clientSecret}`)}`;
      if (m[1] !== MOCK_APP.clientId || req.headers.get('authorization') !== expected) return badCredentials();
      try {
        const b: unknown = JSON.parse(await req.text());
        if (isRec(b) && typeof b['access_token'] === 'string') revoked.add(b['access_token']);
      } catch { /* a body is optional */ }
      return new Response(null, { status: 204 });
    }
    return null;
  }

  // ---------- entry point ----------

  /** F-56: whether `token` is the key saved for `owner` (or, with no owner named, any saved key). */
  function keyFits(token: string, owner: string | null): boolean {
    if (!ownerKeys) return true;
    if (owner === null) return [...ownerKeys.values()].includes(token);
    return ownerKeys.get(owner.toLowerCase()) === token;
  }

  /** The owner a GraphQL request is about: named outright, or the owner of the PR, review, thread or comment it names. */
  function ownerNamedBy(v: Record<string, unknown>): string | null {
    if (typeof v['owner'] === 'string') return v['owner'];
    const id = (k: string) => (typeof v[k] === 'string' ? v[k] : undefined);
    const [pr, review, threadId, commentId] = [id('prId'), id('reviewId'), id('threadId'), id('commentId')];
    const p = prs.find((x) => (pr !== undefined && prId(x) === pr) || (review !== undefined && x.pendingReview?.id === review)
      || x.threads.some((t) => t.id === threadId || t.comments.some((c) => c.id === commentId)));
    return p?.owner ?? null;
  }

  function tokenOf(req: Request): string | null {
    const h = req.headers.get('authorization') ?? '';
    const m = /^(?:Bearer|token)\s+(\S+)$/i.exec(h);
    if (!m) return null;
    const t = m[1]!;
    return t === 'bad-token' || t.startsWith('ghu_expired') || revoked.has(t) ? null : t;
  }

  async function route(req: Request, url: URL, note: Note): Promise<Response> {
    const web = await handleWeb(req, url);
    if (web) return web;

    const token = tokenOf(req);
    if (token === null) return /^\/(user|graphql|repos|markdown)/.test(url.pathname) ? badCredentials() : notFound();
    const repoOwner = /^\/repos\/([^/]+)\//.exec(url.pathname)?.[1];
    if (!keyFits(token, repoOwner === undefined ? null : decodeURIComponent(repoOwner))) return badCredentials();

    if (req.method === 'POST' && url.pathname === '/graphql') {
      let body: unknown;
      try { body = JSON.parse(await req.text()); } catch { return notFound(); }
      // Exactly { query, variables }, and the query is one of the stored texts, character for character.
      if (!isRec(body) || Object.keys(body).sort().join() !== 'query,variables' || typeof body['query'] !== 'string' || !isRec(body['variables'])) return notFound();
      const name = /^(?:query|mutation)\s+(Rmd\w+)/.exec(body['query'])?.[1];
      if (!name || QUERIES.get(name) !== body['query']) return notFound();
      note.op = opNameOf(name);
      if (!keyFits(token, ownerNamedBy(body['variables']))) return badCredentials();
      const result = await handleGql(name, body['variables'], token, note);
      return json(200, result);
    }
    if (req.method === 'POST' && url.pathname === '/markdown') {
      let body: unknown;
      try { body = JSON.parse(await req.text()); } catch { return notFound(); }
      if (!isRec(body) || typeof body['text'] !== 'string' || body['mode'] !== 'gfm') return notFound();
      note.op = 'renderMarkdown';
      const html = body['text'].split('\n').includes(`![](<${MAPPED_IMAGE}>)`)
        ? `<p><img src="${CAMO_IMAGE}" data-canonical-src="${MAPPED_IMAGE}" alt=""></p>`
        : `<p>${body['text'].replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</p>`;
      return new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
    }
    return (await handleRest(req, url, token, note)) ?? notFound();
  }

  const REST_OPS: Array<[RegExp, string]> = [
    [/^\/repos\/[^/]+\/[^/]+\/pulls\/\d+\/files$/, 'listPrFiles'],
    [COMPARE_PATH, 'compareHeads'],
    [/^\/repos\/[^/]+\/[^/]+\/contents\/.+$/, 'getFileText'],
    [/^\/repos\/[^/]+\/[^/]+\/git\/blobs\/[0-9a-f]{40}$/i, 'getImageBlob'],
  ];

  function reset() {
    requests.length = 0;
    movedHeads.clear();
  }

  async function moveHead(req: Request): Promise<Response> {
    const move: unknown = await req.json().catch(() => null);
    const invalid = () => json(400, { message: 'That head change was not valid.' });
    if (!isRec(move)) return invalid();
    const { owner, repo, number, headOid, commits, files } = move;
    if (typeof owner !== 'string' || typeof repo !== 'string' || !Number.isSafeInteger(number)
      || typeof headOid !== 'string' || !/^[0-9a-f]{40}$/i.test(headOid) || !Array.isArray(commits) || !Array.isArray(files)) return invalid();
    const pr = findPr(owner, repo, number);
    if (!pr) return notFound();
    movedHeads.set(pr, { fromOid: headOf(pr), headOid: headOid.toLowerCase(), commits, files });
    return json(200, { ok: true });
  }

  /** Puts one fixture PR back on its own head, leaving the request log alone (other specs read it). */
  async function restoreHead(req: Request): Promise<Response> {
    const target: unknown = await req.json().catch(() => null);
    if (!isRec(target)) return json(400, { message: 'That head change was not valid.' });
    const { owner, repo, number } = target;
    if (typeof owner !== "string" || typeof repo !== "string" || !Number.isSafeInteger(number)) {
      return json(400, { message: 'That head change was not valid.' });
    }
    const pr = findPr(owner, repo, number);
    if (!pr) return notFound();
    movedHeads.delete(pr);
    return json(200, { ok: true });
  }

  const reviewsOf = (key: MockPrKey): MockSubmittedReview[] => {
    const pr = findPr(key.owner, key.repo, key.number);
    return pr ? [...(submitted.get(pr) ?? [])] : [];
  };

  /** A fresh deep copy of the fixture PR (fixturePrs and fixtureXssPrs build new objects on every call). */
  const freshFixture = (key: MockPrKey): FixturePr | undefined => {
    const same = (p: FixturePr) => p.owner.toLowerCase() === key.owner.toLowerCase() && p.repo.toLowerCase() === key.repo.toLowerCase() && p.number === key.number;
    return fixturePrs().find(same) ?? (xssLoaded ? fixtureXssPrs().find(same) : undefined);
  };

  function restorePr(key: MockPrKey): boolean {
    const pr = findPr(key.owner, key.repo, key.number);
    const fresh = freshFixture(key);
    if (!pr || !fresh) return false;
    pr.threads = fresh.threads;
    pr.pendingReview = fresh.pendingReview;
    submitted.delete(pr);
    return true;
  }

  /** Reads `{ owner, repo, number }` from a control request's JSON body. */
  async function prKeyOf(req: Request): Promise<MockPrKey | null> {
    const target: unknown = await req.json().catch(() => null);
    if (!isRec(target)) return null;
    const { owner, repo, number } = target;
    if (typeof owner !== 'string' || typeof repo !== 'string' || typeof number !== 'number' || !Number.isSafeInteger(number)) return null;
    return { owner, repo, number };
  }

  return {
    requests,
    reset,
    reviews: reviewsOf,
    restorePr,
    async handle(req: Request): Promise<Response> {
      const url = new URL(req.url);
      if (url.pathname === '/__requests') {
        if (req.method === 'DELETE') reset();
        return json(200, requests);
      }
      if (url.pathname === '/__head' && req.method === 'POST') return moveHead(req);
      if (url.pathname === '/__head' && req.method === 'DELETE') return restoreHead(req);
      // Puts one PR's threads, comments and reviews back to the fixture state, leaving the request log alone (other specs read it).
      if (url.pathname === '/__pr' && req.method === 'DELETE') {
        const key = await prKeyOf(req);
        if (!key) return json(400, { message: 'That pull request was not valid.' });
        return restorePr(key) ? json(200, { ok: true }) : notFound();
      }
      // The reviews submitted on one PR (POST, so the PR travels in the body like the other control routes).
      if (url.pathname === '/__reviews' && req.method === 'POST') {
        const key = await prKeyOf(req);
        if (!key) return json(400, { message: 'That pull request was not valid.' });
        return json(200, reviewsOf(key));
      }
      const note: Note = { op: null };
      let res: Response;
      try {
        res = await route(req, url, note);
      } catch {
        res = json(500, { message: 'The mock failed.' });
      }
      note.op ??= res.status === 404 ? null : (REST_OPS.find(([re]) => re.test(url.pathname))?.[1] ?? null);
      requests.push({ method: req.method, path: url.pathname, op: note.op, status: res.status, ...(note.pr ? { pr: note.pr } : {}) });
      return res;
    },
  };
}


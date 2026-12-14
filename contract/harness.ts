// Shared helpers for the contract tests. Everything here talks to the REAL GitHub with the tokens from env.ts.
// Safety rules: only the test org and the owner's `rmd-own` repo are ever touched, every pending review a test
// creates is discarded in `afterEach`, and every PR/branch a test creates is closed/deleted in `afterAll`.
import { randomBytes } from 'node:crypto';
import { createExecutor, type Executor } from '../shared/gateway/execute';
import { WriteLimiter } from '../shared/gateway/limiter';
import type { OpData, OpName, OpRequest, OpResult, PrRef } from '../shared/gateway/types';
import { OWNER_ANY, ORG, OWNER_USER, USER_AGENT } from './env';
import { classifyCommitFailure, cleanupFailure, isAllowedForkRepo, isAllowedRepo, msUntilNextWrite, type CommitAttempt } from './guards';

const ORIGIN = 'https://api.github.com';
const API_VERSION = '2026-03-10';

export type Json = Record<string, unknown>;

export async function rest(token: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any; headers: Record<string, string> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const res = await fetch(`${ORIGIN}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': API_VERSION,
      'User-Agent': USER_AGENT,
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status, data, headers: Object.fromEntries(res.headers.entries()) };
}

/** A raw GraphQL call, for the mutations the gateway does not carry yet (createCommitOnBranch). */
export async function gql(token: string, query: string, variables: Json = {}): Promise<{ data: any; errors: { message: string; type?: string }[] | null; status: number; headers: Record<string, string> }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  const r = await rest(token, 'POST', '/graphql', { query, variables });
  const body = (r.data ?? {}) as { data?: unknown; errors?: { message: string; type?: string }[]; message?: string };
  return { data: body.data ?? null, errors: body.errors ?? (r.status >= 400 ? [{ message: body.message ?? `HTTP ${r.status}` }] : null), status: r.status, headers: r.headers };
}

export function makeExecutor(token: string, appMode = false): Executor {
  return createExecutor({
    fetch,
    getToken: async () => token,
    apiOrigin: ORIGIN,
    userAgent: USER_AGENT,
    // GitHub asks for at least a second between writes; the cap is raised so a long run is not refused locally.
    limiter: new WriteLimiter({ minSpacingMs: 1000, maxPerMinute: 1000 }),
    appMode,
  });
}

/** Calls an op and throws with the error code if it did not succeed. For setup steps, not for assertions. */
export async function must<N extends OpName>(ex: Executor, req: OpRequest<N>): Promise<OpData[N]> {
  const r: OpResult<N> = await ex.call(req);
  if (!r.ok) throw new Error(`${req.op} failed in setup: ${r.error.code} ${r.error.message}`);
  return r.data;
}

// ---------- cleanup registry ----------

const cleanups: (() => Promise<void>)[] = [];
const pendingReviews: { ex: Executor; pr: PrRef }[] = [];

export function onCleanup(fn: () => Promise<void>): void { cleanups.push(fn); }

/** Remember that `ex` may have a pending review on `pr`, so `afterEach` discards it. */
export function trackReviewer(ex: Executor, pr: PrRef): void {
  if (!pendingReviews.some((p) => p.ex === ex && p.pr.number === pr.number && p.pr.repo === pr.repo)) pendingReviews.push({ ex, pr });
}

/** `afterEach`: delete every pending review the test left behind. Never throws. */
export async function discardPendingReviews(): Promise<void> {
  for (const { ex, pr } of pendingReviews.splice(0)) {
    try {
      const pending = await ex.call({ op: 'getPendingReview', pr, vars: {} });
      if (pending.ok && pending.data) await ex.call({ op: 'discardReview', pr, vars: { reviewId: pending.data.reviewId } });
    } catch { /* best effort */ }
  }
}

/** A cleanup REST call that reports a failure (status and target only, never a secret) instead of ignoring it. */
export async function cleanupRest(token: string, label: string, method: string, path: string, body?: unknown): Promise<void> {
  const r = await rest(token, method, path, body);
  const failed = cleanupFailure(label, r.status);
  if (failed) console.log(failed);
}

/** `afterAll`: close every throwaway PR and delete its branch. Never throws. */
export async function runCleanups(): Promise<void> {
  for (const fn of cleanups.splice(0).reverse()) {
    try { await fn(); } catch { /* best effort */ }
  }
}

// ---------- throwaway PRs ----------

export type Throwaway = { pr: PrRef; branch: string; repoPath: string; headRepoPath: string; headOid: string };

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const fromB64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
export const rand = () => randomBytes(4).toString('hex');

let cachedOwnerLogin: string | null = null;

/** The owner's personal login, from RMD_TEST_OWNER_USER or else the owner token itself. */
export async function ownerLogin(): Promise<string> {
  if (OWNER_USER) return OWNER_USER;
  if (cachedOwnerLogin) return cachedOwnerLogin;
  const r = await rest(OWNER_ANY!, 'GET', '/user');
  cachedOwnerLogin = String(r.data.login);
  return cachedOwnerLogin;
}

// Machine forks whose parent has been checked (`owner/repo`, lower case). Writes to a fork only pass the guard after that.
const verifiedForks = new Set<string>();

/** Refuses to touch anything outside the test org and the owner's `rmd-own`. Call before every write. */
export async function assertAllowedRepo(owner: string, repo: string): Promise<void> {
  if (verifiedForks.has(`${owner}/${repo}`.toLowerCase())) return;
  const login = repo === 'rmd-own' && owner ? await ownerLogin() : null;
  if (!isAllowedRepo(owner, repo, { org: ORG, ownerLogin: login })) throw new Error(`The contract suite will not touch ${owner}/${repo}.`);
}

/** R43: confirms `<machine>/rmd-public` is a fork of exactly `<org>/rmd-public`; only then may the suite write to it. */
export async function assertMachineFork(machineToken: string): Promise<{ login: string; path: string; defaultBranch: string }> {
  const login = String((await rest(machineToken, 'GET', '/user')).data?.login ?? '');
  const path = `/repos/${login}/rmd-public`;
  const fork = await rest(machineToken, 'GET', path);
  const parent = fork.status === 200 ? String(fork.data.parent?.full_name ?? '') : null;
  if (!isAllowedForkRepo(login, 'rmd-public', { org: ORG, machineLogin: login, parentFullName: parent })) {
    throw new Error(`${login}/rmd-public is not a fork of ${ORG}/rmd-public. Run scripts/seed-test-org.mjs --machine ${login} first.`);
  }
  verifiedForks.add(`${login}/rmd-public`.toLowerCase());
  return { login, path, defaultBranch: String(fork.data.default_branch) };
}

const ownerAndRepo = (repoPath: string): [string, string] => {
  const m = /^\/repos\/([^/]+)\/([^/]+)/.exec(repoPath);
  return [m?.[1] ?? '', m?.[2] ?? ''];
};

/**
 * A fresh branch off the default branch with line 3 of docs/spec.md changed, and an open PR for it.
 * Made with the owner's token, so any account can then review it. `afterAll` closes the PR and deletes the branch.
 */
export async function throwawayPr(owner: string, repo: string): Promise<Throwaway> {
  await assertAllowedRepo(owner, repo);
  const token = OWNER_ANY!;
  const repoPath = `/repos/${owner}/${repo}`;
  const info = (await rest(token, 'GET', repoPath)).data;
  const base = String(info.default_branch);
  const baseRef = (await rest(token, 'GET', `${repoPath}/git/ref/heads/${base}`)).data;
  const branch = `rmd-spike-${rand()}`;
  const mk = await rest(token, 'POST', `${repoPath}/git/refs`, { ref: `refs/heads/${branch}`, sha: baseRef.object.sha });
  if (mk.status !== 201) throw new Error(`Could not create a throwaway branch in ${owner}/${repo} (HTTP ${mk.status}). Run scripts/seed-test-org.mjs first.`);
  onCleanup(() => cleanupRest(token, `${owner}/${repo} branch ${branch}`, 'DELETE', `${repoPath}/git/refs/heads/${branch}`));
  const spec = await rest(token, 'GET', `${repoPath}/contents/docs/spec.md?ref=${branch}`);
  if (spec.status !== 200) throw new Error(`${owner}/${repo} has no docs/spec.md. Run scripts/seed-test-org.mjs first.`);
  const lines = fromB64(spec.data.content).split('\n');
  lines[2] = `${lines[2]} (spike ${rand()})`;
  const put = await rest(token, 'PUT', `${repoPath}/contents/docs/spec.md`, { message: 'spike: change line 3', content: b64(lines.join('\n')), sha: spec.data.sha, branch });
  if (put.status !== 200) throw new Error(`Could not change docs/spec.md (HTTP ${put.status}).`);
  const pr = await rest(token, 'POST', `${repoPath}/pulls`, { title: `spike ${branch}`, head: branch, base, body: 'Throwaway PR from the Review-MD contract tests. Closed automatically.' });
  if (pr.status !== 201) throw new Error(`Could not open a throwaway PR (HTTP ${pr.status}).`);
  const number = pr.data.number as number;
  onCleanup(() => cleanupRest(token, `${owner}/${repo}#${number}`, 'PATCH', `${repoPath}/pulls/${number}`, { state: 'closed' }));
  return { pr: { owner, repo, number }, branch, repoPath, headRepoPath: repoPath, headOid: String(put.data.commit.sha) };
}

/** Moves the throwaway branch forward by inserting `count` lines at the top of docs/spec.md. Returns the new head. */
export async function pushInsertAtTop(t: Throwaway, count: number, token = OWNER_ANY!): Promise<string> {
  await assertAllowedRepo(...ownerAndRepo(t.headRepoPath));
  const spec = await rest(token, 'GET', `${t.headRepoPath}/contents/docs/spec.md?ref=${t.branch}`);
  const text = `${Array.from({ length: count }, (_, i) => `Inserted line ${i + 1}`).join('\n')}\n${fromB64(spec.data.content)}`;
  const put = await rest(token, 'PUT', `${t.headRepoPath}/contents/docs/spec.md`, { message: 'spike: move the head', content: b64(text), sha: spec.data.sha, branch: t.branch });
  if (put.status !== 200) throw new Error(`Could not move the head (HTTP ${put.status}).`);
  return String(put.data.commit.sha);
}

/** Posts one submitted thread (on line 3 of docs/spec.md) as `ex`'s user, so replies and resolves have something to act on. */
export async function seedThread(ex: Executor, pr: PrRef, body = 'seed thread'): Promise<{ threadId: string; commentId: string }> {
  trackReviewer(ex, pr);
  const info = await must(ex, { op: 'getPullRequest', pr, vars: {} });
  const { reviewId } = await must(ex, { op: 'createPendingReview', pr, vars: { commitOid: info.headOid } });
  const t = await must(ex, { op: 'addDraftThread', pr, vars: { reviewId, path: 'docs/spec.md', body, subjectType: 'LINE', line: 3 } });
  await must(ex, { op: 'submitReview', pr, vars: { reviewId, event: 'COMMENT', body: '', expectedHeadOid: info.headOid } });
  return t;
}

const RAW_WRITE_SPACING_MS = 1000;
let lastRawWriteMs = 0;

/** Raw writes bypass the executor's limiter, so they keep GitHub's one-second spacing themselves. */
async function spaceRawWrite(): Promise<void> {
  const wait = msUntilNextWrite(lastRawWriteMs, Date.now(), RAW_WRITE_SPACING_MS);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastRawWriteMs = Date.now();
}

/**
 * createCommitOnBranch, raw. Returns the new head OID, or the error with its kind: a real refusal, a rate limit
 * (with the wait GitHub asked for) or a transient server error. Only "refused" means the content itself was refused.
 */
export async function commitOnBranch(
  token: string, repoNameWithOwner: string, branch: string, expectedHeadOid: string,
  file: { path: string; base64: string }, message = 'spike: commit',
): Promise<CommitAttempt> {
  const [owner = '', repo = ''] = repoNameWithOwner.split('/');
  await assertAllowedRepo(owner, repo);
  await spaceRawWrite();
  const r = await gql(token, `mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }`, {
    input: {
      branch: { repositoryNameWithOwner: repoNameWithOwner, branchName: branch },
      message: { headline: message },
      expectedHeadOid,
      fileChanges: { additions: [{ path: file.path, contents: file.base64 }] },
    },
  });
  const oid = r.data?.createCommitOnBranch?.commit?.oid as string | undefined;
  if (oid) return { ok: true, oid };
  return { ok: false, error: r.errors?.[0]?.message ?? 'no commit returned', ...classifyCommitFailure(r) };
}

export async function branchHead(token: string, repoPath: string, branch: string): Promise<string> {
  const r = await rest(token, 'GET', `${repoPath}/git/ref/heads/${branch}`);
  return String(r.data.object.sha);
}

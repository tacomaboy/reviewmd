// Pure decision helpers for the contract harness: no network, no environment, so they can be unit-tested offline.

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The test org, or `<ownerLogin>/rmd-own`. An unset/empty org or unknown owner login never matches anything. */
export function isAllowedRepo(owner: string, repo: string, ctx: { org: string | null; ownerLogin: string | null }): boolean {
  if (!owner) return false;
  if (ctx.org && eq(owner, ctx.org)) return true;
  return repo === 'rmd-own' && !!ctx.ownerLogin && eq(owner, ctx.ownerLogin);
}

/** R43: only the machine account's fork of `<org>/rmd-public`, and only when GitHub says that is its parent. */
export function isAllowedForkRepo(owner: string, repo: string, ctx: { org: string | null; machineLogin: string | null; parentFullName: string | null | undefined }): boolean {
  if (!ctx.org || !ctx.machineLogin || !ctx.parentFullName) return false;
  return repo === 'rmd-public' && eq(owner, ctx.machineLogin) && eq(ctx.parentFullName, `${ctx.org}/rmd-public`);
}

/** The message to log for a cleanup call that did not succeed, or null when it did. Never includes secrets. */
export function cleanupFailure(label: string, status: number): string | null {
  return status >= 200 && status < 300 ? null : `cleanup failed: ${label} HTTP ${status}`;
}

export type CommitFailure = { kind: 'refused' } | { kind: 'rate-limit'; waitMs: number } | { kind: 'transient' };

const DEFAULT_LIMIT_WAIT_MS = 60_000;

/** Tells a real refusal (size, permission) from a rate limit or a server hiccup, so S7 never records those as a size cap. */
export function classifyCommitFailure(r: { status: number; headers: Record<string, string>; errors: { message: string; type?: string }[] | null; nowMs?: number }): CommitFailure {
  const h = r.headers;
  const text = (r.errors ?? []).map((e) => e.message).join(' ');
  const retryAfter = Number(h['retry-after']);
  const hasRetryAfter = h['retry-after'] !== undefined && Number.isFinite(retryAfter);
  const exhausted = h['x-ratelimit-remaining'] === '0';
  const limited = r.status === 429
    || (r.status === 403 && (hasRetryAfter || exhausted || /rate limit|abuse/i.test(text)))
    || (r.errors ?? []).some((e) => e.type === 'RATE_LIMITED' || /rate limit/i.test(e.message));
  if (limited) {
    if (hasRetryAfter) return { kind: 'rate-limit', waitMs: Math.max(0, retryAfter) * 1000 };
    const reset = Number(h['x-ratelimit-reset']);
    if (exhausted && Number.isFinite(reset)) return { kind: 'rate-limit', waitMs: Math.max(0, reset * 1000 - (r.nowMs ?? Date.now())) };
    return { kind: 'rate-limit', waitMs: DEFAULT_LIMIT_WAIT_MS };
  }
  if (r.status >= 500) return { kind: 'transient' };
  return { kind: 'refused' };
}

export type CommitAttempt =
  | { ok: true; oid: string }
  | ({ ok: false; error: string } & CommitFailure);

const MAX_WAIT_MS = 120_000;

/** Runs a commit attempt, waiting out rate limits and 5xx errors (bounded). Only a real refusal is returned as one. */
export async function retryCommit(attempt: () => Promise<CommitAttempt>, sleep: (ms: number) => Promise<void>, maxRetries = 3): Promise<CommitAttempt> {
  for (let i = 0; ; i++) {
    const r = await attempt();
    if (r.ok || r.kind === 'refused') return r;
    if (i >= maxRetries) throw new Error(`Aborted: GitHub kept answering with ${r.kind === 'rate-limit' ? 'a rate limit' : 'a server error'} (${r.error}). That is not a size refusal, so no cap was recorded.`);
    await sleep(r.kind === 'rate-limit' ? Math.min(r.waitMs, MAX_WAIT_MS) : 5000 * (i + 1));
  }
}

/** How long to wait so two writes are at least `spacingMs` apart. */
export function msUntilNextWrite(lastMs: number, nowMs: number, spacingMs: number): number {
  return Math.max(0, lastMs + spacingMs - nowMs);
}

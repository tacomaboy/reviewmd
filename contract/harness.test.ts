// Offline tests for the harness safety code. fetch is always stubbed: nothing here touches GitHub.
import { afterEach, describe, expect, test, vi } from 'vitest';

vi.mock('./env', () => ({
  ORG: 'the-org', OWNER_USER: 'jane', OWNER_ANY: 'ghp_secret_owner', USER_AGENT: 'Review-MD/test',
  MACHINE_ANY: null, TOKENS: {}, HAS_ORG: true,
}));
import { assertAllowedRepo, cleanupRest, commitOnBranch } from './harness';

const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers });

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe('assertAllowedRepo (M1)', () => {
  test('org repo and <owner>/rmd-own pass; anything else is refused', async () => {
    await expect(assertAllowedRepo('the-org', 'rmd-org')).resolves.toBeUndefined();
    await expect(assertAllowedRepo('jane', 'rmd-own')).resolves.toBeUndefined();
    await expect(assertAllowedRepo('mallory', 'rmd-own')).rejects.toThrow(/will not touch mallory\/rmd-own/);
    await expect(assertAllowedRepo('jane', 'rmd-org')).rejects.toThrow(/will not touch/);
  });
});

describe('commitOnBranch guard and spacing', () => {
  test('refuses a repo outside the allowed set before any network call', async () => {
    const f = vi.fn();
    vi.stubGlobal('fetch', f);
    await expect(commitOnBranch('t', 'mallory/rmd-own', 'b', 'oid', { path: 'p', base64: 'AA==' })).rejects.toThrow(/will not touch/);
    await expect(commitOnBranch('t', 'bot/rmd-public', 'b', 'oid', { path: 'p', base64: 'AA==' })).rejects.toThrow(/will not touch/);
    expect(f).not.toHaveBeenCalled();
  });
  test('two raw writes are at least one second apart', async () => {
    vi.useFakeTimers();
    const times: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async () => { times.push(Date.now()); return json(200, { data: { createCommitOnBranch: { commit: { oid: 'o' } } } }); }));
    const args = ['t', 'the-org/rmd-org', 'b', 'oid', { path: 'p', base64: 'AA==' }] as const;
    await commitOnBranch(...args);
    const second = commitOnBranch(...args);
    await vi.advanceTimersByTimeAsync(500);
    expect(times).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(600);
    await second;
    expect(times).toHaveLength(2);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(1000);
  });
  test('a 403 with retry-after is reported as a rate limit, not a size refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { message: 'You have exceeded a secondary rate limit' }, { 'retry-after': '9' })));
    const r = await commitOnBranch('t', 'the-org/rmd-org', 'b', 'oid', { path: 'p', base64: 'AA==' });
    expect(r).toMatchObject({ ok: false, kind: 'rate-limit', waitMs: 9000 });
  });
  test('a 502 is transient and a normal GraphQL error is a refusal', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(502, { message: 'Bad gateway' })));
    expect(await commitOnBranch('t', 'the-org/rmd-org', 'b', 'oid', { path: 'p', base64: 'AA==' })).toMatchObject({ ok: false, kind: 'transient' });
    vi.stubGlobal('fetch', vi.fn(async () => json(200, { errors: [{ message: 'Contents too large' }] })));
    expect(await commitOnBranch('t', 'the-org/rmd-org', 'b', 'oid', { path: 'p', base64: 'AA==' })).toMatchObject({ ok: false, kind: 'refused' });
  });
});

describe('cleanupRest (M2)', () => {
  test('logs a failed cleanup with the status and no token', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => json(403, { message: 'nope' })));
    await cleanupRest('ghp_secret_owner', 'the-org/rmd-org#7', 'PATCH', '/repos/the-org/rmd-org/pulls/7', { state: 'closed' });
    expect(log).toHaveBeenCalledWith('cleanup failed: the-org/rmd-org#7 HTTP 403');
    expect(JSON.stringify(log.mock.calls)).not.toContain('ghp_secret_owner');
  });
  test('says nothing when the cleanup worked', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => json(204, null)));
    await cleanupRest('t', 'x', 'DELETE', '/repos/the-org/rmd-org/git/refs/heads/b');
    expect(log).not.toHaveBeenCalled();
  });
});

import { describe, expect, test, vi } from 'vitest';
import { classifyCommitFailure, cleanupFailure, isAllowedForkRepo, isAllowedRepo, msUntilNextWrite, retryCommit } from './guards';

describe('isAllowedRepo (M1)', () => {
  const ctx = { org: 'the-org', ownerLogin: 'jane' };
  test('an org repo is allowed, case-insensitively', () => {
    expect(isAllowedRepo('the-org', 'rmd-org', ctx)).toBe(true);
    expect(isAllowedRepo('The-Org', 'rmd-public', ctx)).toBe(true);
  });
  test('<ownerLogin>/rmd-own is allowed, <other>/rmd-own is refused', () => {
    expect(isAllowedRepo('jane', 'rmd-own', ctx)).toBe(true);
    expect(isAllowedRepo('mallory', 'rmd-own', ctx)).toBe(false);
  });
  test('the owner account is only allowed for rmd-own', () => {
    expect(isAllowedRepo('jane', 'other-repo', ctx)).toBe(false);
  });
  test('an unknown owner login never lets rmd-own through', () => {
    expect(isAllowedRepo('mallory', 'rmd-own', { org: 'the-org', ownerLogin: null })).toBe(false);
  });
  test('an empty or unset org never falls through to another owner', () => {
    for (const org of [null, '']) {
      expect(isAllowedRepo('', 'rmd-org', { org, ownerLogin: 'jane' })).toBe(false);
      expect(isAllowedRepo('someone', 'rmd-org', { org, ownerLogin: 'jane' })).toBe(false);
    }
  });
});

describe('isAllowedForkRepo (R43)', () => {
  const ok = { org: 'the-org', machineLogin: 'bot', parentFullName: 'the-org/rmd-public' };
  test('the machine fork of <org>/rmd-public is allowed', () => {
    expect(isAllowedForkRepo('bot', 'rmd-public', ok)).toBe(true);
  });
  test('a different parent, owner or repo name is refused', () => {
    expect(isAllowedForkRepo('bot', 'rmd-public', { ...ok, parentFullName: 'evil/rmd-public' })).toBe(false);
    expect(isAllowedForkRepo('bot', 'rmd-public', { ...ok, parentFullName: undefined })).toBe(false);
    expect(isAllowedForkRepo('someone', 'rmd-public', ok)).toBe(false);
    expect(isAllowedForkRepo('bot', 'other', ok)).toBe(false);
    expect(isAllowedForkRepo('bot', 'rmd-public', { ...ok, org: null })).toBe(false);
  });
});

describe('cleanupFailure (M2)', () => {
  test('success and "already gone" report nothing', () => {
    expect(cleanupFailure('x', 204)).toBeNull();
    expect(cleanupFailure('x', 200)).toBeNull();
  });
  test('a failed cleanup names the target and the status', () => {
    expect(cleanupFailure('the-org/rmd-org#12', 403)).toBe('cleanup failed: the-org/rmd-org#12 HTTP 403');
    expect(cleanupFailure('the-org/rmd-org branch rmd-spike-ab', 500)).toBe('cleanup failed: the-org/rmd-org branch rmd-spike-ab HTTP 500');
  });
});

describe('classifyCommitFailure (M3)', () => {
  const size = { status: 200, headers: {}, errors: [{ message: 'Payload too large' }] };
  test('a plain refusal is a size refusal', () => {
    expect(classifyCommitFailure(size)).toEqual({ kind: 'refused' });
    expect(classifyCommitFailure({ status: 413, headers: {}, errors: [{ message: 'HTTP 413' }] })).toEqual({ kind: 'refused' });
  });
  test('429 is a rate limit and honours retry-after', () => {
    expect(classifyCommitFailure({ status: 429, headers: { 'retry-after': '7' }, errors: null })).toEqual({ kind: 'rate-limit', waitMs: 7000 });
  });
  test('403 with retry-after, an exhausted budget or a secondary-limit message is a rate limit', () => {
    expect(classifyCommitFailure({ status: 403, headers: { 'retry-after': '30' }, errors: null })).toEqual({ kind: 'rate-limit', waitMs: 30_000 });
    expect(classifyCommitFailure({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1000' }, errors: null, nowMs: 990_000 })).toEqual({ kind: 'rate-limit', waitMs: 10_000 });
    expect(classifyCommitFailure({ status: 403, headers: {}, errors: [{ message: 'You have exceeded a secondary rate limit.' }] }).kind).toBe('rate-limit');
    expect(classifyCommitFailure({ status: 200, headers: {}, errors: [{ message: 'x', type: 'RATE_LIMITED' }] }).kind).toBe('rate-limit');
  });
  test('a rate limit with no hint waits a default minute', () => {
    expect(classifyCommitFailure({ status: 429, headers: {}, errors: null })).toEqual({ kind: 'rate-limit', waitMs: 60_000 });
  });
  test('a plain 403 without rate-limit signals is a refusal', () => {
    expect(classifyCommitFailure({ status: 403, headers: {}, errors: [{ message: 'Resource not accessible' }] })).toEqual({ kind: 'refused' });
  });
  test('5xx is transient', () => {
    expect(classifyCommitFailure({ status: 502, headers: {}, errors: null }).kind).toBe('transient');
    expect(classifyCommitFailure({ status: 503, headers: {}, errors: null }).kind).toBe('transient');
  });
});

describe('retryCommit (M3)', () => {
  const refused = { ok: false as const, error: 'too big', kind: 'refused' as const };
  test('returns success and refusals straight away', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fn = vi.fn(async () => refused);
    expect(await retryCommit(fn, sleep)).toBe(refused);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });
  test('waits and retries on a rate limit, then returns the real answer', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fn = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'slow down', kind: 'rate-limit', waitMs: 5000 })
      .mockResolvedValueOnce({ ok: true, oid: 'abc' });
    expect(await retryCommit(fn, sleep)).toEqual({ ok: true, oid: 'abc' });
    expect(sleep).toHaveBeenCalledWith(5000);
  });
  test('caps a very long wait', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fn = vi.fn()
      .mockResolvedValueOnce({ ok: false, error: 'x', kind: 'rate-limit', waitMs: 3_600_000 })
      .mockResolvedValueOnce({ ok: true, oid: 'abc' });
    await retryCommit(fn, sleep);
    expect(sleep.mock.calls[0]![0]).toBeLessThanOrEqual(120_000);
  });
  test('gives up with a clear message instead of reporting a refusal', async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fn = vi.fn(async () => ({ ok: false as const, error: 'HTTP 502', kind: 'transient' as const }));
    await expect(retryCommit(fn, sleep, 3)).rejects.toThrow(/aborted.*not a size refusal/i);
    expect(fn).toHaveBeenCalledTimes(4);
  });
});

describe('msUntilNextWrite (M3)', () => {
  test('waits out the rest of the spacing and never goes negative', () => {
    expect(msUntilNextWrite(10_000, 10_300, 1000)).toBe(700);
    expect(msUntilNextWrite(10_000, 12_000, 1000)).toBe(0);
    expect(msUntilNextWrite(0, 5, 1000)).toBe(995);
  });
});

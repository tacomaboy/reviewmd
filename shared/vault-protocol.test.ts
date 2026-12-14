import { describe, expect, test } from 'vitest';
import { MAX_MESSAGE_BYTES, isVaultEvent, isVaultRequest, isVaultResponse, isVaultStatus } from './vault-protocol';

const REQ = { op: 'getViewer', pr: { owner: 'acme', repo: 'docs', number: 1 }, vars: {} };

describe('protocol validators', () => {
  test('accept an op request and a status request', () => {
    expect(isVaultRequest({ id: 1, kind: 'op', req: REQ })).toBe(true);
    expect(isVaultRequest({ id: 2, kind: 'status' })).toBe(true);
  });

  test('F-5: accept a lock request, which carries nothing but its id', () => {
    expect(isVaultRequest({ id: 3, kind: 'lock' })).toBe(true);
    expect(isVaultRequest({ id: 3, kind: 'lock', owner: 'acme' })).toBe(false);
    expect(isVaultRequest({ kind: 'lock' })).toBe(false);
  });

  test('reject unknown kinds (including openKeys), missing or bad ids, extra keys', () => {
    expect(isVaultRequest({ id: 1, kind: 'openKeys' })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'openKeys', owner: 'acme' })).toBe(false);
    expect(isVaultRequest({ kind: 'status' })).toBe(false);
    for (const id of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '1', null]) expect(isVaultRequest({ id, kind: 'status' })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'status', extra: 1 })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'op', req: REQ, extra: 1 })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'op' })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'op', req: 'x' })).toBe(false);
    expect(isVaultRequest(null)).toBe(false);
    expect(isVaultRequest([])).toBe(false);
  });

  test('R289: an op request may carry the account its write must run as: a login as the vault stores it, nothing else', () => {
    // Older and company-managed GitHub accounts have logins outside today's sign-up rule (mona_octo, a--b, x-).
    for (const account of ['octo-cat', 'mona_octo', 'a--b', 'x-', 'a'.repeat(100)]) {
      expect(isVaultRequest({ id: 1, kind: 'op', req: REQ, account })).toBe(true);
    }
    for (const account of ['', 'a'.repeat(101), 1, null, undefined, {}]) {
      expect(isVaultRequest({ id: 1, kind: 'op', req: REQ, account })).toBe(false);
    }
    expect(isVaultRequest({ id: 1, kind: 'op', req: REQ, account: 'octo', extra: 1 })).toBe(false);
    expect(isVaultRequest({ id: 1, kind: 'status', account: 'octo' })).toBe(false);
  });

  test('reject payloads over 512 KiB measured in UTF-8 bytes', () => {
    const base = JSON.stringify({ id: 1, kind: 'op', req: { vars: { text: '' } } }).length;
    const n = MAX_MESSAGE_BYTES - base;
    expect(isVaultRequest({ id: 1, kind: 'op', req: { vars: { text: 'a'.repeat(n) } } })).toBe(true);
    expect(isVaultRequest({ id: 1, kind: 'op', req: { vars: { text: 'a'.repeat(n + 1) } } })).toBe(false);
    // 3-byte characters: fewer than the cap in characters, over it in bytes
    expect(isVaultRequest({ id: 1, kind: 'op', req: { vars: { text: '€'.repeat(Math.ceil(n / 3) + 10) } } })).toBe(false);
  });

  test('responses: op results and statuses pass, junk does not', () => {
    expect(isVaultResponse({ id: 1, result: { ok: true, data: { login: 'x' } } })).toBe(true);
    expect(isVaultResponse({ id: 1, result: { ok: false, error: { code: 'locked', message: 'm' } } })).toBe(true);
    expect(isVaultResponse({ id: 1, result: { locked: false, configured: true, owners: [{ owner: 'a', login: 'b', kind: 'classic' }] } })).toBe(true);
    expect(isVaultResponse({ id: 0, result: { ok: true, data: 1 } })).toBe(false);
    expect(isVaultResponse({ id: 1, result: { ok: 'yes' } })).toBe(false);
    expect(isVaultResponse({ id: 1, result: { locked: true, configured: true, owners: [{ owner: 'a', login: 'b', kind: 'weird' }] } })).toBe(false);
    expect(isVaultResponse({ id: 1, result: { ok: true, data: 1 }, extra: 1 })).toBe(false);
    expect(isVaultResponse({ id: 1 })).toBe(false);
  });

  test('events', () => {
    expect(isVaultEvent({ kind: 'event', event: 'locked' })).toBe(true);
    expect(isVaultEvent({ kind: 'event', event: 'keysChanged' })).toBe(true);
    expect(isVaultEvent({ kind: 'event', event: 'boom' })).toBe(false);
    expect(isVaultEvent({ kind: 'event', event: 'locked', x: 1 })).toBe(false);
  });
});

describe('isVaultStatus', () => {
  const ok = { locked: false, configured: true, owners: [{ owner: 'acme', login: 'amy', kind: 'classic' }] };
  test('accepts a well-formed status', () => expect(isVaultStatus(ok)).toBe(true));
  test('rejects extra keys on an owner entry (M8)', () => {
    expect(isVaultStatus({ ...ok, owners: [{ owner: 'acme', login: 'amy', kind: 'classic', token: 'x' }] })).toBe(false);
  });
  test('rejects missing owner fields and extra top-level keys', () => {
    expect(isVaultStatus({ ...ok, owners: [{ owner: 'acme', login: 'amy' }] })).toBe(false);
    expect(isVaultStatus({ ...ok, extra: 1 })).toBe(false);
  });
});

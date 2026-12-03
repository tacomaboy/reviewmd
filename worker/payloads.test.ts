import { describe, expect, test } from 'vitest';
import { parseOauthPayload, parseRefreshPayload, parseSessionPayload } from './payloads';

const s = { at: 'a', exp: 1, uid: 2, login: 'l', sid: 's', gen: 1 };
const r = { rt: 't', rexp: 1, uid: 2, sid: 's', gen: 1, cap: 3 };
const o = { state: 'a', verifier: 'b', returnTo: '/', exp: 1 };

describe('payload validators', () => {
  test('accept well-formed payloads', () => {
    expect(parseSessionPayload(s)).toEqual(s);
    expect(parseRefreshPayload(r)).toEqual(r);
    expect(parseOauthPayload(o)).toEqual(o);
  });

  test('reject wrong shapes', () => {
    for (const bad of [
      null,
      'x',
      1,
      [],
      {},
      { ...s, at: '' },
      { ...s, exp: NaN },
      { ...s, uid: '2' },
      { ...s, login: '' },
      { ...s, sid: 1 },
      { ...s, gen: Infinity },
    ]) {
      expect(parseSessionPayload(bad)).toBeNull();
    }
    for (const bad of [null, { ...r, rt: '' }, { ...r, cap: undefined }, { ...r, rexp: '1' }, { ...r, sid: '' }]) {
      expect(parseRefreshPayload(bad)).toBeNull();
    }
    for (const bad of [null, { ...o, state: 1 }, { ...o, exp: '1' }, { ...o, verifier: undefined }]) {
      expect(parseOauthPayload(bad)).toBeNull();
    }
  });
});

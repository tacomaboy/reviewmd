// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { RecentPrs } from '../storage/recent-prs';
import { getPrefs, setPrefs } from '../storage/prefs';
import { clearUserData, readConfig, readSession, sendSignOut, signinNotice, stripSigninParam, userKeyFor } from './session';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); });

describe('readSession', () => {
  test('200 with a well-formed body is signed in', async () => {
    const f = async () => json(200, { login: 'octo', uid: 7, exp: 5, gen: 2 });
    expect(await readSession(f as typeof fetch)).toEqual({ kind: 'in', session: { login: 'octo', uid: 7, exp: 5, gen: 2 } });
  });
  test('401 is signed out', async () => {
    expect(await readSession((async () => json(401, { code: 'signed_out' })) as typeof fetch)).toEqual({ kind: 'out' });
  });
  test.each([[500, {}], [503, {}], [403, {}], [404, {}], [200, { login: 1 }], [200, 'x'], [200, { login: 'o', uid: 1, exp: 1 }]])(
    'status %i body %j is "could not check", not signed out',
    async (status, body) => expect(await readSession((async () => json(status, body)) as typeof fetch)).toEqual({ kind: 'error' }),
  );
  test('a network error and an unparsable body are "could not check"', async () => {
    expect(await readSession((async () => { throw new TypeError('offline'); }) as typeof fetch)).toEqual({ kind: 'error' });
    expect(await readSession((async () => new Response('<html>', { status: 200 })) as typeof fetch)).toEqual({ kind: 'error' });
  });
  test('sends X-ReviewMD and same-origin credentials', async () => {
    let seen: RequestInit | undefined;
    await readSession((async (_u: unknown, init?: RequestInit) => { seen = init; return json(401, {}); }) as typeof fetch);
    expect(new Headers(seen?.headers).get('x-reviewmd')).toBe('1');
    expect(seen?.credentials).toBe('same-origin');
  });
});

describe('readConfig', () => {
  test('githubApp true only when the answer says exactly true', async () => {
    expect(await readConfig((async () => json(200, { githubApp: true, appSlug: 's', vaultOrigin: 'v' })) as typeof fetch)).toEqual({ githubApp: true, appSlug: 's' });
    expect(await readConfig((async () => json(200, { githubApp: false })) as typeof fetch)).toEqual({ githubApp: false, appSlug: null });
    expect(await readConfig((async () => json(200, { githubApp: 'yes' })) as typeof fetch)).toEqual({ githubApp: false, appSlug: null });
  });
  test('a failing request, bad status or bad body hides it', async () => {
    expect(await readConfig((async () => { throw new TypeError('offline'); }) as typeof fetch)).toEqual({ githubApp: false, appSlug: null });
    expect(await readConfig((async () => json(500, { githubApp: true })) as typeof fetch)).toEqual({ githubApp: false, appSlug: null });
    expect(await readConfig((async () => new Response('x')) as typeof fetch)).toEqual({ githubApp: false, appSlug: null });
  });
});

describe('sign-in notices', () => {
  test.each(['cancelled', 'expired', 'failed', 'unavailable', 'busy'])('%s has a plain sentence', (code) => {
    const m = signinNotice(code)!;
    expect(m).toMatch(/\w/);
    expect(m).not.toMatch(/PAT|OAuth|hunk/);
  });
  test('unknown values are ignored', () => {
    for (const v of ['', 'CANCELLED', 'x', '<script>', null, 'constructor', '__proto__']) expect(signinNotice(v)).toBeNull();
  });
  test('the param is removed, keeping path and hash', () => {
    history.replaceState(null, '', '/?signin=failed#/a/b/pull/1');
    expect(stripSigninParam()).toBe('failed');
    expect(location.search).toBe('');
    expect(location.pathname).toBe('/');
    expect(location.hash).toBe('#/a/b/pull/1');
    history.replaceState(null, '', '/?x=1&signin=busy#h');
    stripSigninParam();
    expect(location.search).toBe('?x=1');
    expect(location.hash).toBe('#h');
    history.replaceState(null, '', '/');
    expect(stripSigninParam()).toBeNull();
  });
  test('an unknown value is still removed from the address', () => {
    history.replaceState(null, '', '/?signin=weird#h');
    expect(signinNotice(stripSigninParam())).toBeNull();
    expect(location.search).toBe('');
  });
});

describe('sign out', () => {
  test('user keys: gh:<uid> in worker mode, vault in vault mode', () => {
    expect(userKeyFor('worker', 42)).toBe('gh:42');
    expect(userKeyFor('vault')).toBe('vault');
  });

  test('clearing removes that user\'s recent PRs and prefs only', () => {
    RecentPrs.add('gh:1', { owner: 'a', repo: 'b', number: 1 });
    RecentPrs.add('gh:2', { owner: 'a', repo: 'b', number: 2 });
    setPrefs('gh:1', { showResolved: true });
    setPrefs('gh:2', { showResolved: true });
    localStorage.setItem('rmd:theme', 'dark');
    // The poller's back-off times name the PR (use-pull-request keys them `<user>|<pr>`).
    localStorage.setItem('rmd-poll-wait:gh:1|acme/docs#7', '123');
    localStorage.setItem('rmd-poll-wait:gh:12|acme/docs#7', '123');
    localStorage.setItem('rmd-poll-wait:gh:2|acme/docs#7', '123');
    localStorage.setItem('rmd-poll-wait:anon|acme/docs#7', '123');
    // F-15: comment text kept in this tab for the composers and the Submit summary.
    sessionStorage.setItem('rmd:kept:gh:1|acme/docs#7|summary', JSON.stringify({ text: 'Looks good' }));
    sessionStorage.setItem('rmd:kept:gh:12|acme/docs#7|summary', JSON.stringify({ text: 'Someone else' }));
    clearUserData('gh:1');
    expect(sessionStorage.getItem('rmd:kept:gh:1|acme/docs#7|summary')).toBeNull();
    expect(sessionStorage.getItem('rmd:kept:gh:12|acme/docs#7|summary')).not.toBeNull();
    expect(localStorage.getItem('rmd-poll-wait:gh:1|acme/docs#7')).toBeNull();
    expect(localStorage.getItem('rmd-poll-wait:gh:12|acme/docs#7')).toBe('123');
    expect(localStorage.getItem('rmd-poll-wait:gh:2|acme/docs#7')).toBe('123');
    expect(localStorage.getItem('rmd-poll-wait:anon|acme/docs#7')).toBeNull();
    expect(RecentPrs.list('gh:1')).toEqual([]);
    expect(localStorage.getItem('rmd:prefs:gh:1')).toBeNull();
    expect(getPrefs('gh:1')).toEqual({ showResolved: false });
    expect(RecentPrs.list('gh:2')).toHaveLength(1);
    expect(localStorage.getItem('rmd:prefs:gh:2')).not.toBeNull();
    expect(localStorage.getItem('rmd:theme')).toBe('dark'); // device-level: survives sign-out
  });

  test('clearing never throws when storage is denied (a localStorage getter that throws SecurityError)', () => {
    const own = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('The operation is insecure.', 'SecurityError'); },
    });
    try {
      expect(() => clearUserData('gh:1')).not.toThrow();
      expect(() => clearUserData('vault')).not.toThrow();
    } finally {
      if (own) Object.defineProperty(globalThis, 'localStorage', own);
      else delete (globalThis as { localStorage?: Storage }).localStorage;
    }
    localStorage.setItem('rmd:theme', 'dark');
    expect(localStorage.getItem('rmd:theme')).toBe('dark'); // storage is back for the other tests
  });

  test('worker sign out POSTs the logout route with X-ReviewMD; everywhere uses its own route and names the account', async () => {
    const seen: Array<{ url: string; method?: string; h: Headers }> = [];
    const f = (async (u: string, init?: RequestInit) => {
      seen.push({ url: u, method: init?.method, h: new Headers(init?.headers) });
      return u === '/api/auth/logout' ? new Response(null, { status: 204 }) : Response.json({ revoked: true });
    }) as typeof fetch;
    expect(await sendSignOut('logout', f)).toBe('done');
    expect(await sendSignOut('logout-everywhere', f, 7)).toBe('done');
    expect(seen.map((s) => [s.url, s.method])).toEqual([['/api/auth/logout', 'POST'], ['/api/auth/logout-everywhere', 'POST']]);
    expect(seen[0]!.h.get('x-reviewmd')).toBe('1');
    expect(seen[1]!.h.get('x-rmd-uid')).toBe('7');
  });

  test('a failed request reports unreachable (the caller still clears local data)', async () => {
    expect(await sendSignOut('logout', (async () => { throw new TypeError('x'); }) as typeof fetch)).toBe('unreachable');
    expect(await sendSignOut('logout', (async () => new Response(null, { status: 500 })) as typeof fetch)).toBe('unreachable');
    expect(await sendSignOut('logout-everywhere', (async () => new Response(null, { status: 503 })) as typeof fetch)).toBe('unreachable');
  });

  test('"Sign out everywhere" is done only when the Worker says GitHub removed the access (F-7)', async () => {
    const answer = (res: () => Response) => (async () => res()) as typeof fetch;
    expect(await sendSignOut('logout-everywhere', answer(() => Response.json({ revoked: false })))).toBe('not_revoked');
    for (const odd of [() => Response.json({}), () => Response.json({ revoked: 'yes' }), () => new Response('not json'), () => new Response(null, { status: 204 })]) {
      expect(await sendSignOut('logout-everywhere', answer(odd))).toBe('not_revoked');
    }
    expect(await sendSignOut('logout-everywhere', answer(() => Response.json({ revoked: true })))).toBe('done');
  });
});

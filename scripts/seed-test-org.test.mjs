import { Buffer } from 'node:buffer';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { assertWriteAllowed, fixtureRepos, guideContent, parseArgs, pickOwnerToken, seed, specContent, toBase64 } from './seed-test-org.mjs';

describe('parseArgs', () => {
  test('reads org, owner user and machine', () => {
    expect(parseArgs(['--org', 'reviewmd-test-x', '--owner-user', 'jane', '--machine', 'jane-bot'])).toEqual({
      org: 'reviewmd-test-x', ownerUser: 'jane', machine: 'jane-bot',
    });
  });
  test('owner user and machine are optional', () => {
    expect(parseArgs(['--org', 'o'])).toEqual({ org: 'o', ownerUser: null, machine: null });
  });
  test('rejects a missing org, a missing value, unknown flags and bad names', () => {
    expect(() => parseArgs([])).toThrow(/--org is required/);
    expect(() => parseArgs(['--org'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--org', '--machine', 'x'])).toThrow(/needs a value/);
    expect(() => parseArgs(['--org', 'o', '--token', 'abc'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--org', 'a/b'])).toThrow(/not a valid GitHub name/);
  });
});

describe('fixture content', () => {
  test('guide.md uses CRLF on every line and no bare LF', () => {
    for (const changed of [false, true]) {
      const text = guideContent(changed);
      const bytes = Buffer.from(text, 'utf8');
      const lf = [...bytes].filter((b) => b === 0x0a).length;
      const crlf = text.split('\r\n').length - 1;
      expect(lf).toBe(crlf);
      expect(crlf).toBeGreaterThan(5);
      expect(text.endsWith('\r\n')).toBe(true);
      expect(text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    }
  });
  test('spec.md is LF only, has one-line paragraphs and a fenced code block', () => {
    for (const changed of [false, true]) {
      const text = specContent(changed);
      expect(text).not.toContain('\r');
      expect(text).toMatch(/^```js\nconst answer = 42;\n```$/m);
      expect(text.split('\n')[2]).toMatch(/^The first paragraph .{40,}$/);
    }
  });
  test('the changed versions differ from the base on some lines but not all', () => {
    for (const [a, b] of [[guideContent(false), guideContent(true)], [specContent(false), specContent(true)]]) {
      const sep = a.includes('\r\n') ? '\r\n' : '\n';
      const x = a.split(sep);
      const y = b.split(sep);
      expect(y.length).toBe(x.length);
      const diff = x.filter((line, i) => line !== y[i]).length;
      expect(diff).toBeGreaterThan(0);
      expect(diff).toBeLessThan(x.length);
    }
  });
  test('base64 keeps the CR bytes', () => {
    expect(Buffer.from(toBase64('a\r\nb'), 'base64')).toEqual(Buffer.from([0x61, 0x0d, 0x0a, 0x62]));
  });
});

describe('fixtureRepos', () => {
  test('one personal private repo, two private org repos, one public org repo with a fork row', () => {
    const repos = fixtureRepos('the-org', 'jane');
    expect(repos.map((r) => `${r.owner}/${r.name}:${r.visibility}`)).toEqual([
      'jane/rmd-own:private', 'the-org/rmd-org:private', 'the-org/rmd-collab:private', 'the-org/rmd-public:public',
    ]);
    expect(repos.find((r) => r.personal)?.name).toBe('rmd-own');
    expect(repos.find((r) => r.collaborator)?.name).toBe('rmd-collab');
    expect(repos.find((r) => r.fork)?.name).toBe('rmd-public');
  });
});

describe('pickOwnerToken (I1)', () => {
  test('classic first, fine-grained as the fallback, null when neither is set', () => {
    expect(pickOwnerToken({ RMD_TEST_OWNER_FG_TOKEN: 'fg', RMD_TEST_OWNER_CLASSIC_TOKEN: 'classic' })).toBe('classic');
    expect(pickOwnerToken({ RMD_TEST_OWNER_FG_TOKEN: 'fg' })).toBe('fg');
    expect(pickOwnerToken({ RMD_TEST_OWNER_CLASSIC_TOKEN: 'classic' })).toBe('classic');
    expect(pickOwnerToken({})).toBeNull();
  });
});

const reply = (status, body, headers = {}) => new globalThis.Response(JSON.stringify(body), { status, headers });

describe('seed with a stubbed fetch', () => {
  afterEach(() => vi.unstubAllGlobals());

  test('M4: --owner-user must equal the token\'s own login; nothing is written when it does not', async () => {
    const f = vi.fn(async (url) => (String(url).endsWith('/user') ? reply(200, { login: 'bob' }) : reply(500, {})));
    vi.stubGlobal('fetch', f);
    await expect(seed({ org: 'o', ownerUser: 'alice', machine: null, ownerToken: 'tok', machineToken: null, log: () => {} }))
      .rejects.toThrow(/--owner-user alice does not match.*bob/);
    expect(f).toHaveBeenCalledTimes(1);
  });

  test('M4: a matching login (any case) goes on to the fixtures', async () => {
    const f = vi.fn(async (url) => (String(url).endsWith('/user') ? reply(200, { login: 'Alice' }) : reply(500, {})));
    vi.stubGlobal('fetch', f);
    await expect(seed({ org: 'o', ownerUser: 'alice', machine: null, ownerToken: 'tok', machineToken: null, log: () => {} }))
      .rejects.toThrow(/Looking up Alice\/rmd-own failed/);
  });

  test('a 403 names the permission GitHub says is missing, and never the token', async () => {
    const f = vi.fn(async (url, init) => {
      const u = String(url);
      if (u.endsWith('/user')) return reply(200, { login: 'alice' });
      if (init.method === 'POST') return reply(403, { message: 'Resource not accessible by personal access token' }, { 'x-accepted-github-permissions': 'administration=write' });
      return reply(404, { message: 'Not Found' });
    });
    vi.stubGlobal('fetch', f);
    const err = await seed({ org: 'o', ownerUser: 'alice', machine: null, ownerToken: 'ghp_supersecret', machineToken: null, log: () => {} }).catch((e) => e);
    expect(err.message).toMatch(/HTTP 403/);
    expect(err.message).toContain('administration=write');
    expect(err.message).not.toContain('ghp_supersecret');
  });
});

describe('assertWriteAllowed (M1)', () => {
  const policy = { org: 'the-org', login: 'jane', machine: 'bot', forkOk: () => false };
  test('reads are never blocked', () => {
    expect(() => assertWriteAllowed('GET', '/repos/anyone/anything', policy)).not.toThrow();
  });
  test('writes to the org, to <login>/rmd-own, and the account-level calls pass', () => {
    expect(() => assertWriteAllowed('PUT', '/repos/the-org/rmd-org/contents/docs/spec.md', policy)).not.toThrow();
    expect(() => assertWriteAllowed('POST', '/repos/Jane/rmd-own/git/refs', policy)).not.toThrow();
    expect(() => assertWriteAllowed('POST', '/user/repos', policy)).not.toThrow();
    expect(() => assertWriteAllowed('PATCH', '/user/repository_invitations/5', policy)).not.toThrow();
  });
  test('writes elsewhere are refused', () => {
    expect(() => assertWriteAllowed('PUT', '/repos/mallory/rmd-own/contents/x', policy)).toThrow(/will not write to mallory\/rmd-own/);
    expect(() => assertWriteAllowed('POST', '/repos/jane/other/git/refs', policy)).toThrow(/will not write/);
    expect(() => assertWriteAllowed('POST', '/gists', policy)).toThrow(/will not write/);
  });
  test('the machine fork is writable only once its parent has been verified', () => {
    expect(() => assertWriteAllowed('PUT', '/repos/bot/rmd-public/contents/x', policy)).toThrow(/will not write/);
    expect(() => assertWriteAllowed('PUT', '/repos/bot/rmd-public/contents/x', { ...policy, forkOk: () => true })).not.toThrow();
    expect(() => assertWriteAllowed('PUT', '/repos/bot/other/contents/x', { ...policy, forkOk: () => true })).toThrow(/will not write/);
  });
});

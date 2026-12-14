import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { buildManifest, checklist, parseArgs, renderDevVars, writeDevVars, USER_AGENT as setupUserAgent } from './setup-github-app.mjs';
import { USER_AGENT } from './user-agent.mjs';

describe('parseArgs', () => {
  test('dev with a url', () => {
    expect(parseArgs(['--dev', '--url', 'http://localhost:5173/'])).toEqual({
      mode: 'dev',
      origin: 'http://localhost:5173',
      name: 'Review-MD',
    });
  });
  test('prod needs https; custom name', () => {
    expect(parseArgs(['--prod', '--url', 'https://r.example', '--name', 'RMD2']).name).toBe('RMD2');
    expect(() => parseArgs(['--prod', '--url', 'http://r.example'])).toThrow(/https/);
  });
  test('rejects missing or conflicting arguments', () => {
    expect(() => parseArgs(['--url', 'https://x.example'])).toThrow(/--dev or --prod/);
    expect(() => parseArgs(['--dev'])).toThrow(/--url/);
    expect(() => parseArgs(['--dev', '--prod', '--url', 'https://x.example'])).toThrow();
    expect(() => parseArgs(['--dev', '--url', 'nope'])).toThrow();
    expect(() => parseArgs(['--bogus'])).toThrow(/Unknown/);
  });
});

describe('buildManifest', () => {
  const base = { origin: 'https://r.example', redirectUrl: 'http://127.0.0.1:9/done' };
  test('public app, minimal permissions, no events, no webhook', () => {
    const m = buildManifest({ mode: 'prod', ...base });
    expect(m.public).toBe(true);
    expect(m.default_permissions).toEqual({ contents: 'write', pull_requests: 'write', metadata: 'read' });
    expect(m.default_events).toEqual([]);
    // No webhook at all: GitHub checks a webhook address even when it is switched off, and refuses localhost.
    expect('hook_attributes' in m).toBe(false);
    expect(m.request_oauth_on_install).toBe(false);
    expect(m.callback_urls).toEqual(['https://r.example/api/auth/callback']);
    expect(m.redirect_url).toBe(base.redirectUrl);
  });
  test('a local dev address never puts a localhost address where GitHub checks it is public', () => {
    const m = buildManifest({ mode: 'dev', origin: 'http://localhost:5173', redirectUrl: 'http://127.0.0.1:9/done' });
    expect(m.hook_attributes).toBeUndefined();
    expect(JSON.stringify(m)).not.toMatch(/hook/);
  });
  test('dev adds the localhost callback once', () => {
    expect(buildManifest({ mode: 'dev', ...base }).callback_urls).toEqual([
      'https://r.example/api/auth/callback',
      'http://localhost:5173/api/auth/callback',
    ]);
    expect(buildManifest({ mode: 'dev', origin: 'http://localhost:5173', redirectUrl: 'x' }).callback_urls).toEqual([
      'http://localhost:5173/api/auth/callback',
    ]);
  });
});

describe('renderDevVars', () => {
  test('creates a file', () => {
    expect(renderDevVars('', { A: '1', B: '2' })).toBe('A=1\nB=2\n');
  });
  test('replaces known keys, keeps comments and unrelated lines, appends new ones', () => {
    const existing = '# note\nA=old\nOTHER=keep\nB=\r\n';
    expect(renderDevVars(existing, { A: 'new', B: 'b', C: 'c' })).toBe('# note\nA=new\nOTHER=keep\nB=b\nC=c\n');
  });
});

describe('checklist', () => {
  test('mentions device flow only for dev', () => {
    expect(checklist('dev')).toMatch(/Device Flow/);
    expect(checklist('prod')).not.toMatch(/Device Flow/);
    expect(checklist('prod')).toMatch(/Expiring user authorization tokens/);
  });
});

describe('writeDevVars', () => {
  test('writes with owner-only file mode 0o600', () => {
    const calls = [];
    writeDevVars('/x/.dev.vars', 'A=1\n', (...a) => calls.push(a));
    expect(calls).toEqual([['/x/.dev.vars', 'A=1\n', { mode: 0o600 }]]);
  });
});

describe('USER_AGENT', () => {
  test('is Review-MD/<package.json version> in both scripts', async () => {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    expect(USER_AGENT).toBe(`Review-MD/${version}`);
    expect(setupUserAgent).toBe(USER_AGENT);
  });
});

import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { DEFAULT_ORIGINS, resolveOrigins } from './default-origins.mjs';
import { resolveOrigins as viaWriteHeaders } from './write-headers.mjs';
import { checkDeployEnv } from './deploy.mjs';

describe('default origins (R60, I2)', () => {
  test('one source of defaults', () => {
    expect(DEFAULT_ORIGINS).toEqual({ APP_ORIGIN: 'http://localhost:5173', VAULT_ORIGIN: 'http://localhost:5174' });
    expect(viaWriteHeaders).toBe(resolveOrigins);
  });
  test('the vault config resolves the app origin with and without the variable', () => {
    expect(resolveOrigins({}).APP_ORIGIN).toBe('http://localhost:5173');
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: '' }).APP_ORIGIN).toBe('http://localhost:5173');
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: 'https://app.example' }).APP_ORIGIN).toBe('https://app.example');
  });
  test('vault/vite.config.ts takes its origin from the shared module, not an empty default', () => {
    const src = readFileSync(new URL('../vault/vite.config.ts', import.meta.url), 'utf8');
    expect(src).toContain("scripts/default-origins.mjs");
    expect(src).toContain('resolveOrigins');
    expect(src).not.toMatch(/\?\? ''/);
  });
});

describe('checkDeployEnv (I2)', () => {
  const good = { REVIEWMD_APP_ORIGIN: 'https://app.example.com', REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com' };
  test('accepts real https origins', () => expect(checkDeployEnv(good)).toEqual([]));
  test.each([
    ['unset app', { ...good, REVIEWMD_APP_ORIGIN: undefined }],
    ['unset vault', { ...good, REVIEWMD_VAULT_ORIGIN: undefined }],
    ['empty app', { ...good, REVIEWMD_APP_ORIGIN: '' }],
    ['http app', { ...good, REVIEWMD_APP_ORIGIN: 'http://app.example.com' }],
    ['http vault', { ...good, REVIEWMD_VAULT_ORIGIN: 'http://vault.example.com' }],
    ['localhost app', { ...good, REVIEWMD_APP_ORIGIN: 'https://localhost:5173' }],
    ['localhost vault', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://localhost' }],
    ['subdomain of localhost', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://a.localhost' }],
    ['127.0.0.1', { ...good, REVIEWMD_APP_ORIGIN: 'https://127.0.0.1' }],
    ['ipv6 loopback', { ...good, REVIEWMD_APP_ORIGIN: 'https://[::1]' }],
    ['not a url', { ...good, REVIEWMD_APP_ORIGIN: 'app.example.com' }],
  ])('refuses %s with a plain message', (_n, env) => {
    const problems = checkDeployEnv(env);
    expect(problems.length).toBeGreaterThan(0);
    for (const p of problems) expect(p).not.toMatch(/PAT|OAuth|hunk/);
  });
});

describe('an origin is only a scheme and a host (F-32)', () => {
  const good = { REVIEWMD_APP_ORIGIN: 'https://app.example.com', REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com' };
  test.each([
    ['a path on the app', { ...good, REVIEWMD_APP_ORIGIN: 'https://reviewmd.example.com/app' }, 'REVIEWMD_APP_ORIGIN'],
    ['a path on the vault', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com/keys.html' }, 'REVIEWMD_VAULT_ORIGIN'],
    ['a query', { ...good, REVIEWMD_APP_ORIGIN: 'https://app.example.com/?x=1' }, 'REVIEWMD_APP_ORIGIN'],
    ['an empty query', { ...good, REVIEWMD_APP_ORIGIN: 'https://app.example.com?' }, 'REVIEWMD_APP_ORIGIN'],
    ['a fragment', { ...good, REVIEWMD_APP_ORIGIN: 'https://app.example.com/#/a' }, 'REVIEWMD_APP_ORIGIN'],
    ['a user name', { ...good, REVIEWMD_VAULT_ORIGIN: 'https://me@vault.example.com' }, 'REVIEWMD_VAULT_ORIGIN'],
  ])('refuses %s, naming the variable', (_n, env, name) => {
    const problems = checkDeployEnv(env);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(name);
    expect(problems[0]).not.toMatch(/PAT|OAuth|hunk/);
  });

  test('accepts a trailing slash, an upper-case host and a port', () => {
    expect(checkDeployEnv({ REVIEWMD_APP_ORIGIN: 'https://App.Example.com/', REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com:8443' })).toEqual([]);
  });

  test('the origins every build and deploy uses are the bare origins: no trailing slash, lower-case host', () => {
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: 'https://App.Example.com/', REVIEWMD_VAULT_ORIGIN: 'https://vault.example.com:443/' }))
      .toEqual({ APP_ORIGIN: 'https://app.example.com', VAULT_ORIGIN: 'https://vault.example.com' });
    expect(resolveOrigins({ REVIEWMD_APP_ORIGIN: 'http://localhost:5273' }).APP_ORIGIN).toBe('http://localhost:5273');
  });

  test('deploy.mjs hands wrangler the origins from resolveOrigins, not the raw variables', () => {
    const src = readFileSync(new URL('./deploy.mjs', import.meta.url), 'utf8');
    expect(src).toContain('resolveOrigins(');
    expect(src).not.toMatch(/process\.env\.REVIEWMD_(APP|VAULT)_ORIGIN\.replace/);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { renderHeaders } from './write-headers.mjs';

const vars = { APP_ORIGIN: 'https://app.example', VAULT_ORIGIN: 'https://vault.example' };
const template = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');

describe('renderHeaders', () => {
  test('renders app CSP with frame-src vault origin and script-src /assets/ path', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    expect(out).not.toContain('{{');
    expect(out).toContain("frame-src 'self' https://vault.example");
    expect(out).toContain('script-src https://app.example/assets/');
    expect(out).toContain("frame-ancestors 'none'");
    expect(out).toMatch(/\/sandbox\/\*[\s\S]*! Cross-Origin-Resource-Policy/);
  });

  test('R91/R117: the app policy lets the parse Worker policy (reviewmd-worker) and the sanitizer\'s inert-parse policy (reviewmd-inert) through Trusted Types, and nothing else new', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    expect(out).toMatch(/trusted-types reviewmd-worker reviewmd-inert dompurify ProseMirrorClipboard\r?\n/);
  });

  test('N8: no policy name the app never creates is allowed (reviewmd-html is gone)', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    expect(out).not.toContain('reviewmd-html');
  });

  test('renders vault CSP with frame-ancestors set to the app origin', () => {
    const out = renderHeaders(template('../vault/public/_headers.template'), vars);
    expect(out).toContain('frame-ancestors https://app.example');
    expect(out).toContain("default-src 'none'");
    expect(out).toContain('connect-src https://api.github.com');
  });

  test('throws when a rendered line exceeds 2000 characters', () => {
    const long = `/*\n  Content-Security-Policy: ${'a'.repeat(2000)}{{APP_ORIGIN}}\n`;
    expect(() => renderHeaders(long, vars)).toThrow(/2000/);
  });

  test('throws on an unknown placeholder', () => {
    expect(() => renderHeaders('/*\n  X: {{NOPE}}\n', vars)).toThrow(/NOPE/);
  });
});

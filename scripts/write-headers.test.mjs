import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import { renderHeaders } from './write-headers.mjs';

const vars = { APP_ORIGIN: 'https://app.example', VAULT_ORIGIN: 'https://vault.example' };
const template = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sandboxRule = () => renderHeaders(template('../public/_headers.template'), vars)
  .split(/\r?\n\r?\n/).find((rule) => rule.split(/\r?\n/, 1)[0] === '/sandbox/*')
  ?.trimEnd().split(/\r?\n/).slice(1).map((line) => line.trim());

describe('renderHeaders', () => {
  test('renders app CSP with frame-src vault origin and script-src /assets/ path', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    expect(out).not.toContain('{{');
    expect(out).toContain("frame-src 'self' https://vault.example");
    expect(out).toContain('script-src https://app.example/assets/');
    expect(out).toContain("frame-ancestors 'none'");
  });

  test('renders the sandbox CSP and removes the inherited app headers', () => {
    expect(sandboxRule()).toEqual([
      '! Content-Security-Policy',
      '! Content-Security-Policy-Report-Only',
      '! Cross-Origin-Resource-Policy',
      "Content-Security-Policy: sandbox allow-scripts; default-src 'none'; script-src https://app.example/sandbox/; style-src 'unsafe-inline'; img-src data:; font-src https://app.example/sandbox/; connect-src 'none'; frame-ancestors https://app.example",
    ]);
  });

  test('the sandbox is opaque and allows no Worker URL it can load', () => {
    const prefix = 'Content-Security-Policy: ';
    const csp = sandboxRule()?.find((line) => line.startsWith(prefix))?.slice(prefix.length);
    const directives = new Map(csp?.split(';').map((directive) => {
      const [name, ...values] = directive.trim().split(/\s+/);
      return [name, values];
    }));
    expect(directives.get('default-src')).toEqual(["'none'"]);
    expect(directives.has('worker-src')).toBe(false);
    expect(directives.has('child-src')).toBe(false);
    // Workers fall back to script-src. This URL is cross-origin for the opaque frame, and blob: and data: are excluded.
    expect(directives.get('sandbox')).toEqual(['allow-scripts']);
    expect(directives.get('script-src')).toEqual([`${vars.APP_ORIGIN}/sandbox/`]);
  });

  test('R91/R117: the app policy lets the parse Worker policy (reviewmd-worker) and the sanitizer\'s inert-parse policy (reviewmd-inert) through Trusted Types, and nothing else new', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    expect(out).toMatch(/trusted-types reviewmd-worker reviewmd-inert dompurify ProseMirrorClipboard;/);
  });

  test('both app policies report to the app endpoint', () => {
    const out = renderHeaders(template('../public/_headers.template'), vars);
    const app = out.split(/\r?\n\r?\n/)[0];
    const endpoint = `${vars.APP_ORIGIN}/api/csp-report`;
    expect(app).toContain(`Reporting-Endpoints: csp="${endpoint}"`);
    for (const header of ['Content-Security-Policy', 'Content-Security-Policy-Report-Only']) {
      expect(app.split(/\r?\n/).find((line) => line.trimStart().startsWith(`${header}:`)))
        .toContain(`; report-to csp; report-uri ${endpoint}`);
    }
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

  test('F-26: the Keys page may not be framed by anyone, and the gateway frame page still only by the app', () => {
    const rules = renderHeaders(template('../vault/public/_headers.template'), vars).split(/\r?\n\r?\n/)
      .map((rule) => rule.trimEnd().split(/\r?\n/).map((line) => line.trim()));
    const all = rules.find((r) => r[0] === '/*');
    const keys = rules.find((r) => r[0] === '/keys.html');
    const csp = (r) => r.filter((line) => line.startsWith('Content-Security-Policy: '));
    // Everything else on the vault (gateway.html and its script) keeps the app as its only allowed parent.
    expect(csp(all)).toHaveLength(1);
    expect(csp(all)[0]).toMatch(/; frame-ancestors https:\/\/app\.example$/);
    // The Keys page: the inherited policy is detached first, so one policy applies, not two.
    expect(keys.slice(1)).toEqual([
      '! Content-Security-Policy',
      csp(all)[0].replace('frame-ancestors https://app.example', "frame-ancestors 'none'"),
      'X-Frame-Options: DENY',
    ]);
    expect(keys.join('\n')).not.toContain('app.example');
  });

  test('throws when a rendered line exceeds 2000 characters', () => {
    const long = `/*\n  Content-Security-Policy: ${'a'.repeat(2000)}{{APP_ORIGIN}}\n`;
    expect(() => renderHeaders(long, vars)).toThrow(/2000/);
  });

  test('throws on an unknown placeholder', () => {
    expect(() => renderHeaders('/*\n  X: {{NOPE}}\n', vars)).toThrow(/NOPE/);
  });
});

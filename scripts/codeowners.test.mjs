import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// F-28, spec 9.1(14): CODEOWNERS covers the renderer, CSP, auth, gateway and vault code, and the supply chain. Each path
// below is a file that sets a security boundary; a pull request changing it must wait for the owner.
const OWNER = '@tacomaboy';
const root = fileURLToPath(new URL('..', import.meta.url));
const text = readFileSync(`${root}/.github/CODEOWNERS`, 'utf8');

/** `[pattern, owners]` per rule, in file order (the last matching rule wins, as on GitHub). */
const rules = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !line.startsWith('#'))
  .map((line) => { const [pattern, ...owners] = line.split(/\s+/); return [pattern, owners]; });

/** GitHub's CODEOWNERS matching for the shapes this file uses: `dir/`, `/dir/`, `/file`, `file`. */
function matches(pattern, path) {
  const anchored = pattern.startsWith('/');
  const p = anchored ? pattern.slice(1) : pattern;
  if (p.includes('*')) throw new Error(`no glob support needed here: ${pattern}`);
  if (p.endsWith('/')) return anchored ? path.startsWith(p) : path.startsWith(p) || path.includes(`/${p}`);
  return anchored ? path === p : path === p || path.endsWith(`/${p}`);
}

const ownersOf = (path) => rules.filter(([pattern]) => matches(pattern, path)).at(-1)?.[1] ?? [];

const SECURITY_PATHS = [
  'shared/gateway/execute.ts',
  'worker/index.ts',
  'vault/src/gateway-frame.ts',
  'vault/public/_headers.template',
  'vault/wrangler.jsonc',
  'sandbox/mermaid-sandbox.ts',
  'src/doc/sanitize.ts',
  'src/doc/trusted.ts',
  'src/gateway/vault-client.ts', // sets the vault frame's sandbox and referrer attributes
  'src/gateway/worker-gateway.ts',
  'src/auth/session.ts',
  'src/mermaid/frame-manager.ts', // sandbox="allow-scripts"
  'src/review/ThreadCard.tsx', // puts sanitized comment HTML into the page
  'scripts/write-headers.mjs',
  'scripts/deploy.mjs',
  'scripts/check-deploy.mjs',
  'public/_headers.template',
  'wrangler.jsonc',
  '.npmrc',
  'package.json',
  'package-lock.json',
  '.github/workflows/ci.yml',
  '.github/workflows/contract.yml',
  '.github/dependabot.yml',
  '.github/CODEOWNERS',
];

describe('CODEOWNERS (F-28)', () => {
  test.each(SECURITY_PATHS)('%s needs the owner\'s review', (path) => {
    expect(existsSync(`${root}/${path}`), `${path} exists`).toBe(true);
    expect(ownersOf(path)).toEqual([OWNER]);
  });

  test('every rule names the owner and nobody else', () => {
    expect(rules.length).toBeGreaterThan(0);
    for (const [pattern, owners] of rules) expect(owners, pattern).toEqual([OWNER]);
  });

  test('the matcher reads anchored and unanchored rules as GitHub does', () => {
    expect(matches('/wrangler.jsonc', 'wrangler.jsonc')).toBe(true);
    expect(matches('/wrangler.jsonc', 'vault/wrangler.jsonc')).toBe(false);
    expect(matches('src/doc/', 'src/doc/x.ts')).toBe(true);
    expect(matches('src/doc/', 'src/docs/x.ts')).toBe(false);
    expect(matches('/.github/', '.github/CODEOWNERS')).toBe(true);
  });
});

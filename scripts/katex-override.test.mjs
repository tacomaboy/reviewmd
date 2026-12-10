import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

// R88: katex only reaches us through micromark-extension-math's HTML extension, which Review-MD never uses.
// It is pinned to a patched release (the advisory covers 0.11.0 to 0.18.1) so `npm audit --omit=dev` is clean.
const read = (p) => JSON.parse(readFileSync(fileURLToPath(new URL(p, import.meta.url)), 'utf8'));

describe('katex override', () => {
  test('package.json pins katex to an exact patched version and the lockfile installs it', () => {
    const pkg = read('../package.json');
    const pinned = pkg.overrides?.katex;
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    const [maj, min] = pinned.split('.').map(Number);
    expect(maj > 0 || min >= 19).toBe(true); // newer than the vulnerable 0.18.1
    expect(read('../package-lock.json').packages['node_modules/katex'].version).toBe(pinned);
    expect(pkg.dependencies['remark-math']).toBe('6.0.0');
  });
});

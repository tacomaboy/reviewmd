// @vitest-environment jsdom
// Task 17: the SVG sanitizer is a second DOMPurify instance. Left alone it would create a second `dompurify` Trusted Types
// policy (a duplicate name, refused where Trusted Types are enforced). It is given the existing inert policy instead, so
// the page's policy names stay exactly reviewmd-worker, reviewmd-inert, dompurify (and ProseMirror's clipboard).
// The browser half of this check is in test/e2e/images.spec.ts, with Trusted Types enforced.
import { afterAll, beforeAll, expect, test, vi } from 'vitest';

const created: string[] = [];
beforeAll(() => {
  const names = new Set<string>();
  (window as unknown as { trustedTypes: unknown }).trustedTypes = {
    createPolicy(name: string, rules: { createHTML?: (s: string) => string; createScriptURL?: (s: string) => string }) {
      created.push(name);
      if (names.has(name)) throw new TypeError(`duplicate policy ${name}`); // as enforced Trusted Types do (no 'allow-duplicates')
      names.add(name);
      return {
        createHTML: (s: string) => { if (!rules.createHTML) throw new TypeError('no createHTML'); return rules.createHTML(s); },
        createScriptURL: (s: string) => { if (!rules.createScriptURL) throw new TypeError('no createScriptURL'); return rules.createScriptURL(s); },
      };
    },
  };
  vi.resetModules();
});
afterAll(() => { delete (window as unknown as { trustedTypes?: unknown }).trustedTypes; });

test('the SVG sanitizer creates no Trusted Types policy of its own', async () => {
  const warn = vi.spyOn(console, 'warn');
  const { sanitizeHtml } = await import('./sanitize');
  const { svgToDataUrl } = await import('./images');
  expect(sanitizeHtml('<p>x</p>')).not.toBeNull();
  for (let i = 0; i < 3; i++) expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>')).not.toBeNull();
  expect(sanitizeHtml('<p>y</p>')).not.toBeNull();
  expect([...created].sort()).toEqual(['dompurify', 'reviewmd-inert']);
  expect(warn).not.toHaveBeenCalled();
});

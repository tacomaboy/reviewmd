/// <reference lib="dom" />
import { expect, test } from '@playwright/test';

// The real module Worker in a real browser (the dev server serves it as a module). The built app's /assets/ placement
// is checked by scripts/dist-clean.test.mjs and render.spec.ts.
test('guardParse in a browser: ordinary text is ok, a too-large file is refused unparsed, pathological nesting times out or fails closed', async ({ page }) => {
  await page.goto('/');
  const r = await page.evaluate(async () => {
    const specifier = '/src/doc/parse-guard.ts';
    const { guardParse } = await import(/* @vitest-ignore */ /* @vite-ignore */ specifier);
    const t = async (text: string) => { const t0 = performance.now(); const v = await guardParse(text); return { v, ms: performance.now() - t0 }; };
    return {
      ok: await t('# Title\n\nSome *text*.\n'),
      big: await t('a'.repeat(1_048_577)),
      nested: await t('> '.repeat(5000) + 'x'),
    };
  });
  expect(r.ok.v).toBe('ok');
  expect(r.big).toMatchObject({ v: 'too_large' });
  expect(r.big.ms).toBeLessThan(500);
  expect(r.nested.v).toBe('timeout');
  expect(r.nested.ms).toBeLessThan(5000);
});

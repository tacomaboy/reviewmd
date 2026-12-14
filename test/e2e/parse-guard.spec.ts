/// <reference lib="dom" />
import { expect, test } from '@playwright/test';
import { budget } from './budget';

// The real module Worker in a real browser (the dev server serves it as a module). The built app's /assets/ placement
// is checked by scripts/dist-clean.test.mjs and render.spec.ts.
test('guardParse in a browser: ordinary text is ok with a plan, a too-large file is refused unparsed, pathological nesting fails closed', async ({ page }) => {
  await page.goto('/');
  const r = await page.evaluate(async () => {
    const specifier = '/src/doc/parse-guard.ts';
    const { guardParse } = await import(/* @vitest-ignore */ /* @vite-ignore */ specifier);
    const t = async (text: string) => { const t0 = performance.now(); const v = await guardParse(text); return { v, ms: performance.now() - t0 }; };
    return {
      ok: await t('# Title\n\nSome *text*.\n\n```js\nconst x = 1;\n```\n'),
      big: await t('a'.repeat(1_048_577)),
      nested: await t('> '.repeat(5000) + 'x'),
      ini: await t('```ini\n' + 'a'.repeat(99_990) + '\n```\n'),
    };
  });
  expect(r.ok.v).toMatchObject({ status: 'ok', source: { syntax: true }, doc: { highlight: { classes: ['hljs-keyword', 'hljs-number'] } } });
  expect(r.big.v).toEqual({ status: 'too_large' });
  expect(r.big.ms).toBeLessThan(budget(500));
  // R254: each of these fails closed (R114); a larger stack (WebKit) parses it and refuses it as too complex.
  expect(['failed', 'timeout', 'too_complex']).toContain(r.nested.v.status);
  expect(r.nested.ms).toBeLessThan(budget(5000));
  // the sweep's single-token ini fence: never handed to the highlighter, so the Worker answers at once
  expect(r.ini.v).toMatchObject({ status: 'ok', doc: { highlight: { blocks: [null] } } });
});

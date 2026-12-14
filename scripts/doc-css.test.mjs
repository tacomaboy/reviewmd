// R108(b), R110: the document's CSS lays text out as GitHub does (overflow-wrap: break-word, not anywhere), and a raw HTML
// preview scrolls sideways inside its chip instead of clipping text GitHub shows, while still painting only inside its box.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';

const css = readFileSync(join(process.cwd(), 'src', 'doc', 'doc.css'), 'utf8');
const rule = (selector) => {
  const at = css.indexOf(`${selector} {`);
  expect(at, selector).toBeGreaterThanOrEqual(0);
  return css.slice(at, css.indexOf('}', at));
};

describe('doc.css', () => {
  test('text wraps as on GitHub: overflow-wrap is break-word, never anywhere', () => {
    expect(rule('.doc .ProseMirror')).toContain('overflow-wrap: break-word');
    expect(css).not.toMatch(/overflow-wrap:\s*anywhere/);
  });

  test('code and source blocks do not wrap words, as GitHub sets pre { word-wrap: normal } (a long line scrolls, cheaply)', () => {
    expect(rule('.rmd-code')).toContain('overflow-wrap: normal');
    expect(rule('.rmd-chip-body pre')).toContain('overflow-wrap: normal');
  });

  test('a chip\'s source block off screen is not laid out until it is near (its text stays in the page), so ten 50 KB sources cost nothing at open', () => {
    expect(rule('.rmd-chip-body pre')).toContain('content-visibility: auto');
    expect(rule('.rmd-chip-body pre')).toContain('contain-intrinsic-size: auto');
  });

  test('R126: the view that is not shown is put away with content-visibility, which keeps its layout; display: none is only the fallback where the browser has no content-visibility', () => {
    const r = rule('.doc .rmd-view-off');
    expect(r).toContain('content-visibility: hidden');
    expect(r).not.toMatch(/display:\s*none/);
    // a browser without content-visibility would otherwise show both views at once
    const fallback = /@supports not \(content-visibility: hidden\) \{\s*\.doc \.rmd-view-off \{ display: none; \}\s*\}/;
    expect(css).toMatch(fallback);
    expect(css.replace(fallback, '')).not.toMatch(/display:\s*none/);
  });

  test('a preview scrolls sideways inside its chip, painting and taking clicks only inside its box', () => {
    const r = rule(".rmd-chip [data-role='html-preview']");
    expect(r).toContain('overflow-x: auto');
    expect(r).toContain('contain: paint');
    expect(r).toContain('isolation: isolate');
    expect(r).not.toMatch(/overflow:\s*clip/);
  });
});

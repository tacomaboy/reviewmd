import { expect, test } from 'vitest';
import { isAllowedUrl, visibleControls } from './url';

test.each([
  ['docs/\u202Etxt.md', 'docs/⟪U+202E⟫txt.md'],
  ['docs/zero\u200Dwidth.md', 'docs/zero⟪U+200D⟫width.md'],
  ['\u0001\u200B\u2069', '⟪U+0001⟫⟪U+200B⟫⟪U+2069⟫'],
  ['docs/guide.md', 'docs/guide.md'],
  ['docs/עברית-العربية.md', 'docs/עברית-العربية.md'],
])('makes path controls visible in %j', (path, shown) => {
  expect(visibleControls(path)).toBe(shown);
});

test.each([
  '034F', '115F', '1160', '3164', 'FFA0', 'FFF9', 'FFFA', 'FFFB', 'E0000', 'E0041', 'E007F',
])('shows U+%s in paths and rejects it in URLs (R238)', (hex) => {
  const ch = String.fromCodePoint(Number.parseInt(hex, 16));
  const path = `docs/a${ch}b.md`;
  expect(visibleControls(path)).toBe(`docs/a⟪U+${hex}⟫b.md`);
  expect(isAllowedUrl(path, 'link')).toBe(false);
  expect(isAllowedUrl(path, 'image')).toBe(false);
});

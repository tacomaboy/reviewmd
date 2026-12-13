import { expect, test } from 'vitest';
import { visibleControls } from './url';

test.each([
  ['docs/\u202Etxt.md', 'docs/⟪U+202E⟫txt.md'],
  ['docs/zero\u200Dwidth.md', 'docs/zero⟪U+200D⟫width.md'],
  ['\u0001\u200B\u2069', '⟪U+0001⟫⟪U+200B⟫⟪U+2069⟫'],
  ['docs/guide.md', 'docs/guide.md'],
  ['docs/עברית-العربية.md', 'docs/עברית-العربية.md'],
])('makes path controls visible in %j', (path, shown) => {
  expect(visibleControls(path)).toBe(shown);
});

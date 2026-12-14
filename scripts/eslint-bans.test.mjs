import { ESLint } from 'eslint';
import { describe, expect, test } from 'vitest';

// R89: @milkdown/components (link tooltip), @milkdown/crepe and the emoji plugin are forbidden by the Global
// Constraints. @milkdown/components is installed anyway, as a dependency of @milkdown/kit, so lint keeps it out of source.
const eslint = new ESLint();
async function messages(code, filePath = 'src/lint-fixture.ts') {
  const [result] = await eslint.lintText(code, { filePath });
  return result.messages.filter((m) => m.ruleId === 'no-restricted-imports');
}

const BANNED = [
  '@milkdown/components',
  '@milkdown/components/link-tooltip',
  '@milkdown/kit/component',
  '@milkdown/kit/component/link-tooltip',
  '@milkdown/crepe',
  '@milkdown/crepe/theme/common/style.css',
  '@milkdown/plugin-emoji',
  '@milkdown/kit/plugin/emoji',
];

describe('banned Milkdown imports', () => {
  test.each(BANNED)('%s is reported', async (spec) => {
    const found = await messages(`import * as x from '${spec}';\nexport { x };\n`);
    expect(found.length).toBe(1);
    expect(found[0].message).toContain('Global Constraints');
  });

  test('applies to workers and shared code too, and to dynamic-free re-exports', async () => {
    expect((await messages(`export * from '@milkdown/kit/component/link-tooltip';\n`, 'worker/x.ts')).length).toBe(1);
    expect((await messages(`export * from '@milkdown/components';\n`, 'shared/x.ts')).length).toBe(1);
  });

  test('the allowed kit entry points are not reported', async () => {
    expect(await messages(`import { Ctx } from '@milkdown/kit/ctx';\nimport { commonmark } from '@milkdown/kit/preset/commonmark';\nexport { Ctx, commonmark };\n`)).toEqual([]);
  });
});

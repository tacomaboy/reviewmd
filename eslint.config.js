import js from '@eslint/js';
import tseslint from 'typescript-eslint';

const BAN = 'Not allowed by the project Global Constraints (link-tooltip script-injection history, no Crepe, no emoji plugin). Use the plain @milkdown/kit entry points.';

export default tseslint.config(
  { ignores: ['dist/', 'node_modules/', '.wrangler/', '.superpowers/', 'public/sandbox/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  { rules: { '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }] } },
  {
    // The Global Constraints forbid these. @milkdown/components is installed anyway as a dependency of @milkdown/kit.
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: '@milkdown/components', message: BAN },
            { name: '@milkdown/crepe', message: BAN },
            { name: '@milkdown/plugin-emoji', message: BAN },
            { name: '@milkdown/kit/component', message: BAN },
          ],
          patterns: [
            { group: ['@milkdown/components/*', '@milkdown/crepe/*', '@milkdown/plugin-emoji/*', '@milkdown/kit/component/*', '@milkdown/kit/**/*emoji*'], message: BAN },
          ],
        },
      ],
    },
  },
  { languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', fetch: 'readonly', setTimeout: 'readonly', TextDecoder: 'readonly', clearTimeout: 'readonly' } } },
);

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
  {
    // Renderers build DOM nodes or editor decorations, never HTML strings (spec 8.6). Reading innerHTML is fine; writing, or
    // any call that parses a string into markup, is not. Test files may use them to inspect or to attack the renderer.
    files: ['src/doc/**/*.{ts,tsx}'],
    ignores: ['src/doc/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: "AssignmentExpression[left.type='MemberExpression'][left.property.name=/^(innerHTML|outerHTML)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
        { selector: "AssignmentExpression[left.type='MemberExpression'][left.property.value=/^(innerHTML|outerHTML)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
        { selector: "Property[key.name=/^(innerHTML|outerHTML)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
        { selector: "CallExpression[callee.property.name=/^(insertAdjacentHTML|createContextualFragment)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
        { selector: "CallExpression[callee.object.name='document'][callee.property.name=/^(write|writeln)$/]", message: 'No document.write in src/doc (spec 8.6).' },
        { selector: "NewExpression[callee.name='DOMParser']", message: 'No DOMParser on document text in src/doc: the sanitizer is the only parser of untrusted HTML (spec 9.1).' },
        { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'No dangerouslySetInnerHTML in src/doc (spec 8.6).' },
      ],
    },
  },
  { languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', fetch: 'readonly', setTimeout: 'readonly', TextDecoder: 'readonly', clearTimeout: 'readonly' } } },
);

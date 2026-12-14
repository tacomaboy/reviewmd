import js from '@eslint/js';
import tseslint from 'typescript-eslint';

// N5: GuardedText (text that has been through the parse guard, R95) is made only by src/doc/parse-guard.ts. Tests stand in
// for the guard, so they may cast.
const GUARDED_TEXT = [
  // R112: the Source view's GuardedSource likewise.
  { selector: "TSAsExpression[typeAnnotation.typeName.name=/^(GuardedText|GuardedSource)$/]", message: 'Only parse-guard.ts makes GuardedText or GuardedSource (R95, R112): pass the result of guardParse along instead.' },
  { selector: "TSTypeAssertion[typeAnnotation.typeName.name=/^(GuardedText|GuardedSource)$/]", message: 'Only parse-guard.ts makes GuardedText or GuardedSource (R95, R112): pass the result of guardParse along instead.' },
];

// R128: Trusted Types policies are made in src/doc/trusted.ts and nowhere else. Its inert-parse policy's createHTML hands
// back its input, so neither a policy nor a createHTML call may exist outside that module.
const TT_MESSAGE = 'Trusted Types policies are made and used only in src/doc/trusted.ts (R91, R128).';
const TT_NAMES = '/^(createPolicy|createHTML|createScript|createScriptURL)$/';
const TRUSTED_TYPES = [
  { selector: `CallExpression[callee.name=${TT_NAMES}]`, message: TT_MESSAGE },
  { selector: `MemberExpression[property.name=${TT_NAMES}]`, message: TT_MESSAGE },
  { selector: `Property[key.name=${TT_NAMES}]`, message: TT_MESSAGE },
  { selector: `Literal[value=${TT_NAMES}]`, message: TT_MESSAGE },
  { selector: `TemplateLiteral[expressions.length=0][quasis.0.value.cooked=${TT_NAMES}]`, message: TT_MESSAGE },
];

// Dynamic imports expose every export, including inertDocument (R235).
const TRUSTED_MODULE = '/^\\.{1,2}\\x2f(?:.*\\x2f)?trusted(?:\\.[cm]?[jt]sx?)?$/';
const TRUSTED_DYNAMIC_IMPORT = {
  selector: `ImportExpression:matches([source.value=${TRUSTED_MODULE}], [source.expressions.length=0][source.quasis.0.value.cooked=${TRUSTED_MODULE}])`,
  message: 'Only src/doc/sanitize.ts and the Trusted Types tests may dynamically import src/doc/trusted.ts (R235).',
};

// Renderers build DOM nodes or editor decorations, never HTML strings (spec 8.6). Reading innerHTML is fine; writing, or
// any call that parses a string into markup, is not.
const SINKS = [
  // Markup properties (innerHTML, outerHTML) and srcdoc, however the key is written: el.x =, el['x'] =, el[`x`] =, { x: }, { ['x']: }.
  { selector: "AssignmentExpression[left.type='MemberExpression'][left.property.name=/^(innerHTML|outerHTML|srcdoc)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "AssignmentExpression[left.type='MemberExpression'][left.property.value=/^(innerHTML|outerHTML|srcdoc)$/i]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "AssignmentExpression[left.type='MemberExpression'][left.property.type='TemplateLiteral'][left.property.quasis.0.value.raw=/^(innerHTML|outerHTML|srcdoc)$/i]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "Property[key.name=/^(innerHTML|outerHTML|srcdoc)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "Property[key.value=/^(innerHTML|outerHTML|srcdoc)$/i]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "CallExpression[callee.object.name='Reflect'][callee.property.name=/^(set|defineProperty)$/][arguments.1.value=/^(innerHTML|outerHTML|srcdoc)$/i]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  // Calls that parse a string into markup.
  { selector: "CallExpression[callee.property.name=/^(insertAdjacentHTML|createContextualFragment|setHTMLUnsafe|parseHTMLUnsafe)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  { selector: "CallExpression[callee.name=/^(setHTMLUnsafe|parseHTMLUnsafe)$/]", message: 'No HTML strings in src/doc: build DOM nodes (spec 8.6).' },
  // Any .write()/.writeln(): document, window.document, frame.contentDocument, or an alias of one. Nothing in src/doc writes streams.
  { selector: "CallExpression[callee.type='MemberExpression'][callee.property.name=/^(write|writeln)$/]", message: 'No document.write in src/doc (spec 8.6).' },
  // Attributes that are markup or script: srcdoc and event handlers, by literal or template name.
  { selector: "CallExpression[callee.property.name='setAttribute'][arguments.0.value=/^(srcdoc|on)/i]", message: 'No srcdoc or on* attributes in src/doc (spec 8.6).' },
  { selector: "CallExpression[callee.property.name='setAttribute'][arguments.0.type='TemplateLiteral'][arguments.0.quasis.0.value.raw=/^(srcdoc|on)/i]", message: 'No srcdoc or on* attributes in src/doc (spec 8.6).' },
  { selector: "CallExpression[callee.property.name='setAttributeNS'][arguments.1.value=/^(srcdoc|on)/i]", message: 'No srcdoc or on* attributes in src/doc (spec 8.6).' },
  { selector: "CallExpression[callee.property.name='setAttributeNS'][arguments.1.type='TemplateLiteral'][arguments.1.quasis.0.value.raw=/^(srcdoc|on)/i]", message: 'No srcdoc or on* attributes in src/doc (spec 8.6).' },
  { selector: "NewExpression[callee.name='DOMParser']", message: 'No DOMParser on document text in src/doc: the sanitizer is the only parser of untrusted HTML (spec 9.1).' },
  { selector: "NewExpression[callee.property.name='DOMParser']", message: 'No DOMParser on document text in src/doc: the sanitizer is the only parser of untrusted HTML (spec 9.1).' },
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'No dangerouslySetInnerHTML in src/doc (spec 8.6).' },
];

const DOC_AND_REVIEW_SYNTAX = [...GUARDED_TEXT, ...SINKS, ...TRUSTED_TYPES];

const BAN = 'Not allowed by the project Global Constraints (link-tooltip script-injection history, no Crepe, no emoji plugin). Use the plain @milkdown/kit entry points.';
const RESTRICTED_IMPORTS = {
  paths: [
    { name: '@milkdown/components', message: BAN },
    { name: '@milkdown/crepe', message: BAN },
    { name: '@milkdown/plugin-emoji', message: BAN },
    { name: '@milkdown/kit/component', message: BAN },
  ],
  patterns: [
    { group: ['@milkdown/components/*', '@milkdown/crepe/*', '@milkdown/plugin-emoji/*', '@milkdown/kit/component/*', '@milkdown/kit/**/*emoji*'], message: BAN },
  ],
};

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
          ...RESTRICTED_IMPORTS,
          patterns: [
            ...RESTRICTED_IMPORTS.patterns,
            { regex: '(?:^|/)trusted(?:\\.[cm]?[jt]sx?)?$', importNames: ['inertDocument'], message: 'Only src/doc/sanitize.ts and the Trusted Types tests may import inertDocument (R226).' },
          ],
        },
      ],
    },
  },
  {
    ignores: ['src/doc/sanitize.ts', 'src/doc/sanitize-root.test.ts', 'src/doc/trusted.test.ts'],
    rules: { 'no-restricted-syntax': ['error', TRUSTED_DYNAMIC_IMPORT] },
  },
  {
    files: ['src/doc/sanitize.ts', 'src/doc/trusted.test.ts'],
    rules: { 'no-restricted-imports': ['error', RESTRICTED_IMPORTS] },
  },
  {
    files: ['{shared,worker,vault/src,sandbox}/**/*.{ts,tsx}'],
    ignores: ['**/*.test.{ts,tsx}'],
    rules: { 'no-restricted-syntax': ['error', ...TRUSTED_TYPES, TRUSTED_DYNAMIC_IMPORT] },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/**/*.test.{ts,tsx}', 'src/doc/parse-guard.ts'],
    rules: { 'no-restricted-syntax': ['error', ...GUARDED_TEXT, ...TRUSTED_TYPES, TRUSTED_DYNAMIC_IMPORT] },
  },
  {
    // No HTML-string sinks in the document or review renderers. Tests may inspect or exercise the sinks.
    files: ['src/{doc,review}/**/*.{ts,tsx}'],
    ignores: ['src/{doc,review}/**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': ['error', ...DOC_AND_REVIEW_SYNTAX, TRUSTED_DYNAMIC_IMPORT],
    },
  },
  {
    files: ['src/doc/sanitize.ts'],
    rules: { 'no-restricted-syntax': ['error', ...DOC_AND_REVIEW_SYNTAX] },
  },
  {
    // parse-guard.ts is where GuardedText is made: the src/doc sink rules apply to it, the N5 rule does not.
    files: ['src/doc/parse-guard.ts'],
    rules: { 'no-restricted-syntax': ['error', ...SINKS, ...TRUSTED_TYPES, TRUSTED_DYNAMIC_IMPORT] },
  },
  {
    // R128: trusted.ts is where Trusted Types policies are made; every other rule for src/doc applies to it.
    files: ['src/doc/trusted.ts'],
    rules: { 'no-restricted-syntax': ['error', ...GUARDED_TEXT, ...SINKS, TRUSTED_DYNAMIC_IMPORT] },
  },
  { languageOptions: { globals: { console: 'readonly', process: 'readonly', URL: 'readonly', URLSearchParams: 'readonly', fetch: 'readonly', setTimeout: 'readonly', TextDecoder: 'readonly', clearTimeout: 'readonly' } } },
);

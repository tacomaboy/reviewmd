import { fileURLToPath } from 'node:url';
import { ESLint } from 'eslint';
import { describe, expect, test } from 'vitest';

// The renderer must never build markup from strings (spec 8.6). ESLint refuses the sinks anywhere under src/doc/.
const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });

async function messages(code, filePath) {
  const [r] = await eslint.lintText(code, { filePath });
  return r.messages.map((m) => `${m.ruleId}: ${m.message}`);
}

const SINKS = {
  'innerHTML assignment': 'el.innerHTML = x;',
  'innerHTML compound': 'el.innerHTML += x;',
  'outerHTML assignment': 'el.outerHTML = x;',
  'insertAdjacentHTML call': 'el.insertAdjacentHTML("beforeend", x);',
  'computed innerHTML': 'el["innerHTML"] = x;',
  'document.write': 'document.write(x);',
  'document.writeln': 'document.writeln(x);',
  'dangerouslySetInnerHTML': 'const a = <div dangerouslySetInnerHTML={{ __html: x }} />;',
  'createContextualFragment': 'range.createContextualFragment(x);',
  'new DOMParser': 'new DOMParser().parseFromString(x, "text/html");',
  // Review Minor 5 / sweep S7
  'setHTMLUnsafe': 'el.setHTMLUnsafe(x);',
  'shadowRoot.setHTMLUnsafe': 'host.shadowRoot.setHTMLUnsafe(x);',
  'Document.parseHTMLUnsafe': 'Document.parseHTMLUnsafe(x);',
  'srcdoc assignment': 'frame.srcdoc = x;',
  'computed srcdoc assignment': 'frame["srcdoc"] = x;',
  'setAttribute srcdoc': 'frame.setAttribute("srcdoc", x);',
  'setAttribute SRCDOC': "frame.setAttribute('SRCDOC', x);",
  'setAttribute on* handler': 'el.setAttribute("onclick", x);',
  'setAttribute template on*': 'el.setAttribute(`on${name}`, x);',
  'setAttributeNS on* handler': 'el.setAttributeNS(null, "onload", x);',
  'window.document.write': 'window.document.write(x);',
  'contentDocument.writeln': 'frame.contentDocument.writeln(x);',
  'aliased document write': 'const d = document; d.write(x);',
  'computed-key innerHTML in an object': 'Object.assign(el, { ["innerHTML"]: x });',
  'string-key innerHTML in an object': "Object.assign(el, { 'outerHTML': x });",
  'template computed innerHTML': 'el[`innerHTML`] = x;',
  'Reflect.set innerHTML': 'Reflect.set(el, "innerHTML", x);',
  'window.DOMParser': 'new window.DOMParser().parseFromString(x, "text/html");',
};

describe('no HTML-string sinks under src/doc/', () => {
  test.each(Object.entries(SINKS))('%s is an error in src/doc', async (_n, code) => {
    const file = code.includes('<div') ? 'src/doc/x.tsx' : 'src/doc/x.ts';
    const m = await messages(code, file);
    expect(m.some((x) => /no-restricted-(properties|syntax)/.test(x)), `${code} → ${m.join(' | ')}`).toBe(true);
  });

  test('a nested folder is covered too', async () => {
    const m = await messages('el.innerHTML = x;', 'src/doc/renderer/nodes/x.ts');
    expect(m.some((x) => /no-restricted/.test(x))).toBe(true);
  });

  test('textContent, replaceChildren, reading innerHTML and ordinary setAttribute are fine', async () => {
    const m = await messages('el.textContent = x; el.replaceChildren(a); const s = el.innerHTML; const t = el.outerHTML; el.setAttribute("data-node", "x"); el.setAttribute("role", "link"); el.setAttribute("title", t);', 'src/doc/x.ts');
    expect(m.filter((x) => /no-restricted/.test(x))).toEqual([]);
  });

  test('other folders are not restricted by this rule', async () => {
    const m = await messages('el.innerHTML = x;', 'src/pr/x.ts');
    expect(m.filter((x) => /no-restricted/.test(x))).toEqual([]);
  });

  test('test files may use the sinks to inspect output', async () => {
    const m = await messages('el.innerHTML = x;', 'src/doc/sanitize.test.ts');
    expect(m.filter((x) => /no-restricted/.test(x))).toEqual([]);
  });

  test('the sanitizer itself has no exception', async () => {
    const m = await messages('el.innerHTML = x;', 'src/doc/sanitize.ts');
    expect(m.some((x) => /no-restricted/.test(x))).toBe(true);
  });
});

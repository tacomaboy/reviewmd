// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { highlightInto, languageOf } from './code';

// Every way of turning a string into markup. A renderer that touches one of these on document text is a script-injection risk.
const sinks: string[] = [];
const restore: Array<() => void> = [];

function spyAccessor(proto: object, prop: string) {
  let owner: object | null = proto;
  while (owner && !Object.getOwnPropertyDescriptor(owner, prop)) owner = Object.getPrototypeOf(owner);
  const d = owner ? Object.getOwnPropertyDescriptor(owner, prop) : undefined;
  if (!owner || !d?.set) return;
  Object.defineProperty(owner, prop, { ...d, set(v: unknown) { sinks.push(`${prop} setter`); d.set!.call(this, v); } });
  restore.push(() => Object.defineProperty(owner!, prop, d));
}
function spyMethod(proto: object, prop: string) {
  const fn = (proto as Record<string, unknown>)[prop];
  if (typeof fn !== 'function') return;
  (proto as Record<string, unknown>)[prop] = function (this: unknown, ...a: unknown[]) { sinks.push(`${prop}()`); return (fn as (...x: unknown[]) => unknown).apply(this, a); };
  restore.push(() => { (proto as Record<string, unknown>)[prop] = fn; });
}

beforeEach(() => {
  sinks.length = 0;
  spyAccessor(Element.prototype, 'innerHTML');
  spyAccessor(Element.prototype, 'outerHTML');
  spyMethod(Element.prototype, 'insertAdjacentHTML');
  spyMethod(Document.prototype, 'write');
  spyMethod(Document.prototype, 'writeln');
  spyMethod(DOMParser.prototype, 'parseFromString');
  if (typeof Range !== 'undefined') spyMethod(Range.prototype, 'createContextualFragment');
});
afterEach(() => { restore.splice(0).reverse().forEach((r) => r()); });

describe('code highlighting builds DOM nodes, never HTML strings', () => {
  test('the spies are live: a direct innerHTML write, insertAdjacentHTML and DOMParser call are all seen', () => {
    const el = document.createElement('div');
    el.innerHTML = '<i>x</i>';
    el.insertAdjacentHTML('beforeend', '<i>y</i>');
    new DOMParser().parseFromString('<i>z</i>', 'text/html');
    expect(sinks).toEqual(['innerHTML setter', 'insertAdjacentHTML()', 'parseFromString()']);
    sinks.length = 0;
  });

  test('a hostile language name produces no HTML-string sink and no injected element', () => {
    for (const lang of ['"><img src=x onerror=alert(1)>', "js' onmouseover='alert(1)", '<script>alert(1)</script>', 'js"><svg onload=alert(1)>', '__proto__', 'constructor']) {
      const target = document.createElement('code');
      highlightInto(target, 'const a = "<b>x</b>";\nalert(1)', lang);
      expect(target.querySelector('img,script,svg,b'), lang).toBeNull();
      expect(target.textContent).toBe('const a = "<b>x</b>";\nalert(1)');
      for (const el of Array.from(target.querySelectorAll('*'))) for (const a of Array.from(el.attributes)) expect(a.name.startsWith('on')).toBe(false);
    }
    expect(sinks).toEqual([]);
  });

  test('a known language is highlighted into spans, still with no HTML-string sink', () => {
    const target = document.createElement('code');
    const highlighted = highlightInto(target, 'const x = 1; // hi', 'js');
    expect(highlighted).toBe(true);
    expect(target.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(target.textContent).toBe('const x = 1; // hi');
    expect(sinks).toEqual([]);
  });

  test('an unknown or missing language leaves plain text', () => {
    const a = document.createElement('code');
    expect(highlightInto(a, 'x < y', 'no-such-language-xyz')).toBe(false);
    expect(a.textContent).toBe('x < y');
    expect(a.children).toHaveLength(0);
    const b = document.createElement('code');
    expect(highlightInto(b, 'plain', null)).toBe(false);
    expect(b.textContent).toBe('plain');
    expect(sinks).toEqual([]);
  });

  test('very long code is shown unhighlighted rather than stalling the page', () => {
    const t = document.createElement('code');
    expect(highlightInto(t, 'x = 1;\n'.repeat(60_000), 'js')).toBe(false);
    expect(t.textContent!.length).toBe(7 * 60_000);
  });

  test('languageOf takes the first word of the info string and refuses anything odd', () => {
    expect(languageOf('js title="x"')).toBe('js');
    expect(languageOf('  TypeScript ')).toBe('typescript');
    expect(languageOf('c++')).toBe('c++');
    expect(languageOf('')).toBeNull();
    expect(languageOf(null)).toBeNull();
    expect(languageOf('"><img>')).toBeNull();
    expect(languageOf('a'.repeat(100))).toBeNull();
  });
});

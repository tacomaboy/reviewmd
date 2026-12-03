// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { HighlightPlan } from '../../guard-protocol';
import { buildHighlightPlan, parseChecked } from '../../guard-work';
import type { GuardedText } from '../../parse-guard';
import { createReviewEditor, type ReviewEditor } from '../editor';
import { createDocParser } from '../schema';
import { languageOf } from '../../code-blocks';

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

const opened: ReviewEditor[] = [];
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
afterEach(() => { restore.splice(0).reverse().forEach((r) => r()); opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

/** What the page gets: the Worker's plan for this text (built here in-process), then the editor with it. */
async function render(md: string, plan?: HighlightPlan | null) {
  const parsed = parseChecked(await createDocParser(), md);
  if (!parsed.ok) throw new Error('did not parse');
  const highlight = plan === undefined ? buildHighlightPlan(parsed.doc) : plan;
  const el = document.createElement('div');
  document.body.append(el);
  const ed = await createReviewEditor(el, { markdown: md as GuardedText, theme: 'light', mermaid: { render: async () => 'error' }, highlight });
  opened.push(ed);
  return { el, ed };
}
const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const classesIn = (el: Element) => Array.from(el.querySelectorAll('pre *')).flatMap((x) => Array.from(x.classList));

describe('code highlighting: decorations over a normal code block, never HTML strings (R92, R96)', () => {
  test('the spies are live: a direct innerHTML write, insertAdjacentHTML and DOMParser call are all seen', () => {
    const el = document.createElement('div');
    el.innerHTML = '<i>x</i>';
    el.insertAdjacentHTML('beforeend', '<i>y</i>');
    new DOMParser().parseFromString('<i>z</i>', 'text/html');
    expect(sinks).toEqual(['innerHTML setter', 'insertAdjacentHTML()', 'parseFromString()']);
    sinks.length = 0;
  });

  test('a known language is highlighted with hljs-* classes on spans inside <pre><code>, and the text is untouched', async () => {
    const { el } = await render(fence('js', 'const x = 1; // hi'));
    const code = el.querySelector('pre > code')!;
    expect(code.textContent).toBe('const x = 1; // hi');
    expect(code.querySelector('.hljs-keyword')?.textContent).toBe('const');
    expect(code.querySelector('.hljs-comment')?.textContent).toBe('// hi');
    expect(sinks).toEqual([]);
  });

  test('a hostile language name produces no HTML-string sink, no injected element, and no class name but hljs-*', async () => {
    const langs = ['"><img src=x onerror=alert(1)>', "js' onmouseover='alert(1)", '<script>alert(1)</script>', 'js"><svg onload=alert(1)>', '__proto__', 'constructor'];
    const { el } = await render(langs.map((l) => fence(l, 'const a = "<b>x</b>";\nalert(1)')).join('\n'));
    const pres = el.querySelectorAll('pre');
    expect(pres).toHaveLength(langs.length);
    for (const pre of Array.from(pres)) {
      expect(pre.querySelector('img,script,svg,b')).toBeNull();
      expect(pre.textContent).toBe('const a = "<b>x</b>";\nalert(1)');
      for (const x of [pre, ...Array.from(pre.querySelectorAll('*'))]) for (const a of Array.from(x.attributes)) expect(a.name.startsWith('on'), a.name).toBe(false);
    }
    for (const c of classesIn(el)) expect(c).toMatch(/^(hljs-[a-z0-9_-]{1,40}|rmd-code)$/);
    expect(sinks).toEqual([]);
  });

  test('a plan that does not fit the document, or names a bad class, is dropped entirely: plain text, no classes', async () => {
    const md = fence('js', 'const x = 1;') + '\n' + fence('js', 'let y');
    const bad: HighlightPlan[] = [
      { classes: ['hljs-keyword'], blocks: [{ len: 12, ranges: [[0, 5, 0]] }] }, // one block short
      { classes: ['hljs-keyword'], blocks: [{ len: 13, ranges: [[0, 5, 0]] }, null] }, // wrong length
      { classes: ['hljs-keyword" onclick="x'], blocks: [{ len: 12, ranges: [[0, 5, 0]] }, null] },
      { classes: ['hljs-keyword'], blocks: [{ len: 12, ranges: [[0, 13, 0]] }, null] },
      { classes: ['hljs-keyword'], blocks: [{ len: 12, ranges: [[6, 7, 0], [0, 5, 0]] }, null] },
    ];
    for (const plan of bad) {
      const { el } = await render(md, plan);
      expect(classesIn(el).filter((c) => c.startsWith('hljs')), JSON.stringify(plan)).toEqual([]);
      expect(el.querySelectorAll('pre')[0]!.textContent).toBe('const x = 1;');
    }
    expect(sinks).toEqual([]);
  });

  test('no plan (the Worker ran out of time) means plain code blocks', async () => {
    const { el } = await render(fence('js', 'const x = 1;'), null);
    expect(el.querySelector('pre code')?.textContent).toBe('const x = 1;');
    expect(classesIn(el).filter((c) => c.startsWith('hljs'))).toEqual([]);
  });

  test('positions map through highlighted code: DOM point → document position → DOM point (Tasks 19-21 need this)', async () => {
    const { el, ed } = await render('# t\n\n' + fence('js', 'const value = 42;'));
    let codePos = -1;
    ed.doc.descendants((n, pos) => { if (n.type.name === 'code_block') codePos = pos; });
    const num = el.querySelector('pre code .hljs-number')!;
    expect(num.textContent).toBe('42');
    const pos = ed.view.posAtDOM(num.firstChild!, 1);
    expect(pos).toBe(codePos + 1 + 'const value = 4'.length);
    expect(ed.doc.textBetween(pos - 1, pos + 1)).toBe('42');
    const back = ed.view.domAtPos(pos);
    const range = document.createRange();
    range.setStart(back.node, back.offset);
    expect(el.querySelector('pre code')!.contains(back.node)).toBe(true);
    expect(ed.view.posAtDOM(back.node, back.offset)).toBe(pos);
    // the code block has a real content hole: ProseMirror owns the <code> element's text
    expect(ed.view.nodeDOM(codePos)).toBe(el.querySelector('pre'));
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

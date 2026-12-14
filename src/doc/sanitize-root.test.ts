// @vitest-environment jsdom
// R228: DOMPurify's parse root (`body`) is allowed, so it is never deep-cloned into `<html>` (in Chromium that copy's
// <script> and <base> reach the page's inherited Trusted Types and base-uri policy), and a `<body>` tag in the input adds
// no element and no attribute to the output.
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

type CloneNode = (this: Node, deep?: boolean) => Node;
type Sanitize = typeof import('./sanitize');
type Trusted = typeof import('./trusted');

// DOMPurify reads Element.prototype.cloneNode once, when an instance is created, so the recorder goes in first and the
// modules are loaded fresh afterwards. It records the deep clones DOMPurify makes when it drops a root: copies of the
// root body's children.
const original = Reflect.get(Node.prototype, 'cloneNode') as CloneNode;
const rootClones: string[] = [];
function recording(this: Node, deep?: boolean): Node {
  const parent = this.parentNode;
  if (deep === true && parent !== null && parent.nodeName === 'BODY') rootClones.push(this.nodeName);
  return original.call(this, deep);
}

let sanitize: Sanitize;
let trusted: Trusted;
let createDOMPurify: (typeof import('dompurify'))['default'];

beforeAll(async () => {
  Object.defineProperty(Node.prototype, 'cloneNode', { value: recording, configurable: true, writable: true });
  vi.resetModules();
  sanitize = await import('./sanitize');
  trusted = await import('./trusted');
  createDOMPurify = (await import('dompurify')).default;
});

afterAll(() => {
  Object.defineProperty(Node.prototype, 'cloneNode', { value: original, configurable: true, writable: true });
  vi.resetModules();
});

const HOSTILE = '<p>a</p><script>window.__xss=1</script><base href="https://xss.invalid/r228"><img src=x onerror=window.__xss=1>';

describe('R228: the sanitize root', () => {
  test('the recorder sees the root clone when body is not allowed (control)', () => {
    const tags = sanitize.SANITIZE_CONFIG.ALLOWED_TAGS.filter((t) => t !== 'body');
    rootClones.length = 0;
    createDOMPurify(window).sanitize(HOSTILE, { ...sanitize.SANITIZE_CONFIG, ALLOWED_TAGS: tags } as never);
    expect(rootClones).toContain('SCRIPT');
    expect(rootClones).toContain('BASE');
  });

  test('sanitizeHtml never clones the root', () => {
    rootClones.length = 0;
    const f = sanitize.sanitizeHtml(HOSTILE);
    expect(f).not.toBeNull();
    expect(rootClones).toEqual([]);
    expect(f!.querySelector('script, base')).toBeNull();
  });

  test('the SVG image sanitizer never clones the root', () => {
    rootClones.length = 0;
    const svg = trusted.sanitizeSvgMarkup('<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1"><script>window.__xss=1</script><rect width="1" height="1"/></svg>');
    expect(svg).not.toBeNull();
    expect(rootClones).toEqual([]);
    expect(svg!).toContain('<rect');
    expect(svg!).not.toMatch(/script|onload|__xss/i);
  });

  test.each([
    ['alone', '<body onload=window.__xss=1 title=t lang=en><p>x</p>', 'x'],
    ['after content', '<p>a</p><body onload=window.__xss=1 onpageshow=window.__xss=1 title=t><p>b</p>', 'ab'],
    ['uppercase', '<BODY ONLOAD=window.__xss=1><p>c</p>', 'c'],
  ])('a <body onload> tag (%s) contributes no element and no attribute', (_, html, text) => {
    const f = sanitize.sanitizeHtml(html);
    expect(f).not.toBeNull();
    const els = Array.from(f!.querySelectorAll('*'));
    expect(els.map((e) => e.localName)).toEqual(text.split('').map(() => 'p'));
    for (const el of els) expect(Array.from(el.attributes).map((a) => a.name)).toEqual([]);
    expect(f!.textContent).toBe(text);
    expect((window as { __xss?: unknown }).__xss).toBeUndefined();
  });
});

// @vitest-environment jsdom
// Task 17: images. Every address an image may ever be given comes from here: a `blob:` URL made from bytes sniffRaster
// recognized, a sanitized SVG as a `data:` URL, or a camo URL GitHub handed back. Nothing else, on any path.
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
import { solidPng } from '../../test/mock-github/image-fixtures';
import {
  camoMap, IMAGE_BYTES, IMAGE_CAP, ImageLoader, type ImageResult, MAX_IN_FLIGHT, MAX_PIXELS, rasterInfo, resolveImagePath, sniffRaster, SVG_CHARS,
  svgToDataUrl,
} from './images';

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const HEAD = 'a'.repeat(40);
const DOC = 'docs/guide.md';
const blobUrl = (path: string) => `https://github.com/acme/docs/blob/${HEAD}/${path}`;

// ---------- byte fixtures ----------
const u8 = (...parts: Array<number[] | string>) => {
  const out: number[] = [];
  for (const p of parts) if (typeof p === 'string') for (const c of p) out.push(c.charCodeAt(0)); else out.push(...p);
  return new Uint8Array(out);
};
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255];
const le24 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255];
const png = (w: number, h: number) => u8([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a], be32(13), 'IHDR', be32(w), be32(h), [8, 6, 0, 0, 0], be32(0), be32(0), 'IEND', be32(0));
const jpeg = (w: number, h: number) => u8([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xc0, 0x00, 0x11, 0x08], [(h >> 8) & 255, h & 255, (w >> 8) & 255, w & 255], [3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1], [0xff, 0xd9]);
const gifScreen = (w: number, h: number, flags = 0) => u8('GIF89a', le16(w), le16(h), [flags, 0, 0]);
const gifFrame = (w: number, h: number, left = 0, top = 0) => u8([0x2c], le16(left), le16(top), le16(w), le16(h), [0]);
const gif = (w: number, h: number, version = 'GIF89a') => u8(version, le16(w), le16(h), [0x80, 0, 0],
  [0, 0, 0, 255, 255, 255], [...gifFrame(1, 1)], [2, 2, 0x44, 0x01, 0, 0x3b]);
const webpX = (w: number, h: number) => u8('RIFF', [30, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0], [0, 0, 0, 0], le24(w - 1), le24(h - 1));
const webpL = (w: number, h: number) => {
  const bits = (w - 1) | ((h - 1) << 14);
  return u8('RIFF', [20, 0, 0, 0], 'WEBP', 'VP8L', [5, 0, 0, 0], [0x2f], [bits & 255, (bits >>> 8) & 255, (bits >>> 16) & 255, (bits >>> 24) & 255], [0]);
};
const webpLossy = (w: number, h: number) => u8('RIFF', [24, 0, 0, 0], 'WEBP', 'VP8 ', [10, 0, 0, 0], [0x10, 0x02, 0x00], [0x9d, 0x01, 0x2a], le16(w), le16(h));
const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const text = (s: string) => new TextEncoder().encode(s);

// ---------- a fake gateway ----------
type Tree = Record<string, { kind?: 'file' | 'dir' | 'submodule' | 'symlink'; sha?: string; size?: number; bytes?: Uint8Array }>;
function fakeGateway(tree: Tree, opts: { render?: (text: string) => OpResult<'renderMarkdown'>; hold?: boolean; head?: string } = {}) {
  const calls: OpRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const held: Array<() => void> = [];
  const blobs = new Map<string, Uint8Array>();
  for (const e of Object.values(tree)) if (e.sha && e.bytes) blobs.set(e.sha, e.bytes);
  const gw: Gateway = {
    async call(req) {
      calls.push(req as OpRequest);
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (opts.hold) await new Promise<void>((r) => held.push(r));
        else await Promise.resolve();
        if (req.op === 'resolvePath') {
          // Like the gateway: only the PR's current head is read.
          if ((req.vars as { ref: string }).ref !== (opts.head ?? HEAD)) return { ok: false, error: { code: 'forbidden', message: 'x' } } as never;
          const e = tree[(req.vars as { path: string }).path];
          const data = !e ? { kind: 'missing', blobSha: null, size: null } : { kind: e.kind ?? 'file', blobSha: e.sha ?? null, size: e.size ?? e.bytes?.length ?? 0 };
          return { ok: true, data } as never;
        }
        if (req.op === 'getImageBlob') {
          const bytes = blobs.get((req.vars as { sha: string }).sha);
          if (!bytes) return { ok: false, error: { code: 'not_found', message: 'x' } } as never;
          return { ok: true, data: { base64: b64(bytes), size: bytes.length } } as never;
        }
        if (req.op === 'renderMarkdown') return (opts.render?.((req.vars as { text: string }).text) ?? { ok: false, error: { code: 'upstream', message: 'x' } }) as never;
        return { ok: false, error: { code: 'invalid', message: 'x' } } as never;
      } finally {
        inFlight--;
      }
    },
  };
  return { gw, calls, get maxInFlight() { return maxInFlight; }, release: () => { while (held.length) held.shift()!(); } };
}
const sha = (n: number) => n.toString(16).padStart(40, '0');

/** GitHub's answer for the image list the loader sends: each Markdown image becomes a camo img with its canonical source. */
function githubRender(mapped: (url: string) => boolean = () => true) {
  return (md: string): OpResult<'renderMarkdown'> => {
    const urls = [...md.matchAll(/!\[\]\(<([^>\n]*)>\)/g)].map((m) => m[1]!);
    const html = urls.map((u, i) => (mapped(u)
      ? `<p><a target="_blank" rel="noopener noreferrer nofollow" href="https://camo.githubusercontent.com/${'ab'.repeat(32)}${i}/${'cd'.repeat(10)}"><img src="https://camo.githubusercontent.com/${'ab'.repeat(32)}${i}/${'cd'.repeat(10)}" alt="" data-canonical-src="${u.replace(/&/g, '&amp;')}" style="max-width: 100%;"></a></p>`
      : `<p><img src="${u.replace(/&/g, '&amp;')}" alt=""></p>`)).join('\n');
    return { ok: true, data: { html } };
  };
}

let made: string[] = [];
let revoked: string[] = [];
let types: string[] = [];
beforeEach(() => {
  made = [];
  revoked = [];
  types = [];
  let n = 0;
  URL.createObjectURL = vi.fn((b: Blob) => { types.push(b.type); const u = `blob:${location.origin}/${++n}`; made.push(u); return u; }) as never;
  URL.revokeObjectURL = vi.fn((u: string) => { revoked.push(u); }) as never;
});
afterEach(() => { vi.restoreAllMocks(); });

/** What may ever be set as an image address. */
const SAFE = /^(blob:http:\/\/localhost(:\d+)?\/\d+|data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+|https:\/\/camo\.githubusercontent\.com\/[A-Za-z0-9/_.~-]+)$/;
const expectSafe = (r: ImageResult) => {
  if (r.kind === 'placeholder') {
    if (r.href !== null) expect(r.href).toMatch(/^https:\/\//);
  } else expect(r.url).toMatch(SAFE);
};

describe('resolveImagePath', () => {
  test('../../../etc and absolute-escape paths resolve to null; ./img/a.png resolves under doc folder', () => {
    expect(resolveImagePath(DOC, './img/a.png')).toBe('docs/img/a.png');
    expect(resolveImagePath(DOC, 'img/a.png')).toBe('docs/img/a.png');
    expect(resolveImagePath(DOC, '../../../etc/passwd')).toBeNull();
    expect(resolveImagePath(DOC, '../../x.png')).toBeNull();
    expect(resolveImagePath(DOC, '/../x.png')).toBeNull();
    expect(resolveImagePath(DOC, '/img/../../x.png')).toBeNull();
    expect(resolveImagePath(DOC, '%2e%2e/%2e%2e/x.png')).toBeNull();
    expect(resolveImagePath(DOC, '..%2f..%2fx.png')).toBeNull();
  });
  test('a leading slash is the repo root; .. inside the repo is fine; query and fragment are stripped', () => {
    expect(resolveImagePath(DOC, '/img/a.png')).toBe('img/a.png');
    expect(resolveImagePath(DOC, '../img/a.png')).toBe('img/a.png');
    expect(resolveImagePath('README.md', 'docs/../logo.png')).toBe('logo.png');
    expect(resolveImagePath(DOC, 'img/a.png?raw=true#frag')).toBe('docs/img/a.png');
    expect(resolveImagePath(DOC, 'img/a%20b.png')).toBe('docs/img/a b.png');
  });
  test('percent-escapes are decoded once; NUL, backslashes, schemes and empty paths are refused', () => {
    expect(resolveImagePath(DOC, '%252e%252e/x.png')).toBeNull(); // decoded once to %2e%2e: never a second time, and the gateway refuses '%'
    expect(resolveImagePath(DOC, 'a%00.png')).toBeNull();
    expect(resolveImagePath(DOC, 'a\u0000.png')).toBeNull();
    expect(resolveImagePath(DOC, 'a\\b.png')).toBeNull();
    expect(resolveImagePath(DOC, '..%5c..%5cx.png')).toBeNull();
    expect(resolveImagePath(DOC, 'https://example.com/a.png')).toBeNull();
    expect(resolveImagePath(DOC, '//example.com/a.png')).toBeNull();
    expect(resolveImagePath(DOC, 'javascript:alert(1)')).toBeNull();
    expect(resolveImagePath(DOC, '')).toBeNull();
    expect(resolveImagePath(DOC, '#x')).toBeNull();
    expect(resolveImagePath(DOC, '?x')).toBeNull();
    expect(resolveImagePath(DOC, '.')).toBeNull();
    expect(resolveImagePath(DOC, '%E0%A4%A')).toBeNull(); // a broken escape
  });
});

describe('sniffRaster', () => {
  test('sniffRaster recognizes magic bytes and rejects SVG/HTML disguised as .png', () => {
    expect(sniffRaster(png(1, 1))).toBe('image/png');
    expect(sniffRaster(jpeg(1, 1))).toBe('image/jpeg');
    expect(sniffRaster(gif(1, 1))).toBe('image/gif');
    expect(sniffRaster(gif(2, 2, 'GIF87a'))).toBe('image/gif');
    expect(sniffRaster(webpX(1, 1))).toBe('image/webp');
    expect(sniffRaster(webpL(1, 1))).toBe('image/webp');
    expect(sniffRaster(webpLossy(1, 1))).toBe('image/webp');
    expect(sniffRaster(text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'))).toBeNull();
    expect(sniffRaster(text('<!doctype html><script>alert(1)</script>'))).toBeNull();
    expect(sniffRaster(text('﻿<html><body onload=alert(1)>'))).toBeNull();
    expect(sniffRaster(new Uint8Array(0))).toBeNull();
    expect(sniffRaster(u8([0x89], 'PNG'))).toBeNull(); // too short to be a PNG
    expect(sniffRaster(u8('RIFF', [0, 0, 0, 0], 'WAVE', 'fmt '))).toBeNull();
    // a PNG signature followed by HTML: no IHDR, so not a PNG
    expect(sniffRaster(u8([0x89], 'PNG', [0x0d, 0x0a, 0x1a, 0x0a], '<html><script>alert(1)</script></html>'))).toBeNull();
  });
  test('rasterInfo reads the pixel dimensions from the header of each format', () => {
    expect(rasterInfo(png(640, 480))).toEqual({ type: 'image/png', width: 640, height: 480 });
    expect(rasterInfo(jpeg(1024, 768))).toEqual({ type: 'image/jpeg', width: 1024, height: 768 });
    expect(rasterInfo(gif(300, 200))).toEqual({ type: 'image/gif', width: 300, height: 200 });
    expect(rasterInfo(webpX(5000, 4000))).toEqual({ type: 'image/webp', width: 5000, height: 4000 });
    expect(rasterInfo(webpL(16384, 9))).toEqual({ type: 'image/webp', width: 16384, height: 9 });
    expect(rasterInfo(webpLossy(800, 600))).toEqual({ type: 'image/webp', width: 800, height: 600 });
    expect(rasterInfo(png(0, 10))).toBeNull(); // no pixels is not an image
  });
  test('a JPEG whose frame header is never found, or that is cut short, is refused; the walk is linear', () => {
    expect(rasterInfo(u8([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10], 'JFIF', [0, 1, 1, 0, 0, 1, 0, 1, 0, 0], [0xff, 0xd9]))).toBeNull();
    expect(rasterInfo(u8([0xff, 0xd8, 0xff, 0xc0, 0x00]))).toBeNull();
    // 10 MB of back-to-back empty APPn segments: one pass, no frame header, refused fast
    const big = new Uint8Array(10 * 1024 * 1024);
    big.set([0xff, 0xd8]);
    for (let i = 2; i + 4 <= big.length; i += 4) big.set([0xff, 0xe1, 0x00, 0x02], i);
    const t0 = performance.now();
    expect(rasterInfo(big)).toBeNull();
    expect(performance.now() - t0).toBeLessThan(500);
  });
  test('GIF bounds include the first frame offsets after the global color table and extensions', () => {
    const bytes = u8([...gifScreen(20, 4, 0x81)], [0x2c, 0x21, 0x3b, 0, 0, 0, 0, 0, 0, 0, 0, 0],
      [0x21, 0xfe, 2, 0x2c, 0x3b, 1, 0x21, 0, 0x21, 0xf9, 4, 0, 0, 0, 0, 0], [...gifFrame(12, 8, 3, 7)], [...gifFrame(300, 300)]);
    expect(rasterInfo(bytes)).toEqual({ type: 'image/gif', width: 20, height: 15 });
    expect(rasterInfo(u8([...gifScreen(3, 20)], [...gifFrame(12, 8, 3, 7)]))).toEqual({ type: 'image/gif', width: 15, height: 20 });
  });
  test.each([
    ['no descriptor', u8([...gifScreen(1, 1)], [0x3b])],
    ['truncated screen', gifScreen(1, 1).slice(0, -1)],
    ['truncated color table', u8([...gifScreen(1, 1, 0x80)], [0, 0, 0])],
    ['truncated extension', u8([...gifScreen(1, 1)], [0x21, 0xfe, 4, 0x2c])],
    ['truncated descriptor', u8([...gifScreen(1, 1)], [...gifFrame(1, 1).slice(0, -1)])],
    ['zero-width frame', u8([...gifScreen(1, 1)], [...gifFrame(0, 1)])],
  ])('refuses a GIF with %s', (_, bytes) => {
    expect(rasterInfo(bytes)).toBeNull();
  });
});

describe('svgToDataUrl', () => {
  const decode = (url: string) => new TextDecoder().decode(Uint8Array.from(atob(url.slice('data:image/svg+xml;base64,'.length)), (c) => c.charCodeAt(0)));
  test('svgToDataUrl strips script and event handlers', () => {
    const url = svgToDataUrl(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="alert(1)">'
      + '<script>alert(2)</script><rect width="10" height="10" onclick="alert(3)" fill="red"/>'
      + '<a href="javascript:alert(4)"><text x="1" y="9">hi &amp; bye</text></a>'
      + '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml" onmouseover="alert(5)">x</div></foreignObject>'
      + '<animate attributeName="href" to="javascript:alert(6)"/><set attributeName="onclick" to="alert(7)"/></svg>',
    );
    expect(url).not.toBeNull();
    expect(url!).toMatch(SAFE);
    const svg = decode(url!);
    expect(svg).not.toMatch(/script|onload|onclick|onmouseover|javascript:|foreignObject|alert/i);
    expect(svg).toContain('<rect');
    expect(svg).toContain('hi &amp; bye');
    // what is drawn is well-formed SVG (an image is parsed as XML)
    const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(doc.getElementsByTagName('parsererror')).toHaveLength(0);
    expect(doc.documentElement.namespaceURI).toBe('http://www.w3.org/2000/svg');
  });
  test('an attribute value holding < stays well-formed XML', () => {
    const svg = decode(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><text x="1" y="9" class="a &lt; b"><title>a &lt; b</title>1 &lt; 2</text></svg>')!);
    const parsed = new DOMParser().parseFromString(svg, 'image/svg+xml');
    expect(parsed.getElementsByTagName('parsererror')).toHaveLength(0);
    expect(parsed.querySelector('text')?.getAttribute('class')).toBe('a < b');
  });
  test('the attribute cap applies to parsed attributes, including adjacent and spaced attributes', () => {
    const tag = (n: number, attr: (i: number) => string) =>
      '<svg xmlns="http://www.w3.org/2000/svg"><rect ' + Array.from({ length: n }, (_, i) => attr(i)).join('') + '/></svg>';
    expect(svgToDataUrl(tag(256, (i) => `z${i} = "1" `))).not.toBeNull();
    expect(svgToDataUrl(tag(257, (i) => `z${i}="1"`))).toBeNull();
    // quoted values holding spaces and '>' count once
    expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><text x="1" y="2">' + '<tspan dx="1 2 3 > 4 5 6 7">a</tspan>'.repeat(500) + '</text></svg>')).not.toBeNull();
  });
  const manyAttrs = '<rect ' + Array.from({ length: 257 }, (_, i) => `z${i}="1"`).join(' ') + '/>';
  test.each([
    ['comment', `<svg xmlns="http://www.w3.org/2000/svg"><!-- ${manyAttrs} --><rect/></svg>`],
    ['CDATA', `<svg xmlns="http://www.w3.org/2000/svg"><text><![CDATA[${manyAttrs}]]></text></svg>`],
  ])('markup-shaped %s is not a parsed element', (_, svg) => {
    expect(svgToDataUrl(svg)).not.toBeNull();
  });
  test('a quote in a comment cannot hide the next element from the attribute cap', () => {
    expect(svgToDataUrl(`<svg xmlns="http://www.w3.org/2000/svg"><!-- <g title=' -->${manyAttrs}</svg>`)).toBeNull();
  });
  test('SVG accepts XML and declines HTML parser recovery and internal DTDs', () => {
    expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><g><rect/></g></svg>')).not.toBeNull();
    expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><g><rect></svg>')).toBeNull();
    expect(svgToDataUrl('<!DOCTYPE svg [<!ENTITY label "hello">]><svg xmlns="http://www.w3.org/2000/svg"><text>&label;</text></svg>')).toBeNull();
  });
  test('design-tool styles stay: <style> and class survive, and the result is still well-formed', () => {
    const url = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><style>.st0{fill:#f00}</style><rect class="st0" width="1" height="1"/></svg>')!;
    const svg = decode(url);
    expect(svg).toContain('<style>.st0{fill:#f00}</style>');
    expect(svg).toContain('class="st0"');
  });
  // F-44 (R269): nothing in an SVG image moves. SMIL animation elements go, and so do the animation and transition
  // properties and the @keyframes rules of its styles, wherever they are written; the rest of the styling stays.
  test('SMIL animation elements are removed, whatever their case', () => {
    const svg = decode(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1">'
      + '<animate attributeName="x" values="0;9" dur="1s" repeatCount="indefinite"/>'
      + '<animateTransform attributeName="transform" type="rotate" values="0;360" dur="1s"/>'
      + '<animateMotion dur="1s" path="M0,0 L9,9"><mpath href="#p"/></animateMotion>'
      + '<animateColor attributeName="fill" values="red;blue" dur="1s"/><set attributeName="fill" to="red"/>'
      + '<ANIMATETRANSFORM attributeName="transform" type="scale" values="1;2" dur="1s"/>'
      + '<discard begin="1s"/></rect><path id="p" d="M0,0"/></svg>')!);
    expect(svg).not.toMatch(/<(animate|animateTransform|animateMotion|animateColor|set|mpath|discard)\b/i);
    expect(svg).toContain('<rect width="1" height="1"');
    expect(svg).toContain('<path id="p"');
  });
  test('@keyframes and animation or transition declarations leave a <style>; the other rules stay', () => {
    const svg = decode(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><style>'
      + '.st0{fill:#f00;animation:spin 16ms infinite linear}'
      + '@keyframes spin{from{transform:rotate(0)}to{transform:rotate(360deg)}}'
      + '@-webkit-keyframes spin{from{opacity:0}}'
      + '@media (min-width:1px){.st1{stroke:#00f;-webkit-animation-name:spin;transition:fill 1s}@keyframes pulse{from{opacity:1}}}'
      + '</style><rect class="st0" width="1" height="1"/><rect class="st1" width="1" height="1"/></svg>')!);
    expect(svg).not.toMatch(/keyframes|animation|transition/i);
    expect(svg).toMatch(/\.st0\s*\{\s*fill:/);
    expect(svg).toMatch(/\.st1\s*\{\s*stroke:/);
    expect(svg).toContain('class="st0"');
  });
  test('animation or transition in a style attribute is removed; the rest of the attribute stays', () => {
    const svg = decode(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg">'
      + '<rect style="fill: red; animation: spin 1s infinite" width="1" height="1"/>'
      + '<circle style="transition: r 1s" r="1"/><g style="opacity: 0.5"/></svg>')!);
    expect(svg).not.toMatch(/animation|transition/i);
    expect(svg).toMatch(/<rect style="fill: red;?"/);
    expect(svg).not.toMatch(/<circle[^>]*style=/);
    expect(svg).toContain('style="opacity: 0.5"');
  });
  test('a style the CSS parser cannot take apart is dropped whole when it may animate', () => {
    const real = globalThis.CSSStyleSheet;
    vi.stubGlobal('CSSStyleSheet', undefined);
    try {
      const svg = decode(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><style>.a{fill:red;anim\\61tion:spin 1s}</style>'
        + '<style>.b{fill:blue}</style><rect class="a" width="1" height="1" style="anim\\61tion:spin 1s"/></svg>')!);
      expect(svg).not.toMatch(/anim|\\61/i);
      expect(svg).toContain('<style>.b{fill:blue}</style>');
      expect(svg).not.toContain('style="');
    } finally {
      vi.stubGlobal('CSSStyleSheet', real);
    }
  });
  test('case-sensitive SVG attributes, gradients and filters survive', () => {
    const url = svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20">'
      + '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/></linearGradient>'
      + '<filter id="f"><feGaussianBlur stdDeviation="2"/></filter></defs></svg>');
    expect(url).not.toBeNull();
    const svg = decode(url!);
    expect(svg).toContain('viewBox="0 0 20 20"');
    expect(svg).toContain('<linearGradient id="g">');
    expect(svg).toContain('<feGaussianBlur stdDeviation="2"/>');
  });
  test('anything that is not an SVG, or is over the size cap, gets no address', () => {
    expect(svgToDataUrl('<html><body><img src=x onerror=alert(1)></body></html>')).toBeNull();
    expect(svgToDataUrl('just text')).toBeNull();
    expect(svgToDataUrl('')).toBeNull();
    expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>' + ' '.repeat(SVG_CHARS))).toBeNull();
    expect(svgToDataUrl('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg><svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBeNull(); // one root only
  });
});

describe('camoMap', () => {
  const CAMO = `https://camo.githubusercontent.com/${'ab'.repeat(32)}/${'cd'.repeat(10)}`;
  test('camoMap ignores non-camo src values', () => {
    const html = [
      `<p><img src="${CAMO}" data-canonical-src="https://example.com/a.png?x=1&amp;y=2" alt=""></p>`,
      '<img src="https://evil.example/x.png" data-canonical-src="https://example.com/b.png">',
      '<img src="http://camo.githubusercontent.com/abc" data-canonical-src="https://example.com/c.png">',
      '<img src="https://camo.githubusercontent.com.evil.example/abc" data-canonical-src="https://example.com/d.png">',
      '<img src="https://camo.githubusercontent.com/a&quot;onerror=x" data-canonical-src="https://example.com/e.png">',
      '<img src="javascript:alert(1)" data-canonical-src="https://example.com/f.png">',
      `<IMG data-canonical-src='https://example.com/g.png' SRC='${CAMO}'>`,
      `<img src=${CAMO} data-canonical-src=https://example.com/h.png>`,
      `<a data-canonical-src="https://example.com/i.png" href="${CAMO}">not an image</a>`,
    ].join('\n');
    const m = camoMap(html);
    expect([...m.entries()]).toEqual([
      ['https://example.com/a.png?x=1&y=2', CAMO],
      ['https://example.com/g.png', CAMO],
      ['https://example.com/h.png', CAMO],
    ]);
  });
  test('camoMap reads image tokens across comments, quoted attributes and raw text', () => {
    const tag = (name: string, suffix = '') => `<img src="${CAMO}${suffix}" data-canonical-src="https://example.com/${name}.png">`;
    const html = [
      `<!-- > ${tag('real', '/comment')} -->`,
      `<div title='> ${tag('attribute')}'>${tag('real')}</div>`,
      `<img-other src="${CAMO}" data-canonical-src="https://example.com/custom.png">`,
      `<style>${tag('style')}</style-extra>${tag('still-style')}</sTyLe>`,
      `<textarea>${tag('textarea')}</textarea><title>${tag('title')}</title>`,
      `<script><!-- <script>${tag('script')}</script>${tag('still-script')} --></script>`,
      `<noscript>${tag('noscript')}</noscript>`,
      `<IMG src="${CAMO}" src="https://evil.example" data-canonical-src="https://example.com/entity.png?x=1&colon;2">`,
      `<plaintext>${tag('plaintext')}</plaintext>${tag('still-plaintext')}`,
    ].join('\n');
    expect([...camoMap(html)]).toEqual([
      ['https://example.com/real.png', CAMO],
      ['https://example.com/entity.png?x=1:2', CAMO],
    ]);
  });
  test('camoMap is linear on hostile input and refuses input over its cap', () => {
    for (const hostile of ['<img '.repeat(200_000), '<img a="'.repeat(120_000), `<img ${'a='.repeat(400_000)}`, '<'.repeat(1_000_000)]) {
      const t0 = performance.now();
      expect(camoMap(hostile).size).toBe(0);
      expect(performance.now() - t0).toBeLessThan(300);
    }
    expect(camoMap(`<img src="${CAMO}" data-canonical-src="https://example.com/a.png">` + ' '.repeat(4 * 1024 * 1024)).size).toBe(0);
  });
});

describe('ImageLoader', () => {
  const pngTree = (n: number): Tree => Object.fromEntries(Array.from({ length: n }, (_, i) => [`docs/img/${i}.png`, { sha: sha(i + 1), bytes: png(2, 2) }]));

  test('201st image becomes placeholder', async () => {
    expect(IMAGE_CAP).toBe(200);
    const g = fakeGateway(pngTree(201));
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const results = await Promise.all(Array.from({ length: 201 }, (_, i) => loader.load(`img/${i}.png`)));
    expect(results.slice(0, 200).every((r) => r.kind === 'blob')).toBe(true);
    expect(results[200]).toEqual({ kind: 'placeholder', href: blobUrl('docs/img/200.png') });
    // the 201st was never asked for
    expect(g.calls.some((c) => c.op === 'resolvePath' && (c.vars as { path: string }).path === 'docs/img/200.png')).toBe(false);
    loader.destroy();
  });

  test('a relative PNG becomes a blob: URL made with the sniffed type; caching is by blob SHA', async () => {
    const g = fakeGateway({ 'docs/a.png': { sha: sha(7), bytes: png(4, 4) }, 'docs/b.png': { sha: sha(7), bytes: png(4, 4) } });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const a = await loader.load('a.png');
    const b = await loader.load('./b.png');
    expect(a.kind).toBe('blob');
    // F-43: one blob for both paths, and each keeps its own GitHub page for when the image still fails to load
    expect(a).toEqual({ kind: 'blob', url: (a as { url: string }).url, href: blobUrl('docs/a.png') });
    expect(b).toEqual({ ...a, href: blobUrl('docs/b.png') });
    expect(types).toEqual(['image/png']);
    expect(g.calls.filter((c) => c.op === 'getImageBlob')).toHaveLength(1);
    expect(g.calls.every((c) => c.pr === PR)).toBe(true);
    loader.destroy();
  });

  test('repository images are looked up in the commit the document shows; after a push they are placeholders, not newer images', async () => {
    const g = fakeGateway({ 'docs/a.png': { sha: sha(7), bytes: png(4, 4) } });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    expect((await loader.load('a.png')).kind).toBe('blob');
    expect(g.calls.filter((c) => c.op === 'resolvePath').map((c) => c.vars)).toEqual([{ ref: HEAD, path: 'docs/a.png' }]);
    loader.destroy();
    // The author pushed after this document opened: the gateway refuses the older commit, and nothing newer is shown.
    const pushed = fakeGateway({ 'docs/a.png': { sha: sha(8), bytes: png(4, 4) } }, { head: 'b'.repeat(40) });
    const old = new ImageLoader(pushed.gw, PR, HEAD, DOC);
    expect(await old.load('a.png')).toEqual({ kind: 'placeholder', href: blobUrl('docs/a.png') });
    expect(pushed.calls.some((c) => c.op === 'getImageBlob')).toBe(false);
    old.destroy();
  });

  test('a file over 10 MB is never fetched; directories, submodules, symlinks and missing files are placeholders linking to GitHub', async () => {
    expect(IMAGE_BYTES).toBe(10 * 1024 * 1024);
    const g = fakeGateway({
      'docs/big.png': { sha: sha(1), size: IMAGE_BYTES + 1 },
      'docs/dir': { kind: 'dir' }, 'docs/sub': { kind: 'submodule' }, 'docs/link.png': { kind: 'symlink', sha: sha(2), size: 10, bytes: png(1, 1) },
    });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    for (const [src, path] of [['big.png', 'docs/big.png'], ['dir', 'docs/dir'], ['sub', 'docs/sub'], ['link.png', 'docs/link.png'], ['gone.png', 'docs/gone.png']] as const) {
      expect(await loader.load(src)).toEqual({ kind: 'placeholder', href: blobUrl(path) });
    }
    expect(g.calls.filter((c) => c.op === 'getImageBlob')).toHaveLength(0);
    expect(made).toEqual([]);
    loader.destroy();
  });

  test('an escaping or unusable address is a placeholder with no link, and nothing is asked of GitHub', async () => {
    const g = fakeGateway({});
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    for (const src of ['../../../etc/passwd', '/../x.png', '#top', 'mailto:a@b.c', 'javascript:alert(1)', 'data:image/png;base64,AAAA', 'blob:https://evil.example/1', 'a%00.png']) {
      expect(await loader.load(src), src).toEqual({ kind: 'placeholder', href: null });
    }
    expect(g.calls).toEqual([]);
    loader.destroy();
  });

  test('bytes that are not a known raster (HTML named .png) never become a blob; an SVG becomes a sanitized data: URL', async () => {
    const g = fakeGateway({
      'docs/fake.png': { sha: sha(1), bytes: text('<html><script>alert(1)</script></html>') },
      'docs/logo.svg': { sha: sha(2), bytes: text('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><rect width="1" height="1"/></svg>') },
    });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    expect(await loader.load('fake.png')).toEqual({ kind: 'placeholder', href: blobUrl('docs/fake.png') });
    const svg = await loader.load('logo.svg');
    expect(svg.kind).toBe('data');
    expect(made).toEqual([]);
    loader.destroy();
  });

  test('valid compressed PNGs at the pixel cap load and one row over stays a placeholder', async () => {
    const width = 8192;
    const height = 4096;
    expect(MAX_PIXELS).toBe(width * height);
    const [over, at] = await Promise.all([solidPng(width, height + 1), solidPng(width, height)]);
    const g = fakeGateway({
      'docs/over.png': { sha: sha(1), bytes: over },
      'docs/at.png': { sha: sha(2), bytes: at },
    });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    expect(await loader.load('over.png')).toEqual({ kind: 'placeholder', href: blobUrl('docs/over.png') });
    expect(made).toEqual([]);
    expect((await loader.load('at.png')).kind).toBe('blob');
    expect(types).toEqual(['image/png']);
    loader.destroy();
  });

  test('a GIF with a small screen and an over-cap first frame is a placeholder; a normal GIF loads', async () => {
    const over = u8([...gifScreen(1, 1)], [...gifFrame(8192, 4097)]); // header fixture, without pixel data
    const g = fakeGateway({
      'docs/over.gif': { sha: sha(1), bytes: over },
      'docs/normal.gif': { sha: sha(2), bytes: gif(1, 1) },
    });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    expect(await loader.load('over.gif')).toEqual({ kind: 'placeholder', href: blobUrl('docs/over.gif') });
    expect(made).toEqual([]);
    expect((await loader.load('normal.gif')).kind).toBe('blob');
    expect(types).toEqual(['image/gif']);
    loader.destroy();
  });

  test('external images: one renderMarkdown call for all of them, camo addresses only; unmapped ones link to the original', async () => {
    const g = fakeGateway({}, { render: githubRender((u) => !u.includes('unmapped')) });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    loader.register('https://example.com/a.png');
    loader.register('https://unmapped.example/b.png');
    loader.register('img/local.png');
    const a = await loader.load('https://example.com/a.png');
    const b = await loader.load('https://unmapped.example/b.png');
    expect(a.kind).toBe('camo');
    expectSafe(a);
    expect(a).toEqual({ kind: 'camo', url: (a as { url: string }).url, href: 'https://example.com/a.png' }); // F-43: the original, if camo fails
    expect(b).toEqual({ kind: 'placeholder', href: 'https://unmapped.example/b.png' });
    const renders = g.calls.filter((c) => c.op === 'renderMarkdown');
    expect(renders).toHaveLength(1);
    // only the external addresses are sent, never the document's text
    expect((renders[0]!.vars as { text: string }).text).toBe('![](<https://example.com/a.png>)\n\n![](<https://unmapped.example/b.png>)\n');
    loader.destroy();
  });

  test('concurrent direct loads share one camo batch and deduplicate addresses', async () => {
    const g = fakeGateway({}, { render: githubRender() });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const a = 'https://example.com/a.png';
    const b = 'https://example.com/b.png';
    const results = await Promise.all([loader.load(a), loader.load(b), loader.load(a)]);
    expect(results.map((r) => r.kind)).toEqual(['camo', 'camo', 'camo']);
    expect(results[2]).toEqual(results[0]);
    const later = 'https://example.com/later.png';
    expect(await loader.load(later)).toEqual({ kind: 'placeholder', href: later });
    expect(g.calls).toEqual([{ op: 'renderMarkdown', pr: PR, vars: { text: `![](<${a}>)\n\n![](<${b}>)\n` } }]);
    loader.destroy();
  });

  test('no external image, no renderMarkdown call; a failed call makes every external image a placeholder', async () => {
    const g1 = fakeGateway({ 'docs/a.png': { sha: sha(1), bytes: png(1, 1) } }, { render: githubRender() });
    const l1 = new ImageLoader(g1.gw, PR, HEAD, DOC);
    await l1.load('a.png');
    expect(g1.calls.filter((c) => c.op === 'renderMarkdown')).toHaveLength(0);
    l1.destroy();

    const g2 = fakeGateway({});
    const l2 = new ImageLoader(g2.gw, PR, HEAD, DOC);
    expect(await l2.load('https://example.com/a.png')).toEqual({ kind: 'placeholder', href: 'https://example.com/a.png' });
    expect(await l2.load('https://example.com/b.png')).toEqual({ kind: 'placeholder', href: 'https://example.com/b.png' });
    expect(g2.calls.filter((c) => c.op === 'renderMarkdown')).toHaveLength(1);
    l2.destroy();

    // GitHub answering with something that is not camo is no address either
    const g3 = fakeGateway({}, { render: () => ({ ok: true, data: { html: '<img src="https://evil.example/x.png" data-canonical-src="https://example.com/a.png">' } }) });
    const l3 = new ImageLoader(g3.gw, PR, HEAD, DOC);
    expect(await l3.load('https://example.com/a.png')).toEqual({ kind: 'placeholder', href: 'https://example.com/a.png' });
    l3.destroy();
  });

  test('at most 4 fetches in flight', async () => {
    expect(MAX_IN_FLIGHT).toBe(4);
    const g = fakeGateway(pngTree(12), { hold: true });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const all = Promise.all(Array.from({ length: 12 }, (_, i) => loader.load(`img/${i}.png`)));
    for (let i = 0; i < 40; i++) { await new Promise((r) => setTimeout(r, 0)); g.release(); }
    await all;
    expect(g.maxInFlight).toBeLessThanOrEqual(4);
    expect(g.maxInFlight).toBeGreaterThan(1);
    loader.destroy();
  });

  test('destroy() revokes every blob: URL, drops queued loads, and loads that finish later make no URL', async () => {
    const g = fakeGateway(pngTree(8), { hold: true });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const first = loader.load('img/0.png');
    g.release(); await new Promise((r) => setTimeout(r, 0)); g.release(); await new Promise((r) => setTimeout(r, 0));
    expect((await first).kind).toBe('blob');
    const pending = Array.from({ length: 7 }, (_, i) => loader.load(`img/${i + 1}.png`));
    await new Promise((r) => setTimeout(r, 0));
    loader.destroy();
    expect(revoked).toEqual(made);
    g.release();
    for (let i = 0; i < 10; i++) { await new Promise((r) => setTimeout(r, 0)); g.release(); }
    for (const r of await Promise.all(pending)) expect(r.kind).toBe('placeholder');
    expect(made).toHaveLength(1);
    expect(revoked).toEqual(made);
    // started after destroy: nothing asked
    const before = g.calls.length;
    expect((await loader.load('img/3.png')).kind).toBe('placeholder');
    expect(g.calls.length).toBe(before);
  });

  test('whatever the address, the result is a blob:, a sanitized data: or a camo address, or a placeholder', async () => {
    const g = fakeGateway({
      'docs/a.png': { sha: sha(1), bytes: png(1, 1) }, 'docs/a.svg': { sha: sha(2), bytes: text('<svg xmlns="http://www.w3.org/2000/svg"/>') },
      'docs/h.png': { sha: sha(3), bytes: text('<script>alert(1)</script>') },
    }, { render: githubRender() });
    const loader = new ImageLoader(g.gw, PR, HEAD, DOC);
    const srcs = ['a.png', 'a.svg', 'h.png', 'https://example.com/x.png', 'http://example.com/y.png', '//evil.example/z.png', 'data:image/svg+xml,<svg onload=alert(1)>',
      'javascript:alert(1)', 'blob:http://localhost:3000/1', 'vbscript:x', ' https://example.com/space.png', 'https:example.com', '\\\\evil\\x.png', 'x.png#a', '?q'];
    for (const s of srcs) loader.register(s);
    for (const s of srcs) expectSafe(await loader.load(s));
    loader.destroy();
  });
});

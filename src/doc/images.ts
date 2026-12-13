// Images (Task 17, spec 7.12). Every address an image in a document may ever be given is made here, and only three
// kinds exist: a `blob:` URL made from bytes sniffRaster recognized (with that explicit type), a sanitized SVG as a
// `data:image/svg+xml` URL, or a `https://camo.githubusercontent.com/` URL GitHub's own renderer handed back. The
// document's own address is never put on an image. Relative images come from the repository through the gateway
// (resolvePath, then getImageBlob by blob SHA); external ones through GitHub's image proxy (renderMarkdown, once per
// document, on a list of just the external addresses). Anything else is a placeholder that opens the original in a new
// tab when clicked (the link rules of links.ts), or names nothing.
//
// R108: every main-thread step here is bounded. Base64 decoding, sniffing and reading the pixel size are linear in at
// most 10 MB; an SVG over SVG_CHARS is refused before it is parsed, and SVG sanitizing has a per-document time budget;
// camoMap is a linear scan over a capped input and never parses HTML through the DOM. Loads start only as an image
// nears the viewport (IntersectionObserver: no layout is read), at most MAX_IN_FLIGHT at a time.
import { Tokenizer, TokenizerMode } from 'parse5';
import { CAMO_HTML_CHARS, isSafePath, MAX_BODY_CHARS } from '../../shared/gateway/catalog';
import type { Gateway, OpResult, PrRef } from '../../shared/gateway/types';
import { githubFileUrl, type LinkContext } from './links';
import { sanitizeSvgMarkup } from './trusted';
import { isAllowedUrl } from './url';

/** At most this many images per document (spec 3); the rest are placeholders. */
export const IMAGE_CAP = 200;
/** At most this many bytes per image (my call); a bigger file is never fetched. */
export const IMAGE_BYTES = 10 * 1024 * 1024;
/** Fetches in flight at once, per document. */
export const MAX_IN_FLIGHT = 4;
/**
 * An SVG longer than this is a placeholder before it is parsed. Chromium measurements at this size stayed under
 * 500 ms, a 3x margin to the 1,500 ms bar (R108).
 */
export const SVG_CHARS = 256 * 1024;
/** Once this much time has gone on sanitizing SVGs in one document, its other SVGs are placeholders (as previews, R110). */
export const SVG_DOC_BUDGET_MS = 1_000;
/**
 * A raster image with more pixels than this is a placeholder (a decompression bomb must not crash or freeze the tab).
 * Chromium measurements with 16-bit RGBA PNGs at this size stayed within the 750 ms margin to the 1,500 ms bar.
 */
export const MAX_PIXELS = 32 * 1024 * 1024;

/**
 * What a view shows for an image. A loaded image also carries `href`, where its placeholder would lead (the original
 * outside, GitHub's page for a repository file), for when the browser still fails to load the address (F-43).
 */
export type ImageResult = { kind: 'blob' | 'data' | 'camo'; url: string; href?: string | null } | { kind: 'placeholder'; href: string | null };
/** A view watches `el` until it nears the viewport and can stop the watch on destroy. A slot counts once across redraws. */
export type ImageSlots = {
  watch(el: Element, src: string, apply: (r: ImageResult) => void, slot?: { key: object; index: number }): (() => void) | void;
};

const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
// eslint-disable-next-line no-control-regex
const CONTROL_OR_BACKSLASH = /[\u0000-\u001f\u007f\\]/;
const DATA_SVG = 'data:image/svg+xml;base64,';
const CAMO = /^https:\/\/camo\.githubusercontent\.com\/[A-Za-z0-9/_.~-]+$/;

/**
 * Where a relative image lives in the repository, or null. The query and fragment are dropped, percent-escapes are
 * decoded once, a leading `/` is the repository root (as on GitHub), and `.`/`..` resolve against the document's folder.
 * Null when the path climbs above the root, holds a NUL, another control character or a backslash, names a folder
 * (ends in `/`, `.` or `..`), has a scheme, or is not a path the gateway accepts.
 */
export function resolveImagePath(docPath: string, src: string): string | null {
  if (typeof src !== 'string' || typeof docPath !== 'string') return null;
  if (SCHEME.test(src) || src.startsWith('//') || CONTROL_OR_BACKSLASH.test(src)) return null;
  const cut = src.search(/[?#]/);
  const raw = cut === -1 ? src : src.slice(0, cut);
  if (raw === '') return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (CONTROL_OR_BACKSLASH.test(decoded)) return null;
  const segs = decoded.split('/');
  const last = segs[segs.length - 1];
  if (last === '' || last === '.' || last === '..') return null;
  const out = decoded.startsWith('/') ? [] : docPath.split('/').slice(0, -1).filter((s) => s !== '' && s !== '.');
  for (const seg of segs) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length === 0) return null; // above the root
      out.pop();
    } else out.push(seg);
  }
  if (out.length === 0) return null;
  const path = out.join('/');
  return isSafePath(path) ? path : null;
}

export type RasterType = 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
export type RasterInfo = { type: RasterType; width: number; height: number };

const be16 = (b: Uint8Array, i: number) => (b[i]! << 8) | b[i + 1]!;
const be32 = (b: Uint8Array, i: number) => ((b[i]! << 24) >>> 0) + (b[i + 1]! << 16) + (b[i + 2]! << 8) + b[i + 3]!;
const le16 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8);
const le24 = (b: Uint8Array, i: number) => b[i]! | (b[i + 1]! << 8) | (b[i + 2]! << 16);
const ascii = (b: Uint8Array, i: number, s: string) => {
  if (i + s.length > b.length) return false;
  for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false;
  return true;
};
const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const isSof = (m: number) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;

function jpegSize(b: Uint8Array): { width: number; height: number } | null {
  let i = 2;
  // Each step moves forward by at least one byte: linear in the file.
  while (i < b.length) {
    if (b[i] !== 0xff) return null;
    while (i < b.length && b[i] === 0xff) i++; // fill bytes
    if (i >= b.length) return null;
    const m = b[i]!;
    i++;
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue; // no length
    if (m === 0xd9 || m === 0xda) return null; // the image ends, or its data starts, before any frame header
    if (i + 2 > b.length) return null;
    const len = be16(b, i);
    if (len < 2) return null;
    if (isSof(m)) {
      if (len < 7 || i + 7 > b.length) return null;
      return { height: be16(b, i + 3), width: be16(b, i + 5) };
    }
    i += len;
  }
  return null;
}

function gifSize(b: Uint8Array): { width: number; height: number } | null {
  if (b.length < 13) return null;
  const flags = b[10]!;
  let i = 13 + ((flags & 0x80) !== 0 ? 3 * (2 << (flags & 7)) : 0); // skip the global color table
  let inExtension = false;
  while (i < b.length) {
    const code = b[i++]!;
    if (inExtension) {
      i += code; // sub-block length, with zero marking the end of the extension
      inExtension = code !== 0;
    } else if (code === 0x21) {
      i++; // extension label
      inExtension = true;
    } else if (code === 0x2c && i + 9 <= b.length) {
      const width = le16(b, i + 4);
      const height = le16(b, i + 6);
      if (width === 0 || height === 0) return null;
      // Chromium can grow the logical screen to cover the first frame's rectangle.
      return {
        width: Math.max(le16(b, 6), le16(b, i) + width),
        height: Math.max(le16(b, 8), le16(b, i + 2) + height),
      };
    } else return null; // trailer, truncated descriptor or unrecognized block
  }
  return null;
}

/**
 * The raster type of `bytes` from its magic bytes, with the pixel size read from its header in the same pass (PNG IHDR,
 * GIF screen and first frame, WebP VP8X/VP8L/VP8 frame header, JPEG SOFn). Null for anything else (SVG, HTML, text), a
 * header cut short, or no pixels. Linear: the GIF and JPEG walks only advance.
 */
export function rasterInfo(bytes: Uint8Array): RasterInfo | null {
  const b = bytes;
  let type: RasterType | null = null;
  let size: { width: number; height: number } | null = null;
  if (b.length >= 24 && PNG_SIG.every((v, k) => b[k] === v) && be32(b, 8) === 13 && ascii(b, 12, 'IHDR')) {
    type = 'image/png';
    size = { width: be32(b, 16), height: be32(b, 20) };
  } else if (ascii(b, 0, 'GIF87a') || ascii(b, 0, 'GIF89a')) {
    type = 'image/gif';
    size = gifSize(b);
  } else if (b.length >= 16 && ascii(b, 0, 'RIFF') && ascii(b, 8, 'WEBP')) {
    type = 'image/webp';
    if (ascii(b, 12, 'VP8X') && b.length >= 30) size = { width: 1 + le24(b, 24), height: 1 + le24(b, 27) };
    else if (ascii(b, 12, 'VP8L') && b.length >= 25 && b[20] === 0x2f) {
      const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
      size = { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    } else if (ascii(b, 12, 'VP8 ') && b.length >= 30 && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) {
      size = { width: le16(b, 26) & 0x3fff, height: le16(b, 28) & 0x3fff };
    }
  } else if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    type = 'image/jpeg';
    size = jpegSize(b);
  }
  if (type === null || size === null || size.width <= 0 || size.height <= 0) return null;
  return { type, width: size.width, height: size.height };
}

/** The raster type of `bytes` by its magic bytes (see rasterInfo), or null. A file's name or claimed type never counts. */
export function sniffRaster(bytes: Uint8Array): RasterType | null {
  return rasterInfo(bytes)?.type ?? null;
}

function bytesToBase64(bytes: Uint8Array): string {
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof native === 'function') return native.call(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function base64ToBytes(s: string): Uint8Array | null {
  try {
    const native = (Uint8Array as unknown as { fromBase64?: (s: string) => Uint8Array }).fromBase64;
    if (typeof native === 'function') return native(s);
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/**
 * An SVG as a `data:image/svg+xml;base64,` address: sanitized with DOMPurify's SVG profile (no script, no handlers, no
 * foreignObject) by trusted.ts, and written back as XML. Null for anything over SVG_CHARS, anything that is not exactly
 * one SVG root, or anything the sanitizer fails on. Drawn only by an img, where an SVG runs nothing and loads nothing.
 */
export function svgToDataUrl(svg: string): string | null {
  if (typeof svg !== 'string' || svg.length === 0 || svg.length > SVG_CHARS) return null;
  const xml = sanitizeSvgMarkup(svg);
  if (xml === null) return null;
  return DATA_SVG + bytesToBase64(new TextEncoder().encode(xml));
}

/**
 * GitHub's rendering of the external image list, read as `data-canonical-src` (the original address) → camo `src`.
 * Only `<img>` tags count, and only `src` values that are `https://camo.githubusercontent.com/…` addresses (letters,
 * digits and `/_.~-`). A linear scan (each character is looked at a bounded number of times): never a DOM parse.
 * Input over CAMO_HTML_CHARS gives an empty map.
 */
export function camoMap(renderedHtml: string): Map<string, string> {
  const out = new Map<string, string>();
  if (typeof renderedHtml !== 'string' || renderedHtml.length > CAMO_HTML_CHARS) return out;
  const ignore = () => {};
  const tokenizer = new Tokenizer({}, {
    onComment: ignore, onDoctype: ignore, onEndTag: ignore, onEof: ignore,
    onCharacter: ignore, onNullCharacter: ignore, onWhitespaceCharacter: ignore,
    onStartTag({ tagName, attrs }) {
      // The tokenizer needs its text mode set by the caller, since there is no tree builder here.
      switch (tagName) {
        case 'script': tokenizer.state = TokenizerMode.SCRIPT_DATA; break;
        case 'style': case 'xmp': case 'iframe': case 'noembed': case 'noframes': case 'noscript':
          tokenizer.state = TokenizerMode.RAWTEXT;
          break;
        case 'textarea': case 'title': tokenizer.state = TokenizerMode.RCDATA; break;
        case 'plaintext': tokenizer.state = TokenizerMode.PLAINTEXT; break;
        case 'svg': case 'math': case 'template':
          // The image-only request does not produce these contexts. Decline the whole response if one appears.
          out.clear();
          tokenizer.pause();
          break;
        case 'img': {
          const src = attrs.find((a) => a.name === 'src')?.value;
          const original = attrs.find((a) => a.name === 'data-canonical-src')?.value;
          if (src !== undefined && original && CAMO.test(src) && !out.has(original)) out.set(original, src);
          break;
        }
      }
    },
  });
  // eslint-disable-next-line no-restricted-syntax -- parse5's tokenizer emits tokens and never creates DOM nodes
  tokenizer.write(renderedHtml, true);
  return out;
}

/** True only for an address this module makes: this page's own `blob:`, a base64 SVG `data:` address, or a camo address. */
export function isImageAddress(url: unknown): url is string {
  if (typeof url !== 'string') return false;
  if (url.startsWith('blob:')) return isAllowedUrl(url, 'image');
  if (url.startsWith(DATA_SVG)) return /^[A-Za-z0-9+/]*={0,2}$/.test(url.slice(DATA_SVG.length));
  return CAMO.test(url);
}

/** An address a document may name for an image outside the repository: http or https, passing the allow-list. */
const isExternal = (src: string) => isAllowedUrl(src, 'image') && /^https?:\/\//i.test(src);
/** The same address, normalized the way GitHub may have written it (percent-encoding), for a second lookup. */
function normalized(u: string): string {
  try {
    return encodeURI(decodeURI(u));
  } catch {
    return u;
  }
}

type Waiter = () => void;

/**
 * Loads one document's images. It belongs to one editor: `destroy()` stops pending loads, disconnects its observer and
 * revokes every `blob:` URL it made. Caps: IMAGE_CAP images (counted in the order they are watched or loaded), IMAGE_BYTES
 * per image, MAX_IN_FLIGHT fetches. Cached by blob SHA (and by path, and external address).
 */
export class ImageLoader implements ImageSlots {
  private readonly gw: Gateway;
  private readonly pr: PrRef;
  private readonly ctx: LinkContext;
  private readonly now: () => number;
  private count = 0;
  private destroyed = false;
  private readonly made: string[] = [];
  private readonly byPath = new Map<string, Promise<ImageResult>>();
  private readonly bySha = new Map<string, Promise<ImageResult | null>>();
  private external: Set<string> | null = new Set();
  private camo: Promise<Map<string, string>> | null = null;
  private active = 0;
  private readonly waiting: Waiter[] = [];
  private svgSpent = 0;
  private observer: IntersectionObserver | null = null;
  private readonly onVisible = new Map<Element, Set<() => void>>();
  private readonly slots = new WeakMap<object, Map<number, boolean>>();

  constructor(gw: Gateway, pr: PrRef, headOid: string, docPath: string, now: () => number = () => performance.now()) {
    this.gw = gw;
    this.pr = pr;
    this.ctx = { owner: pr.owner, repo: pr.repo, headOid, path: docPath };
    this.now = now;
  }

  /** Notes an image the document holds, so the one renderMarkdown call can include it. Views register when they are drawn. */
  register(src: string): void {
    if (this.external !== null && this.external.size < IMAGE_CAP && isExternal(src)) this.external.add(src);
  }

  /** One image, counted against the cap now; loaded as soon as possible. */
  load(src: string): Promise<ImageResult> {
    if (this.destroyed) return Promise.resolve(this.placeholder(src));
    this.count++;
    if (this.count > IMAGE_CAP) return Promise.resolve(this.placeholder(src));
    return this.fetch(src);
  }

  /** One image a view draws: counted now (document order), loaded when `el` nears the viewport, then handed to `apply`. */
  watch(el: Element, src: string, apply: (r: ImageResult) => void, slot?: { key: object; index: number }): (() => void) | void {
    if (this.destroyed) return;
    let allowed: boolean | undefined;
    if (slot !== undefined) allowed = this.slots.get(slot.key)?.get(slot.index);
    if (allowed === undefined) {
      this.count++;
      allowed = this.count <= IMAGE_CAP;
      if (slot !== undefined) {
        let m = this.slots.get(slot.key);
        if (m === undefined) this.slots.set(slot.key, (m = new Map()));
        m.set(slot.index, allowed);
      }
    }
    if (!allowed) { apply(this.placeholder(src)); return; }
    this.register(src);
    let watching = true;
    const run = () => {
      if (watching) void this.fetch(src).then((r) => { if (watching && !this.destroyed) apply(r); });
    };
    const IO = (globalThis as { IntersectionObserver?: typeof IntersectionObserver }).IntersectionObserver;
    if (IO === undefined) queueMicrotask(run);
    else {
      this.observer ??= new IO((entries) => {
        for (const e of entries) {
          if (!e.isIntersecting) continue;
          const watchers = this.onVisible.get(e.target);
          if (watchers === undefined) continue;
          this.onVisible.delete(e.target);
          this.observer?.unobserve(e.target);
          for (const f of watchers) f();
        }
      }, { rootMargin: '600px 0px' });
      const watchers = this.onVisible.get(el);
      if (watchers !== undefined) watchers.add(run);
      else {
        this.onVisible.set(el, new Set([run]));
        this.observer.observe(el);
      }
    }
    return () => {
      watching = false;
      const watchers = this.onVisible.get(el);
      if (watchers === undefined) return;
      watchers.delete(run);
      if (watchers.size > 0) return;
      this.onVisible.delete(el);
      this.observer?.unobserve(el);
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.observer?.disconnect();
    this.observer = null;
    this.onVisible.clear();
    for (const u of this.made) URL.revokeObjectURL(u);
    while (this.waiting.length > 0) this.waiting.shift()!();
  }

  /** Where a placeholder for `src` leads when clicked, by the link rules: the original outside, GitHub's page inside, nothing otherwise. */
  private placeholder(src: string): ImageResult {
    if (isExternal(src)) return { kind: 'placeholder', href: src };
    const path = resolveImagePath(this.ctx.path, src);
    return { kind: 'placeholder', href: path === null ? null : githubFileUrl({ ...this.ctx, path }) };
  }

  private fetch(src: string): Promise<ImageResult> {
    if (this.destroyed) return Promise.resolve(this.placeholder(src));
    if (isExternal(src)) return this.fromCamo(src);
    const scheme = SCHEME.test(src);
    const path = scheme ? null : resolveImagePath(this.ctx.path, src);
    if (path === null) return Promise.resolve({ kind: 'placeholder', href: null });
    let p = this.byPath.get(path);
    if (p === undefined) this.byPath.set(path, (p = this.fromRepo(path)));
    return p;
  }

  /** Runs `call` when one of the MAX_IN_FLIGHT slots is free; null once the loader is destroyed. */
  private async limited<T>(call: () => Promise<T>): Promise<T | null> {
    while (!this.destroyed && this.active >= MAX_IN_FLIGHT) await new Promise<void>((r) => this.waiting.push(r));
    if (this.destroyed) return null;
    this.active++;
    try {
      return await call();
    } catch {
      return null;
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  private async fromRepo(path: string): Promise<ImageResult> {
    const placeholder: ImageResult = { kind: 'placeholder', href: githubFileUrl({ ...this.ctx, path }) };
    const r = await this.limited(() => this.gw.call({ op: 'resolvePath', pr: this.pr, vars: { ref: this.ctx.headOid, path } }));
    if (this.destroyed || r === null || !r.ok) return placeholder;
    const d = r.data;
    // Folders, submodules and symlinks (never followed) are placeholders; so is a file too big to fetch.
    if (d.kind !== 'file' || typeof d.blobSha !== 'string' || typeof d.size !== 'number' || d.size > IMAGE_BYTES) return placeholder;
    const sha = d.blobSha.toLowerCase();
    let b = this.bySha.get(sha);
    if (b === undefined) this.bySha.set(sha, (b = this.fromBlob(sha)));
    const loaded = await b;
    // Blobs are shared between paths, so each path's own GitHub page is added here.
    return loaded === null ? placeholder : { ...loaded, href: placeholder.href };
  }

  private async fromBlob(sha: string): Promise<ImageResult | null> {
    const r: OpResult<'getImageBlob'> | null = await this.limited(() => this.gw.call({ op: 'getImageBlob', pr: this.pr, vars: { sha } }));
    if (this.destroyed || r === null || !r.ok) return null;
    const { base64, size } = r.data;
    if (typeof base64 !== 'string' || size > IMAGE_BYTES || base64.length > Math.ceil(IMAGE_BYTES / 3) * 4) return null;
    const bytes = base64ToBytes(base64);
    if (bytes === null || bytes.length > IMAGE_BYTES) return null;
    const info = rasterInfo(bytes);
    if (info !== null) {
      if (info.width * info.height > MAX_PIXELS || this.destroyed) return null;
      const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: info.type }));
      this.made.push(url);
      return { kind: 'blob', url };
    }
    // Not a known raster: perhaps an SVG. Each UTF-8 character is at most 4 bytes, so a longer file is over the cap.
    // The last admitted SVG can exceed the 1,000 ms budget by one SVG at the cap (about 176 ms measured), below 1,500 ms total.
    if (bytes.length > SVG_CHARS * 4 || this.svgSpent >= SVG_DOC_BUDGET_MS) return null;
    const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
    const t0 = this.now();
    const url = svgToDataUrl(text);
    this.svgSpent += this.now() - t0;
    return url === null || this.destroyed ? null : { kind: 'data', url };
  }

  private async fromCamo(src: string): Promise<ImageResult> {
    const placeholder: ImageResult = { kind: 'placeholder', href: src };
    this.register(src);
    // Collect direct loads started in the same turn before sending the one request.
    this.camo ??= Promise.resolve().then(() => this.renderCamo());
    const map = await this.camo;
    if (this.destroyed) return placeholder;
    const url = map.get(src) ?? map.get(normalized(src));
    return url !== undefined && isImageAddress(url) ? { kind: 'camo', url, href: src } : placeholder;
  }

  /** The one renderMarkdown call: a Markdown list of just the external addresses (never the document's text). */
  private async renderCamo(): Promise<Map<string, string>> {
    const external = this.external;
    this.external = null;
    if (this.destroyed || external === null) return new Map();
    const lines: string[] = [];
    let length = 0;
    for (const u of external) {
      if (/[<>]/.test(u)) continue;
      // `&` escaped so that an address holding `&name;` is not read as a character reference.
      const line = `![](<${u.replace(/&/g, '\\&')}>)\n`;
      if (length + line.length + 1 > MAX_BODY_CHARS) break;
      lines.push(line);
      length += line.length + 1;
    }
    if (lines.length === 0) return new Map();
    const r = await this.limited(() => this.gw.call({ op: 'renderMarkdown', pr: this.pr, vars: { text: lines.join('\n') } }));
    if (this.destroyed || r === null || !r.ok || typeof r.data.html !== 'string') return new Map();
    const map = camoMap(r.data.html);
    for (const [k, v] of Array.from(map)) if (!map.has(normalized(k))) map.set(normalized(k), v);
    return map;
  }
}

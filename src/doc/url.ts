// The one URL allow-list for document content (spec 8.6, 9.1). Kept free of DOM and node_modules so the headless parser,
// the parse Worker and the renderer can all use it.

// Control characters (C0, DEL, C1), and the invisible characters browsers drop or treat as spaces when they read a URL.
// eslint-disable-next-line no-control-regex
const CONTROL_OR_INVISIBLE = /[\u034f\u0000-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/u;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
const LINK_SCHEMES = new Set(['http', 'https', 'mailto']);
const IMAGE_SCHEMES = new Set(['http', 'https']);

/** R225: make controls visible wherever a file path is shown. */
export function visibleControls(text: string): string {
  return text.replace(new RegExp(CONTROL_OR_INVISIBLE, 'gu'), (ch) =>
    `⟪U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟫`);
}

/**
 * True when an address from document text may be put in a link (`kind: 'link'`) or an image (`kind: 'image'`).
 *
 * - Links: http, https, mailto, relative paths and `#fragment`.
 * - Images: http, https, relative paths, and `blob:` made by this page. No mailto, no fragment, never `data:`.
 *
 * Anything else is refused: other schemes, protocol-relative (`//host`, and the backslash spellings browsers treat the same),
 * `http:`/`https:` not followed by `//` (a browser reads `https:#/x` or `https:/api` as relative to the page, N1),
 * addresses with control characters or leading or trailing space, and the empty address.
 */
export function isAllowedUrl(href: string, kind: 'link' | 'image'): boolean {
  if (typeof href !== 'string' || href === '' || href.length > 8192) return false;
  if (CONTROL_OR_INVISIBLE.test(href) || href !== href.trim() || /^\s|\s$/u.test(href)) return false;
  // Browsers read a backslash as a slash in http(s) addresses, so `\\evil.example` is `//evil.example`. No legitimate address needs one.
  if (href.includes('\\')) return false;
  if (href.startsWith('//')) return false;
  const scheme = SCHEME.exec(href)?.[1]?.toLowerCase();
  if (scheme === 'blob') return kind === 'image' && isOwnBlob(href);
  if ((scheme === 'http' || scheme === 'https') && !href.startsWith('//', scheme.length + 1)) return false;
  if (scheme !== undefined) return (kind === 'link' ? LINK_SCHEMES : IMAGE_SCHEMES).has(scheme);
  if (href.startsWith('#')) return kind === 'link';
  return true; // a relative path
}

/** A blob address is only trusted when it names this page's own origin, which is how Review-MD's own blobs look. */
function isOwnBlob(href: string): boolean {
  const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
  return typeof origin === 'string' && origin !== 'null' && origin !== '' && href.startsWith(`blob:${origin}/`) && !href.slice(origin.length + 6).includes('/');
}

// Where a link in a document goes. Pure functions: the editor puts the results on the page.
import { isAllowedUrl } from './url';

export type LinkContext = { owner: string; repo: string; headOid: string; path: string };
export type HrefKind = 'external' | 'fragment' | 'relative' | 'refused';

export const EXTERNAL_REL = 'noopener noreferrer nofollow';

export function classifyHref(href: string): HrefKind {
  if (!isAllowedUrl(href, 'link')) return 'refused';
  if (href.startsWith('#')) return 'fragment';
  return /^[a-z][a-z0-9+.-]*:/i.test(href) ? 'external' : 'relative';
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function decode(s: string): string | null {
  try {
    const d = decodeURIComponent(s);
    return CONTROL.test(d) ? null : d;
  } catch {
    return null;
  }
}

/**
 * Resolves a relative link against the file that holds it. The result is always inside the repository: `..` past the
 * root stops at the root (encoded dots and slashes are decoded first, so they cannot get around that). Null when unusable.
 */
export function resolveRepoPath(fromPath: string, rel: string): string | null {
  const decoded = decode(rel);
  if (decoded === null || decoded === '') return null;
  const base = decoded.startsWith('/') ? [] : fromPath.split('/').slice(0, -1);
  const out = base.filter((s) => s !== '' && s !== '.' && s !== '..');
  for (const seg of decoded.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return out.length > 0 ? out.join('/') : null;
}

/** GitHub's page for a relative link's target at the PR's head commit. A query string is dropped; a fragment is kept. */
export function githubBlobUrl(ctx: LinkContext, rel: string): string | null {
  const hash = rel.indexOf('#');
  const beforeFragment = hash === -1 ? rel : rel.slice(0, hash);
  const rawFragment = hash === -1 ? null : rel.slice(hash + 1);
  const pathPart = beforeFragment.split('?')[0]!;
  // The path part may be empty for `?plain=1#x`; that means "this file".
  const resolved = resolveRepoPath(ctx.path, pathPart === '' ? ctx.path.split('/').pop()! : pathPart);
  if (resolved === null) return null;
  const path = resolved.split('/').map(encodeURIComponent).join('/');
  let fragment = '';
  if (rawFragment !== null && rawFragment !== '') {
    const f = decode(rawFragment);
    if (f === null) return null;
    fragment = `#${encodeURIComponent(f)}`;
  }
  return `https://github.com/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/blob/${encodeURIComponent(ctx.headOid)}/${path}${fragment}`;
}

/**
 * GitHub's slug for one heading's text (github-slugger): lower case, then everything dropped except letters (Unicode
 * Alphabetic, so circled letters too), marks, decimal digits, connector punctuation (`_`, `‿`), joiners (ZWJ, ZWNJ),
 * spaces and hyphens; spaces become hyphens. Superscript digits, fractions and circled numbers are dropped (build-marks #1).
 */
function slugOf(text: string): string {
  return text.toLowerCase().replace(/[^\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control} -]/gu, '').replace(/ /g, '-');
}

/**
 * GitHub's heading anchors, one heading at a time in document order, numbered exactly as github-slugger does: a repeat
 * takes the next free `slug-N`, and every slug handed out (suffixed ones included) counts as taken, so no two headings
 * ever share one. Linear overall: a base's counter only goes up, and each taken slug is stepped over at most once.
 */
export function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();
  return (text) => {
    const base = slugOf(text);
    let slug = base;
    while (seen.has(slug)) {
      const n = seen.get(base)! + 1;
      seen.set(base, n);
      slug = `${base}-${n}`;
    }
    seen.set(slug, 0);
    return slug;
  };
}

/** GitHub's heading anchors for a list of headings in document order (see createSlugger). */
export function headingSlugs(headings: string[]): string[] {
  const slug = createSlugger();
  return headings.map(slug);
}

/** GitHub's page for a file at the PR's head commit. */
export function githubFileUrl(ctx: LinkContext): string {
  const path = ctx.path.split('/').map(encodeURIComponent).join('/');
  return `https://github.com/${encodeURIComponent(ctx.owner)}/${encodeURIComponent(ctx.repo)}/blob/${encodeURIComponent(ctx.headOid)}/${path}`;
}

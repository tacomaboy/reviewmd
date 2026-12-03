import { isSafePath, validatePr } from '../shared/gateway/catalog';
import type { PrRef } from '../shared/gateway/types';
import { isValidOwner } from '../shared/vault-protocol';

const DIGITS = /^[0-9]{1,15}$/;
const toNumber = (s: string): number => (DIGITS.test(s) ? Number(s) : NaN);

/**
 * What a person pastes to open a PR: `https://github.com/o/r/pull/n[/…][?…][#…]`, `github.com/o/r/pull/n`
 * (also `www.`), or `o/r#n`. Anything else, including look-alike hosts, is null.
 */
export function parsePrInput(input: string): PrRef | null {
  const s = input.trim();
  // The host is matched whole and anchored at the start, so `github.com.evil.example` and `gist.github.com` fail.
  const link = /^(?:https:\/\/)?(?:www\.)?github\.com\/([^/?#\s]+)\/([^/?#\s]+)\/pull\/([0-9]+)(?:[/?#].*)?$/i.exec(s);
  const short = /^([^/?#\s]+)\/([^/?#\s]+)#([0-9]+)$/.exec(s);
  const m = link ?? short;
  if (!m) return null;
  // The same owner rule the key vault uses, so a link accepted here can also get a key.
  if (!isValidOwner(m[1])) return null;
  return validatePr({ owner: m[1], repo: m[2], number: toNumber(m[3]!) });
}

export type Route = { kind: 'home' } | { kind: 'pr'; pr: PrRef; file?: string };

/** `#/o/r/pull/n` or `#/o/r/pull/n?file=<encoded path>`. Anything that does not validate is home. */
export function routeFromHash(hash: string): Route {
  const h = hash.startsWith('#') ? hash.slice(1) : hash;
  const q = h.indexOf('?');
  const path = q === -1 ? h : h.slice(0, q);
  const m = /^\/([^/]+)\/([^/]+)\/pull\/([0-9]+)$/.exec(path);
  if (!m) return { kind: 'home' };
  const pr = validatePr({ owner: m[1], repo: m[2], number: toNumber(m[3]!) });
  if (!pr) return { kind: 'home' };
  if (q === -1) return { kind: 'pr', pr };
  const raw = new URLSearchParams(h.slice(q + 1)).get('file');
  return raw !== null && isSafePath(raw) ? { kind: 'pr', pr, file: raw } : { kind: 'pr', pr };
}

export function hashForPr(pr: PrRef, file?: string): string {
  const base = `#/${pr.owner}/${pr.repo}/pull/${pr.number}`;
  return file === undefined || !isSafePath(file) ? base : `${base}?file=${encodeURIComponent(file)}`;
}

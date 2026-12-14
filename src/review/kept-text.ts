import { useEffect, useLayoutEffect, useRef } from 'react';
import type { PrRef } from '../../shared/gateway/types';
import type { AnchorQuote } from '../../shared/metadata';
import { isUserKey, type UserKey } from '../storage/prefs';

/**
 * F-15 (R166): the text in an open composer and the Submit review summary, kept in this tab's sessionStorage until it is
 * sent or cancelled, so "Show the latest version" or a reload never loses it. Signing out clears it with the rest of
 * the user's data. Keys are `rmd:kept:<user key>|<owner>/<repo>#<number>|<slot>`; the slots are `new:<path>`,
 * `reply:<thread id>`, `edit:<comment id>` and `summary`. Nothing else is stored: no login, token or GitHub response.
 */
export type KeptScope = { userKey: UserKey; pr: PrRef };
export type KeptSpot = { startLine: number; endLine: number; quote: AnchorQuote };
/**
 * `sending`: the text was being sent when it was last written. Found after a reload, it may already be on GitHub.
 * `blobSha` and `spot`: where a new comment was started, for a comment restored on another version of the file.
 */
export type Kept = { text: string; sending?: true; blobSha?: string; spot?: KeptSpot };
/** What the composer is doing: `done` (sent or cancelled) drops the text. */
export type KeepState = 'typing' | 'sending' | 'done';

const PREFIX = 'rmd:kept:';
const MAX_TEXT = 262_144;

function store(): Storage | null {
  try {
    // Inside the try: reading a denied `sessionStorage` throws.
    return typeof sessionStorage === 'undefined' ? null : sessionStorage;
  } catch {
    return null;
  }
}

function keyOf({ userKey, pr }: KeptScope, slot: string): string | null {
  if (!isUserKey(userKey)) return null;
  return `${PREFIX}${userKey}|${pr.owner.toLowerCase()}/${pr.repo.toLowerCase()}#${pr.number}|${slot}`;
}

// This tab's sends still in flight, with the sign-out generation they started in.
const sending = new Map<string, number>();
const generations = new Map<UserKey, number>();
const listeners = new Set<() => void>();
const generation = (userKey: UserKey) => generations.get(userKey) ?? 0;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isLine = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 1;

function isSpot(v: unknown): v is KeptSpot {
  if (!isRecord(v) || !isLine(v['startLine']) || !isLine(v['endLine']) || !isRecord(v['quote'])) return false;
  const q = v['quote'];
  return typeof q['exact'] === 'string' && q['exact'] !== '' && typeof q['prefix'] === 'string' && typeof q['suffix'] === 'string';
}

function parse(raw: string): Kept | null {
  let v: unknown;
  try { v = JSON.parse(raw); } catch { return null; }
  if (!isRecord(v) || typeof v['text'] !== 'string' || v['text'] === '' || v['text'].length > MAX_TEXT) return null;
  if (v['sending'] !== undefined && v['sending'] !== true) return null;
  if (v['blobSha'] !== undefined && (typeof v['blobSha'] !== 'string' || !/^[0-9a-f]{40,64}$/i.test(v['blobSha']))) return null;
  if (v['spot'] !== undefined && !isSpot(v['spot'])) return null;
  const kept: Kept = { text: v['text'] };
  if (v['sending'] === true) kept.sending = true;
  if (typeof v['blobSha'] === 'string') kept.blobSha = v['blobSha'];
  if (v['spot'] !== undefined) {
    const { startLine, endLine, quote } = v['spot'] as KeptSpot;
    kept.spot = { startLine, endLine, quote: { exact: quote.exact, prefix: quote.prefix, suffix: quote.suffix } };
  }
  return kept;
}

/** The text kept for this composer, or null. A damaged entry is removed. */
export function readKept(scope: KeptScope, slot: string): Kept | null {
  const key = keyOf(scope, slot);
  const s = store();
  if (key === null || s === null) return null;
  try {
    const raw = s.getItem(key);
    if (raw === null) return null;
    const kept = parse(raw);
    if (kept === null) s.removeItem(key);
    return kept;
  } catch {
    return null;
  }
}

/** True while this tab is still sending this composer's text: it is not offered again until that settles. */
export function isKeptSending(scope: KeptScope, slot: string): boolean {
  const key = keyOf(scope, slot);
  return key !== null && sending.get(key) === generation(scope.userKey);
}

/** Records what a composer holds. `done`, or empty text, removes it. */
export function keepText(scope: KeptScope, slot: string, state: KeepState, value: Omit<Kept, 'sending'>): void {
  const key = keyOf(scope, slot);
  if (key === null) return;
  const started = sending.get(key);
  if (state === 'sending') sending.set(key, generation(scope.userKey));
  else sending.delete(key);
  // A send that settles after its user signed out must not bring the text back.
  const stale = started !== undefined && started !== generation(scope.userKey);
  const s = store();
  try {
    if (state === 'done' || value.text === '') s?.removeItem(key);
    else if (!stale) s?.setItem(key, JSON.stringify(state === 'sending' ? { ...value, sending: true } : value));
  } catch {
    /* full or unavailable: the composer still holds the text */
  }
  if (started !== undefined && state !== 'sending') for (const listener of [...listeners]) listener();
}

/** Called whenever a send this tab started settles, so a composer it held can be offered again if it failed. */
export function onKeptSettled(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Sign-out: every composer text kept for this user, in this tab. */
export function clearKeptText(userKey: UserKey): void {
  if (!isUserKey(userKey)) return;
  generations.set(userKey, generation(userKey) + 1);
  const prefix = `${PREFIX}${userKey}|`;
  const s = store();
  if (s === null) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < s.length; i++) {
      const key = s.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) s.removeItem(key);
  } catch {
    /* storage is optional */
  }
}

/** Shown on a restored comment or reply that was being sent when the page reloaded. */
export const MAY_HAVE_SAVED_NOTE = 'Review-MD may have saved this comment before the page reloaded. Check the comments before you add it again.';

/**
 * Offers this composer's kept text to `apply`: once when the scope is known, and again whenever a send in this tab
 * settles (a send that failed after its composer closed leaves its text behind). Text still being sent in this tab
 * is not offered. `apply` decides whether to open a composer with it.
 */
export function useKeptRestore(scope: KeptScope | null | undefined, slot: string, apply: (kept: Kept) => void): void {
  const latest = useRef(apply);
  useLayoutEffect(() => { latest.current = apply; });
  const userKey = scope?.userKey;
  const owner = scope?.pr.owner;
  const repo = scope?.pr.repo;
  const number = scope?.pr.number;
  useEffect(() => {
    if (userKey === undefined || owner === undefined || repo === undefined || number === undefined) return;
    const at: KeptScope = { userKey, pr: { owner, repo, number } };
    const check = () => {
      if (isKeptSending(at, slot)) return;
      const kept = readKept(at, slot);
      if (kept) latest.current(kept);
    };
    check();
    return onKeptSettled(check);
  }, [userKey, owner, repo, number, slot]);
}

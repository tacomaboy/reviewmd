// Mode 1 (GitHub sign-in): the page sends { op, pr, vars } to the Worker, which holds the token in a cookie the
// page can never read. The Worker answers 401 when the access token has run out; this gateway then refreshes it.
import { CAMO_HTML_CHARS } from '../../shared/gateway/catalog';
import { decodeResponse } from '../../shared/gateway/decode';
import { gwError } from '../../shared/gateway/errors';
import type { Gateway, GatewayError, OpName, OpRequest, OpResult } from '../../shared/gateway/types';
import { isOpResult } from '../../shared/vault-protocol';
import { postJson, readSession, UID_HEADER, type Session } from '../auth/session';
import { readJson, removeKey, writeJson } from '../storage/prefs';

export const LOCK_NAME = 'rmd-token';
export const REFRESH_AHEAD_MS = 5 * 60_000;
export const TAKEN_OVER_MESSAGE =
  "Your session may have been taken over. Sign in again, and check Review-MD's access at https://github.com/settings/apps/authorizations";
export const AUTHORIZATIONS_URL = 'https://github.com/settings/apps/authorizations';
/** A refused renewal right after one of ours ended without an answer: most likely ours used the token, not a thief (F-33). */
export const RENEW_INTERRUPTED_MESSAGE =
  "Your GitHub sign-in ended, most likely because an earlier attempt to renew it was cut off. Sign in again. If this keeps happening, check Review-MD's access at https://github.com/settings/apps/authorizations";
/** Set while a renewal has no definite answer yet, in this browser (any tab). Holds a time, nothing about the user. */
export const RENEW_PENDING_KEY = 'rmd:renew-pending';

/** Sign-out: the next sign-in starts fresh, so its first refused renewal reads as a possible takeover again. */
export function forgetUnfinishedRenewal(storage?: Storage): void {
  removeKey(RENEW_PENDING_KEY, storage);
}

export type LockLike = { request<T>(name: string, options: { mode: 'shared' | 'exclusive' }, cb: () => Promise<T>): Promise<T> };

/** Same shared/exclusive rules as the browser's Web Locks, inside one page. Used where `navigator.locks` is missing. */
export function createMemoryLocks(): LockLike {
  type Waiter = { mode: 'shared' | 'exclusive'; grant: () => void };
  const names = new Map<string, { readers: number; writer: boolean; queue: Waiter[] }>();
  const stateOf = (n: string) => {
    let s = names.get(n);
    if (!s) names.set(n, (s = { readers: 0, writer: false, queue: [] }));
    return s;
  };
  function pump(s: { readers: number; writer: boolean; queue: Waiter[] }): void {
    for (;;) {
      const head = s.queue[0];
      if (!head) return;
      if (head.mode === 'exclusive') {
        if (s.readers > 0 || s.writer) return;
        s.writer = true;
      } else {
        if (s.writer) return;
        s.readers++;
      }
      s.queue.shift();
      head.grant();
    }
  }
  return {
    async request<T>(name: string, o: { mode: 'shared' | 'exclusive' }, cb: () => Promise<T>): Promise<T> {
      const s = stateOf(name);
      await new Promise<void>((grant) => { s.queue.push({ mode: o.mode, grant }); pump(s); });
      try {
        return await cb();
      } finally {
        if (o.mode === 'exclusive') s.writer = false;
        else s.readers--;
        pump(s);
      }
    },
  };
}

/**
 * `account_changed`: the browser's sign-in now belongs to another GitHub account (another tab signed in as someone else).
 * `renew_interrupted`: a renewal was refused as already used, after one of this browser's renewals got no answer.
 */
export type AuthLostReason = 'expired' | 'taken_over' | 'renew_interrupted' | 'account_changed';
export type RestoreResult = { kind: 'in'; session: Session } | { kind: 'out'; why?: 'taken_over' | 'renew_interrupted' } | { kind: 'error' };
export interface WorkerGateway extends Gateway {
  /**
   * Page load: reads the sign-in. With `tryRefresh` (this device has signed in with GitHub before) a signed-out answer gets
   * one refresh attempt, since the access cookie may have lapsed while the refresh one is still good. Only a failed
   * read is "could not check"; a refresh that does not work just means signed out.
   */
  restore(o?: { tryRefresh?: boolean }): Promise<RestoreResult>;
  /**
   * Fired once, when the sign-in is over for good (never for a network or GitHub hiccup). From then on every call answers
   * signed_out without a request.
   */
  onAuthLost(cb: (why: AuthLostReason) => void): () => void;
  /**
   * Stops this gateway for good without firing onAuthLost: the caller already knows (another tab signed out or in). Every
   * later call, including a write waiting in the queue, answers signed_out without a request.
   */
  end(): void;
}

export type WorkerGatewayOptions = {
  fetch?: typeof fetch;
  locks?: LockLike;
  now?: () => number;
  /** Where an unfinished renewal is remembered; localStorage by default (shared by the tabs, like the cookies). */
  storage?: Storage;
};

/**
 * `unavailable`: the Worker has no GitHub App (503) or cleared the cookies (400): signed out, nothing to retry. `error`: could not tell.
 * `signed_out` also covers a sign-in that turned out to be another account's.
 */
type Refresh = 'ok' | 'signed_out' | 'taken_over' | 'renew_interrupted' | 'unavailable' | 'error';
type Posted = { kind: 'result'; result: OpResult } | { kind: 'auth' };

const upstream = (): OpResult => ({ ok: false, error: gwError('upstream') });
const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Cancel over-cap HTML before reading the rest of the response. */
async function readCamoHtml(res: Response): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  // A UTF-16 code unit takes at most three UTF-8 bytes, plus three bytes for an optional initial BOM.
  const maxBytes = CAMO_HTML_CHARS * 3 + 3;
  let bytes = 0;
  let html = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        html += decoder.decode();
        return html.length <= CAMO_HTML_CHARS ? html : null;
      }
      bytes += value.byteLength;
      if (bytes > maxBytes) break;
      html += decoder.decode(value, { stream: true });
      if (html.length > CAMO_HTML_CHARS) break;
    }
    void reader.cancel().catch(() => {});
    return null;
  } finally {
    reader.releaseLock();
  }
}

export function createWorkerGateway(o: WorkerGatewayOptions = {}): WorkerGateway {
  const f: typeof fetch = o.fetch ?? ((u, i) => globalThis.fetch(u, i));
  const now = o.now ?? (() => Date.now());
  // Without the Web Locks API the lock only covers this tab, so two tabs refreshing at once could see a false 409
  // ("taken over"). Web Locks is available in every current browser on HTTPS, so this is a fallback, not the norm.
  const locks: LockLike = o.locks ?? (typeof navigator !== 'undefined' && navigator.locks ? (navigator.locks as unknown as LockLike) : createMemoryLocks());
  const listeners = new Set<(why: AuthLostReason) => void>();
  let known: Session | null = null;
  let knownLoad: Promise<void> | null = null;
  /** The GitHub account this page is for: the first one the Worker reported. It never changes (F-6). */
  let pinnedUid: number | null = null;
  /** Set once the sign-in is over (lost, or end()): no request goes out after that. */
  let over: AuthLostReason | 'ended' | null = null;

  const lost = (why: AuthLostReason) => {
    if (over) return;
    over = why;
    known = null;
    for (const cb of [...listeners]) cb(why);
  };

  /** Pins the first account seen. Another account's sign-in ends this page instead of being taken over by it. */
  function sameAccount(uid: number): boolean {
    pinnedUid ??= uid;
    if (uid === pinnedUid) return true;
    lost('account_changed');
    return false;
  }
  const uidHeaders = (): Record<string, string> => (pinnedUid === null ? {} : { [UID_HEADER]: String(pinnedUid) });

  // F-33: a renewal that got no answer may still have used the single-use refresh token at GitHub.
  const pendingStore = o.storage;
  const renewPending = () => readJson(RENEW_PENDING_KEY, pendingStore) !== undefined;
  const markRenewPending = () => writeJson(RENEW_PENDING_KEY, now(), pendingStore);
  const clearRenewPending = () => removeKey(RENEW_PENDING_KEY, pendingStore);

  /** The first read of the sign-in, shared by calls that start together. A failed read is retried by the next call. */
  function ensureKnown(): Promise<void> {
    if (known) return Promise.resolve();
    knownLoad ??= readSession(f).then((s) => {
      if (s.kind === 'in' && sameAccount(s.session.uid)) known = s.session;
      if (s.kind !== 'error') return;
      knownLoad = null;
    });
    return knownLoad;
  }

  /** Exclusive: waits for every call in flight, and holds new ones back until the new token is in place. */
  function refresh(seenGen: number | undefined): Promise<Refresh> {
    return locks.request(LOCK_NAME, { mode: 'exclusive' }, async (): Promise<Refresh> => {
      if (over) return 'signed_out';
      const s = await readSession(f);
      if (s.kind === 'error') return 'error';
      if (over) return 'signed_out';
      // Another tab signed in as someone else: never renew, nor act as, that account.
      if (s.kind === 'in' && !sameAccount(s.session.uid)) return 'signed_out';
      // Another tab may have refreshed while this one waited: then the new token is already in the cookie.
      if (s.kind === 'in' && (seenGen === undefined || s.session.gen !== seenGen)) { known = s.session; return 'ok'; }
      const interruptedBefore = renewPending();
      markRenewPending();
      let res: Response;
      try {
        res = await postJson(f, '/api/auth/refresh', '{}', uidHeaders());
      } catch {
        return 'error'; // stays marked: GitHub may have rotated the token without us hearing back
      }
      if (res.status === 409) {
        clearRenewPending();
        const why = interruptedBefore ? 'renew_interrupted' : 'taken_over';
        lost(why);
        return why;
      }
      if (res.status === 401) { clearRenewPending(); lost('expired'); return 'signed_out'; }
      if (res.status === 503 || res.status === 400) { clearRenewPending(); lost('expired'); return 'unavailable'; }
      if (res.status !== 200) return 'error'; // stays marked, as above
      clearRenewPending();
      try {
        const b: unknown = await res.json();
        if (isRecord(b) && typeof b['uid'] === 'number' && !sameAccount(b['uid'])) return 'signed_out';
        if (isRecord(b) && typeof b['exp'] === 'number' && typeof b['gen'] === 'number' && s.kind === 'in') {
          known = { ...s.session, exp: b['exp'], gen: b['gen'] };
        } else {
          known = null; // re-read on the next call
          knownLoad = null;
        }
        return 'ok';
      } catch {
        return 'error';
      }
    });
  }

  async function post(req: OpRequest): Promise<Posted> {
    if (over) return { kind: 'result', result: signedOut(over) };
    let res: Response;
    try {
      res = await postJson(f, '/api/gh/op', JSON.stringify({ op: req.op, pr: req.pr, vars: req.vars }), uidHeaders());
    } catch {
      return { kind: 'result', result: upstream() };
    }
    const raw = res.headers.get('X-RMD-Raw') === '1';
    let body: unknown;
    try {
      body = raw && req.op === 'renderMarkdown' ? await readCamoHtml(res) : await res.json();
    } catch {
      return { kind: 'result', result: upstream() };
    }
    // A stream op's answer is GitHub's own HTML or JSON, passed through unread by the Worker: decode it here.
    if (raw) return { kind: 'result', result: decodeResponse(req.op, { status: 200, headers: res.headers, body }, { pr: req.pr, vars: req.vars, now: Date.now() }) };
    if (res.status === 401 && isRecord(body) && isRecord(body['error']) && (body['error']['code'] === 'token_expired' || body['error']['code'] === 'signed_out')) {
      return { kind: 'auth' };
    }
    if (isOpResult(body)) {
      if (body.ok) return res.status === 200 ? { kind: 'result', result: { ok: true, data: body.data } } : { kind: 'result', result: upstream() };
      return { kind: 'result', result: { ok: false, error: body.error as GatewayError } };
    }
    return { kind: 'result', result: upstream() };
  }

  /** Every call holds the lock shared, so a refresh (exclusive) never runs under a request in flight. */
  const attempt = (req: OpRequest): Promise<Posted> => locks.request(LOCK_NAME, { mode: 'shared' }, () => post(req));

  function signedOut(why: AuthLostReason | 'ended'): OpResult {
    if (why === 'taken_over') return { ok: false, error: { code: 'signed_out', message: TAKEN_OVER_MESSAGE } };
    if (why === 'renew_interrupted') return { ok: false, error: { code: 'signed_out', message: RENEW_INTERRUPTED_MESSAGE } };
    return { ok: false, error: gwError('signed_out') };
  }
  const refreshFailure = (r: Exclude<Refresh, 'ok'>): OpResult =>
    r === 'taken_over' || r === 'renew_interrupted' ? signedOut(r) : r === 'signed_out' || r === 'unavailable' ? signedOut('expired') : upstream();

  return {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      const result = await run(req as OpRequest);
      return result as OpResult<N>;
    },
    async restore(opts) {
      if (over) return { kind: 'out' };
      let s = await readSession(f);
      if (s.kind === 'out' && opts?.tryRefresh) {
        const r = await refresh(undefined);
        if (r === 'taken_over' || r === 'renew_interrupted') return { kind: 'out', why: r };
        if (r === 'error') return { kind: 'error' };
        if (r === 'ok') s = await readSession(f);
      }
      if (s.kind === 'in') {
        if (!sameAccount(s.session.uid)) return { kind: 'out' };
        known = s.session;
      }
      return s;
    },
    onAuthLost(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    end() {
      over ??= 'ended';
      known = null;
    },
  };

  /** Non-null once the sign-in is over. A function, so it is read afresh after every await. */
  function halted(): OpResult | null {
    return over ? signedOut(over) : null;
  }

  async function run(req: OpRequest): Promise<OpResult> {
    let stop = halted();
    if (stop) return stop;
    await ensureKnown();
    if ((stop = halted())) return stop;
    if (known && known.exp - now() < REFRESH_AHEAD_MS) {
      await refresh(known.gen);
      // A failed refresh-ahead (GitHub hiccup) must not block the call: the token may still be good. An ended sign-in does.
      if ((stop = halted())) return stop;
    }
    let r = await attempt(req);
    if (r.kind === 'result') return r.result;
    const out = await refresh(known?.gen);
    if ((stop = halted())) return stop;
    if (out !== 'ok') return refreshFailure(out);
    r = await attempt(req);
    if (r.kind === 'result') return r.result;
    lost('expired'); // a fresh token was refused too: stop here, never loop
    return halted() ?? signedOut('expired');
  }
}

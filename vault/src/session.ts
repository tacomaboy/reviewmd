// What a vault page holds while it is unlocked: the working data key and the keys that are never saved (session-only
// and older-style ones). All of it lives in this page's memory and nowhere else (R261): nothing here is written to
// IndexedDB, localStorage or sessionStorage. Open vault pages (the hidden gateway frames and the Keys window) share it
// over the vault origin's BroadcastChannel, so it is gone when the last of them closes, at the window's `until`, and on
// Lock.
import { isValidOwner } from '../../shared/vault-protocol';

export const CHANNEL_NAME = 'rmd-vault';

export type Unlocked = { key: CryptoKey; until: number };

/** A key that is never saved. `until` is the unlock window it was added in; null when the vault has no window (session mode). */
export type MemToken = { owner: string; login: string; kind: 'fine-grained' | 'classic'; token: string; until: number | null };

/** Everything a vault page puts on the channel. A token travels only inside `memToken` and `memState`, a data key only inside `dataKey` and `memState`. */
export type ChannelMessage =
  /** A page that has just opened asks what the others hold. */
  | { type: 'memSync' }
  /** The answer to `memSync`, whole and in one message. Only a page that is still waiting for its first answer takes it. */
  | { type: 'memState'; key: CryptoKey | null; until: number | null; tokens: MemToken[] }
  /** A page has just unlocked. */
  | { type: 'dataKey'; key: CryptoKey; until: number }
  | ({ type: 'memToken' } & MemToken)
  | { type: 'memRemove'; owner: string }
  /** Lock: every page drops the data key and every memory-only key. */
  | { type: 'locked' }
  /** The list of saved keys changed. */
  | { type: 'keysChanged' };

/** What changed in this page because of another page, or because the window ran out. Never raised for this page's own calls. */
export type SessionChange = 'locked' | 'unlocked' | 'keysChanged';

export type SessionChannel = {
  postMessage(message: unknown): void;
  onmessage: ((e: MessageEvent) => void) | null;
  close(): void;
};

export type SessionOptions = {
  /** The vault's BroadcastChannel. Left out, the session is private to this page (tests). */
  channel?: SessionChannel;
  /** Whether another vault page that has finished starting is open. null: cannot tell. */
  hasPeers?: () => Promise<boolean | null>;
  /** Called once, when this page has finished starting, so later pages know they can ask it. */
  markSynced?: () => void;
  now?: () => number;
  /** How long to wait for an answer when another page is known to be open. */
  peerWaitMs?: number;
  /** How long to wait when it is not known whether another page is open. */
  blindWaitMs?: number;
  /** After this long a first answer is no longer taken: this page's own state stands. */
  adoptMs?: number;
};

export type VaultSession = {
  /** Settles once this page knows what the other pages hold (or that there are none). Never rejects. */
  whenReady(): Promise<void>;
  /** The working key while its window is open. */
  getUnlocked(): Unlocked | null;
  /** This page unlocked: keep the key and give it to the other pages. Refuses an extractable key. */
  setUnlocked(key: CryptoKey, until: number): void;
  /** Lock: drop the key and every memory-only key here and in every other page. */
  lock(): void;
  /** Memory-only keys that are still inside their window. */
  memTokens(): MemToken[];
  memToken(owner: string): MemToken | null;
  putMem(t: MemToken): void;
  /** Also tells the other pages, whether or not this page held one. */
  removeMem(owner: string): void;
  /** Tells the other pages that the saved keys changed. */
  announceKeysChanged(): void;
  subscribe(cb: (c: SessionChange) => void): () => void;
  /** The page came back from the browser's page cache: what it held may be stale, so drop it and ask again. */
  resync(): void;
  stop(): void;
};

const PEER_WAIT_MS = 1500;
const BLIND_WAIT_MS = 300;
const ADOPT_MS = 5000;
const MAX_TIMER_MS = 2 ** 31 - 1;
const MAX_MEM_TOKENS = 100;
const KINDS: readonly string[] = ['fine-grained', 'classic'];

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const hasOnly = (d: Record<string, unknown>, ...allowed: string[]) => {
  const keys = Object.keys(d);
  return keys.length === allowed.length && allowed.every((k) => keys.includes(k));
};
const isTime = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x > 0;

/** A non-extractable AES-GCM secret key, and nothing else. */
function isDataKey(x: unknown): x is CryptoKey {
  if (typeof x !== 'object' || x === null || Object.prototype.toString.call(x) !== '[object CryptoKey]') return false;
  const k = x as CryptoKey;
  return k.type === 'secret' && k.extractable === false && k.algorithm.name === 'AES-GCM';
}

/** The token fields of a `memToken` message or of one `memState` entry; `fields` are the keys the object may have. */
function memTokenOf(d: unknown, ...fields: string[]): MemToken | null {
  if (!isRecord(d) || !hasOnly(d, ...fields)) return null;
  const { owner, login, kind, token, until } = d;
  if (!isValidOwner(owner) || typeof login !== 'string' || login.length > 100 || typeof kind !== 'string' || !KINDS.includes(kind)) return null;
  if (typeof token !== 'string' || token.length < 1 || token.length > 1024) return null;
  if (until !== null && !isTime(until)) return null;
  return { owner, login, kind: kind as MemToken['kind'], token, until };
}
const TOKEN_FIELDS = ['owner', 'login', 'kind', 'token', 'until'];

export function createVaultSession(o: SessionOptions = {}): VaultSession {
  const now = o.now ?? (() => Date.now());
  const channel = o.channel;
  const subs = new Set<(c: SessionChange) => void>();
  const mem = new Map<string, MemToken>();
  let unlocked: Unlocked | null = null;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  // Starting (and re-starting after the page cache): ask the other pages once and take the first whole answer.
  let awaiting = false;
  let settled = true;
  /** A late answer changes what this page already showed, so it is announced. */
  let announce = false;
  let settle: () => void = () => {};
  let ready: Promise<void> = Promise.resolve();
  let softTimer: ReturnType<typeof setTimeout> | undefined;
  let hardTimer: ReturnType<typeof setTimeout> | undefined;
  let syncRun = 0;
  let marked = false;
  let stopped = false;

  const notify = (c: SessionChange) => {
    for (const cb of [...subs]) {
      try { cb(c); } catch { /* one listener must not stop the others */ }
    }
  };
  const post = (m: ChannelMessage) => {
    try { channel?.postMessage(m); } catch { /* a closed channel: the other pages are gone or going */ }
  };

  function disarm(): void {
    clearTimeout(expiry);
    expiry = undefined;
  }
  function arm(): void {
    disarm();
    if (!unlocked) return;
    expiry = setTimeout(() => { expiry = undefined; getUnlocked(); },Math.min(MAX_TIMER_MS, Math.max(0, unlocked.until - now())));
  }

  /** Forget everything. True when there was something to forget. */
  function drop(): boolean {
    const had = unlocked !== null || mem.size > 0;
    unlocked = null;
    mem.clear();
    disarm();
    return had;
  }

  /** Reading is also where the window ends: past `until` the key and every memory-only key are dropped and listeners hear `locked`. */
  function getUnlocked(): Unlocked | null {
    if (!unlocked) return null;
    if (now() < unlocked.until) {
      if (expiry === undefined) arm();
      return unlocked;
    }
    drop();
    notify('locked');
    return null;
  }

  function liveMem(): Map<string, MemToken> {
    getUnlocked();
    const t = now();
    for (const [owner, m] of mem) if (m.until !== null && t >= m.until) mem.delete(owner);
    return mem;
  }

  /** A memory-only key belongs to one unlock window: it is kept only while this page holds that window's data key. */
  function fits(t: MemToken): boolean {
    const u = getUnlocked();
    return t.until === null ? u === null : u !== null && u.until === t.until && now() < t.until;
  }

  function stopWaiting(): void {
    awaiting = false;
    clearTimeout(softTimer);
    clearTimeout(hardTimer);
    softTimer = hardTimer = undefined;
    settle();
  }

  function startSync(): void {
    const run = ++syncRun;
    clearTimeout(softTimer);
    clearTimeout(hardTimer);
    settled = false;
    awaiting = true;
    ready = new Promise<void>((resolve) => {
      settle = () => {
        if (run !== syncRun || settled) return;
        settled = true;
        resolve();
        if (!marked) {
          marked = true;
          try { o.markSynced?.(); } catch { /* the page still works; later pages just wait a little longer */ }
        }
      };
    });
    if (!channel) { stopWaiting(); return; }
    post({ type: 'memSync' });
    void Promise.resolve().then(() => (o.hasPeers ? o.hasPeers() : null)).catch(() => null).then((peers) => {
      if (run !== syncRun || stopped || !awaiting) return;
      if (peers === false) { stopWaiting(); return; }
      softTimer = setTimeout(() => { if (run === syncRun) { announce = true; settle(); } }, peers ? (o.peerWaitMs ?? PEER_WAIT_MS) : (o.blindWaitMs ?? BLIND_WAIT_MS));
      hardTimer = setTimeout(() => { if (run === syncRun) stopWaiting(); }, o.adoptMs ?? ADOPT_MS);
    });
  }

  function onMessage(e: MessageEvent): void {
    const d: unknown = e.data;
    if (!isRecord(d) || typeof d['type'] !== 'string') return;
    switch (d['type']) {
      case 'memSync':
        // A page that is still waiting for its own first answer has nothing to tell.
        if (!hasOnly(d, 'type') || awaiting) return;
        post({ type: 'memState', key: getUnlocked()?.key ?? null, until: unlocked?.until ?? null, tokens: [...liveMem().values()] });
        return;
      case 'memState': {
        if (!awaiting || !hasOnly(d, 'type', 'key', 'until', 'tokens')) return;
        const { key, until, tokens } = d;
        if (!Array.isArray(tokens) || tokens.length > MAX_MEM_TOKENS) return;
        if (!((key === null && until === null) || (isDataKey(key) && isTime(until)))) return;
        const parsed = tokens.map((t) => memTokenOf(t, ...TOKEN_FIELDS));
        if (parsed.some((t) => t === null)) return;
        drop();
        if (key !== null && (until as number) > now()) {
          unlocked = { key: key as CryptoKey, until: until as number };
          arm();
        }
        for (const t of parsed as MemToken[]) if (fits(t)) mem.set(t.owner.toLowerCase(), t);
        const late = announce;
        stopWaiting();
        if (late) notify(unlocked ? 'unlocked' : 'keysChanged');
        return;
      }
      case 'dataKey': {
        if (!hasOnly(d, 'type', 'key', 'until') || !isDataKey(d['key']) || !isTime(d['until']) || d['until'] <= now()) return;
        unlocked = { key: d['key'], until: d['until'] };
        arm();
        for (const [owner, m] of mem) if (m.until !== unlocked.until) mem.delete(owner); // keys from any other window
        stopWaiting();
        notify('unlocked');
        return;
      }
      case 'memToken': {
        const t = memTokenOf(Object.fromEntries(Object.entries(d).filter(([k]) => k !== 'type')), ...TOKEN_FIELDS);
        // A key from a window this page is not in (it is locked, or was unlocked again since) is dropped at once.
        if (t && fits(t)) mem.set(t.owner.toLowerCase(), t);
        return;
      }
      case 'memRemove':
        if (hasOnly(d, 'type', 'owner') && isValidOwner(d['owner'])) mem.delete(d['owner'].toLowerCase());
        return;
      case 'locked':
        if (!hasOnly(d, 'type')) return;
        drop(); // Lock means nothing usable remains
        stopWaiting(); // and an answer written before the lock must not bring it back
        notify('locked');
        return;
      case 'keysChanged':
        if (hasOnly(d, 'type')) notify('keysChanged');
        return;
    }
  }

  if (channel) channel.onmessage = onMessage;
  startSync();

  return {
    whenReady: () => ready,
    getUnlocked,
    setUnlocked(key, until) {
      if (key.extractable) throw new Error('bad_key');
      unlocked = { key, until };
      arm();
      for (const [owner, m] of mem) if (m.until !== until) mem.delete(owner);
      stopWaiting();
      post({ type: 'dataKey', key, until });
    },
    lock() {
      drop();
      stopWaiting();
      post({ type: 'locked' });
    },
    memTokens: () => [...liveMem().values()],
    memToken: (owner) => liveMem().get(owner.toLowerCase()) ?? null,
    putMem(t) {
      mem.set(t.owner.toLowerCase(), t);
      post({ type: 'memToken', ...t });
    },
    removeMem(owner) {
      mem.delete(owner.toLowerCase());
      post({ type: 'memRemove', owner });
    },
    announceKeysChanged() {
      post({ type: 'keysChanged' });
    },
    subscribe(cb) {
      subs.add(cb);
      return () => { subs.delete(cb); };
    },
    resync() {
      if (stopped || !channel) return;
      if (drop()) notify('locked');
      announce = true;
      startSync();
    },
    stop() {
      stopped = true;
      syncRun++;
      clearTimeout(softTimer);
      clearTimeout(hardTimer);
      drop();
      subs.clear();
      if (channel) {
        channel.onmessage = null;
        channel.close();
      }
    },
  };
}

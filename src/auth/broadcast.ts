// Sign-in news between the Review-MD tabs of this browser (F-6). Every tab shares the sign-in cookies and the stored
// choices, so when one tab signs out, or signs in as another GitHub account, a tab still showing the previous account must
// stop rather than act as whoever is signed in now. Only a GitHub numeric user id ever travels here; it is not secret.
// The Worker refuses an op for an account the tab does not name, so a browser without BroadcastChannel stays safe too.

export type AuthMessage = { type: 'signed-in'; uid: number } | { type: 'signed-out' };

export const AUTH_CHANNEL = 'rmd-auth';

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const hasExactKeys = (x: Record<string, unknown>, keys: string[]) => {
  const own = Object.keys(x);
  return own.length === keys.length && keys.every((k) => Object.hasOwn(x, k));
};

/** Exactly `{ type: 'signed-in', uid }` (a positive whole number) or `{ type: 'signed-out' }`; anything else is null. */
export function readAuthMessage(x: unknown): AuthMessage | null {
  if (!isRecord(x)) return null;
  if (x['type'] === 'signed-out' && hasExactKeys(x, ['type'])) return { type: 'signed-out' };
  const uid = x['uid'];
  if (x['type'] === 'signed-in' && hasExactKeys(x, ['type', 'uid']) && typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) {
    return { type: 'signed-in', uid };
  }
  return null;
}

const listeners = new Set<(m: AuthMessage) => void>();
/** This tab's one channel: a BroadcastChannel never hears its own messages, so a tab never reacts to itself. */
let channel: BroadcastChannel | null | undefined;

function open(): BroadcastChannel | null {
  if (channel !== undefined) return channel;
  try {
    channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(AUTH_CHANNEL) : null;
  } catch {
    channel = null;
  }
  if (channel) {
    channel.onmessage = (e: MessageEvent) => {
      const m = readAuthMessage(e.data);
      if (m) for (const cb of [...listeners]) cb(m);
    };
  }
  return channel;
}

/** Tells the app's other tabs in this browser. Never throws. */
export function announceAuth(m: AuthMessage): void {
  try {
    open()?.postMessage(m);
  } catch {
    /* nothing to tell them with */
  }
}

/** Calls `cb` for each message from another tab; returns the function that stops it. */
export function onAuthMessage(cb: (m: AuthMessage) => void): () => void {
  open();
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

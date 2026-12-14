// The hidden vault iframe. It runs the shared gateway executor with tokens from the wallet. The app never sees a token.
import { CATALOG, validateRequest } from '../../shared/gateway/catalog';
import { createExecutor } from '../../shared/gateway/execute';
import { KEY_CHANGED, gwError } from '../../shared/gateway/errors';
import { WriteLimiter } from '../../shared/gateway/limiter';
import type { OpResult } from '../../shared/gateway/types';
import {
  PORT_MESSAGE_VERSION, isVaultRequest,
  type VaultEvent, type VaultEventName, type VaultResponse, type VaultStatus,
} from '../../shared/vault-protocol';
import type { VaultStore } from './store';
import type { Wallet } from './wallet';

export { CHANNEL_NAME } from './session';
const GITHUB_API = 'https://api.github.com';

/** The slice of `window` the frame uses, so tests can stand one in. */
export type FrameWindow = {
  top: Window | null;
  parent: Window | null;
  addEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
  removeEventListener(type: 'message', fn: (e: MessageEvent) => void): void;
};

export type FrameOptions = {
  win: FrameWindow;
  /** Fixed by the vault build. Never taken from a message. */
  appOrigin: string;
  /** Its `session` is this page's memory and its link to the other vault pages. */
  store: VaultStore;
  wallet: Wallet;
  fetch: typeof fetch;
  /** The vault origin's one write limiter (R262). Left out, the frame limits itself the same way, unshared. */
  limiter?: WriteLimiter;
};

export type FrameHandle = { started: boolean; stop(): void };

/** Writes go out a second apart, 20 a minute at most, and stop while GitHub asks for a pause (spec 8.2, R262). */
export const VAULT_WRITE_LIMITS = { minSpacingMs: 1000, maxPerMinute: 20, holdOnRateLimit: true } as const;

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Browsers refuse to set User-Agent anyway; make sure the executor's header never goes out. */
function withoutUserAgent(f: typeof fetch): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.delete('user-agent');
    return f(input, { ...init, headers });
  }) as typeof fetch;
}

export function startGatewayFrame(o: FrameOptions): FrameHandle {
  const { win } = o;
  const noop: FrameHandle = { started: false, stop() {} };
  // A page opened on its own (or whose parent we cannot reach) must not run a gateway.
  if (!win.parent || win.top === win || win.parent === win) return noop;
  const parent = win.parent;
  let appOrigin: string;
  try {
    appOrigin = new URL(o.appOrigin).origin;
  } catch {
    return noop; // an unusable origin means nobody can be trusted
  }
  if (appOrigin === 'null') return noop;

  const session = o.store.session;
  let port: MessagePort | null = null;
  let accepted = false;

  const executor = createExecutor({
    fetch: withoutUserAgent(o.fetch),
    getToken: (pr) => o.wallet.tokenFor(pr.owner),
    apiOrigin: GITHUB_API,
    userAgent: '',
    limiter: o.limiter ?? new WriteLimiter(VAULT_WRITE_LIMITS),
    appMode: false,
  });

  function emit(event: VaultEventName): void {
    const msg: VaultEvent = { kind: 'event', event };
    port?.postMessage(msg);
  }

  // Whatever another vault page did (unlock, lock, a key added or removed), and the unlock window running out, reach
  // the app as an event; it then asks for the status again.
  const unsubscribe = session.subscribe(emit);

  async function status(): Promise<VaultStatus> {
    const cfg = await o.store.getConfig();
    const unlocked = await o.store.getUnlocked();
    const owners = (await o.wallet.listOwners()).map((k) => ({ owner: k.owner, login: k.login, kind: k.kind }));
    const needsKey = !!cfg && cfg.mode !== 'session';
    return { locked: needsKey && !unlocked, configured: !!cfg, owners };
  }

  /**
   * R289: the key and the account it belongs to are read together, and the call is admitted only with that key. A write
   * must say which account it was asked for as; if the key now belongs to another (replaced while the write waited in the
   * app's queue), it is refused before anything is sent.
   */
  async function runOp(raw: unknown, account: string | undefined): Promise<OpResult> {
    const v = validateRequest(raw);
    if (!v.ok) return { ok: false, error: { code: 'invalid', message: v.message } };
    const owner = v.req.pr.owner;
    const key = await o.wallet.keyFor(owner);
    if (!key) return noKey(owner);
    if (CATALOG[v.req.op].write && account?.toLowerCase() !== key.login.toLowerCase()) {
      return { ok: false, error: gwError('unauthorized', { owner, message: KEY_CHANGED }) };
    }
    let r: OpResult;
    try {
      r = CATALOG[v.req.op].write ? await executor.callWithKey(v.req, key.token) : await executor.call(v.req);
    } catch {
      return { ok: false, error: gwError('upstream') };
    }
    // A write that was still waiting its turn when the keys were locked or removed is refused by the gateway just before
    // it would have gone out: answer it as a call made now is answered.
    if (!r.ok && r.error.code === 'unauthorized' && !(await o.wallet.tokenFor(owner))) return noKey(owner);
    return r;
  }

  /** The answer to a call for an owner the vault has no usable key for right now. */
  async function noKey(owner: string): Promise<OpResult> {
    const cfg = await o.store.getConfig();
    const message = cfg && cfg.mode !== 'session' && !(await o.store.getUnlocked())
      ? 'Your keys are locked. Unlock them to continue.'
      : 'Review-MD has no key for that account yet.';
    return { ok: false, error: { code: 'locked', message, owner } };
  }

  async function onPortMessage(e: MessageEvent): Promise<void> {
    const data: unknown = e.data;
    if (!isVaultRequest(data)) return;
    let result: VaultResponse['result'];
    try {
      // Nothing is answered before this page knows what the other vault pages hold: an early "locked" would be wrong.
      await session.whenReady();
      if (data.kind === 'lock') {
        session.lock();
        result = await status();
      } else {
        result = data.kind === 'status' ? await status() : await runOp(data.req, data.account);
      }
    } catch {
      result = { ok: false, error: gwError('upstream') };
    }
    const res: VaultResponse = { id: data.id, result };
    port?.postMessage(res);
  }

  function onWindowMessage(e: MessageEvent): void {
    const d: unknown = e.data;
    if (accepted || !isRecord(d) || d['type'] !== 'rmd-port' || d['v'] !== PORT_MESSAGE_VERSION) return;
    if (Object.keys(d).length !== 2) return;
    if (e.origin !== appOrigin || e.source !== parent || e.ports.length !== 1) return;
    accepted = true;
    port = e.ports[0]!;
    port.onmessage = (ev) => { void onPortMessage(ev); };
  }

  win.addEventListener('message', onWindowMessage);

  return {
    started: true,
    stop() {
      win.removeEventListener('message', onWindowMessage);
      unsubscribe();
      session.stop();
      port?.close();
    },
  };
}

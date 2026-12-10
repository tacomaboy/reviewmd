// The hidden vault iframe. It runs the shared gateway executor with tokens from the wallet. The app never sees a token.
import { validateRequest } from '../../shared/gateway/catalog';
import { createExecutor } from '../../shared/gateway/execute';
import { gwError } from '../../shared/gateway/errors';
import { WriteLimiter } from '../../shared/gateway/limiter';
import type { OpResult } from '../../shared/gateway/types';
import {
  PORT_MESSAGE_VERSION, isValidOwner, isVaultRequest,
  type VaultEvent, type VaultEventName, type VaultResponse, type VaultStatus,
} from '../../shared/vault-protocol';
import type { TokenKind, VaultStore } from './store';
import type { Wallet } from './wallet';

export const CHANNEL_NAME = 'rmd-vault';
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
  store: VaultStore;
  wallet: Wallet;
  fetch: typeof fetch;
  createChannel(name: string): BroadcastChannel;
};

export type FrameHandle = { started: boolean; stop(): void };

type MemEntry = { owner: string; login: string; kind: TokenKind; token: string };

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const KINDS: readonly string[] = ['fine-grained', 'classic'];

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

  const mem = new Map<string, MemEntry>();
  let port: MessagePort | null = null;
  let accepted = false;
  let wasUnlocked = false;
  // A key that is already unlocked at start counts, so one that lapses before the first op still emits `locked`.
  void o.store.getUnlocked().then((u) => { if (u) wasUnlocked = true; }, () => {});

  const channel = o.createChannel(CHANNEL_NAME);
  const executor = createExecutor({
    fetch: withoutUserAgent(o.fetch),
    getToken: (pr) => tokenFor(pr.owner),
    apiOrigin: GITHUB_API,
    userAgent: '',
    limiter: new WriteLimiter({ minSpacingMs: 0, maxPerMinute: 20 }),
    appMode: false,
  });

  /**
   * Memory tokens follow the vault (R57): in passkey/passphrase mode they work only inside the unlock window, and
   * the whole Map goes when it ends. Session mode has no window; only a `locked` broadcast clears it.
   */
  async function liveMem(): Promise<Map<string, MemEntry>> {
    if (mem.size === 0) return mem;
    const cfg = await o.store.getConfig();
    if (cfg && cfg.mode !== 'session' && !(await o.store.getUnlocked())) mem.clear();
    return mem;
  }

  async function tokenFor(owner: string): Promise<string | null> {
    const m = (await liveMem()).get(owner.toLowerCase());
    if (m) return m.token;
    return o.wallet.tokenFor(owner);
  }

  function emit(event: VaultEventName): void {
    const msg: VaultEvent = { kind: 'event', event };
    port?.postMessage(msg);
  }

  async function status(): Promise<VaultStatus> {
    const cfg = await o.store.getConfig();
    const unlocked = await o.store.getUnlocked();
    const owners = new Map<string, { owner: string; login: string; kind: TokenKind }>();
    for (const k of await o.wallet.listOwners()) owners.set(k.owner.toLowerCase(), { owner: k.owner, login: k.login, kind: k.kind });
    for (const [k, m] of await liveMem()) owners.set(k, { owner: m.owner, login: m.login, kind: m.kind });
    const needsKey = !!cfg && cfg.mode !== 'session';
    return { locked: needsKey && !unlocked, configured: !!cfg, owners: [...owners.values()] };
  }

  async function runOp(raw: unknown): Promise<OpResult> {
    const v = validateRequest(raw);
    if (!v.ok) return { ok: false, error: { code: 'invalid', message: v.message } };
    const owner = v.req.pr.owner;
    const token = await tokenFor(owner);
    if (!token) {
      const unlocked = await o.store.getUnlocked();
      if (wasUnlocked && !unlocked) {
        wasUnlocked = false;
        emit('locked');
      }
      const cfg = await o.store.getConfig();
      const message = cfg && cfg.mode !== 'session' && !unlocked
        ? 'Your keys are locked. Unlock them to continue.'
        : 'Review-MD has no key for that account yet.';
      return { ok: false, error: { code: 'locked', message, owner } };
    }
    wasUnlocked = wasUnlocked || !mem.has(owner.toLowerCase());
    try {
      return await executor.call(v.req);
    } catch {
      return { ok: false, error: gwError('upstream') };
    }
  }

  async function onPortMessage(e: MessageEvent): Promise<void> {
    const data: unknown = e.data;
    if (!isVaultRequest(data)) return;
    let result: VaultResponse['result'];
    try {
      result = data.kind === 'status' ? await status() : await runOp(data.req);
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

  function onChannelMessage(e: MessageEvent): void {
    const d: unknown = e.data;
    if (!isRecord(d) || typeof d['type'] !== 'string') return;
    const keys = Object.keys(d);
    const only = (...allowed: string[]) => keys.length === allowed.length && allowed.every((k) => keys.includes(k));
    switch (d['type']) {
      case 'locked':
        if (!only('type')) return;
        mem.clear(); // Lock means nothing usable remains
        wasUnlocked = false;
        emit('locked');
        return;
      case 'unlocked':
      case 'keysChanged':
        if (!only('type')) return;
        if (d['type'] === 'unlocked') wasUnlocked = true;
        emit(d['type'] as VaultEventName);
        return;
      case 'memToken': {
        if (!only('type', 'owner', 'login', 'kind', 'token')) return;
        const { owner, login, kind, token } = d;
        if (!isValidOwner(owner) || typeof login !== 'string' || login.length > 100 || typeof kind !== 'string' || !KINDS.includes(kind)) return;
        if (typeof token !== 'string' || token.length < 1 || token.length > 1024) return;
        mem.set(owner.toLowerCase(), { owner, login, kind: kind as TokenKind, token });
        // A token that arrives while the vault is locked (passkey/passphrase) is dropped at once.
        void liveMem().catch(() => {});
        return;
      }
      case 'memRemove':
        if (only('type', 'owner') && isValidOwner(d['owner'])) mem.delete(d['owner'].toLowerCase());
        return;
      case 'memSync':
        if (!only('type')) return;
        // Only tokens still inside the unlock window are shared; a lapsed window clears the Map and sends nothing.
        void liveMem().then((live) => {
          for (const m of live.values()) channel.postMessage({ type: 'memToken', owner: m.owner, login: m.login, kind: m.kind, token: m.token });
        }, () => {});
        return;
    }
  }

  win.addEventListener('message', onWindowMessage);
  channel.onmessage = onChannelMessage;
  channel.postMessage({ type: 'memSync' });

  return {
    started: true,
    stop() {
      win.removeEventListener('message', onWindowMessage);
      channel.close();
      port?.close();
    },
  };
}

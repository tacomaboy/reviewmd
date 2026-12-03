// The app's side of the key vault. The app never sees a token: it sends { op, pr, vars } over a private MessageChannel
// port to the hidden vault frame, which runs the gateway executor with the stored key.
import type { Gateway, GatewayError, OpName, OpRequest, OpResult } from '../../shared/gateway/types';
import {
  PORT_MESSAGE_VERSION, isOpResult, isValidOwner, isVaultEvent, isVaultResponse, isVaultStatus,
  type VaultEventName, type VaultStatus,
} from '../../shared/vault-protocol';

export const REQUEST_TIMEOUT_MS = 60_000;
const LOAD_TIMEOUT_MS = 15_000;

export interface VaultGateway extends Gateway {
  status(): Promise<VaultStatus>;
  /** Opens the vault's key page in a popup. Call it from a click. Returns nothing: the popup holds no link back to the app. */
  openKeys(owner?: string): void;
  onEvent(cb: (e: VaultEventName) => void): () => void;
  /** Removes the frame and fails anything still waiting. */
  dispose(): void;
}

export type VaultGatewayOptions = {
  vaultOrigin: string;
  /** This app's own origin: what the vault build trusts. Kept for callers' symmetry and diagnostics. */
  appOrigin: string;
  mount: HTMLElement;
  /** Test hook. */
  timeoutMs?: number;
};

const upstream = (message: string): OpResult => ({ ok: false, error: { code: 'upstream', message } satisfies GatewayError });
const GONE = 'The key vault is not available. Reload the page and try again.';
const SLOW = 'The key vault did not answer in time. Try again.';

type Pending = { kind: 'op' | 'status'; settle: (r: unknown) => void; timer: ReturnType<typeof setTimeout> };

export function createVaultGateway(o: VaultGatewayOptions): Promise<VaultGateway> {
  const vaultOrigin = o.vaultOrigin.replace(/\/+$/, '');
  const timeoutMs = o.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('src', `${vaultOrigin}/gateway.html`);
  iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  iframe.setAttribute('referrerpolicy', 'no-referrer');
  iframe.setAttribute('title', 'ReviewMD key vault');
  iframe.setAttribute('hidden', '');

  let port: MessagePort | null = null;
  let dead = false;
  let nextId = 0;
  const pending = new Map<number, Pending>();
  const listeners = new Set<(e: VaultEventName) => void>();

  function failAll(): void {
    for (const [id, p] of [...pending]) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.settle(p.kind === 'op' ? upstream(GONE) : null);
    }
  }

  function kill(): void {
    dead = true;
    failAll();
    port?.close();
    port = null;
  }

  function send<T>(kind: 'op' | 'status', body: Record<string, unknown>, fallback: (msg: string) => T): Promise<T> {
    if (dead || !port) return Promise.resolve(fallback(GONE));
    const id = ++nextId;
    return new Promise<T>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(fallback(SLOW));
      }, timeoutMs);
      pending.set(id, { kind, timer, settle: (r) => resolve(r === null ? fallback(GONE) : (r as T)) });
      try {
        port!.postMessage({ id, kind, ...body });
      } catch {
        clearTimeout(timer);
        pending.delete(id);
        resolve(fallback(GONE));
      }
    });
  }

  function onPortMessage(e: MessageEvent): void {
    const d: unknown = e.data;
    if (isVaultEvent(d)) {
      for (const cb of [...listeners]) cb(d.event);
      return;
    }
    if (!isVaultResponse(d)) return;
    const p = pending.get(d.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(d.id);
    if (p.kind === 'op') p.settle(isOpResult(d.result) ? d.result : upstream(GONE));
    else p.settle(isVaultStatus(d.result) ? d.result : null);
  }

  const gateway: VaultGateway = {
    call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      return send('op', { req }, upstream) as Promise<OpResult<N>>;
    },
    async status() {
      const s = await send<VaultStatus | null>('status', {}, () => null);
      return s ?? { locked: true, configured: false, owners: [] };
    },
    openKeys(owner) {
      const hash = `from=app${isValidOwner(owner) ? `&owner=${encodeURIComponent(owner)}` : ''}`;
      // noopener: neither window keeps a handle to the other. The keys page learns it came from the app via #from=app.
      window.open(`${vaultOrigin}/keys.html#${hash}`, 'rmd-keys', 'popup,width=520,height=680,noopener,noreferrer');
    },
    onEvent(cb) {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    dispose() {
      kill();
      listeners.clear();
      iframe.remove();
    },
  };

  return new Promise<VaultGateway>((resolve, reject) => {
    let handshaken = false;
    const loadTimer = setTimeout(() => {
      if (handshaken) return;
      iframe.remove();
      reject(new Error('vault_unavailable'));
    }, LOAD_TIMEOUT_MS);

    iframe.addEventListener('load', () => {
      if (handshaken) {
        // The frame navigated or reloaded: the port we gave it is gone, and a new frame must not be trusted with it.
        kill();
        return;
      }
      const target = iframe.contentWindow;
      if (!target) {
        clearTimeout(loadTimer);
        reject(new Error('vault_unavailable'));
        return;
      }
      handshaken = true;
      clearTimeout(loadTimer);
      const ch = new MessageChannel();
      port = ch.port1;
      port.onmessage = onPortMessage;
      port.onmessageerror = () => kill();
      // Private port: only the frame at the vault origin receives port2.
      target.postMessage({ type: 'rmd-port', v: PORT_MESSAGE_VERSION }, vaultOrigin, [ch.port2]);
      resolve(gateway);
    });
    o.mount.append(iframe);
  });
}

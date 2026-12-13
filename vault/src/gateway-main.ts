import { WriteLimiter } from '../../shared/gateway/limiter';
import { createBrowserSession } from './browser-session';
import { createWallet } from './wallet';
import { createVaultStore } from './store';
import { startGatewayFrame, VAULT_WRITE_LIMITS } from './gateway-frame';
import { createWriteBudget } from './write-budget';

// Fixed at build time from REVIEWMD_APP_ORIGIN (see vault/vite.config.ts); a message can never change it.
const appOrigin = import.meta.env.REVIEWMD_APP_ORIGIN;

/** The vault origin's localStorage, or null where the browser refuses it. Only write times are kept there. */
function budgetStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// Only a framed page runs a gateway (startGatewayFrame checks again); opened on its own this page does nothing at all.
if (appOrigin && window.top !== window) {
  const store = createVaultStore({ session: createBrowserSession() });
  const locks = navigator.locks as LockManager | undefined;
  startGatewayFrame({
    win: window,
    appOrigin,
    store,
    wallet: createWallet(store),
    fetch: (input, init) => globalThis.fetch(input, init),
    limiter: new WriteLimiter({
      ...VAULT_WRITE_LIMITS,
      share: createWriteBudget({ storage: budgetStorage(), locks: locks ? { request: (name, fn) => locks.request(name, fn) } : null }),
    }),
  });
}

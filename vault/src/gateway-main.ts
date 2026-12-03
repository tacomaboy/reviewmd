import { createWallet } from './wallet';
import { createVaultStore } from './store';
import { startGatewayFrame } from './gateway-frame';

// Fixed at build time from REVIEWMD_APP_ORIGIN (see vault/vite.config.ts); a message can never change it.
const appOrigin = import.meta.env.REVIEWMD_APP_ORIGIN;

if (appOrigin) {
  const store = createVaultStore();
  startGatewayFrame({
    win: window,
    appOrigin,
    store,
    wallet: createWallet(store),
    fetch: (input, init) => globalThis.fetch(input, init),
    createChannel: (name) => new BroadcastChannel(name),
  });
}

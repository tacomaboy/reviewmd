// Entry for keys.html: wires the keys page to the real store, wallet, WebAuthn and the vault's broadcast channel.
import { CHANNEL_NAME } from './gateway-frame';
import { mountKeysUi, showStartFailure } from './keys-ui';
import { createWebAuthnPrfProvider } from './prf';
import { createVaultStore } from './store';
import { createWallet } from './wallet';

const root = document.getElementById('app')!;

async function start(): Promise<void> {
  const store = createVaultStore();
  const channel = new BroadcastChannel(CHANNEL_NAME);
  await mountKeysUi(root, {
    store,
    wallet: createWallet(store),
    prf: createWebAuthnPrfProvider(),
    fetch: (input, init) => globalThis.fetch(input, init),
    post: (msg) => channel.postMessage(msg),
    listen: (cb) => { channel.addEventListener('message', (e) => cb(e.data)); },
    hash: location.hash,
    close: () => window.close(),
  });
}

// A failure while starting must not leave a blank page.
start().catch(() => showStartFailure(root));

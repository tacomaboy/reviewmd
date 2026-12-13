// Entry for keys.html: wires the keys page to the real store, wallet, WebAuthn and the vault's broadcast channel.
import { isWebKitBrowser } from '../../shared/webkit';
import { createBrowserSession } from './browser-session';
import { mountKeysUi, showFramedRefusal, showStartFailure } from './keys-ui';
import { createWebAuthnPrfProvider } from './prf';
import { createVaultStore } from './store';
import { createWallet } from './wallet';

const root = document.getElementById('app')!;

/** F-26: inside a frame, another page could put its own picture over these buttons. Reading `top` can throw across origins: that is framed too. */
function isFramed(): boolean {
  try {
    return window.top !== window.self;
  } catch {
    return true;
  }
}

async function start(): Promise<void> {
  const store = createVaultStore({ session: createBrowserSession() });
  await mountKeysUi(root, {
    store,
    wallet: createWallet(store),
    prf: createWebAuthnPrfProvider(),
    fetch: (input, init) => globalThis.fetch(input, init),
    hash: location.hash,
    close: () => window.close(),
    webkit: isWebKitBrowser(navigator.userAgent),
  });
}

// The page's headers already forbid framing (frame-ancestors 'none'); this is the second lock on the same door.
// Nothing is created for a framed page: no store, no channel, no form.
if (isFramed()) showFramedRefusal(root);
// A failure while starting must not leave a blank page.
else start().catch(() => showStartFailure(root));

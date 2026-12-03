// The keys page: the only place a person types a GitHub key or a passphrase. Plain DOM, no framework.
// Every string that came from outside (owner, login) goes in through textContent. Nothing here logs, alerts or
// renders a key or passphrase, and the inputs are emptied the moment a form is submitted.
import { isValidOwner } from '../../shared/vault-protocol';
import type { PrfProvider } from './prf';
import { PrfUnsupportedError } from './prf';
import type { VaultConfig, VaultStore } from './store';
import { WipeBlockedError } from './store';
import { lock, setUpPasskey, setUpPassphrase, setUpSession, UnlockError, unlockWithPasskey, unlockWithPassphrase } from './unlock';
import { tokenTemplateUrl, validateToken, type ValidateResult } from './validate-token';
import type { OwnerKey, Wallet } from './wallet';
import { WalletError } from './wallet';

/** Everything this page ever puts on the channel. A token only ever travels inside `memToken`. */
export type ChannelMessage =
  | { type: 'locked' }
  | { type: 'unlocked' }
  | { type: 'keysChanged' }
  | { type: 'memRemove'; owner: string }
  | { type: 'memToken'; owner: string; login: string; kind: 'fine-grained' | 'classic'; token: string };

export type KeysUiDeps = {
  store: VaultStore;
  wallet: Wallet;
  prf: PrfProvider;
  fetch: typeof fetch;
  post(msg: ChannelMessage): void;
  /** `location.hash`. Only `from=app` and a well-formed `owner` are read from it. */
  hash: string;
  close(): void;
};

export const MIN_PASSPHRASE_CHARS = 12;

/** The hash only pre-fills and says who opened the page. It is never trusted for anything else. */
export function parseHash(hash: string): { fromApp: boolean; owner: string | null } {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const owner = p.get('owner');
  return { fromApp: p.get('from') === 'app', owner: isValidOwner(owner) ? owner : null };
}

const UNLOCK_COPY: Record<string, string> = {
  wrong_secret: "That didn't work. Check what you typed and try again.",
  cancelled: 'The passkey prompt was closed. Try again when you are ready.',
  prf_unsupported: "This device or browser can't unlock with a passkey. Use a passphrase instead.",
  corrupt_config: 'The saved settings look damaged. Sign out below to erase them and start again.',
  confirm_required: 'You already have saved keys. Confirm that you want to erase them to continue.',
  not_set_up: 'Nothing is set up yet. Choose how to remember your keys first.',
  wrong_mode: 'Your keys are remembered a different way. Reload this page and try again.',
};

/** Plain-language text for anything the vault can throw. Never echoes the error's own words. */
export function errorCopy(e: unknown): string {
  if (e instanceof UnlockError) return UNLOCK_COPY[e.code] ?? 'Something went wrong. Try again.';
  if (e instanceof WalletError) return 'Your keys are locked. Unlock them first.';
  if (e instanceof WipeBlockedError) return 'Close your other ReviewMD tabs to finish erasing your keys — they will be erased as soon as those tabs close.';
  return 'Something went wrong. Try again.';
}

const REASON_COPY: Record<Extract<ValidateResult, { ok: false }>['reason'], string> = {
  not_a_token: "That doesn't look like a GitHub key. Keys start with github_pat_ (or ghp_ for older-style keys).",
  classic_not_allowed: 'Older-style keys give wide access, so they are off by default. Tick "Allow an older-style key" below if you really want to use one.',
  rejected: 'GitHub did not accept that key. It may be mistyped, expired or removed.',
  org_approval_pending: 'Your organization has to approve this key first. Ask an owner to approve it, then try again.',
  no_access_to_pr: "This key can't see that pull request. Make sure it covers the right repository.",
  unreachable: "Couldn't reach GitHub. Check your connection and try again.",
};

type Child = Node | string | null | false;
function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean> = {}, ...kids: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false) continue;
    el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids) if (kid !== null && kid !== false) el.append(typeof kid === 'string' ? document.createTextNode(kid) : kid);
  return el;
}

const label = (text: string, input: HTMLElement) => h('label', {}, h('span', {}, text), input);
const button = (text: string, act: string, extra: Record<string, string> = {}) => h('button', { type: 'button', 'data-act': act, ...extra }, text);
const submitButton = (text: string) => h('button', { type: 'submit' }, text);

export async function mountKeysUi(root: HTMLElement, deps: KeysUiDeps): Promise<void> {
  const { store, wallet, prf, post } = deps;
  const opened = parseHash(deps.hash);
  let busy = false;

  const screen = (...kids: Child[]) => {
    root.replaceChildren(h('main', {}, h('h1', {}, 'ReviewMD keys'), ...kids));
  };
  const note = (kind: 'error' | 'info', msg: string) => h('p', { role: kind === 'error' ? 'alert' : 'status', 'data-role': 'message', class: kind }, msg);
  const setNote = (kind: 'error' | 'info', msg: string) => {
    root.querySelector('[data-role="message"]')?.remove();
    const where = root.querySelector('main');
    where?.insertBefore(note(kind, msg), where.children[1] ?? null);
  };

  /** In-page dialog. `window.confirm` is not used: it can be blocked and cannot be styled or tested. */
  function askConfirm(message: string, yes: string): Promise<boolean> {
    return new Promise((resolve) => {
      const dialog = h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Please confirm' }, h('p', {}, message), button(yes, 'confirm-yes'), button('No, keep things as they are', 'confirm-no'));
      const finish = (v: boolean) => { dialog.remove(); resolve(v); };
      dialog.querySelector('[data-act="confirm-yes"]')!.addEventListener('click', () => finish(true));
      dialog.querySelector('[data-act="confirm-no"]')!.addEventListener('click', () => finish(false));
      root.append(dialog);
    });
  }

  const guard = async (fn: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try { await fn(); } finally { busy = false; }
  };

  const hasUnlockedVault = async (cfg: VaultConfig) => cfg.mode === 'session' || (await store.getUnlocked()) !== null;

  async function route(): Promise<void> {
    const cfg = await store.getConfig();
    if (!cfg) return showSetup();
    if (!(await hasUnlockedVault(cfg))) return showUnlock(cfg);
    return showMain(cfg);
  }

  // ---- sign out -------------------------------------------------------------------------------------------------

  async function signOut(): Promise<void> {
    const ok = await askConfirm('This erases every key saved in ReviewMD on this device and locks everything. You would have to add your keys again.', 'Yes, erase my keys');
    if (!ok) return;
    await guard(async () => {
      let blocked = false;
      try {
        await wallet.wipe();
      } catch (e) {
        if (!(e instanceof WipeBlockedError)) { setNote('error', errorCopy(e)); return; }
        blocked = true;
      }
      post({ type: 'locked' }); // the frames drop their memory copies either way
      post({ type: 'keysChanged' });
      if (blocked) {
        screen(note('info', errorCopy(new WipeBlockedError())));
        return;
      }
      await showSetup();
    });
  }

  const signOutButton = () => button('Sign out and erase my keys', 'sign-out');
  const wireSignOut = () => root.querySelector('[data-act="sign-out"]')?.addEventListener('click', () => { void signOut(); });

  // ---- setup ----------------------------------------------------------------------------------------------------

  async function showSetup(opts: { notice?: string; forcePassphrase?: boolean; switching?: boolean } = {}): Promise<void> {
    const supported = await prf.isSupported().catch(() => false);
    const passkeyOk = supported && !opts.forcePassphrase;
    const choice = passkeyOk ? 'passkey' : 'passphrase';
    const radio = (value: string, text: string, hint: string, disabled = false) => {
      const input = h('input', { type: 'radio', name: 'storage', value, disabled, checked: value === choice });
      return h('label', { class: 'choice' }, input, h('span', {}, h('strong', {}, text), h('small', {}, hint)));
    };
    const pass1 = h('input', { type: 'password', name: 'passphrase', autocomplete: 'new-password', spellcheck: 'false' });
    const pass2 = h('input', { type: 'password', name: 'passphrase2', autocomplete: 'new-password', spellcheck: 'false' });
    const passBox = h('div', { 'data-role': 'passphrase-fields' }, label(`Passphrase (at least ${MIN_PASSPHRASE_CHARS} characters)`, pass1), label('Type it again', pass2));
    const form = h('form', { 'data-form': 'setup' },
      h('p', {}, 'Choose how ReviewMD should remember your keys on this device.'),
      radio('passkey', 'Remember with a passkey', passkeyOk ? 'Unlock with your fingerprint, face, PIN or security key. Recommended.' : 'Not available on this device or browser.', !passkeyOk),
      radio('passphrase', 'Remember with a passphrase', 'Type a passphrase to unlock. If you forget it, your saved keys cannot be recovered.'),
      radio('session', 'This session only', 'Nothing is saved. Keys are forgotten when you lock or close ReviewMD.'),
      passBox,
      submitButton('Continue'),
      opts.switching ? button('Cancel', 'cancel') : false,
    );
    screen(opts.notice ? note('info', opts.notice) : false, form);

    const chosen = () => [...form.querySelectorAll<HTMLInputElement>('input[name="storage"]')].find((r) => r.checked)?.value ?? choice;
    const syncPassBox = () => { if (chosen() === 'passphrase') passBox.removeAttribute('hidden'); else passBox.setAttribute('hidden', ''); };
    syncPassBox();
    form.addEventListener('change', syncPassBox);
    form.querySelector('[data-act="cancel"]')?.addEventListener('click', () => { void route(); });

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const mode = chosen();
      const p1 = pass1.value;
      const p2 = pass2.value;
      pass1.value = '';
      pass2.value = '';
      void guard(async () => {
        if (mode === 'passphrase') {
          if ([...p1].length < MIN_PASSPHRASE_CHARS) return setNote('error', `Use at least ${MIN_PASSPHRASE_CHARS} characters for your passphrase.`);
          if (p1 !== p2) return setNote('error', 'The two passphrases do not match. Type them again.');
        }
        const hasKeys = (await wallet.listOwners()).length > 0;
        if (hasKeys && !(await askConfirm('Changing how keys are remembered erases the keys you have saved here. You would add them again afterwards.', 'Yes, erase them and continue'))) return;
        const setup = { wipeTokens: hasKeys };
        try {
          if (mode === 'passkey') await setUpPasskey(prf, store, setup);
          else if (mode === 'passphrase') await setUpPassphrase(p1, store, setup);
          else await setUpSession(store, setup);
        } catch (e) {
          const unsupported = e instanceof PrfUnsupportedError || (e instanceof UnlockError && e.code === 'prf_unsupported');
          if (mode === 'passkey' && unsupported) {
            await showSetup({ forcePassphrase: true, switching: opts.switching, notice: "This device or browser can't unlock with a passkey, so choose a passphrase instead." });
            return;
          }
          if (mode === 'passkey' && e instanceof Error && ['NotAllowedError', 'AbortError'].includes(e.name)) return setNote('error', errorCopy(new UnlockError('cancelled')));
          return setNote('error', errorCopy(e));
        }
        if (hasKeys) {
          wallet.forgetMemoryTokens();
          post({ type: 'locked' });
        }
        if (mode !== 'session') post({ type: 'unlocked' });
        if (mode === 'session' || hasKeys) post({ type: 'keysChanged' });
        await route();
      });
    });
  }

  // ---- unlock ---------------------------------------------------------------------------------------------------

  async function afterUnlock(): Promise<void> {
    post({ type: 'unlocked' });
    await route();
    if (opened.fromApp) deps.close();
  }

  function showUnlock(cfg: VaultConfig): void {
    if (cfg.mode === 'passkey') {
      screen(h('p', {}, 'Your keys are locked.'), button('Unlock with passkey', 'unlock-passkey'), signOutButton());
      root.querySelector('[data-act="unlock-passkey"]')!.addEventListener('click', () => {
        void guard(async () => {
          try { await unlockWithPasskey(prf, store); } catch (e) { return setNote('error', errorCopy(e)); }
          await afterUnlock();
        });
      });
    } else {
      const pass = h('input', { type: 'password', name: 'passphrase', autocomplete: 'current-password', spellcheck: 'false' });
      const form = h('form', { 'data-form': 'unlock' }, h('p', {}, 'Your keys are locked.'), label('Passphrase', pass), submitButton('Unlock'));
      screen(form, signOutButton());
      form.addEventListener('submit', (ev) => {
        ev.preventDefault();
        const secret = pass.value;
        pass.value = '';
        void guard(async () => {
          try { await unlockWithPassphrase(secret, store); } catch (e) { return setNote('error', errorCopy(e)); }
          await afterUnlock();
        });
      });
    }
    wireSignOut();
  }

  // ---- main screen ----------------------------------------------------------------------------------------------

  const KIND_COPY = { 'fine-grained': 'fine-grained key', classic: 'older-style key' } as const;

  function ownerRow(k: OwnerKey): HTMLElement {
    return h('li', {},
      h('strong', {}, k.owner),
      ' — ',
      h('span', {}, `signed in as ${k.login}, ${KIND_COPY[k.kind]}, ${k.persisted ? 'saved on this device' : 'this session only'} `),
      button('Remove', 'remove', { 'data-owner': k.owner }),
    );
  }

  async function showMain(cfg: VaultConfig): Promise<void> {
    const owners = await wallet.listOwners();
    const ownerInput = h('input', { type: 'text', name: 'owner', autocomplete: 'off', spellcheck: 'false', maxlength: '39' });
    if (opened.owner) ownerInput.value = opened.owner;
    const keyInput = h('input', { type: 'password', name: 'key', autocomplete: 'off', spellcheck: 'false' });
    const classic = h('input', { type: 'checkbox', name: 'classic' });
    const commentOnly = h('input', { type: 'checkbox', name: 'commentOnly' });
    const links = h('p', { 'data-role': 'template-links' });
    const form = h('form', { 'data-form': 'add-key' },
      h('h2', {}, 'Add a key'),
      h('p', {}, 'A key lets ReviewMD read and comment on pull requests in one GitHub account or organization. It stays in this browser and is only ever sent to GitHub.'),
      label('GitHub user or organization', ownerInput),
      links,
      label('Your key', keyInput),
      h('label', { class: 'check' }, commentOnly, h('span', {}, 'I only want to leave comments, not change files')),
      h('label', { class: 'check' }, classic, h('span', {}, 'Allow an older-style key (wider access, less safe)')),
      submitButton('Check and save key'),
    );

    const updateLinks = () => {
      const owner = ownerInput.value.trim();
      if (!isValidOwner(owner)) { links.replaceChildren('Type the owner name above to get a link that fills in the key form on GitHub.'); return; }
      const a = h('a', { 'data-role': 'template-link', href: tokenTemplateUrl({ owner, commentOnly: commentOnly.checked }), target: '_blank', rel: 'noopener noreferrer' }, `Create a key for ${owner} on GitHub`);
      links.replaceChildren(a);
    };
    updateLinks();
    ownerInput.addEventListener('input', updateLinks);
    commentOnly.addEventListener('change', updateLinks);

    screen(
      h('p', { 'data-role': 'mode' }, cfg.mode === 'passkey' ? 'Keys are remembered with a passkey.' : cfg.mode === 'passphrase' ? 'Keys are remembered with a passphrase.' : 'Keys are kept for this session only.'),
      h('h2', {}, 'Your keys'),
      owners.length === 0 ? h('p', {}, 'No keys yet.') : h('ul', { 'data-role': 'owners' }, ...owners.map(ownerRow)),
      form,
      h('div', { class: 'actions' }, button('Lock', 'lock'), button('Change how keys are remembered', 'change-storage'), signOutButton()),
    );
    wireSignOut();

    root.querySelectorAll<HTMLButtonElement>('[data-act="remove"]').forEach((b) => {
      b.addEventListener('click', () => {
        const owner = b.getAttribute('data-owner')!;
        void guard(async () => {
          await wallet.remove(owner);
          post({ type: 'memRemove', owner });
          post({ type: 'keysChanged' });
          await showMain(cfg);
        });
      });
    });
    root.querySelector('[data-act="lock"]')!.addEventListener('click', () => {
      void guard(async () => {
        await lock(store, wallet);
        post({ type: 'locked' });
        await route();
      });
    });
    root.querySelector('[data-act="change-storage"]')!.addEventListener('click', () => { void showSetup({ switching: true }); });

    form.addEventListener('submit', (ev) => {
      ev.preventDefault();
      const owner = ownerInput.value.trim();
      const token = keyInput.value;
      const allowClassic = classic.checked;
      keyInput.value = '';
      void guard(async () => {
        if (!isValidOwner(owner)) return setNote('error', 'Enter the GitHub user or organization name this key is for.');
        const res = await validateToken(token, null, deps.fetch, { allowClassic });
        if (!res.ok) return setNote('error', REASON_COPY[res.reason]);
        try {
          await wallet.put(owner, { token: token.trim(), kind: res.kind, login: res.login });
        } catch (e) {
          if (e instanceof WalletError) { await route(); return setNote('error', errorCopy(e)); }
          return setNote('error', errorCopy(e));
        }
        const stored = (await wallet.listOwners()).find((k) => k.owner.toLowerCase() === owner.toLowerCase());
        if (stored && !stored.persisted) post({ type: 'memToken', owner, login: res.login, kind: res.kind, token: token.trim() });
        else post({ type: 'memRemove', owner }); // a saved key replaces any memory copy the frames still hold
        post({ type: 'keysChanged' });
        await showMain(cfg);
        setNote('info', `Saved your key for ${owner} (signed in as ${res.login}).`);
        if (opened.fromApp && opened.owner && opened.owner.toLowerCase() === owner.toLowerCase()) deps.close();
      });
    });
  }

  await route();
}

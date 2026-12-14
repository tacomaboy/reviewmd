// The keys page: the only place a person types a GitHub key or a passphrase. Plain DOM, no framework.
// Every string that came from outside (owner, login) goes in through textContent. Nothing here logs, alerts or
// renders a key or passphrase, and the inputs are emptied the moment a form is submitted.
import { isValidOwner } from '../../shared/vault-protocol';
import { KEYS_PAGE_WEBKIT_NOTE } from '../../shared/webkit';
import type { PrRef } from '../../shared/gateway/types';
import type { PrfProvider } from './prf';
import { PrfUnsupportedError } from './prf';
import type { VaultConfig, VaultStore } from './store';
import { WipeBlockedError } from './store';
import { lock, setUpPasskey, setUpPassphrase, setUpSession, UnlockError, unlockWithPasskey, unlockWithPassphrase } from './unlock';
import { tokenTemplateUrl, validateToken, type ValidateResult } from './validate-token';
import type { OwnerKey, Wallet } from './wallet';
import { WalletError } from './wallet';

export type KeysUiDeps = {
  /** Its `session` is this page's memory and its link to the other vault pages (the gateway frames). */
  store: VaultStore;
  wallet: Wallet;
  prf: PrfProvider;
  fetch: typeof fetch;
  /** `location.hash`. Only `from=app`, `signout=1`, a well-formed `owner` and a well-formed `pr` are read from it. */
  hash: string;
  close(): void;
  /** Safari, or any browser on iPhone and iPad: keys saved here do not reach the app there yet (F-23). */
  webkit?: boolean;
};

export const MIN_PASSPHRASE_CHARS = 12;

/**
 * The hash only pre-fills and says who opened the page. It is never trusted for anything else. `signout=1` (the app's
 * Sign out) only puts the "erase my keys?" question on screen: nothing is erased until the person says yes (R71).
 */
export function parseHash(hash: string): { fromApp: boolean; signOut: boolean; owner: string | null; pr: PrRef | null } {
  const p = new URLSearchParams(hash.replace(/^#/, ''));
  const owner = p.get('owner');
  return { fromApp: p.get('from') === 'app', signOut: p.get('signout') === '1', owner: isValidOwner(owner) ? owner : null, pr: parsePrParam(p.get('pr')) };
}

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;
const PR_NUMBER = /^[1-9][0-9]*$/;
/** `pr=<owner>/<repo>/<number>`, strictly: GitHub's owner rule, the repo name rule, a positive safe integer. Anything else is absent. */
export function parsePrParam(value: string | null): PrRef | null {
  if (value === null) return null;
  const parts = value.split('/');
  if (parts.length !== 3) return null;
  const [owner, repo, num] = parts as [string, string, string];
  if (!isValidOwner(owner) || !REPO_NAME.test(repo) || repo === '.' || repo === '..' || !PR_NUMBER.test(num)) return null;
  const number = Number(num);
  return Number.isSafeInteger(number) && number > 0 ? { owner, repo, number } : null;
}

/** Shown when the page could not even start. Plain text only. */
export function showStartFailure(root: HTMLElement): void {
  root.textContent = 'The key vault could not start. Reload the page to try again.';
}

/** Shown when keys.html is inside a frame (F-26): it never asks for a key or a passphrase there. Plain text only. */
export function showFramedRefusal(root: HTMLElement): void {
  root.textContent = 'This page only works in its own window.';
}

/** R261: said wherever a way of remembering keys is chosen or shown. */
const UNLOCK_WINDOW_COPY = 'Your keys stay unlocked for up to 8 hours while Review-MD is open. Closing or reloading your last Review-MD tab locks them, and you unlock again.';
const SESSION_ONLY_COPY = 'Keys are forgotten when you lock, or when you close or reload your last Review-MD tab.';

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
  if (e instanceof WipeBlockedError) return 'Close your other Review-MD tabs to finish erasing your keys — they will be erased as soon as those tabs close.';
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
  const { store, wallet, prf } = deps;
  const session = store.session;
  const opened = parseHash(deps.hash);
  let busy = false;
  let closeDialog: (() => void) | null = null;
  let refreshOwners: (() => Promise<void>) | null = null;
  let current: 'setup' | 'unlock' | 'main' | null = null;
  /** The app's Sign out opened this page: the erase question is owed until the person answers it. */
  let eraseAsked = opened.signOut;

  const screen = (name: 'setup' | 'unlock' | 'main' | null, ...kids: Child[]) => {
    closeDialog?.(); // a screen change drops an open dialog, so settle it as unanswered
    refreshOwners = null;
    current = name;
    const webkitNote = deps.webkit && opened.fromApp ? h('p', { 'data-role': 'webkit-note', class: 'error' }, KEYS_PAGE_WEBKIT_NOTE) : false;
    root.replaceChildren(h('main', {}, h('h1', {}, 'Review-MD keys'), webkitNote, ...kids));
  };
  const note = (kind: 'error' | 'info', msg: string) => h('p', { role: kind === 'error' ? 'alert' : 'status', 'data-role': 'message', class: kind }, msg);
  const setNote = (kind: 'error' | 'info', msg: string) => {
    root.querySelector('[data-role="message"]')?.remove();
    const where = root.querySelector('main');
    where?.insertBefore(note(kind, msg), where.querySelector('h1')?.nextSibling ?? null);
  };

  /** In-page dialog. `window.confirm` is not used: it can be blocked and cannot be styled or tested. Only one at a time, and modal. */
  function ask(message: string, yes: string): Promise<'yes' | 'no' | 'dropped'> {
    if (closeDialog) return Promise.resolve('dropped');
    return new Promise((resolve) => {
      const dialog = h('div', { role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Please confirm' }, h('p', {}, message), button(yes, 'confirm-yes'), button('No, keep things as they are', 'confirm-no'));
      const disabledHere = [...root.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].filter((el) => !el.disabled);
      for (const el of disabledHere) el.disabled = true;
      const finish = (v: 'yes' | 'no' | 'dropped') => {
        closeDialog = null;
        for (const el of disabledHere) el.disabled = false;
        dialog.remove();
        resolve(v);
      };
      closeDialog = () => finish('dropped');
      dialog.querySelector('[data-act="confirm-yes"]')!.addEventListener('click', () => finish('yes'));
      dialog.querySelector('[data-act="confirm-no"]')!.addEventListener('click', () => finish('no'));
      root.append(dialog);
    });
  }
  const askConfirm = async (message: string, yes: string): Promise<boolean> => (await ask(message, yes)) === 'yes';

  /** Runs one action at a time. Whatever goes wrong is shown in plain words; nothing becomes an unhandled rejection. */
  const guard = async (fn: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try { await fn(); } catch (e) { setNote('error', errorCopy(e)); } finally { busy = false; }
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
    // After the app's Sign out the keys are already locked; this asks about the one thing only this page can do.
    const fromAppSignOut = eraseAsked;
    const answer = await ask(
      fromAppSignOut
        ? 'You signed out of Review-MD, and your keys are locked. Do you also want to erase every key saved in Review-MD on this device? You would have to add your keys again.'
        : 'This erases every key saved in Review-MD on this device and locks everything. You would have to add your keys again.',
      'Yes, erase my keys',
    );
    if (answer === 'dropped') return; // the screen changed under the question: it is asked again if it is still owed
    eraseAsked = false;
    if (answer === 'no') {
      if (fromAppSignOut && opened.fromApp) deps.close();
      return;
    }
    await guard(async () => {
      let blocked = false;
      try {
        await wallet.wipe(); // locks every vault page first, even when the deletion is blocked
      } catch (e) {
        if (!(e instanceof WipeBlockedError)) { setNote('error', errorCopy(e)); return; }
        blocked = true;
      }
      session.announceKeysChanged();
      if (blocked) {
        screen(null, note('info', errorCopy(new WipeBlockedError())));
        return;
      }
      await showSetup();
      if (fromAppSignOut && opened.fromApp) deps.close();
    });
  }

  /** Puts the erase question up when the app's Sign out opened this page and it has not been answered yet. */
  const askEraseIfOwed = () => { if (eraseAsked && !closeDialog) void signOut(); };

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
      h('p', {}, 'Choose how Review-MD should remember your keys on this device.'),
      h('p', { 'data-role': 'window-note' }, `With a passkey or a passphrase: ${UNLOCK_WINDOW_COPY}`),
      radio('passkey', 'Remember with a passkey', passkeyOk ? 'Unlock with your fingerprint, face, PIN or security key. Recommended.' : 'Not available on this device or browser.', !passkeyOk),
      radio('passphrase', 'Remember with a passphrase', 'Type a passphrase to unlock. If you forget it, your saved keys cannot be recovered.'),
      radio('session', 'This session only', `Nothing is saved. ${SESSION_ONLY_COPY}`),
      passBox,
      submitButton('Continue'),
      opts.switching ? button('Cancel', 'cancel') : false,
    );
    screen('setup', opts.notice ? note('info', opts.notice) : false, form);

    const chosen = () => [...form.querySelectorAll<HTMLInputElement>('input[name="storage"]')].find((r) => r.checked)?.value ?? choice;
    const syncPassBox = () => { if (chosen() === 'passphrase') passBox.removeAttribute('hidden'); else passBox.setAttribute('hidden', ''); };
    syncPassBox();
    form.addEventListener('change', syncPassBox);
    form.querySelector('[data-act="cancel"]')?.addEventListener('click', () => { void guard(route); });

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
        // Setup itself locked every vault page and then shared the new working key; the saved keys may have gone too.
        session.announceKeysChanged();
        await route();
      });
    });
  }

  // ---- unlock ---------------------------------------------------------------------------------------------------

  async function afterUnlock(): Promise<void> {
    await route(); // unlocking already gave the working key to the other vault pages

    if (opened.fromApp) deps.close();
  }

  function showUnlock(cfg: VaultConfig): void {
    if (cfg.mode === 'passkey') {
      screen('unlock', h('p', {}, 'Your keys are locked.'), button('Unlock with passkey', 'unlock-passkey'), signOutButton());
      root.querySelector('[data-act="unlock-passkey"]')!.addEventListener('click', () => {
        void guard(async () => {
          try { await unlockWithPasskey(prf, store); } catch (e) { return setNote('error', errorCopy(e)); }
          await afterUnlock();
        });
      });
    } else {
      const pass = h('input', { type: 'password', name: 'passphrase', autocomplete: 'current-password', spellcheck: 'false' });
      const form = h('form', { 'data-form': 'unlock' }, h('p', {}, 'Your keys are locked.'), label('Passphrase', pass), submitButton('Unlock'));
      screen('unlock', form, signOutButton());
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

  type Row = Pick<OwnerKey, 'owner' | 'login' | 'kind' | 'persisted'>;
  function ownerRow(k: Row): HTMLElement {
    return h('li', {},
      h('strong', {}, k.owner),
      ' — ',
      h('span', {}, `signed in as ${k.login}, ${KIND_COPY[k.kind]}, ${k.persisted ? 'saved on this device' : 'this session only'} `),
      button('Remove', 'remove', { 'data-owner': k.owner }),
    );
  }

  async function showMain(cfg: VaultConfig): Promise<void> {
    const ownerInput = h('input', { type: 'text', name: 'owner', autocomplete: 'off', spellcheck: 'false', maxlength: '39' });
    if (opened.owner) ownerInput.value = opened.owner;
    // The key is not in a <form> and says it is not a login: browsers must not offer to save it.
    const keyInput = h('input', { type: 'password', name: 'key', autocomplete: 'one-time-code', spellcheck: 'false', 'data-1p-ignore': 'true', 'data-lpignore': 'true', 'data-bwignore': 'true', 'data-form-type': 'other' });
    const classic = h('input', { type: 'checkbox', name: 'classic' });
    const commentOnly = h('input', { type: 'checkbox', name: 'commentOnly' });
    const links = h('p', { 'data-role': 'template-links' });
    const form = h('div', { 'data-form': 'add-key' },
      h('h2', {}, 'Add a key'),
      h('p', {}, 'A key lets Review-MD read and comment on pull requests in one GitHub account or organization. It stays in this browser and is only ever sent to GitHub.'),
      label('GitHub user or organization', ownerInput),
      links,
      label('Your key', keyInput),
      h('label', { class: 'check' }, commentOnly, h('span', {}, 'I only want to leave comments, not change files')),
      h('label', { class: 'check' }, classic, h('span', {}, 'Allow an older-style key (wider access, less safe)')),
      // R268: nothing offers to save an older-style key yet, so say before it is added that it will not be kept.
      cfg.persistClassic === true ? false : h('p', { 'data-role': 'classic-note', class: 'hint' }, 'An older-style key is never saved. Review-MD keeps it only until you lock, or until you close or reload your last Review-MD tab.'),
      button('Check and save key', 'add-key'),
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

    const ownerList = h('div', { 'data-role': 'owner-list' });
    screen(
      'main',
      h('p', { 'data-role': 'mode' }, cfg.mode === 'passkey' ? `Keys are remembered with a passkey. ${UNLOCK_WINDOW_COPY}` : cfg.mode === 'passphrase' ? `Keys are remembered with a passphrase. ${UNLOCK_WINDOW_COPY}` : `Keys are kept for this session only. ${SESSION_ONLY_COPY}`),
      h('h2', {}, 'Your keys'),
      ownerList,
      form,
      h('div', { class: 'actions' }, button('Lock', 'lock'), button('Change how keys are remembered', 'change-storage'), signOutButton()),
    );
    wireSignOut();

    /** Saved keys plus the memory-only keys every vault page shares, one row per owner: the copy in use (R289). */
    const renderOwners = async () => {
      const rows: Row[] = await wallet.listOwners();
      ownerList.replaceChildren(rows.length === 0 ? h('p', {}, 'No keys yet.') : h('ul', { 'data-role': 'owners' }, ...rows.map(ownerRow)));
      ownerList.querySelectorAll<HTMLButtonElement>('[data-act="remove"]').forEach((b) => {
        b.addEventListener('click', () => {
          const owner = b.getAttribute('data-owner')!;
          const row = rows.find((k) => k.owner === owner);
          void guard(async () => {
            // F-35: GitHub never shows a key again, so a mis-click must not be able to delete one.
            const ok = await askConfirm(`Remove the key for ${owner}${row ? ` (signed in as ${row.login})` : ''}? GitHub cannot show a key again, so to use ${owner} here later you would have to create a new key.`, 'Yes, remove this key');
            if (!ok) return;
            await wallet.remove(owner); // also drops any memory copy in the other vault pages
            session.announceKeysChanged();
            await renderOwners();
          });
        });
      });
    };
    await renderOwners();
    refreshOwners = renderOwners;

    root.querySelector('[data-act="lock"]')!.addEventListener('click', () => {
      void guard(async () => {
        lock(store); // memory only: nothing here can fail, and every other vault page drops its copies too
        await route();
      });
    });
    root.querySelector('[data-act="change-storage"]')!.addEventListener('click', () => { void showSetup({ switching: true }); });

    const submitKey = () => {
      const owner = ownerInput.value.trim();
      const token = keyInput.value;
      const allowClassic = classic.checked;
      keyInput.value = '';
      void guard(async () => {
        if (!isValidOwner(owner)) return setNote('error', 'Enter the GitHub user or organization name this key is for.');
        // F-24: the open pull request can only vouch for a key of its own owner. A key for another owner is checked
        // on its own (it is a working key, and whose), and the person is told that was all.
        const sameOwner = (a: string | null | undefined) => typeof a === 'string' && a.toLowerCase() === owner.toLowerCase();
        const prToCheck = opened.pr && sameOwner(opened.pr.owner) ? opened.pr : null;
        const res = await validateToken(token, prToCheck, deps.fetch, { allowClassic });
        if (!res.ok) return setNote('error', REASON_COPY[res.reason]);
        // F-35: a key that is replaced is gone for good, so say whose key goes and whose comes in, and ask.
        const existing = (await wallet.listOwners()).find((k) => sameOwner(k.owner));
        if (existing) {
          const ok = await askConfirm(`${existing.owner} already has a key here (signed in as ${existing.login}). Replace it with this one (signed in as ${res.login})? The key it replaces cannot be brought back.`, 'Yes, replace the key');
          if (!ok) return setNote('info', `Kept the key you already had for ${existing.owner}.`);
        }
        try {
          await wallet.put(owner, { token: token.trim(), kind: res.kind, login: res.login });
        } catch (e) {
          if (e instanceof WalletError) { await route(); return setNote('error', errorCopy(e)); }
          return setNote('error', errorCopy(e));
        }
        session.announceKeysChanged(); // the wallet already gave a memory-only key to the other vault pages
        await showMain(cfg);
        setNote('info', prToCheck
          ? `Saved your key for ${owner} (signed in as ${res.login}).`
          : `Saved your key for ${owner} (signed in as ${res.login}). GitHub accepted the key, but Review-MD could not check it against a pull request for ${owner}. Open one to make sure this key can read it.`);
        // Close only when this is the key the app asked for; a key for some other owner leaves the window open.
        if (opened.fromApp && sameOwner(opened.owner) && (!opened.pr || prToCheck)) deps.close();
      });
    };
    root.querySelector('[data-act="add-key"]')!.addEventListener('click', submitKey);
    for (const input of [ownerInput, keyInput]) {
      input.addEventListener('keydown', (ev) => {
        if ((ev as KeyboardEvent).key !== 'Enter') return;
        ev.preventDefault();
        submitKey();
      });
    }
  }

  // Another vault page changed something, or the unlock window ran out: show what is true now. The setup screen is
  // left alone (it does not depend on being unlocked, and a half-typed passphrase should not vanish).
  session.subscribe((change) => {
    if (change === 'keysChanged') {
      void refreshOwners?.().catch(() => {});
      return;
    }
    if (current === 'setup' || current === null) return;
    void route().then(askEraseIfOwed).catch(() => {});
  });

  // The working key and the memory-only keys come from the other open vault pages, if there are any.
  await session.whenReady();
  await route();
  askEraseIfOwed();
}

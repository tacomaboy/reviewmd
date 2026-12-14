import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Q from '../../shared/gateway/queries';
import { PrfUnsupportedError, type PrfProvider } from './prf';
import { Hub, type FakeChannel } from './channel.testing';
import { createVaultSession, type ChannelMessage, type VaultSession } from './session';
import { createVaultStore, WipeBlockedError, type VaultStore } from './store';
import { lock, setUpPassphrase, setUpSession, UnlockError, unlockWithPassphrase } from './unlock';
import { createWallet, WalletError, type Wallet } from './wallet';
import { errorCopy, mountKeysUi, parseHash, parsePrParam, showFramedRefusal, showStartFailure, type KeysUiDeps } from './keys-ui';

const FG = 'github_pat_11ABCDEF0abcdef_ghijklmnop';
const PASS = 'correct horse battery staple';
const NAMES = new Map<string, string>(Object.entries(Q).filter(([k, v]) => k.startsWith('RMD_') && typeof v === 'string').map(([k, v]) => [v as string, k]));

// The page under test is one vault page: `session` is its memory, `channel` its end of the vault's channel, and
// `posted` what it put there since it was mounted. `other` is another vault page on the same channel (a gateway frame).
let hub: Hub;
let channel: FakeChannel;
let other: FakeChannel;
let session: VaultSession;
let store: VaultStore;
let wallet: Wallet;
let posted: ChannelMessage[];
let closed: number;
let root: HTMLElement;
let login = 'octo';
let prfSupported: boolean;
let registerError: unknown;

const prf: PrfProvider = {
  isSupported: async () => prfSupported,
  register: async () => {
    if (registerError) throw registerError;
    return { credentialId: 'cred', prfSalt: 'c2FsdA' };
  },
  evaluate: async () => new Uint8Array(32).fill(7).buffer,
};

const fakeFetch = (async (_i: RequestInfo | URL, init?: RequestInit) => {
  const q = typeof init?.body === 'string' ? (JSON.parse(init.body) as { query?: string }).query : undefined;
  if (q && NAMES.get(q) === 'RMD_getViewer') {
    return new Response(JSON.stringify({ data: { viewer: { login, databaseId: 1, avatarUrl: 'u' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return new Response('{}', { status: 599 });
}) as typeof fetch;

async function mount(hash = '', over: Partial<KeysUiDeps> = {}) {
  await mountKeysUi(root, { store, wallet, prf, fetch: fakeFetch, hash, close: () => { closed++; }, ...over });
  posted.length = 0; // whatever a test's own setup put on the channel is not the page's doing
}
const types = () => posted.map((m) => m.type);
/** What another vault page says, delivered to the page under test. */
async function hear(...messages: unknown[]) {
  for (const m of messages) other.postMessage(m);
  await tick();
}

const q = <T extends Element = HTMLElement>(sel: string) => root.querySelector<T>(sel);
const act = (name: string) => q<HTMLButtonElement>(`[data-act="${name}"]`);
const field = (name: string) => q<HTMLInputElement>(`[name="${name}"]`)!;
const text = () => root.textContent ?? '';
const tick = () => new Promise((r) => setTimeout(r, 0));
async function until(fn: () => unknown) { await vi.waitFor(() => { if (!fn()) throw new Error('not yet'); }, { timeout: 4000, interval: 10 }); }
const submit = (form: Element) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
async function click(name: string) { act(name)!.click(); await tick(); }
function setValue(name: string, v: string) { field(name).value = v; field(name).dispatchEvent(new Event('input', { bubbles: true })); }

async function setUpAndAdd(owner: string, token = FG) {
  setValue('owner', owner);
  setValue('key', token);
  act('add-key')!.click();
  await until(() => text().includes('Saved your key for ' + owner));
}

beforeEach(() => {
  hub = new Hub();
  channel = hub.create();
  other = hub.create();
  session = createVaultSession({ channel, hasPeers: async () => false });
  store = createVaultStore({ session });
  wallet = createWallet(store);
  posted = channel.posted as ChannelMessage[];
  closed = 0;
  login = 'octo';
  prfSupported = true;
  registerError = undefined;
  document.body.innerHTML = '<div id="app"></div>';
  root = document.getElementById('app')!;
});
afterEach(async () => {
  await store.wipe();
  session.stop();
});

describe('parseHash', () => {
  test('from=app and a valid owner; anything else is ignored', () => {
    expect(parseHash('#from=app&owner=acme')).toEqual({ fromApp: true, signOut: false, owner: 'acme', pr: null });
    expect(parseHash('#owner=-bad-&from=other')).toEqual({ fromApp: false, signOut: false, owner: null, pr: null });
    expect(parseHash('#owner=<img src=x onerror=alert(1)>')).toEqual({ fromApp: false, signOut: false, owner: null, pr: null });
    expect(parseHash('')).toEqual({ fromApp: false, signOut: false, owner: null, pr: null });
  });

  test('F-5: signout=1 is read, and only that exact value', () => {
    expect(parseHash('#from=app&signout=1')).toEqual({ fromApp: true, signOut: true, owner: null, pr: null });
    for (const v of ['true', 'yes', '', '0', '11']) expect(parseHash(`#from=app&signout=${v}`).signOut).toBe(false);
  });
});

describe('errorCopy', () => {
  test('every unlock code, wallet lock and blocked wipe has plain, jargon-free copy', () => {
    const codes = ['wrong_secret', 'cancelled', 'prf_unsupported', 'corrupt_config', 'confirm_required', 'not_set_up', 'wrong_mode'] as const;
    const seen = new Set<string>();
    for (const c of codes) {
      const t = errorCopy(new UnlockError(c));
      expect(t.length).toBeGreaterThan(10);
      expect(t).not.toMatch(/\b(PAT|OAuth|hunk)\b/);
      seen.add(t);
    }
    expect(seen.size).toBe(codes.length);
    expect(errorCopy(new WalletError('locked'))).toMatch(/locked/i);
    expect(errorCopy(new WipeBlockedError())).toBe('Close your other Review-MD tabs to finish erasing your keys — they will be erased as soon as those tabs close.');
    expect(errorCopy(new Error('secret-detail'))).not.toContain('secret-detail');
  });
});

describe('first run', () => {
  test('passkey is the default when supported, and there is a this-session-only choice', async () => {
    await mount();
    expect(q<HTMLInputElement>('input[name="storage"][value="passkey"]')!.checked).toBe(true);
    expect(q('input[name="storage"][value="session"]')).not.toBeNull();
  });

  test('without PRF the passphrase is preselected and the passkey option says it is not available', async () => {
    prfSupported = false;
    await mount();
    expect(q<HTMLInputElement>('input[name="storage"][value="passphrase"]')!.checked).toBe(true);
    expect(q<HTMLInputElement>('input[name="storage"][value="passkey"]')!.disabled).toBe(true);
    expect(text()).toMatch(/not available on this device/i);
  });

  test('passkey setup works, and gives the new working key to the other vault pages', async () => {
    await mount();
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('passkey');
    // lock first (an older key opens nothing any more), then the new key, then "the saved keys may have changed"
    expect(types()).toEqual(['locked', 'dataKey', 'keysChanged']);
    const sent = posted.find((m) => m.type === 'dataKey') as Extract<ChannelMessage, { type: 'dataKey' }>;
    expect(sent.key.extractable).toBe(false);
    expect(sent.until).toBe((await store.getUnlocked())!.until);
  });

  test('R261: the setup screen says that closing or reloading the last tab locks', async () => {
    await mount();
    expect(q('[data-role="window-note"]')!.textContent).toMatch(/up to 8 hours/);
    expect(q('[data-role="window-note"]')!.textContent).toMatch(/Closing or reloading your last Review-MD tab locks them/);
    expect(text()).toMatch(/Nothing is saved\. Keys are forgotten when you lock, or when you close or reload your last Review-MD tab\./);
  });

  test('passkey setup failing with prf_unsupported falls back to the passphrase screen with a plain explanation', async () => {
    registerError = new PrfUnsupportedError();
    await mount();
    submit(q('form[data-form="setup"]')!);
    await until(() => /can.t unlock with a passkey/i.test(text()));
    expect(q<HTMLInputElement>('input[name="storage"][value="passphrase"]')!.checked).toBe(true);
    expect(await store.getConfig()).toBeNull();
    expect(posted).toEqual([]);
  });

  test('a passphrase needs 12 characters and typing it twice; the boxes are emptied after submit', async () => {
    prfSupported = false;
    await mount();
    setValue('passphrase', 'short');
    setValue('passphrase2', 'short');
    submit(q('form[data-form="setup"]')!);
    await until(() => /at least 12/.test(text()));
    expect(await store.getConfig()).toBeNull();
    setValue('passphrase', PASS);
    setValue('passphrase2', PASS + 'x');
    submit(q('form[data-form="setup"]')!);
    await until(() => /do not match/i.test(text()));
    expect(await store.getConfig()).toBeNull();
    expect(field('passphrase').value).toBe('');
    setValue('passphrase', PASS);
    setValue('passphrase2', PASS);
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('passphrase');
    expect(types()).toContain('dataKey');
    expect(text()).not.toContain(PASS);
    expect(JSON.stringify(posted.filter((m) => m.type !== 'dataKey'))).not.toContain(PASS);
  });

  test('"this session only" stores no key material and announces keysChanged, with no working key', async () => {
    await mount();
    q<HTMLInputElement>('input[name="storage"][value="session"]')!.click();
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('session');
    expect(types()).not.toContain('dataKey');
    expect(posted).toContainEqual({ type: 'keysChanged' });
    expect(q('[data-role="mode"]')!.textContent).toMatch(/forgotten when you lock, or when you close or reload your last Review-MD tab/);
  });
});

describe('keys', () => {
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('adding a key stores it encrypted, shows the login and kind as text, and sends no token', async () => {
    login = '<b>octo</b>';
    await mount();
    await setUpAndAdd('Acme');
    expect(await wallet.tokenFor('acme')).toBe(FG);
    expect(posted).toEqual([{ type: 'memRemove', owner: 'Acme' }, { type: 'keysChanged' }]); // saved: no token on the channel
    expect(q('li b')).toBeNull();
    expect(text()).toContain('<b>octo</b>');
    expect(text()).toContain('Acme');
    expect(text()).not.toContain(FG);
    expect(field('key').value).toBe('');
  });

  test('a memory-only key (older-style, advanced on) is shared with the frames as memToken, exactly', async () => {
    await mount();
    const classic = 'ghp_abcdefghijklmnopqrstuvwxyz0123456789';
    q<HTMLInputElement>('input[name="classic"]')!.checked = true;
    await setUpAndAdd('acme', classic);
    // F-25: it carries the unlock window it was added in
    const until = (await store.getUnlocked())!.until;
    expect(posted).toEqual([{ type: 'memToken', owner: 'acme', login: 'octo', kind: 'classic', token: classic, until }, { type: 'keysChanged' }]);
    expect(text()).not.toContain(classic);
    expect(text()).toMatch(/this session only/i);
  });

  test('replacing a memory-only key with a saved one drops the stale copy in the frames', async () => {
    await mount();
    q<HTMLInputElement>('input[name="classic"]')!.checked = true;
    await setUpAndAdd('acme', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    await mount();
    setValue('owner', 'acme');
    setValue('key', FG);
    act('add-key')!.click();
    await until(() => q('[role="dialog"]')); // F-35: replacing a key is confirmed first
    await click('confirm-yes');
    await until(() => text().includes('Saved your key for acme'));
    expect(posted).toEqual([{ type: 'memRemove', owner: 'acme' }, { type: 'keysChanged' }]);
  });

  test('F-38, R268: next to the older-style box the page says such a key is never saved', async () => {
    await mount();
    const note = q('[data-role="classic-note"]')!;
    expect(note.textContent).toBe('An older-style key is never saved. Review-MD keeps it only until you lock, or until you close or reload your last Review-MD tab.');
    // it sits right after the box it explains
    expect(note.previousElementSibling!.querySelector('input[name="classic"]')).not.toBeNull();
  });

  test('R261: the keys screen says that closing or reloading the last tab locks', async () => {
    await mount();
    expect(q('[data-role="mode"]')!.textContent).toBe('Keys are remembered with a passphrase. Your keys stay unlocked for up to 8 hours while Review-MD is open. Closing or reloading your last Review-MD tab locks them, and you unlock again.');
  });

  test('a classic key is refused without the advanced box, with plain copy', async () => {
    await mount();
    setValue('owner', 'acme');
    setValue('key', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    act('add-key')!.click();
    await until(() => q('[data-role="message"]'));
    expect(q('[data-role="message"]')!.textContent).toMatch(/Older-style keys give wide access/);
    expect(await wallet.listOwners()).toEqual([]);
    expect(posted).toEqual([]);
    expect(field('key').value).toBe('');
  });

  test('a bad owner name is refused before anything is sent', async () => {
    await mount();
    setValue('owner', '-nope-');
    setValue('key', FG);
    act('add-key')!.click();
    await until(() => /user or organization/i.test(text()));
    expect(await wallet.listOwners()).toEqual([]);
  });

  test('F-35: Remove asks first, naming the owner and who the key signs in as; "No" keeps the key', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    q<HTMLButtonElement>('[data-act="remove"][data-owner="acme"]')!.click();
    await until(() => q('[role="dialog"]'));
    expect(q('[role="dialog"]')!.textContent).toContain('Remove the key for acme (signed in as octo)?');
    expect(q('[role="dialog"]')!.textContent).toMatch(/GitHub cannot show a key again/);
    await click('confirm-no');
    await tick();
    expect(await wallet.tokenFor('acme')).toBe(FG);
    expect(posted).toEqual([]);
    expect(q('[data-act="remove"][data-owner="acme"]')).not.toBeNull();
  });

  test('F-35: saving a key for an owner that already has one asks first, naming both sign-ins; "No" keeps the old key', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    login = 'someone-else';
    const NEW = 'github_pat_11NEWNEWNEW0_zyxwvutsrqponmlk';
    setValue('owner', 'ACME');
    setValue('key', NEW);
    act('add-key')!.click();
    await until(() => q('[role="dialog"]'));
    expect(q('[role="dialog"]')!.textContent).toContain('acme already has a key here (signed in as octo). Replace it with this one (signed in as someone-else)?');
    expect(root.innerHTML).not.toContain(NEW);
    await click('confirm-no');
    await until(() => /Kept the key you already had for acme/.test(text()));
    expect(await wallet.tokenFor('acme')).toBe(FG);
    expect(posted).toEqual([]);
    // and "Yes" replaces it
    setValue('owner', 'ACME');
    setValue('key', NEW);
    act('add-key')!.click();
    await until(() => q('[role="dialog"]'));
    await click('confirm-yes');
    await until(() => text().includes('Saved your key for ACME (signed in as someone-else)'));
    expect(await wallet.tokenFor('acme')).toBe(NEW);
    expect((await wallet.listOwners()).map((k) => k.login)).toEqual(['someone-else']);
  });

  test('remove forgets the key and tells the frames', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    q<HTMLButtonElement>('[data-act="remove"][data-owner="acme"]')!.click();
    await until(() => q('[role="dialog"]'));
    await click('confirm-yes');
    await until(() => posted.length === 2);
    expect(posted).toEqual([{ type: 'memRemove', owner: 'acme' }, { type: 'keysChanged' }]);
    expect(await wallet.tokenFor('acme')).toBeNull();
  });

  test('template links open safely and follow the owner and the comment-only box', async () => {
    await mount();
    setValue('owner', 'acme');
    const links = [...root.querySelectorAll<HTMLAnchorElement>('a[data-role="template-link"]')];
    expect(links.length).toBeGreaterThan(0);
    for (const a of links) {
      expect(a.target).toBe('_blank');
      expect(a.rel.split(' ').sort()).toEqual(['noopener', 'noreferrer']);
      const u = new URL(a.href);
      expect(u.origin + u.pathname).toBe('https://github.com/settings/personal-access-tokens/new');
      expect(u.searchParams.get('target_name')).toBe('acme');
    }
    q<HTMLInputElement>('input[name="commentOnly"]')!.checked = true;
    field('commentOnly').dispatchEvent(new Event('change', { bubbles: true }));
    expect(new URL(root.querySelector<HTMLAnchorElement>('a[data-role="template-link"]')!.href).searchParams.get('contents')).toBe('read');
  });

  test('the key box is a hidden-text box that does not autofill or spell-check', async () => {
    await mount();
    const k = field('key');
    expect(k.type).toBe('password');
    expect(k.getAttribute('autocomplete')).toBe('one-time-code');
    expect(k.getAttribute('spellcheck')).toBe('false');
  });

  test('the key box asks password managers to leave it alone, and no <form> or username field is around it', async () => {
    await mount();
    const k = field('key');
    expect(k.hasAttribute('data-1p-ignore')).toBe(true);
    expect(k.getAttribute('data-lpignore')).toBe('true');
    expect(k.hasAttribute('data-bwignore')).toBe(true);
    expect(k.getAttribute('data-form-type')).toBe('other');
    expect(k.closest('form')).toBeNull();
    expect(q('[data-form="add-key"]')!.closest('form')).toBeNull();
    expect(field('owner').getAttribute('autocomplete')).toBe('off');
    expect(root.querySelectorAll('[autocomplete="username"]').length).toBe(0);
    expect(q('[data-act="add-key"]')!.getAttribute('type')).toBe('button');
  });

  test('pressing Enter in the key box submits the same way the button does', async () => {
    await mount();
    setValue('owner', 'acme');
    setValue('key', FG);
    field('key').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await until(() => text().includes('Saved your key for acme'));
    expect(await wallet.tokenFor('acme')).toBe(FG);
  });

  test('from=app: adding the key for the requested owner closes the page; another owner does not', async () => {
    await mount('#from=app&owner=acme');
    expect(field('owner').value).toBe('acme');
    await setUpAndAdd('other');
    expect(closed).toBe(0);
    await setUpAndAdd('Acme');
    expect(closed).toBe(1);
  });

  test('opened directly, adding a key does not close the page', async () => {
    await mount('#owner=acme');
    await setUpAndAdd('acme');
    expect(closed).toBe(0);
  });
});

describe('lock and unlock', () => {
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('Lock clears the wallet, tells the frames, and asks for the passphrase again', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    await click('lock');
    await until(() => q('form[data-form="unlock"]'));
    expect(posted).toEqual([{ type: 'locked' }]);
    expect(await store.getUnlocked()).toBeNull();
  });

  test('unlocking with the passphrase gives the working key to the other pages; wrong passphrase gives plain copy and clears the box', async () => {
    lock(store);
    await mount();
    setValue('passphrase', 'not the right one!');
    submit(q('form[data-form="unlock"]')!);
    await until(() => /didn.t work/i.test(text()));
    expect(field('passphrase').value).toBe('');
    expect(posted).toEqual([]);
    setValue('passphrase', PASS);
    submit(q('form[data-form="unlock"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect(types()).toEqual(['dataKey']);
    expect(closed).toBe(0);
  });

  test('R261: a page opened while another vault page is unlocked opens unlocked, with no passphrase asked', async () => {
    const pageSession = createVaultSession({ channel: hub.create(), hasPeers: async () => true });
    const pageStore = createVaultStore({ session: pageSession });
    await mount('', { store: pageStore, wallet: createWallet(pageStore) });
    expect(q('[data-form="add-key"]')).not.toBeNull();
    expect(q('form[data-form="unlock"]')).toBeNull();
    pageSession.stop();
  });

  test('R261: a page opened with no other vault page open asks to unlock, whatever was unlocked before', async () => {
    session.stop(); // the page that had unlocked is gone
    const pageSession = createVaultSession({ channel: hub.create(), hasPeers: async () => false });
    const pageStore = createVaultStore({ session: pageSession });
    await mount('', { store: pageStore, wallet: createWallet(pageStore) });
    expect(q('form[data-form="unlock"]')).not.toBeNull();
    pageSession.stop();
  });

  test('a lock from another page (the app signing out) moves this page to the unlock screen', async () => {
    await mount();
    expect(q('[data-form="add-key"]')).not.toBeNull();
    await hear({ type: 'locked' });
    await until(() => q('form[data-form="unlock"]'));
    expect(q('[data-form="add-key"]')).toBeNull();
  });

  test('from=app: the page closes itself after a successful unlock only', async () => {
    lock(store);
    await mount('#from=app');
    setValue('passphrase', 'wrong wrong wrong');
    submit(q('form[data-form="unlock"]')!);
    await until(() => /didn.t work/i.test(text()));
    expect(closed).toBe(0);
    setValue('passphrase', PASS);
    submit(q('form[data-form="unlock"]')!);
    await until(() => closed === 1);
    expect(types()).toEqual(['dataKey']);
  });

  test('an already unlocked vault opened from the app does not close until a key is added', async () => {
    await mount('#from=app');
    expect(closed).toBe(0);
  });
});

describe('storage passkey unlock', () => {
  test('passkey mode shows a single unlock button; a cancelled prompt is explained', async () => {
    const cancelling: PrfProvider = { ...prf, evaluate: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } };
    const { setUpPasskey } = await import('./unlock');
    await setUpPasskey(prf, store);
    lock(store);
    await mount('', { prf: cancelling });
    await click('unlock-passkey');
    await until(() => /passkey prompt was closed/i.test(text()));
    expect(posted).toEqual([]);
    await mount('');
    await click('unlock-passkey');
    await until(() => q('[data-form="add-key"]'));
    expect(types()).toEqual(['dataKey']);
  });
});

describe('F-5: opened by the app\'s Sign out (#from=app&signout=1)', () => {
  beforeEach(async () => {
    await setUpPassphrase(PASS, store);
    await wallet.put('acme', { token: FG, kind: 'fine-grained', login: 'octo' });
    lock(store); // the app locked the vault as it signed out
  });

  test('the erase question is on screen at once; opening the page erased nothing', async () => {
    await mount('#from=app&signout=1');
    expect(q('form[data-form="unlock"]')).not.toBeNull();
    const dialog = q('[role="dialog"]')!;
    expect(dialog.textContent).toContain('You signed out of Review-MD, and your keys are locked. Do you also want to erase every key saved in Review-MD on this device?');
    expect(act('confirm-yes')!.textContent).toBe('Yes, erase my keys');
    expect(await store.getConfig()).not.toBeNull();
    expect(await store.listTokens()).toHaveLength(1);
    expect(posted).toEqual([]);
    expect(closed).toBe(0);
  });

  test('"No" keeps every saved key, still locked, and closes the window', async () => {
    await mount('#from=app&signout=1');
    await click('confirm-no');
    expect(await store.listTokens()).toHaveLength(1);
    expect(await store.getUnlocked()).toBeNull();
    expect(closed).toBe(1);
    expect(q('[role="dialog"]')).toBeNull();
  });

  test('"Yes" erases everything, tells the other pages, and closes the window', async () => {
    await mount('#from=app&signout=1');
    await click('confirm-yes');
    await until(() => closed === 1);
    expect(await store.getConfig()).toBeNull();
    expect(await store.listTokens()).toEqual([]);
    expect(types()).toEqual(['locked', 'keysChanged']);
  });

  test('the app\'s lock arriving after the page opened does not lose the question', async () => {
    await unlockWithPassphrase(PASS, store); // the page opens a moment before the app's lock lands
    await mount('#from=app&signout=1');
    expect(q('[data-form="add-key"]')).not.toBeNull();
    expect(q('[role="dialog"]')).not.toBeNull();
    await hear({ type: 'locked' });
    await until(() => q('form[data-form="unlock"]') && q('[role="dialog"]'));
    expect(root.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(await store.listTokens()).toHaveLength(1);
    await click('confirm-no');
    expect(closed).toBe(1);
    // answered: a later lock does not ask again
    await hear({ type: 'locked' });
    await tick();
    expect(q('[role="dialog"]')).toBeNull();
  });

  test('without signout=1 no question is asked', async () => {
    await mount('#from=app');
    expect(q('[role="dialog"]')).toBeNull();
  });
});

describe('F-23: the note for Safari, iPhone and iPad', () => {
  const NOTE = 'Keys saved here do not reach Review-MD in Safari, or in any browser on iPhone and iPad, yet. Use Chrome, Edge or Firefox on a computer instead.';

  test('opened from the app in WebKit, every screen says keys saved here do not reach Review-MD', async () => {
    prfSupported = false;
    await mount('#from=app', { webkit: true });
    expect(q('[data-role="webkit-note"]')!.textContent).toBe(NOTE); // setup
    setValue('passphrase', PASS);
    setValue('passphrase2', PASS);
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect(q('[data-role="webkit-note"]')!.textContent).toBe(NOTE); // keys
    await click('lock');
    await until(() => q('form[data-form="unlock"]'));
    expect(q('[data-role="webkit-note"]')!.textContent).toBe(NOTE); // unlock
  });

  test('no note in other browsers, or when the page was opened on its own', async () => {
    await mount('#from=app', { webkit: false });
    expect(q('[data-role="webkit-note"]')).toBeNull();
    await mount('', { webkit: true });
    expect(q('[data-role="webkit-note"]')).toBeNull();
  });
});

describe('F-26: inside a frame', () => {
  test('showFramedRefusal leaves one plain sentence and nothing to click or type into', () => {
    showFramedRefusal(root);
    expect(root.textContent).toBe('This page only works in its own window.');
    expect(root.children.length).toBe(0);
  });
});

describe('sign out and switching storage', () => {
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('Sign out asks first; "No" erases nothing; "Yes" erases everything and says locked', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    await click('sign-out');
    expect(q('[role="dialog"]')).not.toBeNull();
    await click('confirm-no');
    expect(q('[role="dialog"]')).toBeNull();
    expect(await store.getConfig()).not.toBeNull();
    expect(posted).toEqual([]);
    await click('sign-out');
    await click('confirm-yes');
    await until(() => q('form[data-form="setup"]'));
    expect(await store.getConfig()).toBeNull();
    expect(await store.listTokens()).toEqual([]);
    expect(posted).toContainEqual({ type: 'locked' });
  });

  test('a blocked erase says the deletion is queued, never that nothing was deleted, and still locks every page', async () => {
    const quick = createVaultStore({ session, wipeTimeoutMs: 40 });
    await quick.getConfig();
    const stubborn = await new Promise<IDBDatabase>((resolve, reject) => {
      const r = indexedDB.open('reviewmd-vault');
      r.onsuccess = () => resolve(r.result); // no onversionchange handler: never lets go
      r.onerror = () => reject(new Error('open failed'));
    });
    try {
      await mount('', { store: quick, wallet: createWallet(quick) });
      await click('sign-out');
      await click('confirm-yes');
      await until(() => /Close your other Review-MD tabs/.test(text()));
      expect(text()).not.toMatch(/nothing was (deleted|erased)/i);
      expect(types()).toEqual(['locked', 'keysChanged']);
      expect(await store.getUnlocked()).toBeNull();
    } finally {
      stubborn.close();
    }
    await new Promise((r) => setTimeout(r, 20));
  });

  test('sign out is also offered on the unlock screen (forgotten passphrase)', async () => {
    lock(store);
    await mount();
    expect(act('sign-out')).not.toBeNull();
  });

  test('switching storage with stored keys asks first and only then wipes tokens', async () => {
    await mount();
    await setUpAndAdd('acme');
    await click('change-storage');
    q<HTMLInputElement>('input[name="storage"][value="session"]')!.click();
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[role="dialog"]'));
    expect(await store.listTokens()).toHaveLength(1);
    await click('confirm-no');
    expect(await store.listTokens()).toHaveLength(1);
    expect((await store.getConfig())?.mode).toBe('passphrase');
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[role="dialog"]'));
    await click('confirm-yes');
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('session');
    expect(await store.listTokens()).toEqual([]);
    expect(posted).toContainEqual({ type: 'locked' });
  });

  test('switching with no stored keys needs no confirmation', async () => {
    await store.wipe();
    await setUpSession(store);
    await mount();
    await click('change-storage');
    q<HTMLInputElement>('input[name="storage"][value="passphrase"]')!.click();
    setValue('passphrase', PASS);
    setValue('passphrase2', PASS);
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('passphrase');
  });
});

describe('page hygiene (the vault allows no inline script, style or handlers)', () => {
  test('no screen uses style attributes, inline handlers, inline scripts or style blocks', async () => {
    await mount();
    const check = () => {
      expect(root.querySelectorAll('[style], script, style').length).toBe(0);
      for (const el of root.querySelectorAll('*')) for (const a of el.getAttributeNames()) expect(a.startsWith('on')).toBe(false);
    };
    check(); // setup
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    check(); // main
    await click('lock');
    await until(() => q('[data-form="unlock"]') || q('[data-act="unlock-passkey"]'));
    check(); // unlock
    await click('sign-out');
    check(); // dialog
  });

  test('mounting twice does not duplicate screens', async () => {
    await mount();
    await mount();
    expect(root.querySelectorAll('form[data-form="setup"]').length).toBe(1);
  });
});

describe('pr= in the hash (R67)', () => {
  test('a well-formed owner/repo/number is accepted', () => {
    expect(parsePrParam('acme/docs/7')).toEqual({ owner: 'acme', repo: 'docs', number: 7 });
    expect(parsePrParam('Acme-Co/my.repo_x-1/123456')).toEqual({ owner: 'Acme-Co', repo: 'my.repo_x-1', number: 123456 });
    expect(parseHash('#from=app&owner=acme&pr=acme/docs/7').pr).toEqual({ owner: 'acme', repo: 'docs', number: 7 });
    expect(parseHash('#pr=acme%2Fdocs%2F7').pr).toEqual({ owner: 'acme', repo: 'docs', number: 7 });
  });

  test.each([
    ['zero', 'acme/docs/0'],
    ['negative', 'acme/docs/-1'],
    ['exponent', 'acme/docs/1e3'],
    ['unsafe integer', 'acme/docs/9007199254740993'],
    ['leading zero', 'acme/docs/07'],
    ['decimal', 'acme/docs/1.5'],
    ['dot-dot repo', 'acme/../7'],
    ['dot repo', 'acme/./7'],
    ['overlong repo', `acme/${'r'.repeat(101)}/7`],
    ['overlong owner', `${'o'.repeat(40)}/docs/7`],
    ['bad owner', '-acme-/docs/7'],
    ['extra segment', 'acme/docs/7/files'],
    ['too few segments', 'acme/7'],
    ['empty', ''],
    ['script text', '<img src=x onerror=alert(1)>/docs/7'],
    ['space in repo', 'acme/do cs/7'],
  ])('%s is treated as absent', (_name, value) => {
    expect(parsePrParam(value)).toBeNull();
    expect(parseHash(`#pr=${encodeURIComponent(value)}`).pr).toBeNull();
  });

  test('the pull request is checked when a key is added, so the pending-approval copy is reachable', async () => {
    await setUpPassphrase(PASS, store);
    const seenQueries: string[] = [];
    const approvalFetch = (async (_i: RequestInfo | URL, init?: RequestInit) => {
      const name = NAMES.get((JSON.parse(init!.body as string) as { query: string }).query);
      seenQueries.push(name ?? '?');
      if (name === 'RMD_getViewer') return new Response(JSON.stringify({ data: { viewer: { login: 'octo', databaseId: 1, avatarUrl: 'u' } } }), { status: 200, headers: { 'content-type': 'application/json' } });
      return new Response(JSON.stringify({ message: 'The organization has enabled approval for fine-grained tokens; it is pending approval.' }), { status: 403, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    await mount('#from=app&owner=acme&pr=acme/docs/7', { fetch: approvalFetch });
    setValue('key', FG);
    act('add-key')!.click();
    await until(() => /approve/i.test(text()));
    expect(text()).toMatch(/organization has to approve/i);
    expect(seenQueries).toEqual(['RMD_getViewer', 'RMD_getPullRequest']);
    expect(await wallet.listOwners()).toEqual([]);
    expect(closed).toBe(0);
  });

  describe('F-24: the open pull request only vouches for a key of its own owner', () => {
    function recording() {
      const seenQueries: string[] = [];
      const f = (async (i: RequestInfo | URL, init?: RequestInit) => {
        const name = NAMES.get((JSON.parse(init!.body as string) as { query: string }).query) ?? '?';
        seenQueries.push(name);
        // the open pull request belongs to acme: this key (for another owner) cannot see it
        if (name === 'RMD_getPullRequest') return new Response(JSON.stringify({ message: 'Not Found' }), { status: 404, headers: { 'content-type': 'application/json' } });
        return fakeFetch(i, init);
      }) as typeof fetch;
      return { seenQueries, f };
    }

    test('a key for another owner is not checked against the open pull request, is saved under the typed owner, and the page says what was not checked', async () => {
      await setUpPassphrase(PASS, store);
      const { seenQueries, f } = recording();
      await mount('#from=app&owner=acme&pr=acme/docs/7', { fetch: f });
      await setUpAndAdd('globex');
      expect(seenQueries).toEqual(['RMD_getViewer']);
      expect(await wallet.tokenFor('globex')).toBe(FG);
      expect(await wallet.tokenFor('acme')).toBeNull();
      expect(q('[data-role="message"]')!.textContent).toBe('Saved your key for globex (signed in as octo). GitHub accepted the key, but Review-MD could not check it against a pull request for globex. Open one to make sure this key can read it.');
      expect(closed).toBe(0); // not the key the app asked for
    });

    test('the same owner in another letter case is still checked against the pull request', async () => {
      await setUpPassphrase(PASS, store);
      const { seenQueries, f } = recording();
      await mount('#from=app&owner=acme&pr=acme/docs/7', { fetch: f });
      setValue('owner', 'ACME');
      setValue('key', FG);
      act('add-key')!.click();
      await until(() => q('[data-role="message"]'));
      expect(seenQueries).toEqual(['RMD_getViewer', 'RMD_getPullRequest']);
      expect(q('[data-role="message"]')!.textContent).toMatch(/can't see that pull request/);
      expect(await wallet.listOwners()).toEqual([]);
    });

    test('with no pull request open, the page says the key was not checked against one', async () => {
      await setUpPassphrase(PASS, store);
      await mount('#from=app');
      await setUpAndAdd('acme');
      expect(q('[data-role="message"]')!.textContent).toMatch(/could not check it against a pull request for acme/);
    });

    test('a key checked against its own owner\'s pull request gets the plain message, and the window closes', async () => {
      await setUpPassphrase(PASS, store);
      const okFetch = (async (i: RequestInfo | URL, init?: RequestInit) => {
        const name = NAMES.get((JSON.parse(init!.body as string) as { query: string }).query);
        if (name === 'RMD_getPullRequest') {
          return new Response(JSON.stringify({ data: { repository: { isArchived: false, pullRequest: {
            id: 'PR_1', title: 't', state: 'OPEN', isDraft: false, locked: false, isCrossRepository: false, viewerDidAuthor: false,
            headRefName: 'topic', headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40), headRef: { id: 'REF_1' },
            headRepository: { name: 'docs', owner: { login: 'acme' } }, author: { login: 'octo' },
            reviews: { nodes: [] }, reviewRequests: { nodes: [] }, comments: { nodes: [] }, assignees: { nodes: [] },
          } } } }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return fakeFetch(i, init);
      }) as typeof fetch;
      await mount('#from=app&owner=acme&pr=acme/docs/7', { fetch: okFetch });
      setValue('key', FG);
      act('add-key')!.click();
      await until(() => closed === 1);
      expect(q('[data-role="message"]')!.textContent).toBe('Saved your key for acme (signed in as octo).');
    });
  });

  test('an invalid pr= is ignored: only the key itself is checked', async () => {
    await setUpPassphrase(PASS, store);
    const seenQueries: string[] = [];
    const f = (async (i: RequestInfo | URL, init?: RequestInit) => {
      seenQueries.push(NAMES.get((JSON.parse(init!.body as string) as { query: string }).query) ?? '?');
      return fakeFetch(i, init);
    }) as typeof fetch;
    await mount('#owner=acme&pr=acme/docs/0', { fetch: f });
    await setUpAndAdd('acme');
    expect(seenQueries).toEqual(['RMD_getViewer']);
  });
});

describe('keys held only in memory, shared between vault pages (R68, F-36)', () => {
  const TOKEN = 'ghp_MEMORYONLYSECRET0123456789abcdefgh';
  let windowEnd: number;
  const memToken = (over: Record<string, unknown> = {}) => ({ type: 'memToken', owner: 'Acme', login: 'octo', kind: 'classic', token: TOKEN, until: windowEnd, ...over });
  beforeEach(async () => {
    await setUpPassphrase(PASS, store);
    windowEnd = (await store.getUnlocked())!.until;
  });

  test('a key another page holds in memory is listed as "this session only" with its login and kind, and the token is nowhere on the page', async () => {
    await mount();
    await hear(memToken(), { type: 'keysChanged' });
    await until(() => q('[data-role="owners"]'));
    expect(text()).toContain('Acme');
    expect(text()).toContain('octo');
    expect(text()).toMatch(/older-style key, this session only/);
    expect(root.innerHTML).not.toContain(TOKEN);
    for (const el of root.querySelectorAll('*')) for (const a of el.getAttributeNames()) expect(el.getAttribute(a)).not.toContain(TOKEN);
    expect(posted).toEqual([]);
  });

  test('a key that arrived before the keys screen opened is listed once it opens, merged with saved keys by owner (the copy in use)', async () => {
    await mount();
    await setUpAndAdd('acme'); // saved key for acme
    await hear(memToken({ owner: 'ACME' }), memToken({ owner: 'other' }), { type: 'keysChanged' }); // same owner, other case: one row, the memory copy the vault uses (R289)
    await until(() => text().includes('other'));
    const rows = [...root.querySelectorAll('[data-role="owners"] li')];
    expect(rows.length).toBe(2);
    expect(rows.filter((r) => /acme/i.test(r.textContent ?? '')).length).toBe(1);
    expect(rows.find((r) => /acme/i.test(r.textContent ?? ''))!.textContent).toMatch(/this session only/);
    expect(root.innerHTML).not.toContain(TOKEN);
  });

  test('messages that are not exactly a valid memToken are ignored', async () => {
    await mount();
    await hear(memToken({ extra: 1 }), memToken({ owner: '-bad-' }), memToken({ kind: 'weird' }), memToken({ token: '' }), memToken({ login: 7 }), memToken({ until: windowEnd + 1 }), 'memToken', null, { type: 'keysChanged' });
    expect(q('[data-role="owners"]')).toBeNull();
    expect(text()).toContain('No keys yet');
  });

  test('Remove on a memory-only key posts memRemove and the row goes away', async () => {
    await mount();
    await hear(memToken(), { type: 'keysChanged' });
    await until(() => q('[data-role="owners"]'));
    await click('remove');
    await click('confirm-yes');
    await until(() => !q('[data-role="owners"]'));
    expect(posted).toEqual([{ type: 'memRemove', owner: 'Acme' }, { type: 'keysChanged' }]);
  });

  test('Lock forgets the memory keys the page knows about', async () => {
    await mount();
    await hear(memToken(), { type: 'keysChanged' });
    await until(() => q('[data-role="owners"]'));
    await click('lock');
    await until(() => q('[data-form="unlock"]'));
    expect(text()).not.toContain('Acme');
    expect(session.memTokens()).toEqual([]);
  });

  test('F-36: the Keys page answers a reloaded app tab, so a key it lists is a key the app still has', async () => {
    await mount();
    q<HTMLInputElement>('input[name="classic"]')!.checked = true;
    await setUpAndAdd('acme', TOKEN);
    expect(text()).toMatch(/this session only/);
    // the only app tab reloads: its new gateway frame starts empty and asks
    const frame = createVaultSession({ channel: hub.create(), hasPeers: async () => true });
    await frame.whenReady();
    expect(frame.getUnlocked()?.until).toBe(windowEnd);
    expect(frame.memToken('acme')).toEqual({ owner: 'acme', login: 'octo', kind: 'classic', token: TOKEN, until: windowEnd });
    frame.stop();
  });

  test('F-36: session mode: a session-only key survives the app tab\'s reload while the Keys window is open', async () => {
    await store.wipe();
    await setUpSession(store);
    await mount();
    await setUpAndAdd('acme');
    expect(await store.listTokens()).toEqual([]); // nothing saved
    const frame = createVaultSession({ channel: hub.create(), hasPeers: async () => true });
    await frame.whenReady();
    expect(frame.memToken('acme')?.token).toBe(FG);
    frame.stop();
  });
});

describe('errors are shown, never swallowed (R70)', () => {
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('a failing Remove shows plain copy and the page stays usable', async () => {
    await mount();
    await setUpAndAdd('acme');
    const broken: Wallet = { ...wallet, remove: async () => { throw new Error('idb exploded: secret-detail'); } };
    await mount('', { wallet: broken });
    await click('remove');
    await click('confirm-yes');
    await until(() => q('[data-role="message"]'));
    expect(text()).toMatch(/something went wrong/i);
    expect(text()).not.toContain('secret-detail');
    expect(act('lock')).not.toBeNull();
    await click('remove'); // not stuck busy: the question comes up again
    expect(q('[role="dialog"]')).not.toBeNull();
    await click('confirm-no');
  });

  test('Lock is memory only: it locks every page even when IndexedDB fails right after, and the failure is shown', async () => {
    await mount();
    let fail = false;
    const failing: VaultStore = { ...store, getConfig: async () => { if (fail) throw new Error('idb gone'); return store.getConfig(); } };
    await mount('', { store: failing });
    fail = true;
    await click('lock');
    await until(() => q('[data-role="message"]'));
    expect(posted).toEqual([{ type: 'locked' }]);
    expect(await store.getUnlocked()).toBeNull();
    expect(text()).toMatch(/something went wrong/i);
    expect(text()).not.toContain('idb gone');
  });

  test('a failure while opening the page rejects, so it can be reported', async () => {
    const broken: Wallet = { ...wallet, listOwners: async () => { throw new Error('boom'); } };
    // a failure while opening the page rejects, so keys-main can show the start-failure message
    await expect(mount('', { wallet: broken })).rejects.toThrow('boom');
  });

  test('showStartFailure writes the plain message with textContent', () => {
    showStartFailure(root);
    expect(root.textContent).toBe('The key vault could not start. Reload the page to try again.');
    expect(root.children.length).toBe(0);
  });
});

describe('the confirmation dialog is modal and single (Minor 3)', () => {
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('a second Sign out does not stack a second dialog, and the rest of the page is disabled while it is open', async () => {
    await mount();
    await click('sign-out');
    expect(root.querySelectorAll('[role="dialog"]').length).toBe(1);
    expect(act('lock')!.disabled).toBe(true);
    expect(act('change-storage')!.disabled).toBe(true);
    expect(field('key').disabled).toBe(true);
    act('sign-out')!.click();
    await tick();
    expect(root.querySelectorAll('[role="dialog"]').length).toBe(1);
    await click('confirm-no');
    expect(root.querySelectorAll('[role="dialog"]').length).toBe(0);
    expect(act('lock')!.disabled).toBe(false);
    expect(field('key').disabled).toBe(false);
  });
});

describe('the keys page never changes its own address', () => {
  test('mounting and every screen change leave location.href unchanged', async () => {
    const before = location.href;
    const hashSet = vi.spyOn(history, 'pushState');
    const replaceSet = vi.spyOn(history, 'replaceState');
    await mount('#from=app&owner=acme');
    expect(location.href).toBe(before);
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect(location.href).toBe(before);
    await setUpAndAdd('acme');
    await click('change-storage');
    await until(() => q('form[data-form="setup"]'));
    expect(location.href).toBe(before);
    await click('cancel');
    await until(() => q('[data-form="add-key"]'));
    await click('sign-out');
    await click('confirm-yes');
    await until(() => q('form[data-form="setup"]'));
    expect(location.href).toBe(before);
    expect(hashSet).not.toHaveBeenCalled();
    expect(replaceSet).not.toHaveBeenCalled();
    hashSet.mockRestore();
    replaceSet.mockRestore();
  });
});

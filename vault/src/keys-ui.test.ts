import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Q from '../../shared/gateway/queries';
import { PrfUnsupportedError, type PrfProvider } from './prf';
import { createVaultStore, WipeBlockedError, type VaultStore } from './store';
import { lock, setUpPassphrase, setUpSession, UnlockError } from './unlock';
import { createWallet, WalletError, type Wallet } from './wallet';
import { errorCopy, mountKeysUi, parseHash, parsePrParam, showStartFailure, type ChannelMessage, type KeysUiDeps } from './keys-ui';

const FG = 'github_pat_11ABCDEF0abcdef_ghijklmnop';
const PASS = 'correct horse battery staple';
const NAMES = new Map<string, string>(Object.entries(Q).filter(([k, v]) => k.startsWith('RMD_') && typeof v === 'string').map(([k, v]) => [v as string, k]));

let store: VaultStore;
let wallet: Wallet;
let posted: ChannelMessage[];
let syncs: number;
let channelCb: ((data: unknown) => void) | null;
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
  await mountKeysUi(root, {
    store, wallet, prf, fetch: fakeFetch, hash, close: () => { closed++; },
    post: (m) => { if (m.type === 'memSync') syncs++; else posted.push(m); },
    listen: (cb) => { channelCb = cb; },
    ...over,
  });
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
  store = createVaultStore();
  wallet = createWallet(store);
  posted = [];
  syncs = 0;
  channelCb = null;
  closed = 0;
  login = 'octo';
  prfSupported = true;
  registerError = undefined;
  document.body.innerHTML = '<div id="app"></div>';
  root = document.getElementById('app')!;
});
afterEach(async () => { await store.wipe(); });

describe('parseHash', () => {
  test('from=app and a valid owner; anything else is ignored', () => {
    expect(parseHash('#from=app&owner=acme')).toEqual({ fromApp: true, owner: 'acme', pr: null });
    expect(parseHash('#owner=-bad-&from=other')).toEqual({ fromApp: false, owner: null, pr: null });
    expect(parseHash('#owner=<img src=x onerror=alert(1)>')).toEqual({ fromApp: false, owner: null, pr: null });
    expect(parseHash('')).toEqual({ fromApp: false, owner: null, pr: null });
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

  test('passkey setup works and announces unlocked', async () => {
    await mount();
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('passkey');
    expect(posted).toContainEqual({ type: 'unlocked' });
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
    expect(posted).toContainEqual({ type: 'unlocked' });
    expect(text()).not.toContain(PASS);
  });

  test('"this session only" stores no key material and announces keysChanged, not unlocked', async () => {
    await mount();
    q<HTMLInputElement>('input[name="storage"][value="session"]')!.click();
    submit(q('form[data-form="setup"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect((await store.getConfig())?.mode).toBe('session');
    expect(posted).not.toContainEqual({ type: 'unlocked' });
    expect(posted).toContainEqual({ type: 'keysChanged' });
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
    expect(posted).toEqual([{ type: 'memToken', owner: 'acme', login: 'octo', kind: 'classic', token: classic }, { type: 'keysChanged' }]);
    expect(text()).not.toContain(classic);
    expect(text()).toMatch(/this session only/i);
  });

  test('replacing a memory-only key with a saved one drops the stale copy in the frames', async () => {
    await mount();
    q<HTMLInputElement>('input[name="classic"]')!.checked = true;
    await setUpAndAdd('acme', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    posted.length = 0;
    await mount();
    await setUpAndAdd('acme');
    expect(posted).toEqual([{ type: 'memRemove', owner: 'acme' }, { type: 'keysChanged' }]);
  });

  test('a classic key is refused without the advanced box, with plain copy', async () => {
    await mount();
    setValue('owner', 'acme');
    setValue('key', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    act('add-key')!.click();
    await until(() => /older-style/i.test(text()));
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

  test('remove forgets the key and tells the frames', async () => {
    await mount();
    await setUpAndAdd('acme');
    posted.length = 0;
    q<HTMLButtonElement>('[data-act="remove"][data-owner="acme"]')!.click();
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

  test('unlocking with the passphrase announces unlocked; wrong passphrase gives plain copy and clears the box', async () => {
    await lock(store, wallet);
    await mount();
    setValue('passphrase', 'not the right one!');
    submit(q('form[data-form="unlock"]')!);
    await until(() => /didn.t work/i.test(text()));
    expect(field('passphrase').value).toBe('');
    expect(posted).toEqual([]);
    setValue('passphrase', PASS);
    submit(q('form[data-form="unlock"]')!);
    await until(() => q('[data-form="add-key"]'));
    expect(posted).toEqual([{ type: 'unlocked' }]);
    expect(closed).toBe(0);
  });

  test('from=app: the page closes itself after a successful unlock only', async () => {
    await lock(store, wallet);
    await mount('#from=app');
    setValue('passphrase', 'wrong wrong wrong');
    submit(q('form[data-form="unlock"]')!);
    await until(() => /didn.t work/i.test(text()));
    expect(closed).toBe(0);
    setValue('passphrase', PASS);
    submit(q('form[data-form="unlock"]')!);
    await until(() => closed === 1);
    expect(posted).toEqual([{ type: 'unlocked' }]);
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
    await lock(store, wallet);
    await mount('', { prf: cancelling });
    await click('unlock-passkey');
    await until(() => /passkey prompt was closed/i.test(text()));
    expect(posted).toEqual([]);
    await mount('');
    await click('unlock-passkey');
    await until(() => q('[data-form="add-key"]'));
    expect(posted).toEqual([{ type: 'unlocked' }]);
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

  test('a blocked erase says the deletion is queued, and never that nothing was deleted', async () => {
    const blocked: Wallet = { ...wallet, wipe: async () => { throw new WipeBlockedError(); } };
    await mount('', { wallet: blocked });
    await click('sign-out');
    await click('confirm-yes');
    await until(() => /Close your other Review-MD tabs/.test(text()));
    expect(text()).not.toMatch(/nothing was (deleted|erased)/i);
    expect(posted).toContainEqual({ type: 'locked' });
  });

  test('sign out is also offered on the unlock screen (forgotten passphrase)', async () => {
    await lock(store, wallet);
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

describe('keys held only in memory by the frames (R68)', () => {
  const TOKEN = 'ghp_MEMORYONLYSECRET0123456789abcdefgh';
  const memToken = (over: Record<string, unknown> = {}) => ({ type: 'memToken', owner: 'Acme', login: 'octo', kind: 'classic', token: TOKEN, ...over });
  beforeEach(async () => { await setUpPassphrase(PASS, store); });

  test('on load the page asks the frames for their memory keys and listens for the answers', async () => {
    await mount();
    expect(syncs).toBe(1);
    expect(channelCb).not.toBeNull();
  });

  test('a memToken reply is listed as "this session only" with its login and kind, and the token is nowhere on the page', async () => {
    await mount();
    channelCb!(memToken());
    await until(() => q('[data-role="owners"]'));
    expect(text()).toContain('Acme');
    expect(text()).toContain('octo');
    expect(text()).toMatch(/older-style key, this session only/);
    expect(root.innerHTML).not.toContain(TOKEN);
    for (const el of root.querySelectorAll('*')) for (const a of el.getAttributeNames()) expect(el.getAttribute(a)).not.toContain(TOKEN);
    for (const m of posted) expect(JSON.stringify(m)).not.toContain(TOKEN);
  });

  test('a reply that arrived before the keys screen is still listed once it opens, merged with saved keys by owner', async () => {
    await mount();
    await setUpAndAdd('acme'); // saved key for acme
    channelCb!(memToken({ owner: 'ACME' })); // same owner, other case: one row, the saved one
    channelCb!(memToken({ owner: 'other' }));
    await until(() => text().includes('other'));
    const rows = [...root.querySelectorAll('[data-role="owners"] li')];
    expect(rows.length).toBe(2);
    expect(rows.filter((r) => /acme/i.test(r.textContent ?? '')).length).toBe(1);
    expect(root.innerHTML).not.toContain(TOKEN);
  });

  test('replies that are not exactly a valid memToken are ignored', async () => {
    await mount();
    channelCb!(memToken({ extra: 1 }));
    channelCb!(memToken({ owner: '-bad-' }));
    channelCb!(memToken({ kind: 'weird' }));
    channelCb!(memToken({ token: '' }));
    channelCb!(memToken({ login: 7 }));
    channelCb!('memToken');
    channelCb!(null);
    await tick();
    expect(q('[data-role="owners"]')).toBeNull();
    expect(text()).toContain('No keys yet');
  });

  test('Remove on a memory-only key posts memRemove and the row goes away', async () => {
    await mount();
    channelCb!(memToken());
    await until(() => q('[data-role="owners"]'));
    posted.length = 0;
    await click('remove');
    await until(() => !q('[data-role="owners"]'));
    expect(posted).toEqual([{ type: 'memRemove', owner: 'Acme' }, { type: 'keysChanged' }]);
  });

  test('Lock forgets the memory keys the page knows about', async () => {
    await mount();
    channelCb!(memToken());
    await until(() => q('[data-role="owners"]'));
    await click('lock');
    await until(() => q('[data-form="unlock"]'));
    expect(text()).not.toContain('Acme');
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
    await until(() => q('[data-role="message"]'));
    expect(text()).toMatch(/something went wrong/i);
    expect(text()).not.toContain('secret-detail');
    expect(act('lock')).not.toBeNull();
    await click('remove'); // not stuck busy
    expect(q('[data-role="message"]')).not.toBeNull();
  });

  test('Lock posts locked even when IndexedDB fails, and says so', async () => {
    await mount();
    const failing = { ...store, clearUnlocked: async () => { throw new Error('idb gone'); } } as VaultStore;
    await mount('', { store: failing });
    posted.length = 0;
    await click('lock');
    await until(() => q('[data-role="message"]'));
    expect(posted).toContainEqual({ type: 'locked' });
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

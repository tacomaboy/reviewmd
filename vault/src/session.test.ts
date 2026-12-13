import { afterEach, describe, expect, test, vi } from 'vitest';
import { Hub } from './channel.testing';
import { createVaultSession, type MemToken, type SessionChange, type VaultSession } from './session';

const workingKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const tick = () => new Promise((r) => setTimeout(r, 0));
const HOUR = 3_600_000;

/** A vault page: its session on the hub's channel, and everything the session told its listeners. */
function page(hub: Hub, o: { peers?: boolean | null; peerWaitMs?: number; blindWaitMs?: number; adoptMs?: number } = {}) {
  const channel = hub.create();
  const changes: SessionChange[] = [];
  const marked = { n: 0 };
  const session = createVaultSession({
    channel,
    hasPeers: async () => (o.peers === undefined ? false : o.peers),
    markSynced: () => { marked.n++; },
    peerWaitMs: o.peerWaitMs ?? 200,
    blindWaitMs: o.blindWaitMs ?? 30,
    adoptMs: o.adoptMs ?? 400,
  });
  session.subscribe((c) => changes.push(c));
  return { session, channel, changes, marked };
}

const mem = (over: Partial<MemToken> = {}): MemToken => ({ owner: 'Acme', login: 'octo', kind: 'classic', token: 'ghp_MEMORYONLYSECRET0123456789abcdefgh', until: null, ...over });
const sessions: VaultSession[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of sessions.splice(0)) s.stop();
});
function open(hub: Hub, o?: Parameters<typeof page>[1]) {
  const p = page(hub, o);
  sessions.push(p.session);
  return p;
}

describe('one page', () => {
  test('a page with nobody to ask is ready at once, locked and empty, and says it can be asked', async () => {
    const a = open(new Hub());
    await a.session.whenReady();
    expect(a.session.getUnlocked()).toBeNull();
    expect(a.session.memTokens()).toEqual([]);
    expect(a.marked.n).toBe(1);
    expect(a.channel.posted).toEqual([{ type: 'memSync' }]);
  });

  test('a private session (no channel) works on its own', async () => {
    const s = createVaultSession();
    await s.whenReady();
    const key = await workingKey();
    s.setUnlocked(key, Date.now() + HOUR);
    expect(s.getUnlocked()?.key).toBe(key);
    s.lock();
    expect(s.getUnlocked()).toBeNull();
  });

  test('an extractable key is refused', async () => {
    const a = open(new Hub());
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    expect(() => a.session.setUnlocked(key, Date.now() + HOUR)).toThrow('bad_key');
    expect(a.session.getUnlocked()).toBeNull();
  });

  test('the key and its memory-only keys are dropped at `until`, and listeners hear locked once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const a = open(new Hub());
    await a.session.whenReady();
    a.session.setUnlocked(await workingKey(), 1_000_000 + HOUR);
    a.session.putMem(mem({ until: 1_000_000 + HOUR }));
    vi.setSystemTime(1_000_000 + HOUR - 1);
    expect(a.session.getUnlocked()).not.toBeNull();
    expect(a.session.memTokens()).toHaveLength(1);
    vi.setSystemTime(1_000_000 + HOUR);
    expect(a.session.memTokens()).toEqual([]);
    expect(a.session.getUnlocked()).toBeNull();
    expect(a.changes).toEqual(['locked']);
    vi.setSystemTime(1_000_000); // dropped, not hidden
    expect(a.session.getUnlocked()).toBeNull();
    expect(a.session.memTokens()).toEqual([]);
  });

  test('a timer ends the window even when nothing reads the key', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const a = open(new Hub());
    await vi.advanceTimersByTimeAsync(0);
    a.session.setUnlocked(await workingKey(), 1_000_000 + 5000);
    await vi.advanceTimersByTimeAsync(4999);
    expect(a.changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(a.changes).toEqual(['locked']);
  });
});

describe('sharing between open vault pages (R261)', () => {
  test('a page that unlocks gives the key to the pages already open, with its `until`', async () => {
    const hub = new Hub();
    const a = open(hub);
    const b = open(hub);
    await Promise.all([a.session.whenReady(), b.session.whenReady()]);
    const key = await workingKey();
    const until = Date.now() + HOUR;
    a.session.setUnlocked(key, until);
    await tick();
    expect(b.session.getUnlocked()).toEqual({ key, until });
    expect(b.changes).toEqual(['unlocked']);
    expect(a.changes).toEqual([]); // its own call is not news to itself
  });

  test('a page opened later asks and takes the whole answer: key, until and memory-only keys', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    const key = await workingKey();
    const until = Date.now() + HOUR;
    a.session.setUnlocked(key, until);
    a.session.putMem(mem({ until }));
    const b = open(hub, { peers: true });
    await b.session.whenReady();
    expect(b.session.getUnlocked()).toEqual({ key, until });
    expect(b.session.memTokens()).toEqual([mem({ until })]);
    expect(b.changes).toEqual([]); // nothing had been shown yet, so nothing changed
  });

  test('F-36: any page answers, so memory-only keys outlive the page that first held them', async () => {
    const hub = new Hub();
    const keysWindow = open(hub);
    await keysWindow.session.whenReady();
    keysWindow.session.putMem(mem());
    const frame = open(hub, { peers: true });
    await frame.session.whenReady();
    expect(frame.session.memToken('acme')?.token).toBe(mem().token);
    frame.session.stop(); // the app tab reloads: its frame goes away
    const reloaded = open(hub, { peers: true });
    await reloaded.session.whenReady();
    expect(reloaded.session.memToken('ACME')?.token).toBe(mem().token);
  });

  test('when the last page closes, nothing is left for the next one', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    a.session.setUnlocked(await workingKey(), Date.now() + HOUR);
    a.session.stop();
    const b = open(hub, { peers: true }); // even believing someone is there
    await b.session.whenReady();
    expect(b.session.getUnlocked()).toBeNull();
  });

  test('Lock in one page clears every page: the key and the memory-only keys', async () => {
    const hub = new Hub();
    const a = open(hub);
    const b = open(hub);
    await Promise.all([a.session.whenReady(), b.session.whenReady()]);
    const until = Date.now() + HOUR;
    a.session.setUnlocked(await workingKey(), until);
    a.session.putMem(mem({ until }));
    await tick();
    expect(b.session.memTokens()).toHaveLength(1);
    b.session.lock();
    await tick();
    for (const p of [a, b]) {
      expect(p.session.getUnlocked()).toBeNull();
      expect(p.session.memTokens()).toEqual([]);
    }
    expect(a.changes).toEqual(['locked']);
  });

  test('memRemove and keysChanged reach the other pages', async () => {
    const hub = new Hub();
    const a = open(hub);
    const b = open(hub);
    await Promise.all([a.session.whenReady(), b.session.whenReady()]);
    a.session.putMem(mem());
    a.session.announceKeysChanged();
    await tick();
    expect(b.session.memTokens()).toHaveLength(1);
    expect(b.changes).toEqual(['keysChanged']);
    a.session.removeMem('ACME');
    await tick();
    expect(b.session.memTokens()).toEqual([]);
  });

  test('a page that is still waiting for its own answer does not answer others', async () => {
    const hub = new Hub();
    const a = open(hub, { peers: true });
    const b = open(hub, { peers: true });
    await tick();
    expect(a.channel.posted).toEqual([{ type: 'memSync' }]);
    expect(b.channel.posted).toEqual([{ type: 'memSync' }]);
  });

  test('an answer that comes after the wait is still taken, and announced', async () => {
    const hub = new Hub();
    const b = open(hub, { peers: true, peerWaitMs: 10, adoptMs: 2000 });
    await b.session.whenReady();
    expect(b.session.getUnlocked()).toBeNull();
    const key = await workingKey();
    const until = Date.now() + HOUR;
    b.channel.receive({ type: 'memState', key, until, tokens: [mem({ until })] });
    expect(b.session.getUnlocked()).toEqual({ key, until });
    expect(b.session.memTokens()).toHaveLength(1);
    expect(b.changes).toEqual(['unlocked']);
  });
});

describe('what a page refuses to take', () => {
  test('an answer nobody is waiting for is ignored: a stale answer cannot undo a lock', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    const key = await workingKey();
    a.channel.receive({ type: 'memState', key, until: Date.now() + HOUR, tokens: [mem()] });
    expect(a.session.getUnlocked()).toBeNull();
    expect(a.session.memTokens()).toEqual([]);
  });

  test('a lock heard while waiting ends the wait, and the answer written before it is not taken', async () => {
    const hub = new Hub();
    const b = open(hub, { peers: true });
    await tick();
    b.channel.receive({ type: 'locked' });
    await b.session.whenReady();
    b.channel.receive({ type: 'memState', key: await workingKey(), until: Date.now() + HOUR, tokens: [] });
    expect(b.session.getUnlocked()).toBeNull();
  });

  test('after the adopt window a first answer is no longer taken', async () => {
    const hub = new Hub();
    const b = open(hub, { peers: null, blindWaitMs: 5, adoptMs: 20 });
    await b.session.whenReady();
    await new Promise((r) => setTimeout(r, 40));
    b.channel.receive({ type: 'memState', key: await workingKey(), until: Date.now() + HOUR, tokens: [] });
    expect(b.session.getUnlocked()).toBeNull();
  });

  test('malformed, extractable, expired or over-wide messages are ignored', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    const key = await workingKey();
    const extractable = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    const until = Date.now() + HOUR;
    for (const bad of [
      { type: 'dataKey', key, until, extra: 1 },
      { type: 'dataKey', key: extractable, until },
      { type: 'dataKey', key: { type: 'secret', extractable: false, algorithm: { name: 'AES-GCM' } }, until },
      { type: 'dataKey', key, until: Date.now() - 1 },
      { type: 'dataKey', key, until: 'soon' },
      { type: 'dataKey', key },
      'dataKey', null, 7, [],
    ]) a.channel.receive(bad);
    expect(a.session.getUnlocked()).toBeNull();
    for (const bad of [
      { type: 'memToken', ...mem(), extra: 1 },
      { type: 'memToken', ...mem({ owner: '-bad-' }) },
      { type: 'memToken', ...mem(), kind: 'weird' },
      { type: 'memToken', ...mem({ token: '' }) },
      { type: 'memToken', ...mem({ token: 'x'.repeat(1025) }) },
      { type: 'memToken', ...mem(), login: 7 },
      { type: 'memToken', owner: 'acme', login: 'o', kind: 'classic', token: 't' }, // no `until`
      { type: 'memToken', ...mem({ until: -5 }) },
    ]) a.channel.receive(bad);
    expect(a.session.memTokens()).toEqual([]);
    expect(a.changes).toEqual([]);
    a.channel.receive({ type: 'locked', why: 'x' });
    a.channel.receive({ type: 'keysChanged', n: 1 });
    expect(a.changes).toEqual([]);
  });

  test('F-25: a memory-only key from another unlock window is dropped at once, and a new unlock drops the old window\'s keys', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    const first = Date.now() + HOUR;
    // locked: a key that carries a window is not kept
    a.channel.receive({ type: 'memToken', ...mem({ until: first }) });
    expect(a.session.memTokens()).toEqual([]);
    // unlocked in that window: kept
    a.channel.receive({ type: 'dataKey', key: await workingKey(), until: first });
    a.channel.receive({ type: 'memToken', ...mem({ until: first }) });
    expect(a.session.memTokens()).toHaveLength(1);
    // a key with no window does not belong beside a data key
    a.channel.receive({ type: 'memToken', ...mem({ owner: 'other', until: null }) });
    expect(a.session.memToken('other')).toBeNull();
    // unlocked again (a new window): yesterday's key does not ride along
    a.channel.receive({ type: 'dataKey', key: await workingKey(), until: first + HOUR });
    expect(a.session.memTokens()).toEqual([]);
  });
});

describe('coming back from the page cache', () => {
  test('resync drops what the page held and asks again', async () => {
    const hub = new Hub();
    const a = open(hub);
    await a.session.whenReady();
    const b = open(hub, { peers: true });
    await b.session.whenReady();
    const key = await workingKey();
    const until = Date.now() + HOUR;
    a.session.setUnlocked(key, until);
    await tick();
    b.channel.posted.length = 0;
    b.session.resync();
    expect(b.session.getUnlocked()).toBeNull();
    expect(b.channel.posted).toEqual([{ type: 'memSync' }]);
    await tick();
    await tick();
    expect(b.session.getUnlocked()).toEqual({ key, until });
    expect(b.changes).toEqual(['unlocked', 'locked', 'unlocked']);
  });
});

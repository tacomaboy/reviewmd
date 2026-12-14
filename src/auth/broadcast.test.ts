import { afterEach, describe, expect, test, vi } from 'vitest';
import { announceAuth, AUTH_CHANNEL, onAuthMessage, readAuthMessage, type AuthMessage } from './broadcast';

/** Another tab of the app: its own channel object on the same name. */
function otherTab() {
  const ch = new BroadcastChannel(AUTH_CHANNEL);
  const got: unknown[] = [];
  ch.onmessage = (e) => { got.push(e.data); };
  return { got, post: (m: unknown) => ch.postMessage(m), close: () => ch.close() };
}

const tabs: Array<{ close(): void }> = [];
afterEach(() => { tabs.splice(0).forEach((t) => t.close()); vi.unstubAllGlobals(); });

describe('auth messages between tabs (F-6)', () => {
  test('only the two exact shapes are read; anything else is ignored', () => {
    expect(readAuthMessage({ type: 'signed-in', uid: 7 })).toEqual({ type: 'signed-in', uid: 7 });
    expect(readAuthMessage({ type: 'signed-out' })).toEqual({ type: 'signed-out' });
    for (const junk of [
      null, 'signed-out', [], { type: 'signed-in' }, { type: 'signed-in', uid: '7' }, { type: 'signed-in', uid: 0 },
      { type: 'signed-in', uid: -1 }, { type: 'signed-in', uid: 1.5 }, { type: 'signed-in', uid: 2 ** 53 },
      { type: 'signed-in', uid: 7, login: 'x' }, { type: 'signed-out', uid: 7 }, { type: 'other' },
    ]) {
      expect(readAuthMessage(junk), JSON.stringify(junk)).toBeNull();
    }
  });

  test('an announcement reaches the other tabs, not this tab\'s own listeners', async () => {
    const other = otherTab();
    tabs.push(other);
    const mine: AuthMessage[] = [];
    const stop = onAuthMessage((m) => mine.push(m));
    announceAuth({ type: 'signed-in', uid: 7 });
    announceAuth({ type: 'signed-out' });
    await vi.waitFor(() => expect(other.got).toEqual([{ type: 'signed-in', uid: 7 }, { type: 'signed-out' }]));
    expect(mine).toEqual([]);
    stop();
  });

  test('a listener hears the other tabs\' messages, skips junk, and stops when asked', async () => {
    const other = otherTab();
    // A third tab: once it has heard a message, this tab has had its chance to hear it too.
    const marker = otherTab();
    tabs.push(other, marker);
    const mine: AuthMessage[] = [];
    const stop = onAuthMessage((m) => mine.push(m));
    other.post({ type: 'signed-in', uid: 'x' });
    other.post({ type: 'signed-in', uid: 8 });
    await vi.waitFor(() => expect(mine).toEqual([{ type: 'signed-in', uid: 8 }]));
    stop();
    other.post({ type: 'signed-out' });
    await vi.waitFor(() => expect(marker.got.at(-1)).toEqual({ type: 'signed-out' }));
    expect(mine).toEqual([{ type: 'signed-in', uid: 8 }]);
  });

  test('a browser without BroadcastChannel announces nothing and never throws', async () => {
    vi.resetModules();
    vi.stubGlobal('BroadcastChannel', undefined);
    const fresh = await import('./broadcast');
    expect(() => fresh.announceAuth({ type: 'signed-out' })).not.toThrow();
    const stop = fresh.onAuthMessage(() => {});
    expect(() => stop()).not.toThrow();
  });
});

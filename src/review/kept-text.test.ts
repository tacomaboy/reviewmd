// @vitest-environment happy-dom
import { beforeEach, expect, test, vi } from 'vitest';
import { clearKeptText, isKeptSending, keepText, onKeptSettled, readKept, type KeptScope } from './kept-text';

const pr = { owner: 'Acme', repo: 'Docs', number: 7 };
const alice: KeptScope = { userKey: 'gh:1', pr };
const spot = { startLine: 3, endLine: 4, quote: { exact: 'two', prefix: 'one ', suffix: '' } };
const blobSha = 'c'.repeat(40);
beforeEach(() => sessionStorage.clear());

test('F-15: text is kept per user, pull request and composer in this tab, and dropped when done', () => {
  keepText(alice, 'new:docs/a.md', 'typing', { text: 'Half a thought', blobSha, spot });
  expect(sessionStorage.getItem('rmd:kept:gh:1|acme/docs#7|new:docs/a.md')).not.toBeNull();
  expect(localStorage.length).toBe(0);
  expect(readKept(alice, 'new:docs/a.md')).toEqual({ text: 'Half a thought', blobSha, spot });
  expect(readKept({ ...alice, pr: { ...pr, owner: 'acme', repo: 'docs' } }, 'new:docs/a.md')).not.toBeNull();
  expect(readKept({ userKey: 'gh:2', pr }, 'new:docs/a.md')).toBeNull();
  expect(readKept({ ...alice, pr: { ...pr, number: 8 } }, 'new:docs/a.md')).toBeNull();
  expect(readKept(alice, 'new:docs/b.md')).toBeNull();
  keepText(alice, 'new:docs/a.md', 'done', { text: 'Half a thought' });
  expect(readKept(alice, 'new:docs/a.md')).toBeNull();
  keepText(alice, 'summary', 'typing', { text: '' });
  expect(sessionStorage.length).toBe(0);
});

test('F-15: an unknown user key, a damaged entry or a wrong shape is never used', () => {
  keepText({ userKey: 'someone', pr }, 'summary', 'typing', { text: 'x' });
  expect(sessionStorage.length).toBe(0);
  for (const bad of ['{', '{"text":5}', '{"text":"x","sending":"yes"}', '{"text":"x","spot":{"startLine":0,"endLine":1,"quote":{"exact":"","prefix":"","suffix":""}}}',
    '{"text":"x","blobSha":"not a sha"}']) {
    sessionStorage.setItem('rmd:kept:gh:1|acme/docs#7|summary', bad);
    expect(readKept(alice, 'summary')).toBeNull();
    expect(sessionStorage.getItem('rmd:kept:gh:1|acme/docs#7|summary')).toBeNull();
  }
});

test('F-15: a send in flight is marked, kept as sending, and announced when it settles', () => {
  const settled = vi.fn();
  const stop = onKeptSettled(settled);
  keepText(alice, 'reply:T1', 'sending', { text: 'Sure' });
  expect(isKeptSending(alice, 'reply:T1')).toBe(true);
  expect(readKept(alice, 'reply:T1')).toEqual({ text: 'Sure', sending: true });
  expect(settled).not.toHaveBeenCalled();
  keepText(alice, 'reply:T1', 'typing', { text: 'Sure' });
  expect(isKeptSending(alice, 'reply:T1')).toBe(false);
  expect(readKept(alice, 'reply:T1')).toEqual({ text: 'Sure' });
  expect(settled).toHaveBeenCalledOnce();
  stop();
  keepText(alice, 'reply:T1', 'sending', { text: 'Sure' });
  keepText(alice, 'reply:T1', 'done', { text: 'Sure' });
  expect(settled).toHaveBeenCalledOnce();
});

test('F-15: signing out clears that user\'s kept text only, and a send that fails afterwards does not bring it back', () => {
  const bob: KeptScope = { userKey: 'gh:12', pr };
  keepText(alice, 'summary', 'typing', { text: 'Looks good' });
  keepText(alice, 'reply:T1', 'sending', { text: 'Sure' });
  keepText(bob, 'summary', 'typing', { text: 'Bob too' });
  keepText({ userKey: 'vault', pr }, 'summary', 'typing', { text: 'Mine' });
  sessionStorage.setItem('rmd:theme-of-something-else', 'x');
  clearKeptText('gh:1');
  expect(readKept(alice, 'summary')).toBeNull();
  expect(readKept(alice, 'reply:T1')).toBeNull();
  expect(readKept(bob, 'summary')).toEqual({ text: 'Bob too' });
  expect(readKept({ userKey: 'vault', pr }, 'summary')).toEqual({ text: 'Mine' });
  expect(sessionStorage.getItem('rmd:theme-of-something-else')).toBe('x');
  expect(isKeptSending(alice, 'reply:T1')).toBe(false);
  keepText(alice, 'reply:T1', 'typing', { text: 'Sure' });
  expect(readKept(alice, 'reply:T1')).toBeNull();
  // New typing after signing in again is kept as usual.
  keepText(alice, 'summary', 'typing', { text: 'Back again' });
  expect(readKept(alice, 'summary')).toEqual({ text: 'Back again' });
});

test('F-15: storage that throws is skipped quietly', () => {
  const own = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, get() { throw new DOMException('denied', 'SecurityError'); } });
  try {
    expect(() => keepText(alice, 'summary', 'typing', { text: 'x' })).not.toThrow();
    expect(readKept(alice, 'summary')).toBeNull();
    expect(() => clearKeptText('gh:1')).not.toThrow();
  } finally {
    if (own) Object.defineProperty(globalThis, 'sessionStorage', own);
  }
});

// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Comment, Thread } from '../../shared/gateway/types';
import { sanitizeHtml } from '../doc/sanitize';
import { getPrefs } from '../storage/prefs';
import { Margin, useShowResolved } from './Margin';
import { ThreadCard } from './ThreadCard';
import type { Placement } from './threads';

vi.mock('../doc/sanitize', { spy: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const comment = (i: number, more: Partial<Comment> = {}): Comment => ({
  id: `c${i}`, author: { login: 'reviewer', avatarUrl: '' }, association: 'MEMBER', body: `Plain ${i}`,
  bodyHtml: `<p>Reply ${i}</p>`, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', state: 'SUBMITTED', editor: null, ...more,
});
const placement = (id: string, comments: Comment[], isResolved = false): Placement => {
  const thread: Thread = {
    id, path: 'a.md', line: 1, startLine: null, originalLine: 1, subjectType: 'LINE', diffSide: 'RIGHT',
    startDiffSide: null, isResolved, isOutdated: false, viewerCanReply: false, viewerCanResolve: false,
    viewerCanUnresolve: false, comments,
  };
  return { kind: 'line', thread, startLine: 1, endLine: 1 };
};

function Review({ placements, userKey, children }: { placements: Placement[]; userKey?: string; children: ReactNode }) {
  const [showResolved, setShowResolved] = useShowResolved(userKey);
  const [active, setActive] = useState<string | null>(null);
  return <Margin placements={placements} prUrl="https://github.com/acme/docs/pull/1" showResolved={showResolved}
    onShowResolved={setShowResolved} active={active} onActive={setActive}>{children}</Margin>;
}

let host: HTMLElement;
let root: Root;
let intersect: (target: Element, visible: boolean) => void;
let observerOptions: IntersectionObserverInit | undefined;
let frames: Map<number, FrameRequestCallback>;
const flush = () => act(() => {
  for (let i = 0; frames.size && i < 20; i++) {
    const batch = [...frames.values()];
    frames.clear();
    for (const frame of batch) frame(performance.now());
  }
});
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  frames = new Map();
  let nextFrame = 0;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame; });
  vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames.delete(id); });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(cb: IntersectionObserverCallback, opts?: IntersectionObserverInit) {
      observerOptions = opts;
      intersect = (target, isIntersecting) => cb([{ target, isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  vi.mocked(sanitizeHtml).mockClear();
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  localStorage.clear();
  vi.unstubAllGlobals();
});

test.each([
  ['OWNER', 'Owner'], ['MEMBER', 'Member'], ['COLLABORATOR', 'Collaborator'], ['CONTRIBUTOR', 'Contributor'],
  ['FIRST_TIME_CONTRIBUTOR', 'First-time contributor'], ['FIRST_TIMER', 'New to GitHub'], ['NONE', ''], ['OTHER', ''],
])('prints the %s association and an edit by someone else in plain words', (association, label) => {
  const p = placement('first', [comment(0, { association, editor: 'another-user' })]);
  act(() => root.render(<ThreadCard placement={p} onSelect={() => {}} />));
  expect(host.textContent).toContain('edited by another-user');
  if (label) expect(host.textContent).toContain(label);
  else expect(host.textContent).not.toContain(association);
  act(() => root.render(<ThreadCard placement={placement('first', [comment(0, { editor: 'reviewer' })])} onSelect={() => {}} />));
  expect(host.textContent).not.toContain('edited by');
  act(() => root.render(<ThreadCard placement={placement('first', [comment(0, { author: null })])} onSelect={() => {}} />));
  expect(host.textContent).toContain('Deleted user');
});

test('only nearby cards get sanitized bodies, with the first and last three shown initially', () => {
  const first = placement('first', Array.from({ length: 6 }, (_, i) => comment(i)));
  const far = placement('far', [comment(9)]);
  act(() => root.render(<Review placements={[first, far]}>Document</Review>));
  const cards = host.querySelectorAll('[data-review-card]');
  expect(cards).toHaveLength(2);
  flush();
  expect(sanitizeHtml).not.toHaveBeenCalled();
  expect(observerOptions?.rootMargin).toBe(`${window.innerHeight}px 0px`);
  act(() => { intersect(cards[0], true); intersect(cards[1], false); });
  flush();
  expect(vi.mocked(sanitizeHtml).mock.calls.map(([html]) => html)).toEqual([0, 3, 4, 5].map((i) => `<p>Reply ${i}</p>`));
  const earlier = [...cards[0].querySelectorAll('button')].find((b) => b.textContent === 'Show 2 earlier replies');
  expect(earlier).toBeDefined();
  act(() => earlier!.click());
  flush();
  expect(vi.mocked(sanitizeHtml).mock.calls.slice(4).map(([html]) => html)).toEqual([1, 2].map((i) => `<p>Reply ${i}</p>`));
  expect(cards[0].textContent).toMatch(/Reply 0.*Reply 1.*Reply 2.*Reply 3.*Reply 4.*Reply 5/);
  expect(cards[1].textContent).not.toContain('Reply 9');
});

test('the body queue yields at eight milliseconds and resumes in the next frame', () => {
  const p = placement('first', Array.from({ length: 4 }, (_, i) => comment(i)));
  let elapsed = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
  for (let i = 0; i < 4; i++) {
    vi.mocked(sanitizeHtml).mockImplementationOnce(() => { elapsed += 4; return null; });
  }
  try {
    act(() => root.render(<Review placements={[p]}>Document</Review>));
    act(() => intersect(host.querySelector('[data-review-card]')!, true));
    const advanceFrame = () => act(() => {
      const batch = [...frames.values()];
      frames.clear();
      for (const frame of batch) frame(performance.now());
    });
    advanceFrame();
    expect(sanitizeHtml).toHaveBeenCalledTimes(2);
    expect(frames.size).toBe(1);
    advanceFrame();
    expect(sanitizeHtml).toHaveBeenCalledTimes(4);
  } finally {
    clock.mockRestore();
  }
});

test('unsafe elements and attributes are discarded and a null sanitizer result uses plain text', async () => {
  const bodyHtml = '<script></script><p>Kept</p><img onerror="ignored"><a href="javascript:ignored">Link</a>';
  const fallback = '<strong>Plain fallback</strong>';
  const real = await vi.importActual<typeof import('../doc/sanitize')>('../doc/sanitize');
  vi.mocked(sanitizeHtml).mockImplementationOnce(real.sanitizeHtml).mockReturnValueOnce(null);
  const p = placement('first', [comment(0, { bodyHtml }), comment(1, { body: fallback })]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  expect(host.querySelector('script, [onerror], [href^="javascript:"]')).toBeNull();
  expect(host.querySelector('[data-review-card] a')?.textContent).toBe('Link');
  expect(host.textContent).toContain(fallback);
  expect(host.querySelector('.rmd-comment-body strong')).toBeNull();
});

test('the margin saves Show resolved and navigates with n and p outside text fields', () => {
  const placements = [placement('first', [comment(0)]), placement('second', [comment(1)], true), placement('third', [comment(2)])];
  const render = () => root.render(<Review placements={placements} userKey="gh:20">
    <input /><textarea /><select /><div contentEditable="true" tabIndex={0} />
  </Review>);
  act(render);
  expect(host.querySelectorAll('[data-review-card]')).toHaveLength(2);
  const toggle = host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  act(() => toggle.click());
  expect(getPrefs('gh:20').showResolved).toBe(true);
  expect(host.querySelectorAll('[data-review-card]')).toHaveLength(3);
  const key = (k: string, target: EventTarget = document.body, opts: KeyboardEventInit = {}) => act(() => {
    target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, ...opts }));
  });
  key('n');
  expect(document.activeElement?.closest('[data-review-card]')?.getAttribute('data-review-card')).toBe('first');
  key('n');
  expect(document.activeElement?.closest('[data-review-card]')?.getAttribute('data-review-card')).toBe('second');
  key('p');
  expect(document.activeElement?.closest('[data-review-card]')?.getAttribute('data-review-card')).toBe('first');
  for (const input of host.querySelectorAll<HTMLElement>('input:not([type]), textarea, select, [contenteditable]')) {
    input.focus();
    key('n', input);
    expect(document.activeElement).toBe(input);
  }
  for (const modifier of ['ctrlKey', 'altKey', 'metaKey'] as const) {
    key('n', document.body, { [modifier]: true });
    expect(document.activeElement).toBe(host.querySelector('[contenteditable]'));
  }
  act(() => root.render(null));
  act(render);
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(true);
});

test('file comments have an earmark above the document and outdated cards come first in the margin', () => {
  const line = placement('line', [comment(0)]);
  const file: Placement = { kind: 'file', thread: placement('file', [comment(1)]).thread };
  const outdated: Placement = { kind: 'outdated', thread: placement('outdated', [comment(2)]).thread };
  act(() => root.render(<Review placements={[line, file, outdated]}><p>Document</p></Review>));
  const documentStart = host.querySelector('.rmd-review-document')?.firstElementChild;
  expect(documentStart?.textContent).toContain('File comments');
  expect(documentStart?.querySelector('[aria-label="1 comments on this file"]')).not.toBeNull();
  const stack = host.querySelector('.rmd-card-stack');
  expect(stack?.firstElementChild?.textContent).toContain('Outdated');
  expect(stack?.querySelector('[aria-label="Outdated comment"]')).not.toBeNull();
  expect([...stack!.querySelectorAll<HTMLElement>('[data-review-card]')].map((card) => card.dataset.reviewCard))
    .toEqual(['outdated', 'file', 'line']);
});

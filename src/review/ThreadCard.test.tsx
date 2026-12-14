// @vitest-environment jsdom
import { act, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
import { encodeAnchorComment, type AnchorMeta } from '../../shared/metadata';
import { sanitizeHtml } from '../doc/sanitize';
import { getPrefs, setPrefs } from '../storage/prefs';
import { renderedTops } from './geometry';
import { Margin, useShowResolved, type ReviewGeometry } from './Margin';
import { MAX_COMMENT_TAGS, ThreadCard, type CommentActions } from './ThreadCard';
import type { Placement, ReviewComment, ReviewThread } from './threads';

vi.mock('../doc/sanitize', { spy: true });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const prUrl = 'https://github.com/acme/docs/pull/1';
const comment = (i: number, more: Partial<ReviewComment> = {}): ReviewComment => ({
  id: `c${i}`, author: { login: 'reviewer', avatarUrl: '' }, association: 'MEMBER', body: `Plain ${i}`,
  bodyHtml: `<p>Reply ${i}</p>`, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', state: 'SUBMITTED', editor: null, ...more,
});
const placement = (id: string, comments: ReviewComment[], isResolved = false): Placement => {
  const thread: ReviewThread = {
    id, path: 'a.md', line: 1, startLine: null, originalLine: 1, subjectType: 'LINE', diffSide: 'RIGHT',
    startDiffSide: null, isResolved, isOutdated: false, viewerCanReply: false, viewerCanResolve: false,
    viewerCanUnresolve: false, comments,
  };
  return { kind: 'line', thread, startLine: 1, endLine: 1 };
};

function Review({ placements, userKey, geometry, anchors = new Map(placements.map((p) => [p.thread.id, 1])), actions, children }: {
  placements: Placement[]; userKey?: string; geometry?: ReviewGeometry; anchors?: ReadonlyMap<string, number>;
  actions?: CommentActions; children: ReactNode;
}) {
  const [showResolved, setShowResolved] = useShowResolved(userKey);
  const [active, setActive] = useState<string | null>(null);
  return <Margin placements={placements} prUrl={prUrl} showResolved={showResolved}
    onShowResolved={setShowResolved} active={active} onActive={setActive} geometry={geometry} anchors={anchors} actions={actions}>{children}</Margin>;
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
  const render = (p: Placement) => act(() => root.render(<ThreadCard placement={p} prUrl={prUrl}
    onSelect={() => {}} onKeepEdit={() => {}} onDismissEdit={() => {}} />));
  render(placement('first', [comment(0, { association, editor: 'another-user' })]));
  expect(host.textContent).toContain('edited by another-user');
  if (label) expect(host.textContent).toContain(label);
  else expect(host.textContent).not.toContain(association);
  render(placement('first', [comment(0, { editor: 'reviewer' })]));
  expect(host.textContent).not.toContain('edited by');
  render(placement('first', [comment(0, { author: null })]));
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

test('comment bodies carry their render outcome once drawn', () => {
  vi.mocked(sanitizeHtml).mockImplementationOnce(() => document.createDocumentFragment()).mockReturnValueOnce(null);
  const p = placement('first', [comment(0), comment(1)]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  const bodies = [...host.querySelectorAll('.rmd-comment-body')];
  expect(bodies.map((body) => body.getAttribute('data-body'))).toEqual([null, null]);
  flush();
  expect(bodies.map((body) => body.getAttribute('data-body'))).toEqual(['html', 'plain']);
});

test('omitted comment bodies link to the comment on GitHub (or the files page without its number) and preserve author details', () => {
  const omitted = { body: '', bodyHtml: '', bodyOmitted: true } as const;
  const p = placement('first', [comment(0, omitted), comment(1, omitted), comment(2, { ...omitted, fullDatabaseId: '4906477733' })]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  const bodies = host.querySelectorAll('.rmd-comment-body');
  expect(bodies).toHaveLength(3);
  for (const body of bodies) {
    expect(body.textContent).toContain('This comment is too long for Review-MD to show.');
    expect(body.querySelector('a')?.textContent).toBe('Open on GitHub');
  }
  expect([...bodies].map((body) => body.querySelector('a')?.href))
    .toEqual([`${prUrl}/files`, `${prUrl}/files`, `${prUrl}#discussion_r4906477733`]);
  expect(host.querySelector('.rmd-comment-author')?.textContent).toContain('reviewer');
  expect(sanitizeHtml).not.toHaveBeenCalled();
});

test('GitHub emoji and user attachments become image placeholders', () => {
  const bodyHtml = '<p>Hello <img class="emoji" alt=":octocat:" src="https://github.githubassets.com/images/icons/emoji/octocat.png"></p>' +
    '<p><img src="https://github.com/user-attachments/assets/example"></p>';
  const p = placement('first', [comment(0, { bodyHtml })]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  const body = host.querySelector('.rmd-comment-body');
  expect([...body!.querySelectorAll('p')].map((p) => p.textContent)).toEqual(['Hello Image not shown: :octocat:', 'Image not shown']);
  expect(body?.querySelector('img, [src], [srcset]')).toBeNull();
});

// F-9: a comment is drawn in a narrow card. Pixel sizes written for GitHub's wide column are dropped, so nothing in a
// comment asks to be wider or taller than its card (the stylesheet confines what is left; test/e2e/margin.spec.ts).
test('comment HTML keeps its alignment but no width or height', () => {
  const bodyHtml = '<table align="right" width="2500"><tr><td height="3000" width="900"><a href="https://example.com/x">x</a> text</td></tr></table>'
    + '<hr width="5000"><p align="center">Centred</p>';
  const p = placement('first', [comment(0, { bodyHtml })]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  const body = host.querySelector('.rmd-comment-body')!;
  expect(body.getAttribute('data-body')).toBe('html');
  expect(body.querySelector('[width], [height]')).toBeNull();
  expect(body.querySelector('table')?.getAttribute('align')).toBe('right');
  expect(body.querySelector('p')?.getAttribute('align')).toBe('center');
  expect(body.querySelector('td')?.textContent).toBe('x text');
});

// H3 (R272): sanitizing runs on the main thread and its cost grows with the tags (faster than linearly when they nest).
// A comment whose HTML has more tags than MAX_COMMENT_TAGS is shown as its text, as when its HTML cannot be shown.
test('a comment with more than MAX_COMMENT_TAGS tags is shown as its text', () => {
  const at = '<p>' + '<b>a</b>'.repeat((MAX_COMMENT_TAGS - 2) / 2) + '</p>';
  const over = at + '<br>';
  expect(at.split('<').length - 1).toBe(MAX_COMMENT_TAGS);
  const p = placement('first', [comment(0, { bodyHtml: at, body: 'At the cap' }), comment(1, { bodyHtml: over, body: '**Over** the cap' })]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  const [first, second] = Array.from(host.querySelectorAll('.rmd-comment-body'));
  expect(first!.getAttribute('data-body')).toBe('html');
  expect(first!.querySelectorAll('b')).toHaveLength((MAX_COMMENT_TAGS - 2) / 2);
  expect(second!.getAttribute('data-body')).toBe('plain');
  expect(second!.textContent).toBe('**Over** the cap');
  expect(second!.childElementCount).toBe(0);
  // the same HTML under the cap would have been shown
  expect(sanitizeHtml(over)?.querySelectorAll('b, br')).toHaveLength((MAX_COMMENT_TAGS - 2) / 2 + 1);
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
  const file: Placement = { kind: 'file', thread: placement('file', [comment(1), comment(2)]).thread };
  const outdated: Placement = { kind: 'outdated', thread: placement('outdated', [comment(3)]).thread };
  act(() => root.render(<Review placements={[line, file, outdated]}><p>Document</p></Review>));
  const documentStart = host.querySelector('.rmd-review-document')?.firstElementChild;
  expect(documentStart?.textContent).toContain('File comments');
  expect(documentStart?.querySelector('[aria-label="2 comments on this file"]')).not.toBeNull();
  const margin = host.querySelector('.rmd-margin')!;
  expect(margin.querySelector('h3')?.textContent).toContain('Outdated');
  expect(margin.querySelector('[aria-label="Outdated comment"]')).not.toBeNull();
  expect([...margin.querySelectorAll<HTMLElement>('[data-review-card]')].map((card) => card.dataset.reviewCard))
    .toEqual(['outdated', 'file', 'line']);
});

test('R293: a thread with replies the read skipped says how many, where they belong, and links to them on GitHub', () => {
  const long = placement('long', Array.from({ length: 6 }, (_, i) => comment(i, i === 0 ? { fullDatabaseId: '4906477733' } : {})));
  const one = placement('one', [comment(10), comment(11)]);
  act(() => root.render(<Review placements={[{ ...long, thread: { ...long.thread, skippedReplies: 29 } }, { ...one, thread: { ...one.thread, skippedReplies: 1 } }]}>Document</Review>));
  const cards = host.querySelectorAll('[data-review-card]');
  act(() => { intersect(cards[0], true); intersect(cards[1], true); });
  flush();
  const note = cards[0].querySelector('.rmd-thread-skipped');
  expect(note?.textContent).toBe("29 older replies aren't shown here. Open on GitHub");
  // the thread itself on GitHub, which shows it even when GitHub hides it from the files page (outdated)
  expect(note?.querySelector('a')?.getAttribute('href')).toBe(`${prUrl}#discussion_r4906477733`);
  expect(note?.querySelector('a')?.getAttribute('target')).toBe('_blank');
  // between the first comment and the replies that were read
  expect(cards[0].textContent).toMatch(/Reply 0.*29 older replies.*Show 2 earlier replies.*Reply 3/);
  expect(cards[1].querySelector('.rmd-thread-skipped')?.textContent).toBe("1 older reply isn't shown here. Open on GitHub");
  // without GitHub's number for the first comment, the pull request's files page
  expect(cards[1].querySelector('.rmd-thread-skipped a')?.getAttribute('href')).toBe(`${prUrl}/files`);
  act(() => root.render(<Review placements={[long]}>Document</Review>));
  flush();
  expect(host.querySelector('.rmd-thread-skipped')).toBeNull();
});

test('R293: the file and outdated earmarks count the replies a read skipped', () => {
  const file: Placement = { kind: 'file', thread: { ...placement('file', [comment(1), comment(2)]).thread, skippedReplies: 5 } };
  const outdated: Placement = { kind: 'outdated', thread: { ...placement('outdated', [comment(3)]).thread, skippedReplies: 2 } };
  act(() => root.render(<Review placements={[file, outdated]}><p>Document</p></Review>));
  expect(host.querySelector('[aria-label="7 comments on this file"]')).not.toBeNull();
  expect(host.querySelector<HTMLElement>('.rmd-margin h3 .rmd-earmark')?.dataset.count).toBe('3');
});

test('line comments written on a newer version are grouped, after Outdated, until the latest version is shown (F-16)', () => {
  const line = placement('line', [comment(0)]);
  const newer: Placement = { kind: 'newer', thread: placement('newer', [comment(1)]).thread };
  const outdated: Placement = { kind: 'outdated', thread: placement('outdated', [comment(2)]).thread };
  act(() => root.render(<Review placements={[newer, line, outdated]} anchors={new Map([['line', 1]])}><p>Document</p></Review>));
  const margin = host.querySelector('.rmd-margin')!;
  expect([...margin.querySelectorAll('h3')].map((h) => h.textContent?.trim())).toEqual(['Outdated', 'On a newer version']);
  expect(margin.textContent).toContain('These comments were written on a newer version of this file. Show the latest version to see them in place.');
  expect([...margin.querySelectorAll<HTMLElement>('[data-review-card]')].map((card) => card.dataset.reviewCard))
    .toEqual(['outdated', 'newer', 'line']);
});

test.each([true, false])('one layout pass bounds coord lookups (all anchors decorated: %s)', (allDecorated) => {
  const positions = Array.from({ length: 130 }, (_, i) => i + 1);
  const dom = document.createElement('div');
  for (const pos of allDecorated ? positions : [100]) {
    const el = document.createElement('span');
    el.className = pos % 2 === 0 ? 'rmd-earmark' : 'rmd-hl';
    el.dataset.reviewPos = String(pos);
    el.getBoundingClientRect = () => new DOMRect(0, pos * 20);
    dom.append(el);
  }
  const coordsAtPos = vi.fn((pos: number) => new DOMRect(0, pos * 20));
  const scan = vi.spyOn(dom, 'querySelectorAll');
  const geometry = { host: dom, readTops: (anchors: ReadonlySet<number>) => renderedTops({ dom, coordsAtPos }, anchors), scrollTo() {} };
  const anchors = new Map(positions.map((pos) => [`t${pos}`, pos]));
  const placements = positions.map((pos) => placement(`t${pos}`, [])).reverse();
  act(() => root.render(<Review placements={placements} geometry={geometry} anchors={anchors}>Document</Review>));
  flush();
  expect(scan).toHaveBeenCalledOnce();
  expect(coordsAtPos.mock.calls.flat()).toEqual(allDecorated ? [] : positions.slice(0, 64));
  const top = (pos: number) => host.querySelector<HTMLElement>(`[data-review-card="t${pos}"]`)?.style.top;
  expect(top(65)).toBe(allDecorated ? '1300px' : '1288px');
  expect(top(100)).toBe('2000px');
  expect(top(101)).toBe(allDecorated ? '2020px' : '2008px');
});

function commentActions(hasPending: boolean, rejectFirst = false) {
  const calls: OpRequest[] = [];
  const pr: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
  let pending = hasPending;
  let writes = 0;
  const gateway: Gateway = { async call<N extends OpName>(request: OpRequest<N>): Promise<OpResult<N>> {
    calls.push(request as OpRequest);
    if (request.op === 'getPendingReview') {
      const data = pending ? { reviewId: 'review', commitOid: 'a'.repeat(40), draftCount: 0 } : null;
      return { ok: true, data } as OpResult<N>;
    }
    if (rejectFirst && ++writes === 1) return { ok: false, error: { code: 'upstream', message: 'GitHub is unavailable.' } };
    if (request.op === 'replyToThread' && (request as OpRequest<'replyToThread'>).vars.expectedPending !== pending) {
      return { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } };
    }
    const data = request.op === 'replyToThread' ? { commentId: 'reply', state: pending ? 'PENDING' : 'SUBMITTED' } : {};
    return { ok: true, data } as OpResult<N>;
  } };
  const refreshThreads = vi.fn();
  return { calls, refreshThreads, setPending: (next: boolean) => { pending = next; }, actions: { gateway, pr, participants: [], searchMentionable: async () => [], hasPending, refreshThreads } };
}

function showActions(p: Placement, actions?: CommentActions) {
  act(() => root.render(<Review placements={[p]} actions={actions}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
}

const actionButton = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label);
const clickAction = (label: string, within: ParentNode = host) => act(async () => { actionButton(label, within)!.click(); });
const composer = () => host.querySelector('form')!;
const field = () => host.querySelector('textarea')!;
function enter(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
    field().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

test.each([true, false])('Reply uses the pending-review hint (%s), keeps text on error, and refreshes after success', async (hasPending) => {
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanReply = true;
  const { actions, calls, refreshThreads } = commentActions(hasPending, true);
  showActions(p, actions);
  const opener = actionButton('Reply');
  await clickAction('Reply');
  expect(document.activeElement).toBe(field());
  expect(composer().textContent).toContain(hasPending ? 'Your reply will be sent with your review' : 'Replies post right away');
  enter('A reply');
  await clickAction('Reply', composer());
  expect(composer().textContent).toContain('GitHub is unavailable.');
  expect(field().value).toBe('A reply');
  expect(refreshThreads).not.toHaveBeenCalled();
  await clickAction('Reply', composer());
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'replyToThread', 'replyToThread']);
  expect(calls.slice(1)).toEqual(Array.from({ length: 2 }, () => ({ op: 'replyToThread', pr: actions.pr, vars: { threadId: 'first', body: 'A reply', expectedPending: hasPending } })));
  expect(refreshThreads).toHaveBeenCalledOnce();
  expect(composer()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test.each([
  [true, 'Your reply will be sent with your review', 'Replies post right away', 'This reply would now post right away. Press Reply again to post it.'],
  [false, 'Replies post right away', 'Your reply will be sent with your review', 'This reply would now be sent with your review. Press Reply again to add it.'],
] as const)('Reply stops when the pending review state changes from %s', async (wasPending, oldHint, newHint, message) => {
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanReply = true;
  const { actions, calls, refreshThreads, setPending } = commentActions(!wasPending);
  setPending(wasPending);
  showActions(p, actions);
  await clickAction('Reply');
  expect(composer().textContent).toContain(oldHint);
  enter('A reply');
  setPending(!wasPending);
  await clickAction('Reply', composer());
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'replyToThread', 'getPendingReview']);
  expect(calls[1].vars).toEqual({ threadId: 'first', body: 'A reply', expectedPending: wasPending });
  expect(composer().textContent).toContain(newHint);
  expect(composer().textContent).toContain(message);
  expect(field().value).toBe('A reply');
  expect(refreshThreads).not.toHaveBeenCalled();
  await clickAction('Reply', composer());
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'replyToThread', 'getPendingReview', 'replyToThread']);
  expect(calls[3].vars).toEqual({ threadId: 'first', body: 'A reply', expectedPending: !wasPending });
  expect(refreshThreads).toHaveBeenCalledOnce();
});

test.each([false, true])('Reply preserves GitHub’s conflict message without a confirmed timing change (failed read: %s)', async (failedRead) => {
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanReply = true;
  const { actions, calls, refreshThreads } = commentActions(false);
  const conflict = { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } } as const;
  let reads = 0;
  showActions(p, { ...actions, gateway: { async call<N extends OpName>(request: OpRequest<N>): Promise<OpResult<N>> {
    if (request.op === 'replyToThread') return conflict;
    if (request.op === 'getPendingReview' && ++reads === 2 && failedRead) {
      return { ok: false, error: { code: 'upstream', message: 'GitHub is unavailable.' } };
    }
    return actions.gateway.call(request);
  } } });
  await clickAction('Reply');
  enter('Keep this reply');
  await clickAction('Reply', composer());
  expect(reads).toBe(2);
  expect(calls[0].op).toBe('getPendingReview');
  expect(composer().textContent).toContain('Replies post right away');
  expect(composer().querySelector('[aria-live="polite"]')?.textContent).toBe(conflict.error.message);
  expect(field().value).toBe('Keep this reply');
  expect(refreshThreads).not.toHaveBeenCalled();
});

test('finishing a cancelled reply still refreshes without closing a newly opened reply', async () => {
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanReply = true;
  const { actions, refreshThreads } = commentActions(false);
  let finish!: (result: OpResult<'replyToThread'>) => void;
  const saving = new Promise<OpResult<'replyToThread'>>((resolve) => { finish = resolve; });
  showActions(p, { ...actions, gateway: { async call<N extends OpName>(request: OpRequest<N>): Promise<OpResult<N>> {
    return request.op === 'replyToThread' ? await saving as OpResult<N> : actions.gateway.call(request);
  } } });
  await clickAction('Reply');
  enter('First reply');
  await clickAction('Reply', composer());
  await clickAction('Cancel');
  await clickAction('Reply');
  enter('Second reply');
  await act(async () => { finish({ ok: true, data: { commentId: 'reply', state: 'SUBMITTED' } }); });
  expect(refreshThreads).toHaveBeenCalledOnce();
  expect(field().value).toBe('Second reply');
});

test('F-15: a reply being written survives a reload, without taking focus, and is dropped once sent', async () => {
  sessionStorage.clear();
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanReply = true;
  const { actions, calls } = commentActions(false);
  const withKeep = { ...actions, keep: { userKey: 'gh:1', pr: actions.pr } };
  showActions(p, withKeep);
  await clickAction('Reply');
  enter('A reply in progress');
  act(() => root.unmount());
  root = createRoot(host);
  showActions(p, withKeep);
  expect(field().value).toBe('A reply in progress');
  expect(document.activeElement).not.toBe(field());
  await clickAction('Reply', composer());
  expect(calls.at(-1)).toMatchObject({ op: 'replyToThread', vars: { threadId: 'first', body: 'A reply in progress' } });
  expect(composer()).toBeNull();
  expect(sessionStorage.length).toBe(0);
  act(() => root.unmount());
  root = createRoot(host);
  showActions(p, withKeep);
  expect(composer()).toBeNull();
});

test('F-15: a draft edit survives a reload, and one that was being sent warns that it may be saved', async () => {
  sessionStorage.clear();
  const p = placement('first', [comment(0, { state: 'PENDING', body: 'Draft' })]);
  p.thread.viewerCanReply = true;
  const { actions, calls } = commentActions(true);
  const withKeep = { ...actions, keep: { userKey: 'gh:1', pr: actions.pr } };
  sessionStorage.setItem('rmd:kept:gh:1|acme/docs#1|reply:first', JSON.stringify({ text: 'Sent?', sending: true }));
  showActions(p, withKeep);
  const forms = () => [...host.querySelectorAll('form')];
  expect(forms()).toHaveLength(1);
  expect(forms()[0].textContent).toContain('Review-MD may have saved this comment before the page reloaded. Check the comments before you add it again.');
  await clickAction('Cancel', forms()[0]);
  expect(sessionStorage.length).toBe(0);
  await clickAction('Edit');
  enter('Better words');
  act(() => root.unmount());
  root = createRoot(host);
  showActions(p, withKeep);
  expect(field().value).toBe('Better words');
  await clickAction('Save');
  expect(calls.at(-1)).toEqual({ op: 'updateDraft', pr: actions.pr, vars: { commentId: 'c0', body: 'Better words' } });
  expect(sessionStorage.length).toBe(0);
});

test('F-41: cancelling a reply or an edit while it waits to be sent stops that write', async () => {
  const p = placement('first', [comment(0, { state: 'PENDING', body: 'Draft' })]);
  p.thread.viewerCanReply = true;
  const { actions } = commentActions(true);
  const signals = new Map<string, AbortSignal | undefined>();
  showActions(p, { ...actions, gateway: { async call<N extends OpName>(request: OpRequest<N>, opts?: { signal?: AbortSignal }): Promise<OpResult<N>> {
    if (request.op !== 'replyToThread' && request.op !== 'updateDraft') return actions.gateway.call(request);
    signals.set(request.op, opts?.signal);
    return new Promise<OpResult<N>>(() => {});
  } } });
  await clickAction('Reply');
  enter('A reply');
  await clickAction('Reply', composer());
  expect(signals.get('replyToThread')?.aborted).toBe(false);
  await clickAction('Cancel');
  expect(signals.get('replyToThread')?.aborted).toBe(true);
  await clickAction('Edit');
  enter('Edited');
  await clickAction('Save');
  expect(signals.get('updateDraft')?.aborted).toBe(false);
  await clickAction('Cancel');
  expect(signals.get('updateDraft')?.aborted).toBe(true);
});

const meta: AnchorMeta = { v: 1, path: 'a.md', line: 1, blobSha: 'c'.repeat(40), quote: { exact: 'one\ntwo', prefix: '', suffix: '' } };

test.each(['LINE', 'FILE'] as const)('Edit on a %s draft keeps the anchor and refreshes the card', async (subjectType) => {
  const visibleQuote = subjectType === 'FILE';
  const p = placement('first', [comment(0, { state: 'PENDING', body: encodeAnchorComment('My words', meta, { visibleQuote }) })]);
  p.thread.subjectType = subjectType;
  const { actions, calls, refreshThreads } = commentActions(true);
  showActions(p, actions);
  const opener = actionButton('Edit');
  await clickAction('Edit');
  expect(field().value).toBe('My words');
  enter('Edited words');
  await clickAction('Save');
  expect(calls).toEqual([{ op: 'updateDraft', pr: actions.pr, vars: { commentId: 'c0', body: encodeAnchorComment('Edited words', meta, { visibleQuote }) } }]);
  expect(refreshThreads).toHaveBeenCalledOnce();
  expect(composer()).toBeNull();
  expect(document.activeElement).toBe(opener);
});

test('a draft reply is edited as written and a changed quote block keeps its shape', async () => {
  const original = encodeAnchorComment('Original', meta, { visibleQuote: true }).replace('> one', '> Changed');
  const p = placement('first', [comment(0, { body: original, state: 'PENDING' }), comment(1, { body: 'Draft reply', state: 'PENDING' })]);
  p.thread.subjectType = 'FILE';
  const { actions, calls, refreshThreads } = commentActions(true);
  showActions(p, actions);
  await clickAction('Edit');
  expect(field().value).toBe(original);
  enter(original.replace('Original', 'Edited'));
  await clickAction('Save');
  await clickAction('Edit', host.querySelector('.rmd-thread-reply')!);
  expect(field().value).toBe('Draft reply');
  enter('Changed reply');
  await clickAction('Save');
  expect(calls.map((call) => call.vars)).toEqual([{ commentId: 'c0', body: original.replace('Original', 'Edited') }, { commentId: 'c1', body: 'Changed reply' }]);
  expect(refreshThreads).toHaveBeenCalledTimes(2);
});

test('Delete confirms inline, keeps the draft on error and refreshes only after successful deletion', async () => {
  const { actions, calls, refreshThreads } = commentActions(true, true);
  showActions(placement('first', [comment(0, { state: 'PENDING' })]), actions);
  await clickAction('Delete');
  expect(host.textContent).toContain('Delete this draft?');
  expect(document.activeElement).toBe(actionButton('Keep'));
  await clickAction('Keep');
  expect(host.textContent).not.toContain('Delete this draft?');
  expect(calls).toHaveLength(0);
  await clickAction('Delete');
  const confirm = actionButton('Keep')!.parentElement!;
  await clickAction('Delete', confirm);
  expect(confirm.querySelector('[role="alert"]')?.textContent).toBe('GitHub is unavailable.');
  expect(refreshThreads).not.toHaveBeenCalled();
  await clickAction('Delete', confirm);
  expect(calls).toEqual(Array.from({ length: 2 }, () => ({ op: 'deleteDraft', pr: actions.pr, vars: { commentId: 'c0' } })));
  expect(refreshThreads).toHaveBeenCalledOnce();
  expect(host.textContent).not.toContain('Delete this draft?');
  expect(document.activeElement).toBe(host.querySelector('.rmd-thread-header'));
});

test.each([true, false])('deleting the last comment focuses the next card or document after refresh (next card: %s)', async (hasNext) => {
  const { actions } = commentActions(true);
  const first = placement('first', [comment(0, { state: 'PENDING' })]);
  const remaining = hasNext ? [placement('second', [comment(1)])] : [];
  const render = (placements: Placement[]) => act(() => root.render(<Review placements={placements} actions={actions}>Document</Review>));
  render([first, ...remaining]);
  act(() => intersect(host.querySelector('[data-review-card="first"]')!, true));
  await clickAction('Delete');
  await clickAction('Delete', actionButton('Keep')!.parentElement!);
  expect(document.activeElement).toBe(host.querySelector('[data-review-card="first"] .rmd-thread-header'));
  render(remaining);
  expect(document.activeElement).toBe(host.querySelector(hasNext ? '[data-review-card="second"] .rmd-thread-header' : '.rmd-review-document'));
});

test('a refresh that keeps the deleted draft’s card consumes the pending focus change', async () => {
  const { actions } = commentActions(true);
  const first = placement('first', [comment(0), comment(1, { state: 'PENDING' })]);
  const second = placement('second', [comment(2)]);
  const render = (placements: Placement[]) => act(() => root.render(<Review placements={placements} actions={actions}>Document</Review>));
  render([first, second]);
  act(() => intersect(host.querySelector('[data-review-card="first"]')!, true));
  await clickAction('Delete');
  await clickAction('Delete', actionButton('Keep')!.parentElement!);
  const header = host.querySelector('[data-review-card="first"] .rmd-thread-header');
  expect(document.activeElement).toBe(header);
  render([placement('first', [comment(0)]), second]);
  expect(document.activeElement).toBe(header);
  render([second]);
  expect(document.activeElement).toBe(document.body);
});

test.each(['Edit', 'Delete'])('%s reports a submitted draft and refreshes the card', async (action) => {
  const { actions, refreshThreads } = commentActions(true);
  const gateway: Gateway = { async call() { return { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } }; } };
  const draft = encodeAnchorComment('Original words', meta, { visibleQuote: true });
  const pending = placement('first', [comment(0, { body: draft, state: 'PENDING' })]);
  pending.thread.subjectType = 'FILE';
  showActions(pending, { ...actions, gateway });
  const header = host.querySelector('.rmd-thread-header');
  await clickAction(action);
  if (action === 'Edit') {
    enter('Edited words');
    await clickAction('Save');
  } else {
    await clickAction('Delete', actionButton('Keep')!.parentElement!);
  }
  expect(composer()).toBeNull();
  expect(host.textContent).not.toContain('Delete this draft?');
  const unsaved = host.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your unsaved edit"]');
  expect(document.activeElement).toBe(action === 'Edit' ? unsaved : header);
  expect(refreshThreads).toHaveBeenCalledOnce();
  showActions(placement('first', [comment(0, { state: 'SUBMITTED' })]), { ...actions, gateway });
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('This comment was already sent with a review.');
  expect(actionButton(action)).toBeUndefined();
  expect(document.activeElement).toBe(action === 'Edit' ? unsaved : header);
  if (action === 'Edit') {
    expect(unsaved).toBe(field());
    expect(unsaved?.readOnly).toBe(true);
    expect(unsaved?.value).toBe('Edited words');
    await clickAction('Dismiss');
    expect(host.querySelector('textarea, [role="alert"]')).toBeNull();
    expect(document.activeElement).toBe(header);
  } else {
    expect(unsaved).toBeNull();
  }
});

test('the margin keeps a resolved card with an unsaved edit visible until dismissal', async () => {
  const { actions } = commentActions(true);
  const gateway: Gateway = { async call() { return { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } }; } };
  const editActions = { ...actions, gateway };
  const pending = placement('first', [comment(0, { state: 'PENDING' })]);
  const other = placement('second', [comment(1)]);
  const render = (first: Placement, anchors: ReadonlyMap<string, number>) => act(() => root.render(
    <Review placements={[first, other]} anchors={anchors} actions={editActions}>Document</Review>,
  ));
  render(pending, new Map([['first', 1], ['second', 2]]));
  const card = (id: string) => host.querySelector(`[data-review-card="${id}"]`)!;
  act(() => { intersect(card('first'), true); intersect(card('second'), true); });
  flush();
  const otherRender = vi.spyOn(other.thread.comments, 'slice');
  await clickAction('Edit');
  enter('Keep my edit');
  await clickAction('Save');
  const unsaved = field();
  expect(document.activeElement).toBe(unsaved);
  render(placement('first', [comment(0)], true), new Map([['second', 2]]));
  expect(host.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
  expect(card('first').textContent).toContain('Resolved');
  expect(card('first').querySelector('textarea')).toBe(unsaved);
  expect(unsaved.value).toBe('Keep my edit');
  expect(document.activeElement).toBe(unsaved);
  await clickAction('Dismiss');
  expect(card('first')).toBeNull();
  expect(document.activeElement).toBe(card('second').querySelector('.rmd-thread-header'));
  expect(otherRender).not.toHaveBeenCalled();
});

test('the margin keeps an unsaved edit at the top when its only thread disappears', async () => {
  const { actions } = commentActions(true);
  const gateway: Gateway = { async call() { return { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } }; } };
  const editActions = { ...actions, gateway };
  showActions(placement('first', [comment(0, { state: 'PENDING' })]), editActions);
  await clickAction('Edit');
  enter('Keep my edit');
  await clickAction('Save');
  act(() => root.render(<Review placements={[]} actions={editActions}>Document</Review>));

  const margin = host.querySelector('.rmd-margin')!;
  const group = margin.querySelector('section')!;
  expect(margin.querySelector('[data-review-card]')).toBeNull();
  expect(margin.querySelector('h3')?.textContent).toBe('Unsaved edits');
  const unsaved = group.querySelector<HTMLTextAreaElement>('textarea[aria-label="Your unsaved edit"]')!;
  expect(unsaved.value).toBe('Keep my edit');
  expect(unsaved.readOnly).toBe(true);
  expect(document.activeElement).toBe(unsaved);
  await clickAction('Dismiss', group);
  expect(host.querySelector('.rmd-margin')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('.rmd-review-document'));
});

const CANNOT_RESOLVE = "Only the pull request's author and people with write access can resolve conversations.";

test('Resolve acts at once, shows an error inline, and refreshes after success', async () => {
  const p = placement('first', [comment(0)]);
  p.thread.viewerCanResolve = true;
  const { actions, calls, refreshThreads } = commentActions(false, true);
  showActions(p, actions);
  expect(host.textContent).not.toContain(CANNOT_RESOLVE);
  expect(actionButton('Unresolve')).toBeUndefined();
  await clickAction('Resolve');
  expect(host.querySelector('[data-review-card] [role="alert"]')?.textContent).toBe('GitHub is unavailable.');
  expect(refreshThreads).not.toHaveBeenCalled();
  await clickAction('Resolve');
  expect(calls).toEqual(Array.from({ length: 2 }, () => ({ op: 'resolveThread', pr: actions.pr, vars: { threadId: 'first' } })));
  expect(refreshThreads).toHaveBeenCalledOnce();
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test('Unresolve shows progress, ignores a second press, refreshes and keeps focus while the card stays', async () => {
  setPrefs('gh:7', { showResolved: true });
  const p = placement('first', [comment(0)], true);
  p.thread.viewerCanUnresolve = true;
  const { actions, refreshThreads } = commentActions(false);
  const calls: OpRequest[] = [];
  let finish!: (result: OpResult<'unresolveThread'>) => void;
  const gateway: Gateway = { call<N extends OpName>(request: OpRequest<N>): Promise<OpResult<N>> {
    calls.push(request as OpRequest);
    return new Promise<OpResult<N>>((resolve) => { finish = resolve as unknown as typeof finish; });
  } };
  act(() => root.render(<Review placements={[p]} userKey="gh:7" actions={{ ...actions, gateway }}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  const button = actionButton('Unresolve')!;
  button.focus();
  await clickAction('Unresolve');
  expect(button.textContent).toBe('Unresolving…');
  await clickAction('Unresolving…');
  expect(calls).toEqual([{ op: 'unresolveThread', pr: actions.pr, vars: { threadId: 'first' } }]);
  await act(async () => { finish({ ok: true, data: { isResolved: false } }); });
  expect(refreshThreads).toHaveBeenCalledOnce();
  const reopened = placement('first', [comment(0)]);
  reopened.thread.viewerCanResolve = true;
  act(() => root.render(<Review placements={[reopened]} userKey="gh:7" actions={{ ...actions, gateway }}>Document</Review>));
  expect(button.textContent).toBe('Resolve');
  expect(document.activeElement).toBe(button);
});

test('resolving a card that Show resolved hides moves focus to the next card', async () => {
  const { actions } = commentActions(false);
  const first = placement('first', [comment(0)]);
  first.thread.viewerCanResolve = true;
  const second = placement('second', [comment(1)]);
  const render = (placements: Placement[]) => act(() => root.render(<Review placements={placements} actions={actions}>Document</Review>));
  render([first, second]);
  act(() => intersect(host.querySelector('[data-review-card="first"]')!, true));
  flush();
  const button = actionButton('Resolve')!;
  button.focus();
  await clickAction('Resolve');
  expect(document.activeElement).toBe(button);
  render([placement('first', [comment(0)], true), second]);
  expect(host.querySelector('[data-review-card="first"]')).toBeNull();
  expect(document.activeElement).toBe(host.querySelector('[data-review-card="second"] .rmd-thread-header'));
});

test('a viewer who cannot resolve sees why, once the card is drawn and only where commenting is allowed', () => {
  const { actions } = commentActions(false);
  const open = placement('first', [comment(0)]);
  act(() => root.render(<Review placements={[open]} actions={actions}>Document</Review>));
  expect(host.textContent).not.toContain(CANNOT_RESOLVE);
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  expect(host.textContent).toContain(CANNOT_RESOLVE);
  expect(actionButton('Resolve')).toBeUndefined();
  showActions(open);
  expect(host.textContent).not.toContain(CANNOT_RESOLVE);

  // A resolved thread the viewer may resolve but not unresolve also gets the note.
  setPrefs('gh:8', { showResolved: true });
  const resolved = placement('second', [comment(1)], true);
  resolved.thread.viewerCanResolve = true;
  act(() => root.render(<Review placements={[resolved]} userKey="gh:8" actions={actions}>Document</Review>));
  act(() => intersect(host.querySelector('[data-review-card]')!, true));
  flush();
  expect(host.textContent).toContain(CANNOT_RESOLVE);
  expect(actionButton('Unresolve')).toBeUndefined();
});

test('permissions hide Reply independently from pending Edit and Delete', () => {
  const { actions } = commentActions(true);
  const submitted = placement('first', [comment(0)]);
  showActions(submitted, actions);
  for (const label of ['Reply', 'Edit', 'Delete']) expect(actionButton(label)).toBeUndefined();
  const pending = placement('first', [comment(0, { state: 'PENDING' })]);
  pending.thread.viewerCanReply = true;
  showActions(pending);
  for (const label of ['Reply', 'Edit', 'Delete']) expect(actionButton(label)).toBeUndefined();
});

// R294: a comment's tables count against a budget the comments on the page share, the size of a document's (R292). A
// body whose tables pass what is left is shown as its text; a body leaving the page, or drawn again, gives its share back.
const spanning = (rows: number) => `<table><tr><td colspan="1000" rowspan="${rows}">Grid ${rows}</td></tr></table>`;
const outcomes = (id: string) => [...host.querySelectorAll(`[data-review-card="${id}"] .rmd-comment-body`)].map((body) => body.getAttribute('data-body'));
const drawNear = (...ids: string[]) => {
  for (const id of ids) act(() => intersect(host.querySelector(`[data-review-card="${id}"]`)!, true));
  flush();
};

test('R294: comment bodies share the page\'s table budget, and one whose tables pass what is left is shown as its text', () => {
  const p = placement('tables', [
    comment(0, { body: 'Hostile source', bodyHtml: '<table><tr>' + '<td colspan="1000" rowspan="65534">x</td>'.repeat(624) + '</tr></table>' }),
    comment(1, { body: 'Seven hundred source', bodyHtml: spanning(700) }),
    comment(2, { body: 'Six hundred source', bodyHtml: spanning(600) }),
    comment(3, { body: 'Five hundred source', bodyHtml: spanning(500) }),
  ]);
  act(() => root.render(<Review placements={[p]}>Document</Review>));
  drawNear('tables');
  expect(outcomes('tables')).toEqual(['plain', 'html', 'plain', 'html']);
  expect(host.textContent).toContain('Hostile source');
  expect(host.textContent).toContain('Six hundred source');
  expect([...host.querySelectorAll('[data-review-card="tables"] td')].map((td) => td.textContent)).toEqual(['Grid 700', 'Grid 500']);
});

test('R294: a body keeps its share until a new drawing replaces it or it leaves the page, and gives it back once', () => {
  const whole = (id: string, i: number, more: Partial<ReviewComment> = {}) => placement(id, [comment(i, { bodyHtml: spanning(1_200), ...more })]);
  const tiny = (id: string, i: number) => placement(id, [comment(i, { bodyHtml: '<table><tr><td>a</td></tr></table>' })]);
  const small = tiny('small', 9);
  act(() => root.render(<Review placements={[whole('a', 0), small]}>Document</Review>));
  drawNear('a', 'small');
  expect([outcomes('a'), outcomes('small')]).toEqual([['html'], ['plain']]);

  // A newer copy of a comment far from view (a refresh) is drawn once its card comes near again. Until then its old
  // drawing stays on the page and keeps its share, so a body drawn meanwhile finds nothing left.
  act(() => intersect(host.querySelector('[data-review-card="a"]')!, false));
  act(() => root.render(<Review placements={[whole('a', 0, { updatedAt: '2026-12-02T00:00:00Z' }), small, tiny('late', 8)]}>Document</Review>));
  drawNear('late');
  expect(outcomes('late')).toEqual(['plain']);
  drawNear('a');
  expect(outcomes('a')).toEqual(['html']);

  // Shown as too long, the body leaves the page: its share is free for the next body drawn.
  const b = whole('b', 1);
  act(() => root.render(<Review placements={[whole('a', 0, { bodyOmitted: true }), b]}>Document</Review>));
  drawNear('b');
  expect(outcomes('b')).toEqual(['html']);

  // Its card leaving the page afterwards gives nothing back a second time: b still holds the whole budget.
  act(() => root.render(<Review placements={[b, whole('c', 2)]}>Document</Review>));
  drawNear('c');
  expect([outcomes('b'), outcomes('c')]).toEqual([['html'], ['plain']]);

  // A card leaving the page gives its bodies' share back.
  act(() => root.render(<Review placements={[whole('d', 3)]}>Document</Review>));
  drawNear('d');
  expect(outcomes('d')).toEqual(['html']);
});

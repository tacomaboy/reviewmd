// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Gateway, OpData, OpName, OpRequest, OpResult, PrFile, PrRef, PullRequestInfo } from '../../shared/gateway/types';
import { SubmitReview, type SubmitReviewProps } from './SubmitPanel';
import type { FileOutcome } from './submit-rules';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const HEAD = 'a'.repeat(40);
const NEW = 'b'.repeat(40);
const NEWER = 'e'.repeat(40);
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'T', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: HEAD, baseOid: 'd'.repeat(40), participants: [],
};
const md = (path: string, more: Partial<PrFile> = {}): PrFile => ({
  path, previousPath: null, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b', blobSha: 'c'.repeat(40), binary: false, ...more,
});
const compare: OpData['compareHeads'] = {
  status: 'ahead', totalCommits: 2, filesTruncated: false,
  commits: [{ oid: '1', author: 'octo', headline: 'Fix the typo' }, { oid: '2', author: null, headline: 'Add <b>bold</b>' }],
  files: [{ path: 'docs/a.md', status: 'modified' }, { path: 'src/<i>x</i>.ts', status: 'added' }],
};

const ok = (data: unknown) => ({ ok: true, data }) as OpResult;
const failed = (code: 'upstream' | 'head_moved' | 'not_found' | 'forbidden', message = 'GitHub is unavailable.') => ({ ok: false, error: { code, message } }) as OpResult;
type Answer = (req: OpRequest) => OpResult | Promise<OpResult>;

function fakeGateway(answers: Partial<Record<OpName, Answer>>) {
  const calls: OpRequest[] = [];
  const gateway: Gateway = {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      calls.push(req as OpRequest);
      const answer = answers[req.op];
      if (!answer) throw new Error(`Unexpected ${req.op}`);
      return await answer(req as OpRequest) as OpResult<N>;
    },
  };
  return { gateway, calls, ops: () => calls.map((c) => c.op) };
}
/** getPullRequest answers with each head in turn, then keeps the last. */
const heads = (...list: string[]): Answer => () => ok({ ...info, headOid: list.length > 1 ? list.shift() : list[0] });

let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

function show(gateway: Gateway, over: Partial<SubmitReviewProps> = {}): SubmitReviewProps {
  const props: SubmitReviewProps = {
    gateway, pr: PR, headOid: HEAD, viewerDidAuthor: false, files: [md('docs/a.md')], incomplete: false,
    outcomes: new Map([['docs/a.md', 'ok']]), draftCount: 0, hasPending: false, reviewId: null,
    forget: vi.fn(), refreshThreads: vi.fn(), ...over,
  };
  act(() => root.render(<SubmitReview {...props} />));
  return props;
}

const settle = () => act(async () => { for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0)); });
const opener = () => host.querySelector<HTMLButtonElement>('.rmd-submit > button')!;
const dialog = () => host.querySelector<HTMLElement>('[role="dialog"]');
const summary = () => dialog()!.querySelector('textarea')!;
const status = () => host.querySelector('[role="status"]')!.textContent;
const button = (label: string, within: ParentNode = host) => [...within.querySelectorAll('button')].find((b) => b.textContent === label);
const sendButton = () => button('Submit review', dialog()!) ?? button('Submitting…', dialog()!);
const reason = () => {
  const id = sendButton()!.getAttribute('aria-describedby');
  return id === null ? null : document.getElementById(id)?.textContent ?? null;
};
const checkbox = (label: string) => [...host.querySelectorAll('label')].find((l) => l.textContent?.trim() === label)?.querySelector('input') ?? null;
const ack = () => host.querySelector('[data-role="acknowledgement"]');
async function click(el: HTMLElement | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => { el!.click(); });
  await settle();
}
function open() {
  act(() => opener().click());
}
function choose(label: 'Comment' | 'Approve' | 'Request changes') {
  const input = [...host.querySelectorAll('[role="radiogroup"] label')].find((l) => l.textContent?.trim() === label)!.querySelector('input')!;
  act(() => input.click());
}
function type(text: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(summary(), text);
    summary().dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const escape = (target: Element) => act(() => { target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });

test('the header button counts drafts and opens a non-modal panel that Escape closes, keeping the summary', () => {
  const { gateway } = fakeGateway({});
  show(gateway, { draftCount: 2 });
  expect(opener().textContent).toBe('Submit review (2)');
  show(gateway, { draftCount: 0 });
  expect(opener().textContent).toBe('Submit review');
  expect(dialog()).toBeNull();
  open();
  const panel = dialog()!;
  expect(panel.getAttribute('aria-modal')).toBeNull();
  expect(document.getElementById(panel.getAttribute('aria-labelledby')!)?.textContent).toBe('Submit review');
  expect(opener().getAttribute('aria-expanded')).toBe('true');
  expect(document.activeElement).toBe(summary());
  expect(summary().maxLength).toBe(65_536);
  expect(host.querySelector('label[for]')?.textContent).toBe('Summary');
  expect([...panel.querySelectorAll('[role="radiogroup"] label')].map((l) => l.textContent?.trim())).toEqual(['Comment', 'Approve', 'Request changes']);
  type('Keep these words');
  escape(summary());
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener());
  open();
  expect(summary().value).toBe('Keep these words');
});

test('the author sees only Comment and submits a comment', async () => {
  const { gateway, calls } = fakeGateway({ getPullRequest: heads(HEAD), submitReview: () => ok({ state: 'COMMENTED' }) });
  show(gateway, { viewerDidAuthor: true, reviewId: 'R1', draftCount: 1 });
  open();
  expect(dialog()!.querySelector('[role="radiogroup"], input[type="radio"]')).toBeNull();
  expect(reason()).toBeNull();
  await click(sendButton());
  expect(calls.at(-1)).toEqual({ op: 'submitReview', pr: PR, vars: { reviewId: 'R1', event: 'COMMENT', body: '', expectedHeadOid: HEAD } });
});

test('Submit is disabled with the rule as text tied to it', () => {
  const { gateway } = fakeGateway({});
  show(gateway);
  open();
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe('Add a summary or at least one comment.');
  choose('Request changes');
  expect(reason()).toBe('Add a summary to request changes.');
  type('   ');
  expect(reason()).toBe('Add a summary to request changes.');
  type('Please fix');
  expect(sendButton()!.disabled).toBe(false);
  expect(sendButton()!.hasAttribute('aria-describedby')).toBe(false);
  expect(reason()).toBeNull();
});

test('Approve with files not reviewed here needs the acknowledgement that lists them', () => {
  const { gateway } = fakeGateway({});
  const files = [md('docs/a.md'), md('src/app.ts'), md('docs/b.md'), md('docs/c.md'), md('docs/old.md', { status: 'removed', patch: null })];
  show(gateway, { files, outcomes: new Map([['docs/a.md', 'ok'], ['docs/c.md', 'coarse']]) });
  open();
  type('Fine');
  expect(ack()).toBeNull();
  choose('Approve');
  expect(checkbox('Approving also approves 4 files you have not reviewed here.')).not.toBeNull();
  expect([...ack()!.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['src/app.ts', 'docs/b.md', 'docs/c.md', 'docs/old.md']);
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe('Tick the box to approve the files you have not reviewed here.');
  act(() => checkbox('Approving also approves 4 files you have not reviewed here.')!.click());
  expect(sendButton()!.disabled).toBe(false);
  choose('Comment');
  expect(ack()).toBeNull();
});

test('the acknowledgement says "1 file" and lists the first 50 paths, then how many more', () => {
  const { gateway } = fakeGateway({});
  show(gateway, { files: [md('docs/a.md'), md('src/app.ts')] });
  open();
  choose('Approve');
  expect(checkbox('Approving also approves 1 file you have not reviewed here.')).not.toBeNull();
  const many = Array.from({ length: 53 }, (_, i) => md(`src/f${i}.ts`));
  show(gateway, { files: [md('docs/a.md'), ...many] });
  expect(checkbox('Approving also approves 53 files you have not reviewed here.')).not.toBeNull();
  expect(ack()!.querySelectorAll('li')).toHaveLength(50);
  expect(ack()!.textContent).toContain('and 3 more');
});

test('an incomplete file list always needs the acknowledgement', () => {
  const { gateway } = fakeGateway({});
  const more = 'This pull request has more files than Review-MD could list. Approving also approves them.';
  show(gateway, { incomplete: true });
  open();
  type('Fine');
  choose('Approve');
  expect(checkbox(more)).not.toBeNull();
  expect(reason()).toBe('Tick the box to approve the files you have not reviewed here.');
  act(() => checkbox(more)!.click());
  expect(reason()).toBeNull();
  show(gateway, { incomplete: true, files: [md('docs/a.md'), md('src/app.ts')] });
  expect(checkbox('Approving also approves 1 file you have not reviewed here.')).not.toBeNull();
  expect(ack()!.textContent).toContain(more);
});

test('the acknowledgement resets when the head or the unreviewed files change', () => {
  const { gateway } = fakeGateway({});
  const ackReason = 'Tick the box to approve the files you have not reviewed here.';
  const files = [md('docs/a.md'), md('docs/b.md'), md('src/app.ts')];
  const outcomes = new Map<string, FileOutcome>([['docs/a.md', 'ok'], ['docs/b.md', 'ok']]);
  const one = 'Approving also approves 1 file you have not reviewed here.';
  show(gateway, { files, outcomes });
  open();
  type('Fine');
  choose('Approve');
  act(() => checkbox(one)!.click());
  expect(sendButton()!.disabled).toBe(false);
  // The same list again (a new map with the same facts) keeps the tick.
  show(gateway, { files, outcomes: new Map(outcomes) });
  expect(checkbox(one)!.checked).toBe(true);
  expect(reason()).toBeNull();
  // A new head: the tick no longer holds.
  show(gateway, { files, outcomes: new Map(outcomes), headOid: NEW });
  expect(checkbox(one)!.checked).toBe(false);
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe(ackReason);
  act(() => checkbox(one)!.click());
  expect(reason()).toBeNull();
  // A file that was ok is no longer: the longer list needs a new tick.
  show(gateway, { files, outcomes: new Map<string, FileOutcome>([['docs/a.md', 'ok'], ['docs/b.md', 'too_large']]), headOid: NEW });
  const two = 'Approving also approves 2 files you have not reviewed here.';
  expect(checkbox(two)!.checked).toBe(false);
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe(ackReason);
});

test('a new page head clears the new commits found from the old one and their tick', async () => {
  const { gateway } = fakeGateway({ getPullRequest: heads(NEW), compareHeads: () => ok(compare) });
  show(gateway, { reviewId: 'R1' });
  open();
  type('Fine');
  choose('Approve');
  await click(sendButton());
  act(() => checkbox("I've seen these")!.click());
  expect(dialog()!.querySelector('section')).not.toBeNull();
  show(gateway, { reviewId: 'R1', headOid: NEWER });
  expect(dialog()!.querySelector('section')).toBeNull();
  expect(reason()).toBeNull();
  // Back on the first head, the old commits and tick are gone rather than merely hidden.
  show(gateway, { reviewId: 'R1', headOid: HEAD });
  expect(dialog()!.querySelector('section')).toBeNull();
  expect(checkbox("I've seen these")).toBeNull();
});

test('a submit that stops on new commits moves focus to "I\'ve seen these", named by its heading', async () => {
  const { gateway } = fakeGateway({ getPullRequest: heads(NEW), compareHeads: () => ok(compare) });
  show(gateway, { reviewId: 'R1' });
  open();
  type('Fine');
  choose('Approve');
  await click(sendButton());
  const seenBox = checkbox("I've seen these")!;
  expect(seenBox.disabled).toBe(false);
  expect(document.activeElement).toBe(seenBox);
  expect(document.getElementById(seenBox.getAttribute('aria-describedby')!)?.textContent).toBe('New commits since you opened this pull request');
});

test('while sending, Submit keeps focus, the acknowledgement is locked and a second press sends nothing more', async () => {
  let finish!: (result: OpResult) => void;
  const { gateway, ops } = fakeGateway({
    getPullRequest: heads(HEAD),
    submitReview: () => new Promise<OpResult>((resolve) => { finish = resolve; }),
  });
  show(gateway, { reviewId: 'R1', files: [md('docs/a.md'), md('src/app.ts')] });
  open();
  type('Fine');
  choose('Approve');
  const one = 'Approving also approves 1 file you have not reviewed here.';
  act(() => checkbox(one)!.click());
  const send = sendButton()!;
  act(() => send.focus());
  await click(send);
  expect(send.textContent).toBe('Submitting…');
  expect(send.disabled).toBe(false);
  expect(send.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(send);
  expect(checkbox(one)!.disabled).toBe(true);
  await click(send);
  expect(ops()).toEqual(['getPullRequest', 'submitReview']);
  await act(async () => { finish(ok({ state: 'APPROVED' })); });
  await settle();
  expect(ops()).toEqual(['getPullRequest', 'submitReview']);
  expect(status()).toBe('Your review was submitted.');
});

test('while discarding, Discard keeps focus and a second press sends nothing more', async () => {
  let finish!: (result: OpResult) => void;
  const { gateway, ops } = fakeGateway({ discardReview: () => new Promise<OpResult>((resolve) => { finish = resolve; }) });
  show(gateway, { hasPending: true, reviewId: 'R1', draftCount: 1 });
  open();
  await click(button('Discard review'));
  const confirm = button('Discard')!;
  act(() => confirm.focus());
  await click(confirm);
  expect(confirm.textContent).toBe('Discarding…');
  expect(confirm.disabled).toBe(false);
  expect(confirm.getAttribute('aria-disabled')).toBe('true');
  expect(document.activeElement).toBe(confirm);
  await click(confirm);
  expect(ops()).toEqual(['discardReview']);
  await act(async () => { finish(ok({})); });
  await settle();
  expect(ops()).toEqual(['discardReview']);
  expect(status()).toBe('Your pending review was discarded.');
});

test('success sends the head just read, then refreshes, forgets, closes, focuses the button and announces', async () => {
  let finish!: (result: OpResult) => void;
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(HEAD),
    submitReview: () => new Promise<OpResult>((resolve) => { finish = resolve; }),
  });
  const props = show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 2 });
  open();
  type('Looks good');
  choose('Approve');
  await click(sendButton());
  expect(sendButton()!.textContent).toBe('Submitting…');
  expect(sendButton()!.getAttribute('aria-disabled')).toBe('true');
  await act(async () => { finish(ok({ state: 'APPROVED' })); });
  await settle();
  expect(ops()).toEqual(['getPullRequest', 'submitReview']);
  expect(calls[1].vars).toEqual({ reviewId: 'R1', event: 'APPROVE', body: 'Looks good', expectedHeadOid: HEAD });
  expect(props.refreshThreads).toHaveBeenCalledOnce();
  expect(props.forget).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(opener());
  expect(status()).toBe('Your review was submitted.');
});

test('with no pending review, Submit creates one on the head it read', async () => {
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(HEAD), getPendingReview: () => ok(null),
    createPendingReview: () => ok({ reviewId: 'CREATED' }), submitReview: () => ok({ state: 'COMMENTED' }),
  });
  show(gateway);
  open();
  type('A note');
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'getPendingReview', 'createPendingReview', 'submitReview']);
  expect(calls[2].vars).toEqual({ commitOid: HEAD });
  expect(calls[3].vars).toEqual({ reviewId: 'CREATED', event: 'COMMENT', body: 'A note', expectedHeadOid: HEAD });
});

test('a moved head lists the new commits as text and blocks Approve until "I\'ve seen these"', async () => {
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(NEW), compareHeads: () => ok(compare), submitReview: () => ok({ state: 'APPROVED' }),
  });
  show(gateway, { reviewId: 'R1', files: [md('docs/a.md')] });
  open();
  type('Fine');
  choose('Approve');
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'compareHeads']);
  expect(calls[1].vars).toEqual({ fromOid: HEAD });
  const section = dialog()!.querySelector('section')!;
  expect(section.querySelector('h3')?.textContent).toBe('New commits since you opened this pull request');
  const items = [...section.querySelectorAll('li')].map((li) => li.textContent);
  expect(items).toEqual(['Fix the typo (octo)', 'Add <b>bold</b>', 'docs/a.md', 'src/<i>x</i>.ts']);
  expect(section.querySelector('b, i')).toBeNull();
  expect(section.textContent).toContain('Files changed:');
  expect(section.textContent).not.toContain('history was rewritten');
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe('Look over the new commits before you approve or request changes.');
  act(() => checkbox("I've seen these")!.click());
  expect(sendButton()!.disabled).toBe(false);
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'compareHeads', 'getPullRequest', 'submitReview']);
  expect(calls[3].vars).toEqual({ reviewId: 'R1', event: 'APPROVE', body: 'Fine', expectedHeadOid: NEW });
  expect(status()).toBe('Your review was submitted.');
});

test('a comment is not held back by new commits', async () => {
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(NEW), compareHeads: () => ok(compare), submitReview: () => ok({ state: 'COMMENTED' }),
  });
  show(gateway, { reviewId: 'R1' });
  open();
  type('Note');
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'compareHeads', 'submitReview']);
  expect(calls[2].vars).toEqual({ reviewId: 'R1', event: 'COMMENT', body: 'Note', expectedHeadOid: NEW });
});

test('rewritten history is called out, and a failed comparison still asks for "I\'ve seen these"', async () => {
  const diverged = fakeGateway({ getPullRequest: heads(NEW), compareHeads: () => ok({ ...compare, status: 'diverged' }) });
  show(diverged.gateway, { reviewId: 'R1' });
  open();
  type('Fine');
  choose('Request changes');
  await click(sendButton());
  expect(dialog()!.textContent).toContain("This pull request's history was rewritten since you opened it.");
  act(() => root.render(null));

  const broken = fakeGateway({ getPullRequest: heads(NEW), compareHeads: () => failed('upstream') });
  show(broken.gateway, { reviewId: 'R1' });
  open();
  type('Fine');
  choose('Request changes');
  await click(sendButton());
  const section = dialog()!.querySelector('section')!;
  expect(section.textContent).toContain("Review-MD couldn't list the new commits. Open the pull request on GitHub to see them.");
  expect(section.querySelector('a')?.getAttribute('href')).toBe('https://github.com/acme/docs/pull/1');
  expect(section.querySelectorAll('li')).toHaveLength(0);
  expect(checkbox("I've seen these")).not.toBeNull();
  expect(reason()).toBe('Look over the new commits before you approve or request changes.');
});

test('head_moved on submit shows the newer commits and resets the tick', async () => {
  let submits = 0;
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(NEW, NEW, NEWER),
    compareHeads: () => ok(compare),
    submitReview: () => (++submits === 1 ? failed('head_moved', 'The pull request changed.') : ok({ state: 'APPROVED' })),
  });
  show(gateway, { reviewId: 'R1' });
  open();
  type('Fine');
  choose('Approve');
  await click(sendButton());
  act(() => checkbox("I've seen these")!.click());
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'compareHeads', 'getPullRequest', 'submitReview', 'getPullRequest', 'compareHeads']);
  expect(calls[3].vars).toMatchObject({ expectedHeadOid: NEW });
  expect(checkbox("I've seen these")!.checked).toBe(false);
  expect(reason()).toBe('Look over the new commits before you approve or request changes.');
  expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
  act(() => checkbox("I've seen these")!.click());
  await click(sendButton());
  expect(calls.at(-1)).toEqual({ op: 'submitReview', pr: PR, vars: { reviewId: 'R1', event: 'APPROVE', body: 'Fine', expectedHeadOid: NEWER } });
  expect(dialog()).toBeNull();
});

test('any other error is shown in the panel and the summary is kept', async () => {
  const { gateway } = fakeGateway({ getPullRequest: heads(HEAD), submitReview: () => failed('upstream') });
  const props = show(gateway, { reviewId: 'R1' });
  open();
  type('My summary');
  await click(sendButton());
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('GitHub is unavailable.');
  expect(summary().value).toBe('My summary');
  expect(sendButton()!.textContent).toBe('Submit review');
  expect(props.refreshThreads).not.toHaveBeenCalled();
  expect(props.forget).not.toHaveBeenCalled();
});

test('Discard review confirms inline; Keep returns focus; an error shows; success announces and closes', async () => {
  let discards = 0;
  const { gateway, calls } = fakeGateway({ discardReview: () => (++discards === 1 ? failed('upstream') : ok({})) });
  show(gateway, { hasPending: false });
  open();
  expect(button('Discard review')).toBeUndefined();
  const props = show(gateway, { hasPending: true, reviewId: 'R1', draftCount: 3 });
  const discard = button('Discard review')!;
  await click(discard);
  expect(dialog()!.textContent).toContain('Discard your pending review? Its 3 draft comments will be deleted.');
  expect(document.activeElement).toBe(button('Keep'));
  await click(button('Keep'));
  expect(dialog()!.textContent).not.toContain('Discard your pending review?');
  expect(document.activeElement).toBe(discard);
  expect(calls).toHaveLength(0);
  await click(discard);
  await click(button('Discard'));
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('GitHub is unavailable.');
  expect(props.refreshThreads).not.toHaveBeenCalled();
  await click(button('Discard'));
  expect(calls).toEqual(Array.from({ length: 2 }, () => ({ op: 'discardReview', pr: PR, vars: { reviewId: 'R1' } })));
  expect(status()).toBe('Your pending review was discarded.');
  expect(props.refreshThreads).toHaveBeenCalledOnce();
  expect(props.forget).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});

test('the discard confirmation counts one draft in the singular and finds an unknown review first', async () => {
  const { gateway, ops } = fakeGateway({ getPendingReview: () => ok({ reviewId: 'R9', commitOid: HEAD, draftCount: 1 }), discardReview: () => ok({}) });
  show(gateway, { hasPending: true, reviewId: null, draftCount: 1 });
  open();
  await click(button('Discard review'));
  expect(dialog()!.textContent).toContain('Discard your pending review? Its 1 draft comment will be deleted.');
  await click(button('Discard'));
  expect(ops()).toEqual(['getPendingReview', 'discardReview']);
  expect(status()).toBe('Your pending review was discarded.');
});

const PERMISSION = 'GitHub says you do not have permission to do that.';

test.each(['forbidden', 'not_found'] as const)('F-18: a review sent or deleted elsewhere (%s) is read afresh, and the submit goes on with a new one on the head just read', async (code) => {
  let reviews = 0;
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(HEAD), getPendingReview: () => ok(null), createPendingReview: () => ok({ reviewId: 'R2' }),
    submitReview: () => (++reviews === 1 ? failed(code, PERMISSION) : ok({ state: 'COMMENTED' })),
  });
  const props = show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1 });
  open();
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'submitReview', 'getPendingReview', 'getPullRequest', 'createPendingReview', 'submitReview']);
  expect(calls.at(-1)).toEqual({ op: 'submitReview', pr: PR, vars: { reviewId: 'R2', event: 'COMMENT', body: '', expectedHeadOid: HEAD } });
  expect(props.forget).toHaveBeenCalled();
  expect(status()).toBe('Your review was submitted.');
});

test('F-18: a pending review started elsewhere is the one sent after the known one is gone', async () => {
  let reviews = 0;
  const { gateway, calls, ops } = fakeGateway({
    getPullRequest: heads(HEAD), getPendingReview: () => ok({ reviewId: 'R3', commitOid: HEAD, draftCount: 2 }),
    submitReview: () => (++reviews === 1 ? failed('forbidden', PERMISSION) : ok({ state: 'COMMENTED' })),
  });
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1 });
  open();
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'submitReview', 'getPendingReview', 'getPullRequest', 'submitReview']);
  expect(calls.at(-1)).toMatchObject({ op: 'submitReview', vars: { reviewId: 'R3' } });
  expect(status()).toBe('Your review was submitted.');
});

test('F-18: a refusal for the review that is still pending is shown, once, and nothing is forgotten', async () => {
  const { gateway, ops } = fakeGateway({
    getPullRequest: heads(HEAD), getPendingReview: () => ok({ reviewId: 'R1', commitOid: HEAD, draftCount: 1 }),
    submitReview: () => failed('forbidden', PERMISSION),
  });
  const props = show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1 });
  open();
  type('Kept');
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'submitReview', 'getPendingReview']);
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(PERMISSION);
  expect(summary().value).toBe('Kept');
  expect(props.forget).not.toHaveBeenCalled();
});

test('F-18: a submit recovers once; a second refusal on a new review is shown', async () => {
  let reads = 0;
  const { gateway, ops } = fakeGateway({
    getPullRequest: heads(HEAD), getPendingReview: () => ok({ reviewId: `R${++reads + 1}`, commitOid: HEAD, draftCount: 1 }),
    submitReview: () => failed('forbidden', PERMISSION),
  });
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1 });
  open();
  await click(sendButton());
  expect(ops()).toEqual(['getPullRequest', 'submitReview', 'getPendingReview', 'getPullRequest', 'submitReview']);
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(PERMISSION);
});

test.each(['forbidden', 'not_found'] as const)('F-18: Discard on a review already sent or deleted elsewhere (%s) says so and moves on', async (code) => {
  const { gateway, ops } = fakeGateway({ getPendingReview: () => ok(null), discardReview: () => failed(code, PERMISSION) });
  const props = show(gateway, { hasPending: true, reviewId: 'R1', draftCount: 2 });
  open();
  await click(button('Discard review'));
  await click(button('Discard'));
  expect(ops()).toEqual(['discardReview', 'getPendingReview']);
  expect(status()).toBe('There was no pending review left to discard. It may have been submitted or discarded elsewhere.');
  expect(props.forget).toHaveBeenCalledOnce();
  expect(props.refreshThreads).toHaveBeenCalledOnce();
  expect(dialog()).toBeNull();
});

test('F-18: Discard never deletes a different pending review it has not shown; it asks to check and try again', async () => {
  const { gateway, ops } = fakeGateway({
    getPendingReview: () => ok({ reviewId: 'R2', commitOid: HEAD, draftCount: 4 }), discardReview: () => failed('forbidden', PERMISSION),
  });
  const props = show(gateway, { hasPending: true, reviewId: 'R1', draftCount: 2 });
  open();
  await click(button('Discard review'));
  await click(button('Discard'));
  expect(ops()).toEqual(['discardReview', 'getPendingReview']);
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe('Your pending review changed elsewhere. Check your draft comments, then try again.');
  expect(props.forget).toHaveBeenCalledOnce();
  expect(props.refreshThreads).toHaveBeenCalledOnce();
});

test('F-18: Discard refused for the review that is still pending shows the refusal', async () => {
  const { gateway } = fakeGateway({
    getPendingReview: () => ok({ reviewId: 'R1', commitOid: HEAD, draftCount: 2 }), discardReview: () => failed('forbidden', PERMISSION),
  });
  const props = show(gateway, { hasPending: true, reviewId: 'R1', draftCount: 2 });
  open();
  await click(button('Discard review'));
  await click(button('Discard'));
  expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(PERMISSION);
  expect(props.forget).not.toHaveBeenCalled();
});

test('F-15: the summary survives a reload, stays with its pull request and user, and is dropped once submitted', async () => {
  sessionStorage.clear();
  const { gateway } = fakeGateway({ getPullRequest: heads(HEAD), submitReview: () => ok({ state: 'COMMENTED' }) });
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1, userKey: 'gh:1' });
  open();
  type('Half a summary');
  act(() => root.unmount());
  root = createRoot(host);
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1, userKey: 'gh:1' });
  expect(dialog()).toBeNull();
  open();
  expect(summary().value).toBe('Half a summary');
  // Another pull request, or another user, starts empty; coming back finds it again.
  show(gateway, { pr: { ...PR, number: 2 }, reviewId: 'R2', hasPending: true, draftCount: 1, userKey: 'gh:1' });
  expect(summary().value).toBe('');
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1, userKey: 'gh:2' });
  expect(summary().value).toBe('');
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: 1, userKey: 'gh:1' });
  expect(summary().value).toBe('Half a summary');
  await click(sendButton());
  expect(status()).toBe('Your review was submitted.');
  expect(sessionStorage.length).toBe(0);
});

test('F-42: an unknown draft count says no number, and a Comment review with a pending review may be sent', () => {
  const { gateway } = fakeGateway({});
  show(gateway, { reviewId: 'R1', hasPending: true, draftCount: null });
  expect(opener().textContent).toBe('Submit review');
  open();
  expect(sendButton()!.disabled).toBe(false);
  act(() => button('Discard review')!.click());
  expect(dialog()!.textContent).toContain('Discard your pending review? Its draft comments will be deleted.');
  show(gateway, { reviewId: null, hasPending: false, draftCount: null });
  expect(sendButton()!.disabled).toBe(true);
  expect(reason()).toBe('Add a summary or at least one comment.');
});

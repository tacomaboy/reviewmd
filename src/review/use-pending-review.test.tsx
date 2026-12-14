// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Gateway, GatewayErrorCode, OpData, OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
import { usePendingReview } from './use-pending-review';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pr: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const head = 'a'.repeat(40);
const saved = { ok: true, data: { threadId: 'thread', commentId: 'comment' } } as const;
const error = (code: GatewayErrorCode) => ({ ok: false, error: { code, message: 'Could not save.' } } as const);

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

function setup(pending: (string | OpData['getPendingReview'] | Promise<OpData['getPendingReview']>)[], currentHead = head) {
  const calls: OpRequest[] = [];
  const gateway: Gateway = { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
    calls.push(req as OpRequest);
    if (req.op === 'getPendingReview') {
      const review = await pending.shift();
      const data = typeof review === 'string' ? { reviewId: review, commitOid: head, draftCount: 0 } : review ?? null;
      return { ok: true, data } as OpResult<N>;
    }
    if (req.op === 'createPendingReview') {
      const at = (req as OpRequest<'createPendingReview'>).vars.commitOid;
      return (at === currentHead ? { ok: true, data: { reviewId: 'created' } } : error('head_moved')) as OpResult<N>;
    }
    if (req.op === 'getPullRequest') return { ok: true, data: { headOid: currentHead } } as OpResult<N>;
    throw new Error(`Unexpected ${req.op}`);
  } };
  let state: ReturnType<typeof usePendingReview>;
  function Page({ pr, file, userKey }: { pr: PrRef; file: string; userKey: string }) {
    state = usePendingReview(gateway, pr, head, userKey);
    return <p>{file} {state.reviewId}</p>;
  }
  const render = (file = 'one.md', target = pr, userKey = 'alice') => act(async () => { root.render(<Page pr={target} file={file} userKey={userKey} />); });
  return { calls, render, state: () => state };
}

test('creates on the viewed head, shares an in-flight ensure, and reuses the review across files', async () => {
  const { calls, render, state } = setup([null]);
  await render();
  const write = vi.fn(async (_id: string, _forceFile: boolean) => saved);
  await act(async () => { await Promise.all([state().add(write), state().add(write)]); });
  const read = { op: 'getPendingReview', pr, vars: {} };
  expect(calls).toEqual([read, read, { op: 'createPendingReview', pr, vars: { commitOid: head } }]);
  await render('two.md');
  expect(host.textContent).toBe('two.md created');
  await act(async () => { await state().add(write); });
  expect(write.mock.calls).toEqual([['created', false], ['created', false], ['created', false]]);
  expect(calls).toHaveLength(3);
  await render('two.md', { ...pr, number: 2 });
  expect(state().reviewId).toBeNull();
  expect(state().hasPending).toBe(false);
  expect(calls).toHaveLength(4);
});

test('loads an existing empty pending review once before any add and marks a different commit for file comments', async () => {
  const { calls, render, state } = setup([{ reviewId: 'earlier', commitOid: 'b'.repeat(40), draftCount: 0 }]);
  await render();
  expect(state()).toMatchObject({ reviewId: 'earlier', hasPending: true, forceFile: true });
  await render('two.md');
  const write = vi.fn(async (_id: string, _forceFile: boolean) => saved);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(write.mock.calls).toEqual([['earlier', true]]);
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview']);
});

test('forget clears the pending review and the next add creates one on the viewed head', async () => {
  const { calls, render, state } = setup([{ reviewId: 'old', commitOid: 'b'.repeat(40), draftCount: 1 }, null]);
  await render();
  expect(state()).toMatchObject({ reviewId: 'old', hasPending: true, forceFile: true });
  act(() => { state().forget(); });
  expect(state()).toMatchObject({ reviewId: null, hasPending: false, forceFile: false });
  const write = vi.fn(async (_id: string, _forceFile: boolean) => saved);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(calls.at(-1)).toEqual({ op: 'createPendingReview', pr, vars: { commitOid: head } });
  expect(write.mock.calls).toEqual([['created', false]]);
  expect(state().reviewId).toBe('created');
});

test('F-15: a pull request that moved on gets its review on the current head, and the comment becomes a file comment', async () => {
  const newer = 'c'.repeat(40);
  const { calls, render, state } = setup([null], newer);
  await render();
  expect(state()).toMatchObject({ reviewId: null, forceFile: false, newerReview: false });
  const write = vi.fn(async (_id: string, _forceFile: boolean) => saved);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview', 'createPendingReview', 'getPullRequest', 'createPendingReview']);
  expect(calls.at(-1)).toEqual({ op: 'createPendingReview', pr, vars: { commitOid: newer } });
  expect(write.mock.calls).toEqual([['created', true]]);
  expect(state()).toMatchObject({ reviewId: 'created', forceFile: true, newerReview: true });
});

test('F-42: the pending review\'s own draft count, and a second read when drafts appear from elsewhere', async () => {
  const { calls, render, state } = setup([null, { reviewId: 'elsewhere', commitOid: head, draftCount: 2 }]);
  await render();
  expect(state()).toMatchObject({ hasPending: false, draftCount: 0 });
  await act(async () => { state().recheck(); });
  expect(state()).toMatchObject({ reviewId: 'elsewhere', hasPending: true, draftCount: 2, forceFile: false });
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview']);
  // One this page created has no count it can trust: unknown.
  act(() => { state().forget(); });
  const write = vi.fn(async (_id: string, _forceFile: boolean) => saved);
  const created = setup([null]);
  await created.render('one.md', { ...pr, number: 3 });
  await act(async () => { await created.state().add(write); });
  expect(created.state()).toMatchObject({ reviewId: 'created', draftCount: null });
});

test('forget ignores an opening read that returns an already cleared review', async () => {
  let finish!: (review: OpData['getPendingReview']) => void;
  const reading = new Promise<OpData['getPendingReview']>((resolve) => { finish = resolve; });
  const { render, state } = setup([reading]);
  await render();
  expect(state().hasPending).toBeUndefined();
  await act(async () => {
    state().forget();
    finish({ reviewId: 'old', commitOid: head, draftCount: 1 });
  });
  expect(state()).toMatchObject({ reviewId: null, hasPending: false });
});

test('forgets a missing review, ensures a new one and retries the add once', async () => {
  const { calls, render, state } = setup(['old', null]);
  await render();
  const write = vi.fn(async (id: string, _forceFile: boolean) => id === 'old' ? error('not_found') : saved);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(write.mock.calls).toEqual([['old', false], ['created', false]]);
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview', 'createPendingReview']);
  expect(state().reviewId).toBe('created');
});

test('checks a forbidden add for a stale review and keeps a genuine permission error', async () => {
  const { calls, render, state } = setup(['old', 'old', null, 'replacement']);
  await render();
  const write = vi.fn(async (id: string, _forceFile: boolean) => id === 'old' ? error('forbidden') : saved);
  await act(async () => { expect(await state().add(write)).toEqual(error('forbidden')); });
  expect(write.mock.calls).toEqual([['old', false]]);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(write.mock.calls).toEqual([['old', false], ['old', false], ['replacement', false]]);
  expect(calls.map(({ op }) => op)).toEqual(Array.from({ length: 4 }, () => 'getPendingReview'));
  expect(state().reviewId).toBe('replacement');
});

test('a second missing-review error stops the retry and leaves no stale id', async () => {
  const { render, state } = setup(['old', { reviewId: 'replacement', commitOid: 'b'.repeat(40), draftCount: 0 }]);
  await render();
  const write = vi.fn(async (_id: string, _forceFile: boolean) => error('not_found'));
  await act(async () => { expect(await state().add(write)).toEqual(error('not_found')); });
  expect(write.mock.calls).toEqual([['old', false], ['replacement', true]]);
  expect(state().reviewId).toBeNull();
});

test('an add that fails after the user key changes cannot start a stale-review retry', async () => {
  const { calls, render, state } = setup(['old', 'other-user']);
  const failure = error('forbidden');
  let finish!: (result: typeof failure) => void;
  const saving = new Promise<typeof failure>((resolve) => { finish = resolve; });
  const write = vi.fn(() => saving);
  await render();
  let adding!: ReturnType<ReturnType<typeof usePendingReview>['add']>;
  await act(async () => { adding = state().add(write); });
  expect(write).toHaveBeenCalledOnce();
  await render('one.md', pr, 'bob');
  await act(async () => { finish(failure); expect(await adding).toEqual(failure); });
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview']);
  expect(write).toHaveBeenCalledOnce();
  expect(state().reviewId).toBe('other-user');
});

test.each([null, 'replacement'])('a replacement read resolving after a scope change cannot create or write (%s)', async (reviewId) => {
  let finish!: (review: OpData['getPendingReview']) => void;
  const reading = new Promise<OpData['getPendingReview']>((resolve) => { finish = resolve; });
  const { calls, render, state } = setup(['old', reading, null]);
  const failure = error('not_found');
  const write = vi.fn(async () => failure);
  await render();
  let adding!: ReturnType<ReturnType<typeof usePendingReview>['add']>;
  await act(async () => { adding = state().add(write); });
  expect(calls).toHaveLength(2);
  await render('one.md', { ...pr, number: 2 });
  await act(async () => {
    finish(reviewId === null ? null : { reviewId, commitOid: head, draftCount: 0 });
    expect(await adding).toEqual(failure);
  });
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview', 'getPendingReview']);
  expect(write).toHaveBeenCalledOnce();
  expect(state().reviewId).toBeNull();
});

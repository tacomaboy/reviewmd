// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Gateway, GatewayErrorCode, OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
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

function setup(pending: (string | null)[]) {
  const calls: OpRequest[] = [];
  const gateway: Gateway = { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
    calls.push(req as OpRequest);
    if (req.op === 'getPendingReview') {
      const reviewId = pending.shift();
      return { ok: true, data: reviewId ? { reviewId, commitOid: head, totalCount: 0 } : null } as OpResult<N>;
    }
    if (req.op === 'createPendingReview') return { ok: true, data: { reviewId: 'created' } } as OpResult<N>;
    throw new Error(`Unexpected ${req.op}`);
  } };
  let state: ReturnType<typeof usePendingReview>;
  function Page({ pr, file }: { pr: PrRef; file: string }) {
    state = usePendingReview(gateway, pr, head);
    return <p>{file} {state.reviewId}</p>;
  }
  const render = (file = 'one.md', target = pr) => act(() => root.render(<Page pr={target} file={file} />));
  render();
  return { calls, render, state: () => state };
}

test('creates on the viewed head, shares an in-flight ensure, and reuses the review across files', async () => {
  const { calls, render, state } = setup([null]);
  const write = vi.fn(async (_id: string) => saved);
  await act(async () => { await Promise.all([state().add(write), state().add(write)]); });
  expect(calls).toEqual([{ op: 'getPendingReview', pr, vars: {} }, { op: 'createPendingReview', pr, vars: { commitOid: head } }]);
  render('two.md');
  expect(host.textContent).toBe('two.md created');
  await act(async () => { await state().add(write); });
  expect(write.mock.calls).toEqual([['created'], ['created'], ['created']]);
  expect(calls).toHaveLength(2);
  render('two.md', { ...pr, number: 2 });
  expect(state().reviewId).toBeNull();
});

test('forgets a missing review, ensures a new one and retries the add once', async () => {
  const { calls, state } = setup(['old', null]);
  const write = vi.fn(async (id: string) => id === 'old' ? error('not_found') : saved);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(write.mock.calls).toEqual([['old'], ['created']]);
  expect(calls.map(({ op }) => op)).toEqual(['getPendingReview', 'getPendingReview', 'createPendingReview']);
  expect(state().reviewId).toBe('created');
});

test('checks a forbidden add for a stale review and keeps a genuine permission error', async () => {
  const { calls, state } = setup(['old', 'old', null, 'replacement']);
  const write = vi.fn(async (id: string) => id === 'old' ? error('forbidden') : saved);
  await act(async () => { expect(await state().add(write)).toEqual(error('forbidden')); });
  expect(write.mock.calls).toEqual([['old']]);
  await act(async () => { expect(await state().add(write)).toEqual(saved); });
  expect(write.mock.calls).toEqual([['old'], ['old'], ['replacement']]);
  expect(calls.map(({ op }) => op)).toEqual(Array.from({ length: 4 }, () => 'getPendingReview'));
  expect(state().reviewId).toBe('replacement');
});

test('a second missing-review error stops the retry and leaves no stale id', async () => {
  const { state } = setup(['old', 'replacement']);
  const write = vi.fn(async (_id: string) => error('not_found'));
  await act(async () => { expect(await state().add(write)).toEqual(error('not_found')); });
  expect(write.mock.calls).toEqual([['old'], ['replacement']]);
  expect(state().reviewId).toBeNull();
});

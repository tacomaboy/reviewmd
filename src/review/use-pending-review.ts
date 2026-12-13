import { useMemo, useSyncExternalStore } from 'react';
import type { Gateway, OpResult, PrRef } from '../../shared/gateway/types';
import { ensurePendingReview, type PendingReviewResult } from './drafts';

export type AddToPendingReview = (add: (reviewId: string) => Promise<OpResult<'addDraftThread'>>) => Promise<OpResult<'addDraftThread'>>;

export function usePendingReview(gateway: Gateway, { owner, repo, number }: PrRef, headOid: string | undefined, userKey?: string | null) {
  const scope = useMemo(() => {
    const pr = { owner, repo, number };
    let reviewId: string | null = null;
    let ensuring: Promise<PendingReviewResult> | null = null;
    const listeners = new Set<() => void>();

    function remember(id: string | null) {
      reviewId = id;
      for (const notify of listeners) notify();
    }

    function ensure(viewedHead: string): Promise<PendingReviewResult> {
      if (reviewId !== null) return Promise.resolve({ ok: true, data: { reviewId, adopted: true } });
      return ensuring ??= ensurePendingReview(gateway, pr, viewedHead).then((result) => {
        if (result.ok) remember(result.data.reviewId);
        return result;
      }).finally(() => { ensuring = null; });
    }

    async function add(write: Parameters<AddToPendingReview>[0]): ReturnType<AddToPendingReview> {
      if (headOid === undefined) return { ok: false, error: { code: 'invalid', message: 'Open a file before adding a comment.' } };
      const pending = await ensure(headOid);
      if (!pending.ok) return pending;
      const id = pending.data.reviewId;
      const result = await write(id);
      if (result.ok) return result;

      // The gateway's ownership check can report a missing or submitted review as forbidden.
      // Check the viewer's pending review before treating that error as stale.
      if (result.error.code === 'forbidden') {
        const checked = await gateway.call({ op: 'getPendingReview', pr, vars: {} });
        if (!checked.ok || checked.data?.reviewId === id) return result;
      } else if (result.error.code !== 'not_found') {
        return result;
      }
      if (reviewId === id) remember(null);
      const replacement = await ensure(headOid);
      if (!replacement.ok) return replacement;
      const retried = await write(replacement.data.reviewId);
      if (!retried.ok && retried.error.code === 'not_found' && reviewId === replacement.data.reviewId) remember(null);
      return retried;
    }

    return {
      add,
      subscribe(notify: () => void) {
        listeners.add(notify);
        return () => { listeners.delete(notify); };
      },
      getSnapshot: () => reviewId,
    };
  }, [gateway, owner, repo, number, headOid, userKey]);
  return { reviewId: useSyncExternalStore(scope.subscribe, scope.getSnapshot), add: scope.add };
}

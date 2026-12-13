import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { gwError } from '../../shared/gateway/errors';
import type { Gateway, OpResult, PrRef } from '../../shared/gateway/types';
import { ensurePendingReview, type PendingReviewResult } from './drafts';

export type AddToPendingReview = (add: (reviewId: string, forceFile: boolean) => Promise<OpResult<'addDraftThread'>>) => Promise<OpResult<'addDraftThread'>>;

type PendingReview = { reviewId: string; commitOid: string };
const scopeEnded = { ok: false, error: gwError('invalid') } as const;

export function usePendingReview(gateway: Gateway, { owner, repo, number }: PrRef, headOid: string | undefined, userKey?: string | null) {
  const scope = useMemo(() => {
    const pr = { owner, repo, number };
    let review: PendingReview | null | undefined;
    let current = false;
    let started = false;
    let opening: Promise<void> | null = null;
    let ensuring: Promise<PendingReviewResult> | null = null;
    const listeners = new Set<() => void>();

    function remember(next: PendingReview | null) {
      review = next;
      for (const notify of listeners) notify();
    }

    async function ensure(viewedHead: string): Promise<PendingReviewResult> {
      if (opening) await opening;
      if (!current) return scopeEnded;
      if (review) return { ok: true, data: { ...review, adopted: true } };
      return ensuring ??= ensurePendingReview(gateway, pr, viewedHead, () => current).then((result) => {
        if (current && result.ok) remember(result.data);
        return result;
      }).finally(() => { ensuring = null; });
    }

    async function add(write: Parameters<AddToPendingReview>[0]): ReturnType<AddToPendingReview> {
      if (headOid === undefined) return { ok: false, error: { code: 'invalid', message: 'Open a file before adding a comment.' } };
      const pending = await ensure(headOid);
      if (!pending.ok) return pending;
      if (!current) return scopeEnded;
      const { reviewId: id, commitOid } = pending.data;
      const result = await write(id, commitOid !== headOid);
      if (result.ok || !current) return result;

      // The gateway's ownership check can report a missing or submitted review as forbidden.
      // Check the viewer's pending review before treating that error as stale.
      if (result.error.code === 'forbidden') {
        const checked = await gateway.call({ op: 'getPendingReview', pr, vars: {} });
        if (!checked.ok || checked.data?.reviewId === id) return result;
      } else if (result.error.code !== 'not_found') {
        return result;
      }
      if (!current) return result;
      if (review?.reviewId === id) remember(null);
      const replacement = await ensure(headOid);
      if (!current) return result;
      if (!replacement.ok) return replacement;
      const retried = await write(replacement.data.reviewId, replacement.data.commitOid !== headOid);
      if (current && !retried.ok && retried.error.code === 'not_found' && review?.reviewId === replacement.data.reviewId) remember(null);
      return retried;
    }

    return {
      add,
      start() {
        current = true;
        if (!started && headOid !== undefined) {
          started = true;
          opening = gateway.call({ op: 'getPendingReview', pr, vars: {} }).then((result) => {
            if (current && result.ok) remember(result.data);
          }).catch(() => { /* Keep the pending state unknown when the read fails. */ }).finally(() => { opening = null; });
        }
        return () => { current = false; };
      },
      subscribe(notify: () => void) {
        listeners.add(notify);
        return () => { listeners.delete(notify); };
      },
      getSnapshot: () => review,
    };
  }, [gateway, owner, repo, number, headOid, userKey]);
  useLayoutEffect(scope.start, [scope]);
  const review = useSyncExternalStore(scope.subscribe, scope.getSnapshot);
  return {
    reviewId: review?.reviewId ?? null,
    hasPending: review === undefined ? undefined : review !== null,
    forceFile: review != null && review.commitOid !== headOid,
    add: scope.add,
  };
}

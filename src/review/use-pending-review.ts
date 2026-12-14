import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react';
import { gwError } from '../../shared/gateway/errors';
import type { Gateway, OpResult, PrRef } from '../../shared/gateway/types';
import { ensurePendingReview, type PendingReviewResult } from './drafts';

export type AddToPendingReview = (add: (reviewId: string, forceFile: boolean) => Promise<OpResult<'addDraftThread'>>) => Promise<OpResult<'addDraftThread'>>;

/** `newer`: started on a newer head than the one shown, because the pull request moved on (F-15). */
type PendingReview = { reviewId: string; commitOid: string; newer?: true; draftCount?: number };
const scopeEnded = { ok: false, error: gwError('invalid') } as const;

export function usePendingReview(gateway: Gateway, { owner, repo, number }: PrRef, headOid: string | undefined, userKey?: string | null) {
  const scope = useMemo(() => {
    const pr = { owner, repo, number };
    let review: PendingReview | null | undefined;
    let current = false;
    let started = false;
    let opening: Promise<void> | null = null;
    let ensuring: Promise<PendingReviewResult> | null = null;
    let revision = 0;
    const listeners = new Set<() => void>();
    const isCurrent = (at: number) => current && at === revision;

    function remember(next: PendingReview | null) {
      review = next;
      for (const notify of listeners) notify();
    }

    let ensures = 0;
    async function ensure(viewedHead: string, at: number): Promise<PendingReviewResult> {
      ensures++;
      if (opening) await opening;
      if (!isCurrent(at)) return scopeEnded;
      if (review) return { ok: true, data: { ...review, adopted: true } };
      return ensuring ??= ensurePendingReview(gateway, pr, viewedHead, () => isCurrent(at)).then((result) => {
        if (isCurrent(at) && result.ok) remember(result.data);
        return result;
      }).finally(() => { if (at === revision) ensuring = null; });
    }

    async function add(write: Parameters<AddToPendingReview>[0]): ReturnType<AddToPendingReview> {
      if (headOid === undefined) return { ok: false, error: { code: 'invalid', message: 'Open a file before adding a comment.' } };
      const at = revision;
      const pending = await ensure(headOid, at);
      if (!pending.ok) return pending;
      if (!isCurrent(at)) return scopeEnded;
      const { reviewId: id, commitOid } = pending.data;
      const result = await write(id, commitOid !== headOid);
      if (result.ok || !isCurrent(at)) return result;

      // The gateway's ownership check can report a missing or submitted review as forbidden.
      // Check the viewer's pending review before treating that error as stale.
      if (result.error.code === 'forbidden') {
        const checked = await gateway.call({ op: 'getPendingReview', pr, vars: {} });
        if (!checked.ok || checked.data?.reviewId === id) return result;
      } else if (result.error.code !== 'not_found') {
        return result;
      }
      if (!isCurrent(at)) return result;
      if (review?.reviewId === id) remember(null);
      const replacement = await ensure(headOid, at);
      if (!isCurrent(at)) return result;
      if (!replacement.ok) return replacement;
      const retried = await write(replacement.data.reviewId, replacement.data.commitOid !== headOid);
      if (isCurrent(at) && !retried.ok && retried.error.code === 'not_found' && review?.reviewId === replacement.data.reviewId) remember(null);
      return retried;
    }

    let rechecking = false;
    return {
      add,
      /** F-42: read the pending review again (drafts appeared that this page did not add). */
      recheck() {
        if (!current || rechecking) return;
        rechecking = true;
        const at = revision;
        void (async () => {
          try {
            if (opening) await opening;
            // An add finding or starting the review meanwhile knows better than this read.
            const before = ensures;
            if (!isCurrent(at) || ensuring) return;
            const result = await gateway.call({ op: 'getPendingReview', pr, vars: {} });
            if (isCurrent(at) && ensures === before && result.ok) remember(result.data);
          } catch {
            /* Keep what is known. */
          } finally {
            rechecking = false;
          }
        })();
      },
      forget() {
        if (!current) return;
        revision++;
        opening = null;
        ensuring = null;
        remember(null);
      },
      start() {
        current = true;
        if (!started && headOid !== undefined) {
          started = true;
          const at = revision;
          opening = gateway.call({ op: 'getPendingReview', pr, vars: {} }).then((result) => {
            if (isCurrent(at) && result.ok) remember(result.data);
          }).catch(() => { /* Keep the pending state unknown when the read fails. */ }).finally(() => { if (at === revision) opening = null; });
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
    /** The file comments are forced because the pull request has new commits, not because the review is older. */
    newerReview: review != null && review.commitOid !== headOid && review.newer === true,
    /** F-42: the pending review's own draft count when it was last read: 0 when there is none, null when not known. */
    draftCount: review === null ? 0 : review?.draftCount ?? null,
    add: scope.add,
    forget: scope.forget,
    recheck: scope.recheck,
  };
}

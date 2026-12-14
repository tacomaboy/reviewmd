import type { LineIndex } from '../../shared/diff/hunks';
import { gwError } from '../../shared/gateway/errors';
import type { Gateway, GatewayError, OpResult, OpVars, PrRef } from '../../shared/gateway/types';
import { encodeAnchorComment, legacyQuoteBlock, visibleQuoteBlock } from '../../shared/metadata';
import type { AnchorMeta, AnchorQuote } from '../../shared/metadata';

export type PendingReviewResult =
  | { ok: true; data: { reviewId: string; commitOid: string; adopted: boolean; newer?: true } }
  | { ok: false; error: GatewayError };

/**
 * Adopts the viewer's pending review, otherwise creates one on the viewed head. A `conflict` re-queries once.
 * F-15: when the pull request has moved on (`head_moved`), the review starts on its current head instead and comes back
 * `newer`, so the comment is added as a file comment with its anchor rather than lost.
 */
export async function ensurePendingReview(
  gw: Gateway, pr: PrRef, viewedHeadOid: string, isCurrent: () => boolean = () => true,
): Promise<PendingReviewResult> {
  const first = await gw.call({ op: 'getPendingReview', pr, vars: {} });
  if (!first.ok) return first;
  if (first.data) return { ok: true, data: { reviewId: first.data.reviewId, commitOid: first.data.commitOid, adopted: true } };
  if (!isCurrent()) return { ok: false, error: gwError('invalid') };

  let commitOid = viewedHeadOid;
  let created = await gw.call({ op: 'createPendingReview', pr, vars: { commitOid } });
  if (!created.ok && created.error.code === 'head_moved' && isCurrent()) {
    const now = await gw.call({ op: 'getPullRequest', pr, vars: {} });
    if (now.ok && now.data.headOid.toLowerCase() !== viewedHeadOid.toLowerCase() && isCurrent()) {
      commitOid = now.data.headOid;
      created = await gw.call({ op: 'createPendingReview', pr, vars: { commitOid } });
    }
  }
  if (created.ok) {
    const data = { reviewId: created.data.reviewId, commitOid, adopted: false };
    return { ok: true, data: commitOid === viewedHeadOid ? data : { ...data, newer: true } };
  }
  if (created.error.code !== 'conflict' || !isCurrent()) return created;

  const again = await gw.call({ op: 'getPendingReview', pr, vars: {} });
  if (!again.ok) return again;
  if (again.data) return { ok: true, data: { reviewId: again.data.reviewId, commitOid: again.data.commitOid, adopted: true } };
  return created;
}

export type CommentStart = {
  path: string; blobSha: string; startLine: number; endLine: number; quote: AnchorQuote; body: string;
  lineIndex: LineIndex; reviewId: string;
};

/** Shown when GitHub refuses a line comment (`invalid`). The composer keeps its text and offers `startFileComment`. */
export const FILE_FALLBACK_PROMPT = "GitHub didn't accept this spot; posted as a file comment instead?";

/** Shown, and nothing is sent, when the comment with Review-MD's anchor would not fit in one GitHub comment. */
export const TOO_LONG_MESSAGE = 'This comment is too long for GitHub. Shorten it and try again.';

type CommentPost = Pick<CommentStart, 'path' | 'blobSha' | 'startLine' | 'quote' | 'body'>;

function encode(c: CommentPost, subjectType: 'LINE' | 'FILE'): string | null {
  const meta: AnchorMeta = { v: 1, path: c.path, line: c.startLine, blobSha: c.blobSha, quote: c.quote };
  try {
    return encodeAnchorComment(c.body, meta, { visibleQuote: subjectType === 'FILE' });
  } catch {
    return null;
  }
}

/**
 * True when the comment cannot be sent as a file comment, the longer of the two shapes since it repeats the quote.
 * The composer checks this first, so `invalid` from `startComment` means GitHub refused the spot.
 */
export function commentTooLong(c: CommentPost): boolean {
  return encode(c, 'FILE') === null;
}

function send(
  gw: Gateway, pr: PrRef, c: CommentStart, subjectType: 'LINE' | 'FILE', signal?: AbortSignal,
): Promise<OpResult<'addDraftThread'>> {
  const body = encode(c, subjectType);
  if (body === null) return Promise.resolve({ ok: false, error: { code: 'invalid', message: TOO_LONG_MESSAGE } });
  const vars: OpVars['addDraftThread'] = { reviewId: c.reviewId, path: c.path, body, subjectType };
  if (subjectType === 'LINE') {
    vars.line = c.endLine;
    if (c.startLine < c.endLine) vars.startLine = c.startLine;
  }
  return gw.call({ op: 'addDraftThread', pr, vars }, { signal });
}

/** A selection inside one hunk becomes a LINE thread; anything else becomes a FILE thread quoting the text. */
export function startComment(gw: Gateway, pr: PrRef, c: CommentStart, signal?: AbortSignal): Promise<OpResult<'addDraftThread'>> {
  return send(gw, pr, c, c.lineIndex.sameHunk(c.startLine, c.endLine) ? 'LINE' : 'FILE', signal);
}

/** The confirmed retry after a LINE thread came back `invalid`. */
export function startFileComment(gw: Gateway, pr: PrRef, c: CommentStart, signal?: AbortSignal): Promise<OpResult<'addDraftThread'>> {
  return send(gw, pr, c, 'FILE', signal);
}

export function replyHint(hasPending: boolean): string {
  return hasPending ? 'Your reply will be sent with your review' : 'Replies post right away';
}

/**
 * Unwraps a draft only when its anchor and optional visible quote are in the expected places. The visible quote may be
 * in today's fenced shape or the earlier `> line` shape (H2).
 */
export function editableText(body: string, meta: AnchorMeta | null, visibleQuote: boolean): string {
  if (meta === null) return body;
  const end = body.lastIndexOf('\n');
  if (end < 0 || !/^<!-- reviewmd:anchor v1 [A-Za-z0-9_-]+ -->(?![\s\S])/.test(body.slice(end + 1))) return body;
  if (!visibleQuote) return body.slice(0, end);
  for (const block of [visibleQuoteBlock(meta.quote.exact), legacyQuoteBlock(meta.quote.exact)]) {
    const quote = block + '\n\n';
    if (end >= quote.length && body.startsWith(quote)) return body.slice(quote.length, end);
  }
  return body;
}

import type { Comment, Thread } from '../../shared/gateway/types';
import { parseReviewMdMeta, type AnchorQuote, type ProposalMeta } from '../../shared/metadata';

export type ReviewComment = Comment & { bodyOmitted?: true };

/** R293: every comment of a thread, the replies its read skipped (Thread.skippedReplies) included. */
export const commentTotal = (thread: Pick<Thread, 'comments' | 'skippedReplies'>): number => thread.comments.length + (thread.skippedReplies ?? 0);
export type ReviewThread = Omit<Thread, 'comments'> & {
  comments: ReviewComment[];
  omittedBodyMeta?: ReturnType<typeof parseReviewMdMeta>;
  /** F-16: a line thread GitHub placed on a newer head than the one on screen, so its line numbers are not this text's. */
  newerVersion?: true;
};

export type Placement =
  | { kind: 'line'; thread: ReviewThread; startLine: number; endLine: number }
  /**
   * A comment that recorded its quote. `line` is where the search for the quote starts (the first line), `endLine` the
   * last line, used when the quote is not found. `changed`: a file comment on a file that has changed since it was
   * written, so its recorded line is only a hint (F-39).
   */
  | { kind: 'anchored'; thread: ReviewThread; line: number; endLine: number; quote: AnchorQuote; changed?: true }
  | { kind: 'proposal'; thread: ReviewThread; meta: ProposalMeta; consistent: boolean; collapsed: boolean }
  | { kind: 'file'; thread: ReviewThread }
  /** F-16: written on a newer version of the file; it has no place in the text on screen. */
  | { kind: 'newer'; thread: ReviewThread }
  | { kind: 'outdated'; thread: ReviewThread };

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

export function isLowTrust(association: string): boolean {
  return !TRUSTED_ASSOCIATIONS.has(association);
}

function inRange(line: number, lineCount: number): boolean {
  return line >= 1 && line <= lineCount;
}

type PlaceContext = { path: string; lineCount: number; /** The open file's blob, when known. */ blobSha?: string | null };

function placeThread(thread: ReviewThread, { lineCount, blobSha }: PlaceContext): Placement {
  if (thread.newerVersion) return { kind: 'newer', thread };
  const line = thread.subjectType === 'LINE' ? thread.line : null;
  if (thread.subjectType === 'LINE' &&
    (thread.isOutdated || thread.diffSide === 'LEFT' || line === null || !inRange(line, lineCount))) {
    return { kind: 'outdated', thread };
  }

  const firstComment = thread.comments[0];
  if (firstComment) {
    const parsed = firstComment.bodyOmitted ? thread.omittedBodyMeta : parseReviewMdMeta(firstComment.body, thread.path);
    if (parsed?.kind === 'proposal') {
      const { meta, consistent } = parsed;
      if (!inRange(meta.startLine, lineCount) || !inRange(meta.endLine, lineCount) || meta.startLine > meta.endLine) {
        return { kind: 'outdated', thread };
      }
      return { kind: 'proposal', thread, meta, consistent, collapsed: isLowTrust(firstComment.association) };
    }
    if (parsed?.kind === 'anchor') {
      const { quote } = parsed.meta;
      // F-17: GitHub keeps a LINE thread's lines current; the quote is searched for from its first line.
      if (line !== null) return { kind: 'anchored', thread, line: rangeStart(thread, line), endLine: line, quote };
      // F-39: a file comment records the line and the file's blob. Once the file has changed, the line is only a hint.
      if (blobSha && parsed.meta.blobSha.toLowerCase() !== blobSha.toLowerCase() && lineCount >= 1) {
        const hint = Math.min(parsed.meta.line, lineCount);
        return { kind: 'anchored', thread, line: hint, endLine: hint, quote, changed: true };
      }
      if (!inRange(parsed.meta.line, lineCount)) return { kind: 'outdated', thread };
      return { kind: 'anchored', thread, line: parsed.meta.line, endLine: parsed.meta.line, quote };
    }
  }

  if (line === null) return { kind: 'file', thread };
  return { kind: 'line', thread, startLine: rangeStart(thread, line), endLine: line };
}

/** A LINE thread's first line: its start line when that is on the same side and not after its line. */
function rangeStart({ startLine, startDiffSide }: ReviewThread, line: number): number {
  return startLine !== null && startDiffSide !== 'LEFT' && inRange(startLine, line) ? startLine : line;
}

export function placeThreads(threads: ReviewThread[], ctx: PlaceContext): Placement[] {
  return threads.filter((thread) => thread.path === ctx.path).map((thread) => placeThread(thread, ctx));
}

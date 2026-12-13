import type { Comment, Thread } from '../../shared/gateway/types';
import { parseReviewMdMeta, type AnchorQuote, type ProposalMeta } from '../../shared/metadata';

export type ReviewComment = Comment & { bodyOmitted?: true };
export type ReviewThread = Omit<Thread, 'comments'> & {
  comments: ReviewComment[];
  omittedBodyMeta?: ReturnType<typeof parseReviewMdMeta>;
};

export type Placement =
  | { kind: 'line'; thread: ReviewThread; startLine: number; endLine: number }
  | { kind: 'anchored'; thread: ReviewThread; line: number; quote: AnchorQuote }
  | { kind: 'proposal'; thread: ReviewThread; meta: ProposalMeta; consistent: boolean; collapsed: boolean }
  | { kind: 'file'; thread: ReviewThread }
  | { kind: 'outdated'; thread: ReviewThread };

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

export function isLowTrust(association: string): boolean {
  return !TRUSTED_ASSOCIATIONS.has(association);
}

function inRange(line: number, lineCount: number): boolean {
  return line >= 1 && line <= lineCount;
}

function placeThread(thread: ReviewThread, lineCount: number): Placement {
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
      const anchorLine = line ?? parsed.meta.line;
      if (!inRange(anchorLine, lineCount)) return { kind: 'outdated', thread };
      return { kind: 'anchored', thread, line: anchorLine, quote: parsed.meta.quote };
    }
  }

  if (line === null) return { kind: 'file', thread };
  const { startLine, startDiffSide } = thread;
  const start = startLine !== null && startDiffSide !== 'LEFT' && inRange(startLine, line) ? startLine : line;
  return { kind: 'line', thread, startLine: start, endLine: line };
}

export function placeThreads(threads: ReviewThread[], ctx: { path: string; lineCount: number }): Placement[] {
  return threads.filter((thread) => thread.path === ctx.path).map((thread) => placeThread(thread, ctx.lineCount));
}

import type { Thread } from '../../shared/gateway/types';
import { parseReviewMdMeta, type AnchorQuote, type ProposalMeta } from '../../shared/metadata';

export type Placement =
  | { kind: 'line'; thread: Thread; startLine: number; endLine: number }
  | { kind: 'anchored'; thread: Thread; line: number; quote: AnchorQuote }
  | { kind: 'proposal'; thread: Thread; meta: ProposalMeta; consistent: boolean; collapsed: boolean }
  | { kind: 'file'; thread: Thread }
  | { kind: 'outdated'; thread: Thread };

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR', 'CONTRIBUTOR']);

export function isLowTrust(association: string): boolean {
  return !TRUSTED_ASSOCIATIONS.has(association);
}

function inRange(line: number, lineCount: number): boolean {
  return line >= 1 && line <= lineCount;
}

function placeThread(thread: Thread, lineCount: number): Placement {
  const line = thread.subjectType === 'LINE' ? thread.line : null;
  if (thread.subjectType === 'LINE' &&
    (thread.isOutdated || thread.diffSide === 'LEFT' || line === null || !inRange(line, lineCount))) {
    return { kind: 'outdated', thread };
  }

  const firstComment = thread.comments[0];
  if (firstComment) {
    const parsed = parseReviewMdMeta(firstComment.body, thread.path);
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

export function placeThreads(threads: Thread[], ctx: { path: string; lineCount: number }): Placement[] {
  return threads.filter((thread) => thread.path === ctx.path).map((thread) => placeThread(thread, ctx.lineCount));
}

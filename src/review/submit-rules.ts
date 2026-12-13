import type { OpVars, PrFile } from '../../shared/gateway/types';
import { markdownFiles } from '../pr/states';

type SubmitState = {
  event: OpVars['submitReview']['event']; summary: string; draftCount: number; viewerDidAuthor: boolean;
  headMoved: boolean; newCommitsSeen: boolean; unreviewed: string[]; acknowledged: boolean;
};

export function canSubmit(s: SubmitState): { ok: true } | { ok: false; reason: string } {
  const { event } = s;
  if (s.viewerDidAuthor && event !== 'COMMENT') {
    return { ok: false, reason: 'You opened this pull request, so you can only comment.' };
  }
  if (event === 'REQUEST_CHANGES' && !s.summary.trim()) {
    return { ok: false, reason: 'Add a summary to request changes.' };
  }
  if (event === 'COMMENT' && !s.summary.trim() && s.draftCount < 1) {
    return { ok: false, reason: 'Add a summary or at least one comment.' };
  }
  if (event !== 'COMMENT' && s.headMoved && !s.newCommitsSeen) {
    return { ok: false, reason: 'Look over the new commits before you approve or request changes.' };
  }
  if (event === 'APPROVE' && s.unreviewed.length > 0 && !s.acknowledged) {
    return { ok: false, reason: 'Tick the box to approve the files you have not reviewed here.' };
  }
  return { ok: true };
}

export type FileOutcome = 'ok' | 'coarse' | 'too_large' | 'binary' | 'no_patch';

export function unreviewedFiles(files: PrFile[], perFile: ReadonlyMap<string, FileOutcome>): string[] {
  const openable = new Set(markdownFiles(files).openable);
  const unreviewed = new Set<string>();
  for (const file of files) {
    if (!openable.has(file) || file.binary || file.patch === null || perFile.get(file.path) !== 'ok') unreviewed.add(file.path);
  }
  const paths: string[] = [];
  for (const { path } of files) {
    if (unreviewed.delete(path)) paths.push(path);
  }
  return paths;
}

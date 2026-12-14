import { expect, test } from 'vitest';
import type { PrFile } from '../../shared/gateway/types';
import { canSubmit, unreviewedFiles } from './submit-rules';

type SubmitState = Parameters<typeof canSubmit>[0];
const ready: SubmitState = {
  event: 'COMMENT', summary: 'Looks good', draftCount: 0, viewerDidAuthor: false, headMoved: false,
  newCommitsSeen: false, unreviewed: [], acknowledged: false,
};
const AUTHOR = 'You opened this pull request, so you can only comment.';
const CHANGES = 'Add a summary to request changes.';
const COMMENT = 'Add a summary or at least one comment.';
const NEW_COMMITS = 'Look over the new commits before you approve or request changes.';
const ACKNOWLEDGE = 'Tick the box to approve the files you have not reviewed here.';
const unreviewed = ['src/app.ts'];

const cases: [string, Partial<SubmitState>, string?][] = [
  ['allows a comment with a summary', {}],
  ['allows the author to comment with only a draft after the head moved', { summary: ' \n ', draftCount: 1, viewerDidAuthor: true, headMoved: true, unreviewed }],
  ['blocks the author from approving', { event: 'APPROVE', viewerDidAuthor: true }, AUTHOR],
  ['checks authorship before a missing summary and unseen commits', { event: 'REQUEST_CHANGES', viewerDidAuthor: true, summary: '', headMoved: true }, AUTHOR],
  ['requires a summary to request changes even with drafts', { event: 'REQUEST_CHANGES', summary: ' \t ', draftCount: 1 }, CHANGES],
  ['checks the missing summary before unseen commits', { event: 'REQUEST_CHANGES', summary: '', headMoved: true }, CHANGES],
  ['requires a summary or draft to comment even after the head moved', { summary: ' \n ', headMoved: true }, COMMENT],
  ['requires seeing new commits before requesting changes', { event: 'REQUEST_CHANGES', headMoved: true }, NEW_COMMITS],
  ['checks unseen commits before acknowledgement', { event: 'APPROVE', headMoved: true, unreviewed }, NEW_COMMITS],
  ['requires acknowledgement for unreviewed files after seeing new commits', { event: 'APPROVE', headMoved: true, newCommitsSeen: true, unreviewed }, ACKNOWLEDGE],
  ['allows approval after seeing new commits and acknowledging files', { event: 'APPROVE', summary: '', headMoved: true, newCommitsSeen: true, unreviewed, acknowledged: true }],
  ['allows approval when every file was reviewed and the head did not move', { event: 'APPROVE', summary: '' }],
  ['allows requesting changes after seeing new commits without acknowledging files', { event: 'REQUEST_CHANGES', headMoved: true, newCommitsSeen: true, unreviewed }],
];

test.each(cases)('canSubmit %s', (_name, state, reason) => {
  expect(canSubmit({ ...ready, ...state })).toEqual(reason === undefined ? { ok: true } : { ok: false, reason });
});

test('unreviewedFiles lists src/app.ts and coarse md files', () => {
  const file = (path: string, fields: Partial<PrFile> = {}): PrFile => ({
    path, previousPath: null, status: 'modified', patch: 'patch', blobSha: 'a'.repeat(40), binary: false, ...fields,
  });
  const files = [
    file('coarse.md'), file('src/app.ts'), file('reviewed.MARKDOWN'), file('removed.md'),
    file('unopened.md'), file('large.md'), file('coarse.md'), file('binary.md', { binary: true }), file('no-patch.md', { patch: null }),
    file('reported-binary.md'), file('reported-no-patch.md'), file('removed.md', { status: 'removed' }),
  ];
  const perFile: Parameters<typeof unreviewedFiles>[1] = new Map([
    ['coarse.md', 'coarse'], ['src/app.ts', 'ok'], ['reviewed.MARKDOWN', 'ok'], ['removed.md', 'ok'], ['large.md', 'too_large'],
    ['binary.md', 'ok'], ['no-patch.md', 'ok'], ['reported-binary.md', 'binary'], ['reported-no-patch.md', 'no_patch'],
  ]);
  expect(unreviewedFiles(files, perFile)).toEqual([
    'coarse.md', 'src/app.ts', 'removed.md', 'unopened.md', 'large.md', 'binary.md', 'no-patch.md', 'reported-binary.md', 'reported-no-patch.md',
  ]);
});

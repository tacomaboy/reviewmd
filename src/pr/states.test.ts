import { describe, expect, test } from 'vitest';
import type { PrFile, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';
import { markdownFiles, prStates, type StateCtx } from './states';

const info = (o: Partial<PullRequestInfo> = {}): PullRequestInfo => ({
  nodeId: 'PR_1', title: 'A change', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), participants: [], ...o,
});
const access = (o: Partial<WriteAccess> = {}): WriteAccess => ({ viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE', ...o });
const worker: StateCtx = { mode: 'worker', tokenKind: null };
const own = (tokenKind: StateCtx['tokenKind']): StateCtx => ({ mode: 'vault', tokenKind });

describe('prStates (§7.16)', () => {
  test('an open PR with write access allows everything and has no reasons', () => {
    expect(prStates(info(), access(), worker)).toEqual({ canEdit: true, canComment: true, canResolve: true, canReview: true, reasons: [] });
  });

  test('draft PRs behave normally', () => {
    expect(prStates(info({ isDraft: true }), access(), worker)).toEqual(prStates(info(), access(), worker));
  });

  test('merged PR: canComment true, editing reasons include "merged"', () => {
    const s = prStates(info({ state: 'MERGED' }), access(), worker);
    expect(s.canComment).toBe(true);
    expect(s.canReview).toBe(true);
    expect(s.canEdit).toBe(false);
    expect(s.reasons).toContain('merged');
  });

  test('closed PR: comments allowed, edits not', () => {
    const s = prStates(info({ state: 'CLOSED' }), access(), worker);
    expect(s).toMatchObject({ canComment: true, canEdit: false });
    expect(s.reasons).toEqual(['closed']);
  });

  test('locked conversation: canComment false for non-collaborator', () => {
    for (const viewerPermission of ['READ', 'TRIAGE', null] as const) {
      const s = prStates(info({ locked: true }), access({ viewerPermission, viewerCanEditFiles: false }), worker);
      expect(s.canComment, String(viewerPermission)).toBe(false);
      expect(s.canReview).toBe(false);
      expect(s.reasons).toContain('locked');
    }
  });

  test('locked conversation: collaborators with write access can still comment', () => {
    for (const viewerPermission of ['WRITE', 'MAINTAIN', 'ADMIN'] as const) {
      const s = prStates(info({ locked: true }), access({ viewerPermission }), worker);
      expect(s.canComment).toBe(true);
      expect(s.reasons).not.toContain('locked');
    }
  });

  test('archived repo is read-only', () => {
    const s = prStates(info({ repoArchived: true }), access(), worker);
    expect(s).toMatchObject({ canEdit: false, canComment: false, canResolve: false, canReview: false });
    expect(s.reasons).toEqual(['archived']);
  });

  test('deleted head branch or fork: no edits, comments still fine', () => {
    const s = prStates(info({ headRefDeleted: true }), access(), worker);
    expect(s).toMatchObject({ canEdit: false, canComment: true });
    expect(s.reasons).toEqual(['head_deleted']);
  });

  test('app not installed (GitHub sign-in): read-only with app_not_installed', () => {
    const s = prStates(info(), access({ appInstalled: false, viewerPermission: 'READ', viewerCanEditFiles: false }), worker);
    expect(s).toMatchObject({ canEdit: false, canComment: false, canResolve: false, canReview: false });
    expect(s.reasons).toEqual(['app_not_installed']);
  });

  test('"app not installed" only means something with the GitHub sign-in', () => {
    const s = prStates(info(), access({ appInstalled: false }), own('fine-grained'));
    expect(s.reasons).not.toContain('app_not_installed');
    expect(s.canComment).toBe(true);
  });

  test('fine-grained key on a public repo without membership: cannot tell it from a read-only member, so commenting stays allowed', () => {
    const a = access({ viewerPermission: 'READ', viewerCanEditFiles: false, viewerCanPush: null, appInstalled: null });
    const s = prStates(info(), a, own('fine-grained'));
    expect(s).toMatchObject({ canComment: true, canReview: true, canEdit: false });
    expect(s.reasons).toEqual(['fine_grained_not_member']);
  });

  test('a classic key or the app with read-only access gets the plain "no edit access" reason', () => {
    const a = access({ viewerPermission: 'READ', viewerCanEditFiles: false, viewerCanPush: null, appInstalled: null });
    expect(prStates(info(), a, own('classic')).reasons).toEqual(['no_edit_access']);
    expect(prStates(info(), { ...a, appInstalled: true }, worker).reasons).toEqual(['no_edit_access']);
  });

  test('resolving needs write access, or being the PR author', () => {
    const read = access({ viewerPermission: 'READ', viewerCanEditFiles: false });
    expect(prStates(info(), read, worker).canResolve).toBe(false);
    expect(prStates(info({ viewerDidAuthor: true }), read, worker).canResolve).toBe(true);
    expect(prStates(info(), access({ viewerPermission: 'TRIAGE', viewerCanEditFiles: false }), worker).canResolve).toBe(false);
  });

  test('reasons are stable codes in a fixed order', () => {
    const s = prStates(info({ state: 'MERGED', locked: true, headRefDeleted: true, repoArchived: true }), access({ viewerPermission: 'READ', viewerCanEditFiles: false }), worker);
    expect(s.reasons).toEqual(['merged', 'archived', 'head_deleted', 'locked']);
  });

  test('access that could not be read: edits and resolving are off, commenting follows the PR state', () => {
    const s = prStates(info(), null, worker);
    expect(s).toMatchObject({ canEdit: false, canResolve: false, canComment: true });
    expect(s.reasons).toEqual(['access_unknown']);
    expect(prStates(info({ locked: true }), null, worker).canComment).toBe(false);
  });
});

const file = (path: string, status: PrFile['status'] = 'modified', previousPath: string | null = null): PrFile => ({ path, previousPath, status, patch: '', blobSha: 'c'.repeat(40), binary: false });

describe('markdownFiles', () => {
  test('.md and .markdown, in any case, are openable; everything else is other', () => {
    const r = markdownFiles([file('a.md'), file('B.MD'), file('docs/c.Markdown'), file('src/app.ts'), file('README'), file('notes.md.txt')]);
    expect(r.openable.map((f) => f.path)).toEqual(['a.md', 'B.MD', 'docs/c.Markdown']);
    expect(r.other.map((f) => f.path)).toEqual(['src/app.ts', 'README', 'notes.md.txt']);
    expect(r.removed).toEqual([]);
  });

  test('a removed .md is listed but not openable; a removed other file is just other', () => {
    const r = markdownFiles([file('docs/old.md', 'removed'), file('old.ts', 'removed')]);
    expect(r.openable).toEqual([]);
    expect(r.removed.map((f) => f.path)).toEqual(['docs/old.md']);
    expect(r.other.map((f) => f.path)).toEqual(['old.ts']);
  });

  test('a renamed file is judged by its new path', () => {
    const r = markdownFiles([file('docs/new.md', 'renamed', 'docs/old.txt'), file('docs/new.txt', 'renamed', 'docs/old.md')]);
    expect(r.openable.map((f) => f.path)).toEqual(['docs/new.md']);
    expect(r.other.map((f) => f.path)).toEqual(['docs/new.txt']);
  });
});

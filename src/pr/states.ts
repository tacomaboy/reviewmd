// PR and repo states (§7.16) and which files are Markdown (§7.2). Pure: no I/O.
import type { PrFile, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';

export type TokenKind = 'fine-grained' | 'classic';

/** `mode` is how Review-MD talks to GitHub; `tokenKind` is the kind of key in use (your own key only, otherwise null). */
export type StateCtx = { mode: 'worker' | 'vault'; tokenKind: TokenKind | null };

/** Stable codes; PrPage maps each to plain copy. The order here is the order they are listed in. */
export type StateReason =
  | 'merged' | 'closed' | 'archived' | 'head_deleted' | 'locked'
  | 'app_not_installed' | 'fine_grained_not_member' | 'no_edit_access' | 'access_unknown';

export type PrStates = {
  /** Commit changes to the PR's branch. */
  canEdit: boolean;
  canComment: boolean;
  canResolve: boolean;
  canReview: boolean;
  reasons: StateReason[];
};

const COLLABORATOR = new Set<WriteAccess['viewerPermission']>(['WRITE', 'MAINTAIN', 'ADMIN']);

/**
 * Draft PRs behave like any other. Merged and closed PRs keep comments but lose edits; archived repos lose both.
 * A locked conversation only lets people with write access comment.
 *
 * A fine-grained key on a public repo it is not a member of looks, to GitHub's read-only signals
 * (`viewerPermission` READ, `viewerCanEditFiles` false), exactly like a read-only member. We cannot tell them apart, so
 * commenting stays allowed and the reason only explains why editing is off; if GitHub refuses at write time the
 * gateway's own error says so.
 */
export function prStates(info: PullRequestInfo, access: WriteAccess | null, ctx: StateCtx): PrStates {
  const reasons: StateReason[] = [];
  let canEdit = access?.viewerCanEditFiles === true;
  let canComment = true;

  if (info.state === 'MERGED') { reasons.push('merged'); canEdit = false; }
  if (info.state === 'CLOSED') { reasons.push('closed'); canEdit = false; }
  if (info.repoArchived) { reasons.push('archived'); canEdit = false; canComment = false; }
  if (info.headRefDeleted) { reasons.push('head_deleted'); canEdit = false; }

  const collaborator = access !== null && COLLABORATOR.has(access.viewerPermission);
  if (info.locked && !collaborator) {
    reasons.push('locked');
    canComment = false;
  }

  let appMissing = false;
  if (access === null) {
    reasons.push('access_unknown');
    canEdit = false;
  } else if (ctx.mode === 'worker' && access.appInstalled === false) {
    reasons.push('app_not_installed');
    appMissing = true;
    canEdit = false;
    canComment = false;
  } else if (!access.viewerCanEditFiles && !reasons.some((r) => r === 'merged' || r === 'closed' || r === 'archived' || r === 'head_deleted')) {
    reasons.push(ctx.mode === 'vault' && ctx.tokenKind === 'fine-grained' && access.viewerPermission === 'READ' ? 'fine_grained_not_member' : 'no_edit_access');
  }

  // GitHub lets the PR's author and anyone with write access resolve a thread.
  const canResolve = canComment && !appMissing && (collaborator || info.viewerDidAuthor);
  return { canEdit, canComment, canResolve, canReview: canComment, reasons };
}

const isMarkdown = (path: string) => /\.(md|markdown)$/i.test(path);

/** Removed Markdown is listed but not openable; a renamed file is judged by its new path. */
export function markdownFiles(files: PrFile[]): { openable: PrFile[]; removed: PrFile[]; other: PrFile[] } {
  const out = { openable: [] as PrFile[], removed: [] as PrFile[], other: [] as PrFile[] };
  for (const f of files) {
    if (!isMarkdown(f.path)) out.other.push(f);
    else if (f.status === 'removed') out.removed.push(f);
    else out.openable.push(f);
  }
  return out;
}

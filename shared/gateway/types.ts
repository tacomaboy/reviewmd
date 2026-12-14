// Gateway types. Dependency-free: used by the app, the Worker and the vault.

export type PrRef = { owner: string; repo: string; number: number };

export type OpName =
  | 'getViewer' | 'getPullRequest' | 'listPrFiles' | 'getFileText' | 'getImageBlob' | 'resolvePath'
  | 'compareHeads' | 'renderMarkdown' | 'listThreads' | 'pollPr' | 'getPendingReview' | 'createPendingReview'
  | 'addDraftThread' | 'replyToThread' | 'updateDraft' | 'deleteDraft' | 'submitReview'
  | 'discardReview' | 'resolveThread' | 'unresolveThread' | 'searchMentionable' | 'getWriteAccess';

type NoVars = Record<string, never>;

export interface OpVars {
  getViewer: NoVars;
  getPullRequest: NoVars;
  listPrFiles: { page: number };
  compareHeads: { fromOid: string };
  getFileText: { ref: string; path: string }; // M1: ref must be the PR's head SHA
  getImageBlob: { sha: string };
  resolvePath: { ref: string; path: string }; // ref: the commit the page shows, which must be the PR's head
  renderMarkdown: { text: string };
  listThreads: { after: string | null };
  pollPr: NoVars;
  getPendingReview: NoVars;
  createPendingReview: { commitOid: string };
  addDraftThread: {
    reviewId: string; path: string; body: string; subjectType: 'LINE' | 'FILE';
    line?: number; startLine?: number; // side/startSide are always RIGHT
  };
  replyToThread: { threadId: string; body: string; expectedPending: boolean };
  updateDraft: { commentId: string; body: string };
  deleteDraft: { commentId: string };
  submitReview: {
    reviewId: string; event: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES'; body: string;
    expectedHeadOid: string;
  };
  discardReview: { reviewId: string };
  resolveThread: { threadId: string };
  unresolveThread: { threadId: string };
  searchMentionable: { query: string };
  getWriteAccess: NoVars;
}

export type PullRequestInfo = {
  nodeId: string; title: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean;
  locked: boolean; repoArchived: boolean; headRefDeleted: boolean; isCrossRepository: boolean;
  author: string | null; viewerDidAuthor: boolean; headOid: string; baseOid: string;
  participants: string[]; // author, reviewers, requested reviewers, commenters, assignees, in that order
};

export type PrFile = {
  path: string; previousPath: string | null;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  patch: string | null; blobSha: string; binary: boolean;
};

export type WriteAccess = {
  viewerCanEditFiles: boolean; viewerCanPush: boolean | null; appInstalled: boolean | null;
  viewerPermission: 'ADMIN' | 'MAINTAIN' | 'WRITE' | 'TRIAGE' | 'READ' | null; // appInstalled null in mode 1
};

export type Comment = {
  id: string; author: { login: string; avatarUrl: string } | null; association: string;
  body: string; bodyHtml: string; createdAt: string; updatedAt: string; state: 'PENDING' | 'SUBMITTED';
  editor: string | null;
  /** GitHub's number for the comment, digits only: the pull request page's #discussion_r anchor for it. Absent when not read. */
  fullDatabaseId?: string;
};

export type Thread = {
  id: string; path: string; subjectType: 'LINE' | 'FILE'; line: number | null;
  diffSide: 'LEFT' | 'RIGHT'; startDiffSide: 'LEFT' | 'RIGHT' | null;
  startLine: number | null; originalLine: number | null; isResolved: boolean; isOutdated: boolean;
  viewerCanResolve: boolean; viewerCanUnresolve: boolean; viewerCanReply: boolean; comments: Comment[];
  /**
   * R293: a thread is read as its first comment and its latest 100. Past that, the replies between them that this read
   * did not fetch (GitHub's total less the comments read); absent when every comment was read.
   */
  skippedReplies?: number;
};

export type PollDigest = {
  headOid: string; updatedAt: string;
  threads: { id: string; isResolved: boolean; commentCount: number; lastUpdated: string }[];
};

export interface OpData {
  getViewer: { login: string; id: number; avatarUrl: string };
  getPullRequest: PullRequestInfo;
  listPrFiles: { files: PrFile[]; nextPage: number | null };
  compareHeads: {
    status: 'ahead' | 'behind' | 'diverged' | 'identical'; totalCommits: number;
    commits: { oid: string; author: string | null; headline: string }[];
    files: { path: string; status: string }[]; filesTruncated: boolean;
  };
  getFileText: { text: string; blobSha: string; size: number };
  getImageBlob: { base64: string; size: number };
  resolvePath: {
    kind: 'file' | 'dir' | 'symlink' | 'submodule' | 'missing';
    blobSha: string | null; size: number | null;
  };
  renderMarkdown: { html: string };
  /** `headOid`: the head the threads' line numbers belong to (F-16); null or absent when not said. */
  listThreads: { threads: Thread[]; endCursor: string | null; hasNextPage: boolean; headOid?: string | null };
  pollPr: PollDigest;
  getPendingReview: { reviewId: string; commitOid: string; draftCount: number } | null;
  createPendingReview: { reviewId: string };
  addDraftThread: { threadId: string; commentId: string };
  replyToThread: { commentId: string; state: 'PENDING' | 'SUBMITTED' };
  updateDraft: Record<string, never>;
  deleteDraft: Record<string, never>;
  submitReview: { state: string };
  discardReview: Record<string, never>;
  resolveThread: { isResolved: boolean };
  unresolveThread: { isResolved: boolean };
  searchMentionable: { users: { login: string; name: string | null; avatarUrl: string }[] };
  getWriteAccess: WriteAccess;
}

export type GatewayErrorCode =
  | 'invalid' | 'unauthorized' | 'token_expired' | 'forbidden' | 'not_installed' | 'not_found'
  | 'rate_limited' | 'write_cap' | 'conflict' | 'head_moved' | 'upstream' | 'locked' | 'signed_out'
  /** The app's own write queue: the caller stopped a write before it was sent (F-41). Never from GitHub. */
  | 'cancelled';

export type GatewayError = { code: GatewayErrorCode; message: string; retryAfterSec?: number; owner?: string };

export type OpRequest<N extends OpName = OpName> = { op: N; pr: PrRef; vars: OpVars[N] };

export type OpResult<N extends OpName = OpName> =
  | { ok: true; data: OpData[N] }
  | { ok: false; error: GatewayError };

/** F-41: `signal` stops a write that has not been sent yet (still queued, or waiting to retry); one already sent cannot be called back. */
export type CallOptions = {
  signal?: AbortSignal;
  /**
   * Your own key only: the GitHub account a write must run as, the one the vault reported for the PR's owner when the
   * write was asked for. The vault refuses the write if the key it now holds for that owner belongs to another (R289).
   */
  account?: string;
};

export interface Gateway {
  call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>>;
}

/** What the executor needs from the PR itself (never from the client). Cached 30 s per PR. */
export type BoundPr = {
  nodeId: string;
  headRepo: { owner: string; repo: string };
  headRef: string; // '' when the branch has been deleted
  headOid: string;
  baseOid: string;
  viewerDidAuthor: boolean;
};

export type UpstreamRequest = {
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
};

/** A response already read by the caller. `body` is parsed JSON, or the HTML text for renderMarkdown. */
export type UpstreamResponse = { status: number; headers: Headers; body: unknown };

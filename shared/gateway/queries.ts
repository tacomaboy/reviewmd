// The only GraphQL text Review-MD ever sends. Nothing else may build a query string:
// the client names an operation, the gateway sends the constant below with validated variables.
// Bodies are exactly `{ query: RMD_<name>, variables }`.

export const RMD_getViewer = `query RmdGetViewer {
  viewer { login databaseId avatarUrl }
}`;

// Also serves bindPr: headRefName / headRepository are read here, never taken from the client.
export const RMD_getPullRequest = `query RmdGetPullRequest($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    isArchived
    pullRequest(number: $number) {
      id title state isDraft locked isCrossRepository viewerDidAuthor
      headRefName headRefOid baseRefOid
      headRef { id }
      headRepository { name owner { login } }
      author { login }
      reviews(last: 30) { nodes { author { login } } }
      reviewRequests(first: 30) { nodes { requestedReviewer { __typename ... on User { login } } } }
      comments(last: 30) { nodes { author { login } } }
      assignees(first: 20) { nodes { login } }
    }
  }
}`;

export const RMD_resolvePath = `query RmdResolvePath($owner: String!, $repo: String!, $expression: String!) {
  repository(owner: $owner, name: $repo) {
    object(expression: $expression) {
      __typename
      ... on Tree {
        entries { name mode type oid object { ... on Blob { byteSize } } }
      }
    }
  }
}`;

export const RMD_listThreads = `query RmdListThreads($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid
      reviewThreads(first: 50, after: $after) {
        pageInfo { endCursor hasNextPage }
        nodes {
          id path subjectType line startLine originalLine diffSide startDiffSide
          isResolved isOutdated viewerCanResolve viewerCanUnresolve viewerCanReply
          firstComment: comments(first: 1) {
            nodes {
              id fullDatabaseId author { login avatarUrl } authorAssociation body bodyHTML
              createdAt updatedAt state editor { login }
            }
          }
          comments(last: 100) {
            totalCount
            nodes {
              id fullDatabaseId author { login avatarUrl } authorAssociation body bodyHTML
              createdAt updatedAt state editor { login }
            }
          }
        }
      }
    }
  }
}`;

export const RMD_pollPr = `query RmdPollPr($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      headRefOid updatedAt
      reviewThreads(first: 100) {
        nodes {
          id isResolved
          commentCount: comments { totalCount }
          lastComment: comments(last: 1) { nodes { updatedAt } }
        }
      }
    }
  }
}`;

export const RMD_getPendingReview = `query RmdGetPendingReview($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviews(states: PENDING, first: 5) {
        nodes { id viewerDidAuthor commit { oid } comments { totalCount } }
      }
    }
  }
}`;

export const RMD_createPendingReview = `mutation RmdCreatePendingReview($prId: ID!, $commitOid: GitObjectID!) {
  addPullRequestReview(input: { pullRequestId: $prId, commitOID: $commitOid }) {
    pullRequestReview { id }
  }
}`;

export const RMD_addDraftThread = `mutation RmdAddDraftThread($reviewId: ID!, $path: String!, $body: String!, $subjectType: PullRequestReviewThreadSubjectType!, $line: Int, $startLine: Int, $side: DiffSide, $startSide: DiffSide) {
  addPullRequestReviewThread(input: {
    pullRequestReviewId: $reviewId, path: $path, body: $body, subjectType: $subjectType,
    line: $line, startLine: $startLine, side: $side, startSide: $startSide
  }) {
    thread { id comments(first: 1) { nodes { id } } }
  }
}`;

export const RMD_replyToThread = `mutation RmdReplyToThread($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id state }
  }
}`;

export const RMD_updateDraft = `mutation RmdUpdateDraft($commentId: ID!, $body: String!) {
  updatePullRequestReviewComment(input: { pullRequestReviewCommentId: $commentId, body: $body }) {
    pullRequestReviewComment { id }
  }
}`;

export const RMD_deleteDraft = `mutation RmdDeleteDraft($commentId: ID!) {
  deletePullRequestReviewComment(input: { id: $commentId }) {
    clientMutationId
  }
}`;

export const RMD_submitReview = `mutation RmdSubmitReview($reviewId: ID!, $event: PullRequestReviewEvent!, $body: String!) {
  submitPullRequestReview(input: { pullRequestReviewId: $reviewId, event: $event, body: $body }) {
    pullRequestReview { state }
  }
}`;

export const RMD_discardReview = `mutation RmdDiscardReview($reviewId: ID!) {
  deletePullRequestReview(input: { pullRequestReviewId: $reviewId }) {
    pullRequestReview { id }
  }
}`;

export const RMD_resolveThread = `mutation RmdResolveThread($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { isResolved }
  }
}`;

export const RMD_unresolveThread = `mutation RmdUnresolveThread($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) {
    thread { isResolved }
  }
}`;

export const RMD_searchMentionable = `query RmdSearchMentionable($owner: String!, $repo: String!, $query: String) {
  repository(owner: $owner, name: $repo) {
    assignableUsers(first: 20, query: $query) {
      nodes { login name avatarUrl }
    }
  }
}`;

export const RMD_getWriteAccess = `query RmdGetWriteAccess($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    viewerPermission
    pullRequest(number: $number) {
      viewerCanEditFiles
      headRef { refUpdateRule { viewerCanPush } }
    }
  }
}`;

// Ownership check for write ops (not an OpName: it backs the "Own" rule, not a client operation).
// The PR is read in the same query so the comparison survives repository renames.
export const RMD_node = `query RmdNode($id: ID!, $owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) { id }
  }
  node(id: $id) {
    __typename
    ... on PullRequestReviewThread { pullRequest { id } }
    ... on PullRequestReview { viewerDidAuthor state pullRequest { id } }
    ... on PullRequestReviewComment { viewerDidAuthor state pullRequest { id } }
  }
}`;

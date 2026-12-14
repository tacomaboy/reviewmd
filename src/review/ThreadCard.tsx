import { Fragment, memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Comment, Gateway, PrRef } from '../../shared/gateway/types';
import { encodeAnchorComment, parseReviewMdMeta } from '../../shared/metadata';
import { EXTERNAL_REL } from '../doc/links';
import { imagePlaceholderText } from '../doc/renderer/nodes/image';
import { sanitizeHtml } from '../doc/sanitize';
import { commentTableSlots, type TableBudget } from './comment-tables';
import { Composer } from './Composer';
import { editableText } from './drafts';
import { keepText, MAY_HAVE_SAVED_NOTE, useKeptRestore, type Kept, type KeptScope } from './kept-text';
import type { Placement, ReviewComment } from './threads';

const associations = new Map([
  ['OWNER', 'Owner'], ['MEMBER', 'Member'], ['COLLABORATOR', 'Collaborator'], ['CONTRIBUTOR', 'Contributor'],
  ['FIRST_TIME_CONTRIBUTOR', 'First-time contributor'], ['FIRST_TIMER', 'New to GitHub'],
]);
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function Author({ comment }: { comment: Comment }) {
  const { author, association, createdAt, editor } = comment;
  const date = new Date(createdAt);
  const time = Number.isFinite(date.getTime()) ? dateFormat.format(date) : createdAt;
  return <>
    <strong>{author?.login ?? 'Deleted user'}</strong>{' '}
    {associations.get(association)}{' '}
    {time && <time>{time}</time>}{' '}
    {editor && editor !== author?.login && <span>edited by {editor}</span>}
  </>;
}

export type CardBodies = {
  observe(card: HTMLElement, reveal: () => void): () => void;
  enqueue(card: HTMLElement, draw: () => void): () => void;
  /** R294: the grid slots the page's comment bodies share. */
  tables: TableBudget;
};

export type CommentActions = {
  gateway: Gateway;
  pr: PrRef;
  participants: string[];
  hasPending: boolean;
  searchMentionable(query: string): Promise<string[] | null>;
  refreshThreads(): void;
  /** F-15: where replies and draft edits being written are kept, so they survive a reload. */
  keep?: KeptScope;
};

const COMMENT_LIMIT = 65_536;
const DRAFT_SENT_MESSAGE = 'This comment was already sent with a review.';

export type UnsavedEdit = { id: number; text: string };

export function UnsavedEditField({ text, onDismiss }: { text: string; onDismiss(): void }) {
  return <div className="rmd-draft-actions">
    <textarea aria-label="Your unsaved edit" readOnly value={text} autoFocus />
    <button type="button" onClick={onDismiss}>Dismiss</button>
  </div>;
}

function DraftControls({ comment, thread, actions, setConflict, keepEdit, focusHeader, onDeleted }: {
  comment: ReviewComment; thread: Placement['thread']; actions: CommentActions; setConflict(conflict: boolean): void;
  keepEdit(text: string): void; focusHeader(): void; onDeleted(): void;
}) {
  // `restored`: the edit's text kept from before a reload (F-15).
  const [editing, setEditing] = useState<{ restored?: Kept } | null>(null);
  const editSlot = `edit:${comment.id}`;
  useKeptRestore(actions.keep, editSlot, (kept) => setEditing((current) => current ?? { restored: kept }));
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remove = useRef<HTMLButtonElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  const inFlight = useRef(false);
  useEffect(() => { if (confirming) keep.current?.focus(); }, [confirming]);

  function closeConfirm() {
    setConfirming(false);
    remove.current?.focus();
  }

  async function deleteComment() {
    if (inFlight.current) return;
    inFlight.current = true;
    setDeleting(true);
    setError(null);
    try {
      const result = await actions.gateway.call({ op: 'deleteDraft', pr: actions.pr, vars: { commentId: comment.id } });
      if (result.ok) {
        setConfirming(false);
        onDeleted();
        actions.refreshThreads();
      } else if (result.error.code === 'conflict') {
        setConfirming(false);
        setConflict(true);
        focusHeader();
        actions.refreshThreads();
      } else {
        setError(result.error.message);
      }
    } catch {
      setError('Could not delete this draft. Try again.');
    } finally {
      inFlight.current = false;
      setDeleting(false);
    }
  }

  let editor;
  if (editing) {
    const parsed = thread.comments[0] === comment ? parseReviewMdMeta(comment.body, thread.path) : null;
    const meta = parsed?.kind === 'anchor' ? parsed.meta : null;
    const visibleQuote = thread.subjectType === 'FILE';
    const initialText = editableText(comment.body, meta, visibleQuote);
    const encode = (text: string) => meta && initialText !== comment.body ? encodeAnchorComment(text, meta, { visibleQuote }) : text;
    const { keep: scope } = actions;
    editor = <Composer kind="edit" initialText={editing.restored?.text ?? initialText} focusOnOpen={!editing.restored}
      keep={scope && ((text, state) => keepText(scope, editSlot, state, { text }))} hasPending={actions.hasPending} participants={actions.participants}
      searchMentionable={actions.searchMentionable} tooLong={(text) => {
        try { return encode(text).length > COMMENT_LIMIT; } catch { return true; }
      }} submit={async (text, signal) => {
        const result = await actions.gateway.call({ op: 'updateDraft', pr: actions.pr, vars: { commentId: comment.id, body: encode(text) } }, { signal });
        if (!result.ok) {
          if (result.error.code !== 'conflict') return { ok: false, message: result.error.message };
          setEditing((current) => current === editing ? null : current);
          keepEdit(text);
          actions.refreshThreads();
          return { ok: false, message: '' };
        }
        actions.refreshThreads();
        return { ok: true };
      }} onCancel={() => setEditing(null)} onDone={() => setEditing(null)} focusFallback={focusHeader} />;
  }

  return <div className="rmd-draft-actions">
    {!comment.bodyOmitted && <button type="button" aria-expanded={editing !== null} disabled={confirming} onClick={(event) => {
      event.currentTarget.focus();
      setConflict(false);
      setEditing({});
    }}>Edit</button>}
    <button type="button" aria-expanded={confirming} disabled={editing !== null} ref={remove} onClick={() => {
      setConflict(false);
      setError(null);
      setConfirming(true);
    }}>Delete</button>
    {editor}
    {confirming && <div onKeyDown={(event) => {
      if (event.key === 'Escape' && !deleting) { event.stopPropagation(); closeConfirm(); }
    }}>
      <p>Delete this draft?</p>
      <button type="button" disabled={deleting} onClick={() => void deleteComment()}>{deleting ? 'Saving…' : 'Delete'}</button>
      <button type="button" disabled={deleting} ref={keep} onClick={closeConfirm}>Keep</button>
      {error && <p role="alert">{error}</p>}
    </div>}
  </div>;
}

function ReplyComposer({ actions, threadId, restored, close, focusHeader }: {
  actions: CommentActions; threadId: string; restored: Kept | null; close(): void; focusHeader(): void;
}) {
  const { gateway, pr } = actions;
  const { owner, repo, number } = pr;
  const [checked, setChecked] = useState<boolean | null>(null);
  const session = useRef<{ active: boolean; submitting: boolean } | null>(null);
  const hasPending = checked ?? actions.hasPending;

  useEffect(() => {
    const opening = { active: true, submitting: false };
    session.current = opening;
    void gateway.call({ op: 'getPendingReview', pr: { owner, repo, number }, vars: {} }).then((result) => {
      if (opening.active && !opening.submitting && result.ok) setChecked(result.data !== null);
    }).catch(() => { /* The page's pending state supplies the hint until a read succeeds. */ });
    return () => { opening.active = false; };
  }, [gateway, owner, repo, number]);

  const { keep: scope } = actions;
  return <Composer kind="reply" hasPending={hasPending} participants={actions.participants}
    initialText={restored?.text} focusOnOpen={!restored} note={restored?.sending ? MAY_HAVE_SAVED_NOTE : undefined}
    keep={scope && ((text, state) => keepText(scope, `reply:${threadId}`, state, { text }))}
    searchMentionable={actions.searchMentionable} tooLong={(text) => text.length > COMMENT_LIMIT} submit={async (body, signal) => {
      const opened = session.current;
      if (!opened?.active) return { ok: false, message: '' };
      opened.submitting = true;
      setChecked(hasPending);
      const result = await gateway.call({ op: 'replyToThread', pr, vars: { threadId, body, expectedPending: hasPending } }, { signal });
      if (result.ok) {
        actions.refreshThreads();
        return { ok: true };
      }
      if (result.error.code !== 'conflict' || !opened.active) return { ok: false, message: result.error.message };
      const pending = await gateway.call({ op: 'getPendingReview', pr, vars: {} }).catch(() => null);
      if (!opened.active) return { ok: false, message: '' };
      if (!pending?.ok) return { ok: false, message: result.error.message };
      const pendingNow = pending.data !== null;
      if (pendingNow === hasPending) return { ok: false, message: result.error.message };
      setChecked(pendingNow);
      return { ok: false, message: pendingNow
        ? 'This reply would now be sent with your review. Press Reply again to add it.'
        : 'This reply would now post right away. Press Reply again to post it.' };
    }} onCancel={() => {
      if (session.current) session.current.active = false;
      close();
    }} onDone={close} focusFallback={focusHeader} />;
}

const CANNOT_RESOLVE = "Only the pull request's author and people with write access can resolve conversations.";

/** R192: Resolve and Unresolve act at once, outside the pending review. */
function ResolveControl({ actions, thread, onResolved }: { actions: CommentActions; thread: Placement['thread']; onResolved(): void }) {
  const { id, isResolved, viewerCanResolve, viewerCanUnresolve } = thread;
  const [busy, setBusy] = useState<'resolve' | 'unresolve' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const allowed = isResolved ? viewerCanUnresolve : viewerCanResolve;

  async function toggle() {
    if (inFlight.current) return;
    inFlight.current = true;
    const resolve = !isResolved;
    setBusy(resolve ? 'resolve' : 'unresolve');
    setError(null);
    try {
      const result = resolve
        ? await actions.gateway.call({ op: 'resolveThread', pr: actions.pr, vars: { threadId: id } })
        : await actions.gateway.call({ op: 'unresolveThread', pr: actions.pr, vars: { threadId: id } });
      if (result.ok) {
        if (resolve) onResolved();
        actions.refreshThreads();
      } else {
        setError(result.error.message);
      }
    } catch {
      setError(resolve ? 'Could not resolve this conversation. Try again.' : 'Could not unresolve this conversation. Try again.');
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  if (!allowed && busy === null) return <p className="muted">{CANNOT_RESOLVE}</p>;
  // One button whose label follows the state, so focus stays on it when the card stays in view.
  return <>
    <button type="button" className="rmd-thread-earlier" aria-disabled={busy !== null || undefined} onClick={() => void toggle()}>
      {busy === 'resolve' ? 'Resolving…' : busy === 'unresolve' ? 'Unresolving…' : isResolved ? 'Unresolve' : 'Resolve'}
    </button>
    {error && <p role="alert">{error}</p>}
  </>;
}

/**
 * H3 (R272): a comment's HTML is sanitized on the main thread, one comment at a time, and the cost grows with its tags,
 * faster than linearly when they nest. GitHub caps a comment at 65,536 characters, which can still come back as over
 * 20,000 nested tags (about 1.3 s for one comment in Chromium here). A comment with more tags than this is shown as its
 * text, as when its HTML cannot be shown; at this many, the slowest shape measured took 65-70 ms.
 */
export const MAX_COMMENT_TAGS = 4_096;

/** Whether `html` has more than MAX_COMMENT_TAGS tags (every tag starts with `<`); stops counting past the cap. */
function overTagCap(html: string): boolean {
  let tags = 0;
  for (let i = html.indexOf('<'); i !== -1; i = html.indexOf('<', i + 1)) if (++tags > MAX_COMMENT_TAGS) return true;
  return false;
}

/** A comment on GitHub: its place on the pull request page (which shows it even where the files page hides it, as
 * when it is outdated), or the pull request's files page when GitHub's number for it was not read. */
function onGitHub(prUrl: string, comment: ReviewComment | undefined): string {
  return comment?.fullDatabaseId ? `${prUrl}#discussion_r${comment.fullDatabaseId}` : `${prUrl}/files`;
}

function Body({ comment, prUrl, schedule, tables, first }: {
  comment: ReviewComment; prUrl: string; schedule: (draw: () => void) => () => void; tables: TableBudget | undefined; first?: boolean;
}) {
  const body = useRef<HTMLDivElement>(null);
  // R294: the grid slots of the tables this body has on the page, given back when they leave it.
  const held = useRef(0);
  const release = useCallback(() => {
    tables?.give(held.current);
    held.current = 0;
  }, [tables]);
  useEffect(() => release, [release]);
  useEffect(() => {
    if (comment.bodyOmitted) {
      release(); // the body element is gone: the note about the comment's length stands in its place
      return;
    }
    return schedule(() => {
      const el = body.current;
      if (!el) return;
      let html = overTagCap(comment.bodyHtml) ? null : sanitizeHtml(comment.bodyHtml);
      // R294: a body whose tables pass what is left of the page's budget is shown as its text, as one past the tag cap.
      // What this body held is given back first: the drawing below replaces it, before the page lays anything out.
      release();
      const slots = html === null ? 0 : commentTableSlots(html);
      if (slots > 0) {
        if (tables?.take(slots)) held.current = slots;
        else html = null;
      }
      for (const img of html?.querySelectorAll('img') ?? []) {
        img.replaceWith(document.createTextNode(imagePlaceholderText(img.getAttribute('alt') ?? '')));
      }
      // F-9: a card is narrow, and sizes written for GitHub's wide column only push its content out (the stylesheet
      // confines whatever is left to the card); alignment stays.
      for (const el of html?.querySelectorAll('[width], [height]') ?? []) {
        el.removeAttribute('width');
        el.removeAttribute('height');
      }
      el.replaceChildren(html ?? document.createTextNode(comment.body));
      el.dataset.body = html === null ? 'plain' : 'html';
    });
  }, [comment, schedule, release, tables]);
  return <>
    {!first && <div className="rmd-comment-author"><Author comment={comment} /></div>}
    {comment.bodyOmitted ? <div className="rmd-comment-body" key="omitted">
      This comment is too long for Review-MD to show. <a href={onGitHub(prUrl, comment)} target="_blank" rel={EXTERNAL_REL}>Open on GitHub</a>
    </div> : <div className="rmd-comment-body" key="body" ref={body}>{first ? 'Loading comment…' : null}</div>}
  </>;
}

export const ThreadCard = memo(function ThreadCard({ placement, prUrl, active, lineLabel, bodies, onSelect, actions, onDraftDeleted,
  unsavedEdits, onKeepEdit, onDismissEdit }: {
  placement: Placement;
  prUrl: string;
  active?: boolean;
  lineLabel?: string;
  bodies?: CardBodies;
  onSelect: (id: string) => void;
  actions?: CommentActions;
  onDraftDeleted?: (id: string, header: HTMLButtonElement) => void;
  unsavedEdits?: readonly UnsavedEdit[];
  onKeepEdit: (threadId: string, text: string) => void;
  onDismissEdit: (threadId: string, editId: number) => void;
}) {
  const { id, comments, isResolved, skippedReplies = 0 } = placement.thread;
  const first = comments[0];
  const earlier = Math.max(0, comments.length - 4);
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  // `true` when opened here; the kept text when restored after a reload (F-15).
  const [replying, setReplying] = useState<boolean | Kept>(false);
  useKeptRestore(actions?.keep, `reply:${id}`, (kept) => setReplying((current) => current === false ? kept : current));
  const [draftConflict, setDraftConflict] = useState(false);
  const card = useRef<HTMLElement>(null);
  const header = useRef<HTMLButtonElement>(null);
  const schedule = useCallback((draw: () => void) => {
    if (bodies && card.current) return bodies.enqueue(card.current, draw);
    return () => {};
  }, [bodies]);
  useEffect(() => {
    const el = card.current;
    if (el) return bodies?.observe(el, () => setReady(true));
  }, [bodies]);
  const focusHeader = () => header.current?.focus();
  const onDeleted = () => {
    if (header.current) {
      focusHeader();
      onDraftDeleted?.(id, header.current);
    }
  };
  const draft = (comment: ReviewComment) => actions && comment.state === 'PENDING' && <DraftControls comment={comment} thread={placement.thread}
    actions={actions} setConflict={setDraftConflict} keepEdit={(text) => onKeepEdit(id, text)} focusHeader={focusHeader} onDeleted={onDeleted} />;

  return (
    <article ref={card} className="rmd-thread" data-review-card={id} onClick={(event) => {
      if (event.target instanceof Element && !event.target.closest('a, button, form, .rmd-draft-actions')) onSelect(id);
    }}>
      <button type="button" ref={header} className="rmd-thread-header" aria-current={active ? 'true' : undefined} onClick={() => onSelect(id)}>
        {first ? <Author comment={first} /> : 'Comment'}
        {first?.state === 'PENDING' && <span className="rmd-thread-state">Draft</span>}
        {placement.kind === 'outdated' && <span className="rmd-thread-state">Outdated</span>}
        {isResolved && <span className="rmd-thread-state">Resolved</span>}
        {lineLabel && <span className="rmd-thread-state">{lineLabel}</span>}
      </button>
      {first && (ready ? <>
        <Fragment key={first.id}>
          <Body comment={first} prUrl={prUrl} schedule={schedule} tables={bodies?.tables} first />
          {draft(first)}
        </Fragment>
        {skippedReplies > 0 && <p className="rmd-thread-skipped">
          {skippedReplies} older {skippedReplies === 1 ? "reply isn't" : "replies aren't"} shown here. <a href={onGitHub(prUrl, first)} target="_blank" rel={EXTERNAL_REL}>Open on GitHub</a>
        </p>}
        {earlier > 0 && <button type="button" className="rmd-thread-earlier" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Hide earlier replies' : `Show ${earlier} earlier ${earlier === 1 ? 'reply' : 'replies'}`}
        </button>}
        {comments.slice(expanded ? 1 : earlier + 1).map((reply) => <div className="rmd-thread-reply" key={reply.id}>
          <Body comment={reply} prUrl={prUrl} schedule={schedule} tables={bodies?.tables} />
          {draft(reply)}
        </div>)}
      </> : <div className="rmd-comment-body">Loading comment…</div>)}
      {(draftConflict || unsavedEdits) && <p role="alert">{DRAFT_SENT_MESSAGE}</p>}
      {unsavedEdits?.map((edit) => <UnsavedEditField key={edit.id} text={edit.text} onDismiss={() => onDismissEdit(id, edit.id)} />)}
      {ready && actions && placement.thread.viewerCanReply && <>
        <button type="button" className="rmd-thread-earlier" aria-expanded={replying !== false} onClick={(event) => {
          event.currentTarget.focus();
          setReplying(true);
        }}>Reply</button>
        {replying !== false && <ReplyComposer actions={actions} threadId={id} restored={replying === true ? null : replying}
          close={() => setReplying(false)} focusHeader={focusHeader} />}
      </>}
      {ready && actions && <ResolveControl actions={actions} thread={placement.thread} onResolved={() => {
        // Show resolved off hides the card: the Margin then moves focus on, as after a deleted draft.
        if (header.current) onDraftDeleted?.(id, header.current);
      }} />}
    </article>
  );
});

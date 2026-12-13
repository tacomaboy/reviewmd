import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Comment } from '../../shared/gateway/types';
import { EXTERNAL_REL } from '../doc/links';
import { imagePlaceholderText } from '../doc/renderer/nodes/image';
import { sanitizeHtml } from '../doc/sanitize';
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
};

function Body({ comment, prUrl, schedule, first }: { comment: ReviewComment; prUrl: string; schedule: (draw: () => void) => () => void; first?: boolean }) {
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (comment.bodyOmitted) return;
    return schedule(() => {
      const el = body.current;
      if (!el) return;
      const html = sanitizeHtml(comment.bodyHtml);
      for (const img of html?.querySelectorAll('img') ?? []) {
        img.replaceWith(document.createTextNode(imagePlaceholderText(img.getAttribute('alt') ?? '')));
      }
      el.replaceChildren(html ?? document.createTextNode(comment.body));
    });
  }, [comment, schedule]);
  return <>
    {!first && <div className="rmd-comment-author"><Author comment={comment} /></div>}
    {comment.bodyOmitted ? <div className="rmd-comment-body" key="omitted">
      This comment is too long for Review-MD to show. <a href={`${prUrl}/files`} target="_blank" rel={EXTERNAL_REL}>Open on GitHub</a>
    </div> : <div className="rmd-comment-body" key="body" ref={body}>{first ? 'Loading comment…' : null}</div>}
  </>;
}

export const ThreadCard = memo(function ThreadCard({ placement, prUrl, active, lineLabel, bodies, onSelect }: {
  placement: Placement;
  prUrl: string;
  active?: boolean;
  lineLabel?: string;
  bodies?: CardBodies;
  onSelect: (id: string) => void;
}) {
  const { id, comments, isResolved } = placement.thread;
  const first = comments[0];
  const earlier = Math.max(0, comments.length - 4);
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const card = useRef<HTMLElement>(null);
  const schedule = useCallback((draw: () => void) => {
    if (bodies && card.current) return bodies.enqueue(card.current, draw);
    return () => {};
  }, [bodies]);
  useEffect(() => {
    const el = card.current;
    if (el) return bodies?.observe(el, () => setReady(true));
  }, [bodies]);

  return (
    <article ref={card} className="rmd-thread" data-review-card={id} onClick={(event) => {
      if (event.target instanceof Element && !event.target.closest('a, button')) onSelect(id);
    }}>
      <button type="button" className="rmd-thread-header" aria-current={active ? 'true' : undefined} onClick={() => onSelect(id)}>
        {first ? <Author comment={first} /> : 'Comment'}
        {first?.state === 'PENDING' && <span className="rmd-thread-state">Draft</span>}
        {placement.kind === 'outdated' && <span className="rmd-thread-state">Outdated</span>}
        {isResolved && <span className="rmd-thread-state">Resolved</span>}
        {lineLabel && <span className="rmd-thread-state">{lineLabel}</span>}
      </button>
      {first && (ready ? <>
        <Body key={first.id} comment={first} prUrl={prUrl} schedule={schedule} first />
        {earlier > 0 && <button type="button" className="rmd-thread-earlier" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Hide earlier replies' : `Show ${earlier} earlier ${earlier === 1 ? 'reply' : 'replies'}`}
        </button>}
        {comments.slice(expanded ? 1 : earlier + 1).map((reply) => <div className="rmd-thread-reply" key={reply.id}><Body comment={reply} prUrl={prUrl} schedule={schedule} /></div>)}
      </> : <div className="rmd-comment-body">Loading comment…</div>)}
    </article>
  );
});

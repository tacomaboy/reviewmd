import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EXTERNAL_REL } from '../doc/links';
import { getPrefs, setPrefs, type UserKey } from '../storage/prefs';
import { makeEarmark, threadLines } from './earmarks';
import { layoutCards, orderByPosition } from './layout';
import { tableBudget } from './comment-tables';
import { ThreadCard, UnsavedEditField, type CardBodies, type CommentActions, type UnsavedEdit } from './ThreadCard';
import { commentTotal, type Placement } from './threads';

export function useShowResolved(userKey?: UserKey | null) {
  const [prefs, set] = useState(() => ({ userKey, value: userKey ? getPrefs(userKey).showResolved : false }));
  const showResolved = prefs.userKey === userKey ? prefs.value : userKey ? getPrefs(userKey).showResolved : false;
  const update = (value: boolean) => {
    set({ userKey, value });
    if (userKey) setPrefs(userKey, { showResolved: value });
  };
  return [showResolved, update] as const;
}

const BODY_SLICE_MS = 8;
/** Sorts after every real line (orderByPosition reads positions as unsigned 32-bit numbers). */
const LAST = 0x7fffffff;

function cardBodies() {
  type Card = { reveal: () => void; near: boolean; revealed: boolean; jobs: Set<() => void> };
  const cards = new Map<HTMLElement, Card>();
  const pending = new Set<() => void>();
  let observer: IntersectionObserver | undefined;
  let frame: number | null = null;
  const schedule = () => {
    if (frame !== null || pending.size === 0) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      const deadline = performance.now() + BODY_SLICE_MS;
      for (const job of pending) {
        pending.delete(job);
        job();
        // The sanitizer is synchronous. Check the deadline between bodies and yield before starting another.
        if (performance.now() >= deadline) break;
      }
      schedule();
    });
  };
  const attach = () => {
    let height = -1;
    const observe = () => {
      if (height === window.innerHeight) return;
      height = window.innerHeight;
      observer?.disconnect();
      if (typeof IntersectionObserver === 'undefined') return;
      observer = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const card = cards.get(entry.target as HTMLElement);
          if (!card) continue;
          card.near = entry.isIntersecting;
          if (card.near && !card.revealed) {
            card.revealed = true;
            card.reveal();
          }
          for (const job of card.jobs) {
            if (card.near) pending.add(job);
            else pending.delete(job);
          }
        }
        schedule();
      }, { rootMargin: `${height}px 0px` });
      for (const el of cards.keys()) observer.observe(el);
    };
    observe();
    window.addEventListener('resize', observe);
    return () => {
      window.removeEventListener('resize', observe);
      observer?.disconnect();
      observer = undefined;
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      pending.clear();
    };
  };
  const bodies: CardBodies = {
    observe(el, reveal) {
      const card: Card = { near: false, revealed: false, reveal, jobs: new Set() };
      cards.set(el, card);
      observer?.observe(el);
      return () => {
        observer?.unobserve(el);
        for (const job of card.jobs) pending.delete(job);
        cards.delete(el);
      };
    },
    enqueue(el, draw) {
      const card = cards.get(el);
      if (!card) return () => {};
      const job = () => { card.jobs.delete(job); draw(); };
      card.jobs.add(job);
      if (card.near) { pending.add(job); schedule(); }
      return () => { pending.delete(job); card.jobs.delete(job); };
    },
    tables: tableBudget(),
  };
  return { attach, bodies };
}

export type ReviewGeometry = {
  host: HTMLElement;
  readTops(positions: ReadonlySet<number>): ReadonlyMap<number, number>;
  scrollTo(pos: number): void;
};

type MarginProps = {
  placements: readonly Placement[] | null;
  prUrl: string;
  showResolved: boolean;
  onShowResolved(value: boolean): void;
  active: string | null;
  onActive(id: string): void;
  actions?: CommentActions;
  anchors?: ReadonlyMap<string, number>;
  geometry?: ReviewGeometry;
  onShowSource?: () => void;
  toolbar?: ReactNode;
  children: ReactNode;
};

function GroupEarmark({ kind, count }: { kind: 'file' | 'grey'; count: number }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { host.current?.replaceChildren(makeEarmark(kind, count)); }, [kind, count]);
  return <span ref={host} />;
}

export function reviewShortcut(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || event.isComposing) return false;
  const target = event.composedPath().find((node) => node instanceof HTMLElement);
  if (!(target instanceof HTMLElement)) return true;
  const editable = target.closest('[contenteditable]')?.getAttribute('contenteditable');
  return !target.closest('input, textarea, select') && !target.isContentEditable && (editable == null || editable === 'false');
}

export function Margin({ placements, prUrl, showResolved, onShowResolved, active, onActive, actions, anchors, geometry, onShowSource, toolbar, children }: MarginProps) {
  const bodyQueue = useMemo(cardBodies, []);
  const margin = useRef<HTMLElement>(null);
  const groups = useRef<HTMLDivElement>(null);
  const stack = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const fileHeading = useRef<HTMLHeadingElement>(null);
  const unplacedHeading = useId();
  const unsavedHeading = useId();
  const newerHeading = useId();
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const orderedCards = useRef<readonly Placement[]>([]);
  const pendingCardFocus = useRef<{ id: string; header: HTMLButtonElement; following: string[] } | null>(null);
  const [unsavedEdits, setUnsavedEdits] = useState(() => new Map<string, UnsavedEdit[]>());
  const nextEdit = useRef(0);
  const ordered = useMemo(() => {
    const file: Placement[] = [];
    const outdated: Placement[] = [];
    const newer: Placement[] = [];
    const retained: Placement[] = [];
    const inline: { placement: Placement; pos: number }[] = [];
    const unplaced: { placement: Placement; start: number; end: number; known: boolean }[] = [];
    const missing = new Map(unsavedEdits);
    for (const p of placements ?? []) {
      const id = p.thread.id;
      const hasEdit = missing.delete(id);
      const hidden = !showResolved && p.thread.isResolved;
      if (hidden && !hasEdit) continue;
      if (p.kind === 'file') file.push(p);
      else if (p.kind === 'outdated') outdated.push(p);
      else if (p.kind === 'newer') newer.push(p);
      else {
        const pos = anchors?.get(id);
        if (pos !== undefined) inline.push({ placement: p, pos });
        else if (hasEdit && (hidden || !anchors)) retained.push(p);
        else if (anchors) {
          // A file comment on a changed file whose text has not been found yet has no line to name (F-39): listed last.
          const lines = threadLines(p);
          unplaced.push(lines ? { placement: p, ...lines, known: true } : { placement: p, start: LAST, end: LAST, known: false });
        }
      }
    }
    const lines = orderByPosition(inline, (p) => p.pos);
    const unplacedLines = orderByPosition(unplaced, (p) => p.start);
    const positioned = file.concat(retained, lines.map((p) => p.placement));
    return {
      file, outdated, newer, unplaced: unplacedLines, positioned, missing,
      positions: new Set(lines.map((p) => p.pos)),
      cards: outdated.concat(newer, unplacedLines.map((p) => p.placement), positioned),
    };
  }, [placements, showResolved, anchors, unsavedEdits]);
  const rememberCardFocus = useCallback((id: string, header: HTMLButtonElement) => {
    const cards = orderedCards.current;
    const index = cards.findIndex((p) => p.thread.id === id);
    pendingCardFocus.current = { id, header, following: cards.slice(index + 1).map((p) => p.thread.id) };
  }, []);
  const keepEdit = useCallback((threadId: string, text: string) => {
    const edit = { id: nextEdit.current++, text };
    setUnsavedEdits((previous) => new Map(previous).set(threadId, [...(previous.get(threadId) ?? []), edit]));
  }, []);
  const dismissEdit = useCallback((threadId: string, editId: number) => {
    const header = buttons.current.get(threadId);
    if (header) {
      header.focus();
      rememberCardFocus(threadId, header);
    } else content.current?.focus();
    setUnsavedEdits((previous) => {
      const next = new Map(previous);
      const edits = next.get(threadId)?.filter((edit) => edit.id !== editId);
      if (edits?.length) next.set(threadId, edits);
      else next.delete(threadId);
      return next;
    });
  }, [rememberCardFocus]);

  useEffect(bodyQueue.attach, [bodyQueue]);
  useLayoutEffect(() => {
    orderedCards.current = ordered.cards;
    const cards = margin.current?.querySelectorAll<HTMLElement>('[data-review-card]') ?? [];
    buttons.current = new Map(Array.from(cards).flatMap((el) => {
      const button = el.querySelector<HTMLButtonElement>('.rmd-thread-header');
      return button ? [[el.dataset.reviewCard!, button] as const] : [];
    }));
    const previous = pendingCardFocus.current;
    pendingCardFocus.current = null;
    if (previous) {
      const header = buttons.current.get(previous.id);
      const focused = document.activeElement;
      if ((focused === previous.header || focused === document.body) && header !== previous.header) {
        const next = header ?? buttons.current.get(previous.following.find((id) => buttons.current.has(id)) ?? '');
        (next ?? content.current)?.focus();
      }
    }
    return () => buttons.current.clear();
  }, [ordered]);
  useLayoutEffect(() => {
    const well = stack.current;
    const doc = content.current;
    if (!well || !doc || ordered.positioned.length === 0) return;
    const elements = Array.from(well.querySelectorAll<HTMLElement>('[data-review-card]'));
    let frame: number | null = null;
    let live = true;
    const layout = () => {
      frame = null;
      const origin = well.getBoundingClientRect().top;
      const fileTop = fileHeading.current?.getBoundingClientRect().top ?? origin;
      const tops = ordered.positions.size ? geometry?.readTops(ordered.positions) : undefined;
      const heights = elements.map((el) => el.getBoundingClientRect().height);
      const items = ordered.positioned.map((p, i) => {
        const id = p.thread.id;
        const pos = anchors?.get(id);
        const anchor = p.kind === 'file' ? fileTop : (pos === undefined ? origin : tops?.get(pos) ?? origin);
        return { id, desiredTop: Math.max(0, anchor - origin), height: heights[i] };
      });
      const placed = layoutCards(items);
      // All geometry reads, including the last card, precede these writes.
      for (let i = 0; i < placed.length; i++) elements[i].style.top = `${placed[i].top}px`;
      const last = placed[placed.length - 1];
      well.style.height = `${last.top + items[items.length - 1].height}px`;
      well.dataset.positioned = '';
    };
    const schedule = () => { if (live && frame === null) frame = requestAnimationFrame(layout); };
    const resize = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(schedule);
    for (const el of elements) resize?.observe(el);
    resize?.observe(doc);
    if (groups.current) resize?.observe(groups.current);
    if (geometry) resize?.observe(geometry.host);
    doc.addEventListener('load', schedule, true);
    window.addEventListener('resize', schedule);
    void document.fonts?.ready.then(schedule);
    schedule();
    return () => {
      live = false;
      if (frame !== null) cancelAnimationFrame(frame);
      resize?.disconnect();
      doc.removeEventListener('load', schedule, true);
      window.removeEventListener('resize', schedule);
    };
  }, [ordered, anchors, geometry]);

  const select = useCallback((id: string, fromCard = false) => {
    const button = buttons.current.get(id);
    if (!button) return;
    onActive(id);
    button.focus({ preventScroll: true });
    const pos = anchors?.get(id);
    if (fromCard && pos !== undefined && geometry) geometry.scrollTo(pos);
    else if (fromCard && ordered.file.some((p) => p.thread.id === id)) fileHeading.current?.scrollIntoView({ block: 'nearest' });
    else if (!fromCard) button.scrollIntoView({ block: 'nearest' });
  }, [anchors, geometry, onActive, ordered]);
  const currentSelect = useRef(select);
  useLayoutEffect(() => { currentSelect.current = select; }, [select]);
  const selectCard = useCallback((id: string) => currentSelect.current(id, true), []);
  const current = ordered.cards.findIndex((p) => p.thread.id === active);
  const move = useCallback((step: number) => {
    const next = ordered.cards[current < 0 && step < 0 ? ordered.cards.length - 1 : current + step];
    if (next) select(next.thread.id);
  }, [current, ordered, select]);
  useEffect(() => {
    if (!ordered.cards.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (!reviewShortcut(event)) return;
      if (event.key === 'n' || event.key === 'p') {
        event.preventDefault();
        move(event.key === 'n' ? 1 : -1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ordered, move]);

  const fileCount = ordered.file.reduce((count, p) => count + commentTotal(p.thread), 0);
  const outdatedCount = ordered.outdated.reduce((count, p) => count + commentTotal(p.thread), 0);
  const withMargin = placements === null || placements.length > 0 || ordered.missing.size > 0;
  const renderCard = (p: Placement, lineLabel?: string) => <ThreadCard key={p.thread.id} placement={p} prUrl={prUrl} active={p.thread.id === active}
    lineLabel={lineLabel} bodies={bodyQueue.bodies} onSelect={selectCard} actions={actions} onDraftDeleted={rememberCardFocus}
    unsavedEdits={unsavedEdits.get(p.thread.id)} onKeepEdit={keepEdit} onDismissEdit={dismissEdit} />;
  return <>
    <div className="rmd-review-toolbar">
      {toolbar}
      {placements !== null && <div role="group" aria-label="Review comments" className="rmd-review-controls">
        <label><input type="checkbox" checked={showResolved} onChange={(e) => onShowResolved(e.target.checked)} /> Show resolved</label>
        {ordered.cards.length > 0 && <>
          <button type="button" aria-label="Previous comment" disabled={current === 0} onClick={() => move(-1)}>↑</button>
          <button type="button" aria-label="Next comment" disabled={current === ordered.cards.length - 1} onClick={() => move(1)}>↓</button>
        </>}
      </div>}
    </div>
    <div className={`rmd-review${withMargin ? ' rmd-with-margin' : ''}`}>
      <div className="rmd-review-document" tabIndex={-1} ref={content} onClick={(event) => {
        const hit = event.nativeEvent.composedPath().find((entry) => entry instanceof HTMLElement && (entry.dataset.thread !== undefined || entry.dataset.earmarkThread !== undefined));
        if (hit instanceof HTMLElement) {
          const id = hit.dataset.thread ?? hit.dataset.earmarkThread;
          if (id !== undefined) select(id);
        }
      }}>
        {ordered.file.length > 0 && <h3 ref={fileHeading} className="rmd-file-comments">
          <button type="button" onClick={() => select(ordered.file[0].thread.id)}><GroupEarmark kind="file" count={fileCount} /> File comments</button>
        </h3>}
        {children}
      </div>
      {withMargin && <aside aria-label="Review margin" className="rmd-margin" ref={margin}>
        {placements === null ? <p>Review-MD couldn't read this pull request's comments. <a href={prUrl} target="_blank" rel={EXTERNAL_REL}>Open the pull request on GitHub</a></p> : null}
        {(ordered.missing.size > 0 || ordered.outdated.length > 0 || ordered.newer.length > 0 || ordered.unplaced.length > 0) && <div ref={groups}>
          {ordered.missing.size > 0 && <section className="rmd-margin-group" aria-labelledby={unsavedHeading}>
            <h3 id={unsavedHeading}>Unsaved edits</h3>
            {Array.from(ordered.missing).flatMap(([threadId, edits]) => edits.map((edit) => (
              <UnsavedEditField key={edit.id} text={edit.text} onDismiss={() => dismissEdit(threadId, edit.id)} />
            )))}
          </section>}
          {ordered.outdated.length > 0 && <div className="rmd-margin-group">
            <h3><GroupEarmark kind="grey" count={outdatedCount} /> Outdated</h3>
            {ordered.outdated.map((p) => renderCard(p))}
          </div>}
          {ordered.newer.length > 0 && <section className="rmd-margin-group" aria-labelledby={newerHeading}>
            <h3 id={newerHeading}>On a newer version</h3>
            <p className="muted">These comments were written on a newer version of this file. Show the latest version to see them in place.</p>
            {ordered.newer.map((p) => renderCard(p))}
          </section>}
          {ordered.unplaced.length > 0 && <section className="rmd-margin-group" aria-labelledby={unplacedHeading}>
            <h3 id={unplacedHeading}>Comments on lines this view can't show</h3>
            {onShowSource && <button type="button" className="rmd-margin-source" onClick={onShowSource}>Show the source</button>}
            {ordered.unplaced.map(({ placement: p, start, end, known }) => renderCard(p, !known ? undefined : start === end ? `Line ${start}` : `Lines ${start}–${end}`))}
          </section>}
        </div>}
        {ordered.positioned.length > 0 && <div className="rmd-card-stack" ref={stack}>
          {ordered.positioned.map((p) => renderCard(p))}
        </div>}
      </aside>}
    </div>
  </>;
}

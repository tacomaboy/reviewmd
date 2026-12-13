import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { EXTERNAL_REL } from '../doc/links';
import { getPrefs, setPrefs, type UserKey } from '../storage/prefs';
import { makeEarmark, threadLines } from './earmarks';
import { layoutCards, orderByPosition } from './layout';
import { ThreadCard, type CardBodies } from './ThreadCard';
import type { Placement } from './threads';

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
  };
  return { attach, bodies };
}

export type ReviewGeometry = {
  host: HTMLElement;
  top(pos: number): number;
  scrollTo(pos: number): void;
};

type MarginProps = {
  placements: readonly Placement[] | null;
  prUrl: string;
  showResolved: boolean;
  onShowResolved(value: boolean): void;
  active: string | null;
  onActive(id: string): void;
  anchors?: ReadonlyMap<string, number>;
  geometry?: ReviewGeometry;
  toolbar?: ReactNode;
  children: ReactNode;
};

function GroupEarmark({ kind, count }: { kind: 'file' | 'grey'; count: number }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => { host.current?.replaceChildren(makeEarmark(kind, count)); }, [kind, count]);
  return <span ref={host} />;
}

function editing(event: KeyboardEvent): boolean {
  const target = event.composedPath().find((node) => node instanceof HTMLElement);
  if (!(target instanceof HTMLElement)) return false;
  const editable = target.closest('[contenteditable]')?.getAttribute('contenteditable');
  return !!target.closest('input, textarea, select') || target.isContentEditable || (editable != null && editable !== 'false');
}

export function Margin({ placements, prUrl, showResolved, onShowResolved, active, onActive, anchors, geometry, toolbar, children }: MarginProps) {
  const bodyQueue = useMemo(cardBodies, []);
  const stack = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const fileHeading = useRef<HTMLHeadingElement>(null);
  const outdatedHeading = useRef<HTMLHeadingElement>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const ordered = useMemo(() => {
    const file: Placement[] = [];
    const outdated: Placement[] = [];
    const inline: Placement[] = [];
    for (const p of placements ?? []) {
      if (!showResolved && p.thread.isResolved) continue;
      if (p.kind === 'file') file.push(p);
      else if (p.kind === 'outdated') outdated.push(p);
      else inline.push(p);
    }
    const lines = orderByPosition(inline, (p) => anchors?.get(p.thread.id) ?? threadLines(p)?.start ?? 0);
    return { file, outdated, cards: outdated.concat(file, lines) };
  }, [placements, showResolved, anchors]);

  useEffect(bodyQueue.attach, [bodyQueue]);
  useLayoutEffect(() => {
    const well = stack.current;
    const doc = content.current;
    if (!well || !doc || ordered.cards.length === 0) return;
    const elements = Array.from(well.querySelectorAll<HTMLElement>('[data-review-card]'));
    buttons.current = new Map(elements.flatMap((el) => {
      const button = el.querySelector<HTMLButtonElement>('.rmd-thread-header');
      return button ? [[el.dataset.reviewCard!, button] as const] : [];
    }));
    let frame: number | null = null;
    let live = true;
    const layout = () => {
      frame = null;
      const origin = well.getBoundingClientRect().top;
      const fileTop = fileHeading.current?.getBoundingClientRect().top ?? origin;
      const outdatedBottom = outdatedHeading.current?.getBoundingClientRect().bottom ?? origin;
      const tops = new Map<number, number>();
      const heights = elements.map((el) => el.getBoundingClientRect().height);
      const items = ordered.cards.map((p, i) => {
        const id = p.thread.id;
        const pos = anchors?.get(id);
        let anchor = p.kind === 'file' ? fileTop : p.kind === 'outdated' ? outdatedBottom + 8 : origin;
        if (pos !== undefined && geometry) {
          if (!tops.has(pos)) tops.set(pos, geometry.top(pos));
          anchor = tops.get(pos) ?? origin;
        }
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
      buttons.current.clear();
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
  const selectCard = useCallback((id: string) => select(id, true), [select]);
  const current = ordered.cards.findIndex((p) => p.thread.id === active);
  const move = useCallback((step: number) => {
    const next = ordered.cards[current < 0 && step < 0 ? ordered.cards.length - 1 : current + step];
    if (next) select(next.thread.id);
  }, [current, ordered, select]);
  useEffect(() => {
    if (!ordered.cards.length) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || editing(event)) return;
      if (event.key === 'n' || event.key === 'p') {
        event.preventDefault();
        move(event.key === 'n' ? 1 : -1);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [ordered, move]);

  const fileCount = ordered.file.length;
  const outdatedCount = ordered.outdated.length;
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
    <div className={`rmd-review${placements === null || placements.length > 0 ? ' rmd-with-margin' : ''}`}>
      <div className="rmd-review-document" ref={content} onClick={(event) => {
        const hit = event.nativeEvent.composedPath().find((entry) => entry instanceof HTMLElement && (entry.dataset.thread !== undefined || entry.dataset.earmarkThread !== undefined));
        if (hit instanceof HTMLElement) {
          const id = hit.dataset.thread ?? hit.dataset.earmarkThread;
          if (id !== undefined) select(id);
        }
      }}>
        {fileCount > 0 && <h3 ref={fileHeading} className="rmd-file-comments">
          <button type="button" onClick={() => select(ordered.file[0].thread.id)}><GroupEarmark kind="file" count={fileCount} /> File comments</button>
        </h3>}
        {children}
      </div>
      {(placements === null || placements.length > 0) && <aside aria-label="Review margin" className="rmd-margin">
        {placements === null ? <p>Review-MD couldn't read this pull request's comments. <a href={prUrl} target="_blank" rel={EXTERNAL_REL}>Open the pull request on GitHub</a></p> : null}
        {ordered.cards.length > 0 && <div className="rmd-card-stack" ref={stack}>
          {outdatedCount > 0 && <h3 className="rmd-outdated-comments" ref={outdatedHeading}><GroupEarmark kind="grey" count={outdatedCount} /> Outdated</h3>}
          {ordered.cards.map((p) => <ThreadCard key={p.thread.id} placement={p} active={p.thread.id === active} bodies={bodyQueue.bodies} onSelect={selectCard} />)}
        </div>}
      </aside>}
    </div>
  </>;
}

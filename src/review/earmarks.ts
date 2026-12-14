import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { RangeSet } from '@codemirror/state';
import { Decoration as SourceDecoration, GutterMarker, type DecorationSet as SourceDecorations } from '@codemirror/view';
import { lineOfOffset, type SourceInfo } from '../doc/source';
import { sourcePosition } from '../doc/source-state';
import { lineAnchorPos, lineToPos, locateQuoteMatch, posToLine, type QuoteBudget, type SourceMap } from '../doc/sourcemap';
import type { AnchorQuote } from '../../shared/metadata';
import { orderByPosition } from './layout';
import { commentTotal, type Placement } from './threads';

type EarmarkKind = 'filled' | 'outlined' | 'grey' | 'file';
type Mark = { kind: EarmarkKind; count: number; thread: string };
type Span = { from: number; to: number };
type Highlight = Span & { thread: string; active?: boolean };
type PositionedMark = Mark & { pos: number };

export function makeEarmark(kind: EarmarkKind, count: number, thread?: string): HTMLSpanElement {
  const mark = document.createElement('span');
  mark.className = `rmd-earmark rmd-earmark-${kind}`;
  mark.setAttribute('role', 'img');
  const noun = count === 1 ? 'comment' : 'comments';
  const label = kind === 'grey' ? 'Outdated comment' : kind === 'file' ? `${count} ${noun} on this file` :
    `${count} ${kind === 'outlined' ? 'draft ' : ''}${noun}`;
  mark.setAttribute('aria-label', label);
  if (thread !== undefined) mark.dataset.earmarkThread = thread;
  if (count >= 2) mark.dataset.count = String(count);
  return mark;
}

export function threadLines(p: Placement): { start: number; end: number } | null {
  if (p.kind === 'line') return { start: p.startLine, end: p.endLine };
  // A changed file comment's line is a guess until its text is found (F-39).
  if (p.kind === 'anchored') return p.changed ? null : { start: p.line, end: p.endLine };
  if (p.kind === 'proposal') return { start: p.meta.startLine, end: p.meta.endLine };
  return null;
}

function addMark(marks: Map<number, PositionedMark>, pos: number, p: Placement): void {
  const kind = p.thread.comments[0]?.state === 'PENDING' ? 'outlined' : 'filled';
  const count = commentTotal(p.thread);
  const mark = marks.get(pos);
  if (mark) {
    mark.count += count;
    if (kind === 'filled') mark.kind = kind;
  } else marks.set(pos, { pos, kind, count, thread: p.thread.id });
}

/** Paint each interval once. The latest start (then shortest range) owns a click in an overlap. */
function visibleSpans(highlights: Highlight[], active?: string | null): Highlight[] {
  type Link = { span: Highlight; previous?: Link; next?: Link };
  type Boundary = { pos: number; enter: boolean; link: Link };
  const endingsFirst: Boundary[] = [];
  const starting: Boundary[] = [];
  let maxEnd = 0;
  for (const span of highlights) maxEnd = Math.max(maxEnd, span.to);
  for (const span of orderByPosition(highlights, (s) => maxEnd - s.to)) {
    const link: Link = { span };
    endingsFirst.push({ pos: span.to, enter: false, link });
    starting.push({ pos: span.from, enter: true, link });
  }
  const boundaries = orderByPosition(endingsFirst.concat(starting), (edge) => edge.pos);
  const out: Highlight[] = [];
  let tail: Link | undefined;
  let selected: Link | undefined;
  let pos = 0;
  for (const edge of boundaries) {
    const visible = tail;
    if (visible && edge.pos > pos) {
      const previous = out[out.length - 1];
      const thread = visible.span.thread;
      if (previous?.to === pos && previous.thread === thread && previous.active === !!selected) previous.to = edge.pos;
      else out.push({ from: pos, to: edge.pos, thread, active: !!selected });
    }
    pos = edge.pos;
    const { link } = edge;
    if (edge.enter) {
      if (tail) tail.next = link;
      link.previous = tail;
      tail = link;
      if (link.span.thread === active) selected = link;
    } else {
      if (tail === link) tail = link.previous;
      if (selected === link) selected = undefined;
      if (link.previous) link.previous.next = link.next;
      if (link.next) link.next.previous = link.previous;
    }
  }
  return out;
}

function attributes(h: Highlight) {
  return { class: h.active ? 'rmd-hl rmd-hl-active' : 'rmd-hl', 'data-thread': h.thread };
}

type RenderContext = { doc: PmNode; map: SourceMap; showResolved: boolean };
export function renderedReview(placements: readonly Placement[], { doc, map, showResolved }: RenderContext) {
  const marks = new Map<number, PositionedMark>();
  const highlights: Highlight[] = [];
  const anchors = new Map<string, number>();
  const quotes = new Map<string, Span>();
  const lines = new Map<number, number | null>();
  const budget: QuoteBudget = { chars: 4 * map.info.text.length + 1_000_000, candidates: 200_000 };
  const linePos = (line: number) => {
    if (line > map.info.lineCount) return doc.content.size;
    if (!lines.has(line)) lines.set(line, lineToPos(map, doc, line, true));
    return lines.get(line) ?? null;
  };
  // F-39: a whole-document search for file comments on a changed file, with its own budget so it cannot starve the rest.
  const wide: QuoteBudget = { chars: 4 * map.info.text.length + 1_000_000, candidates: 200_000 };
  const wholeDocument: SourceMap = { ...map, coarse: true };
  const lost = new Set<string>();
  const moved = new Map<string, number>();
  for (const p of placements) {
    if (!showResolved && p.thread.isResolved) continue;
    const thread = p.thread.id;
    let range = threadLines(p);
    let quote = p.kind === 'anchored' ? locateQuoteMatch(doc, map, p.line, p.quote, budget) : null;
    if (p.kind === 'anchored' && p.changed) {
      quote ??= locateQuoteMatch(doc, wholeDocument, p.line, p.quote, wide);
      const line = !quote ? null : quote.source ? lineOfOffset(map.info, quote.source.from) : posToLine(map, quote.from) ?? sourceMatch(map.info, p.quote)?.line ?? null;
      if (quote && line !== null) moved.set(thread, line);
      // Not found, or found where no line can be named for it: Outdated rather than the old line.
      else { lost.add(thread); continue; }
      range = { start: line, end: line };
    }
    if (!range) continue;
    const start = linePos(range.start);
    const pos = start === null ? null : lineAnchorPos(doc, start);
    const anchor = quote?.from ?? pos;
    if (anchor === null) continue;
    anchors.set(thread, anchor);
    addMark(marks, pos ?? anchor, p);
    if (quote?.source) quotes.set(thread, quote.source);
    const from = quote?.from ?? pos;
    const to = quote?.to ?? linePos(range.end + 1);
    if (from !== null && to !== null && from < to) highlights.push({ from, to, thread });
  }
  return { anchors, quotes, highlights, marks: orderByPosition([...marks.values()], (m) => m.pos), lost, moved };
}

type RenderedReview = ReturnType<typeof renderedReview>;

/**
 * F-39: the quote of a file comment in the Markdown text itself, when only the source can be shown. The prefix and
 * suffix choose between repeats; a tie, or more than 1,000 repeats, is no answer rather than a guess.
 */
function sourceMatch(info: SourceInfo, q: AnchorQuote): (Span & { line: number }) | null {
  const { text } = info;
  if (!q.exact) return null;
  let best: Span | null = null;
  let score = -1;
  let tied = false;
  let seen = 0;
  for (let at = text.indexOf(q.exact); at !== -1; at = text.indexOf(q.exact, at + 1)) {
    if (++seen > 1000) return null;
    const end = at + q.exact.length;
    let before = 0;
    let after = 0;
    while (before < Math.min(at, q.prefix.length) && text[at - 1 - before] === q.prefix[q.prefix.length - 1 - before]) before++;
    while (after < Math.min(text.length - end, q.suffix.length) && text[end + after] === q.suffix[after]) after++;
    if (before + after > score) {
      best = { from: at, to: end };
      score = before + after;
      tied = false;
    } else if (before + after === score) tied = true;
  }
  return best && !tied ? { ...best, line: lineOfOffset(info, best.from) } : null;
}

/**
 * F-39: settles file comments on a changed file once their text has been looked for: found, they sit on the line where
 * it is now; not found, they go to Outdated. Uses the Rendered search when there is one, otherwise the Markdown text.
 * Returns the placements unchanged (the same array) when nothing needed settling.
 */
export function settlePlacements(placements: readonly Placement[], rendered: RenderedReview | null, source?: SourceInfo): { placements: readonly Placement[]; quotes?: Map<string, Span> } {
  if (!placements.some((p) => p.kind === 'anchored' && p.changed)) return { placements, quotes: rendered?.quotes };
  if (!rendered && !source) return { placements };
  const quotes = new Map(rendered?.quotes);
  const settled = placements.map((p): Placement => {
    if (p.kind !== 'anchored' || !p.changed) return p;
    const id = p.thread.id;
    let line: number | undefined;
    if (rendered) {
      if (rendered.lost.has(id)) return { kind: 'outdated', thread: p.thread };
      line = rendered.moved.get(id);
      // Not looked for (a hidden resolved comment): left for when it is shown.
      if (line === undefined) return p;
    } else {
      const match = sourceMatch(source!, p.quote);
      if (!match) return { kind: 'outdated', thread: p.thread };
      quotes.set(id, { from: match.from, to: match.to });
      line = match.line;
    }
    return { kind: 'anchored', thread: p.thread, line, endLine: line, quote: p.quote };
  });
  return { placements: settled, quotes };
}

// ProseMirror's create() searches all remaining ranges for each child. The same tree can be built in one document walk
// once ranges are disjoint and ordered. The constructor takes locals and triples of child start, end and decorations.
const DecorationTree = DecorationSet as unknown as new (local: Decoration[], children: (number | DecorationSet)[]) => DecorationSet;

export function drawRenderedReview(doc: PmNode, review: RenderedReview | null, active?: string | null): DecorationSet {
  if (!review) return DecorationSet.empty;
  const highlights = visibleSpans(review.highlights, active);
  if (!highlights.length && !review.marks.length) return DecorationSet.empty;
  let markIndex = 0;
  let highlightIndex = 0;
  const make = (node: PmNode, start: number): DecorationSet => {
    const local: Decoration[] = [];
    const children: (number | DecorationSet)[] = [];
    const addMarksThrough = (pos: number) => {
      while (markIndex < review.marks.length && review.marks[markIndex].pos <= pos) {
        const mark = review.marks[markIndex++];
        local.push(Decoration.widget(mark.pos - start, () => {
          const el = makeEarmark(mark.kind, mark.count, mark.thread);
          el.dataset.reviewPos = String(mark.pos);
          el.setAttribute('aria-hidden', 'true');
          return el;
        }, {
          key: `${mark.pos}/${mark.kind}/${mark.count}/${mark.thread}`, side: -1, marks: [],
        }));
      }
    };
    const end = start + node.content.size;
    if (node.isTextblock) {
      while (highlightIndex < highlights.length && highlights[highlightIndex].from < end) {
        const h = highlights[highlightIndex];
        const from = Math.max(start, h.from);
        const to = Math.min(end, h.to);
        if (from < to) {
          addMarksThrough(from);
          local.push(Decoration.inline(from - start, to - start, { ...attributes(h), 'data-review-pos': String(from) }, { thread: h.thread }));
        }
        if (h.to > end) break;
        highlightIndex++;
      }
    } else {
      node.forEach((child, offset) => {
        addMarksThrough(start + offset);
        if (!child.isLeaf) {
          const subtree = make(child, start + offset + 1);
          if (subtree !== DecorationSet.empty) children.push(offset, offset + child.nodeSize, subtree);
        }
      });
    }
    addMarksThrough(end);
    return local.length || children.length ? new DecorationTree(local, children) : DecorationSet.empty;
  };
  return make(doc, 0);
}

export function buildDecorations(placements: Placement[], ctx: RenderContext): DecorationSet {
  return drawRenderedReview(ctx.doc, renderedReview(placements, ctx));
}

class EarmarkMarker extends GutterMarker {
  constructor(readonly mark: Mark) { super(); }
  eq(other: EarmarkMarker) {
    const { kind, count, thread } = this.mark;
    return kind === other.mark.kind && count === other.mark.count && thread === other.mark.thread;
  }
  toDOM() { return makeEarmark(this.mark.kind, this.mark.count, this.mark.thread); }
}

export function sourceReview(placements: readonly Placement[], showResolved: boolean, info: SourceInfo, quotes?: Map<string, Span>) {
  const marks = new Map<number, PositionedMark>();
  const highlights: Highlight[] = [];
  const anchors = new Map<string, number>();
  const sourcePos = sourcePosition(info);
  for (const p of placements) {
    if (!showResolved && p.thread.isResolved) continue;
    const range = threadLines(p);
    if (!range) continue;
    const start = info.lineStarts[range.start - 1];
    if (start === undefined) continue;
    const linePos = sourcePos(start);
    addMark(marks, linePos, p);
    const thread = p.thread.id;
    const quote = quotes?.get(thread);
    // A span outside the text (or empty) is treated as absent: the thread's line is used instead.
    const valid = quote !== undefined && quote.from >= 0 && quote.from < quote.to && quote.to <= info.text.length;
    const quoteFrom = valid ? sourcePos(quote.from) : undefined;
    const quoteTo = valid ? sourcePos(quote.to) : undefined;
    const end = info.lineStarts[range.end] ?? info.text.length;
    const useQuote = typeof quoteFrom === 'number' && typeof quoteTo === 'number';
    const from = useQuote ? quoteFrom : linePos;
    const to = useQuote ? quoteTo : sourcePos(info.text[end - 1] === '\n' ? end - 1 : end);
    anchors.set(thread, from);
    if (from < to) highlights.push({ from, to, thread });
  }
  const markers = RangeSet.of<GutterMarker>(orderByPosition([...marks.values()], (m) => m.pos).map((mark) => new EarmarkMarker(mark).range(mark.pos)));
  return { anchors, highlights, markers };
}

export function drawSourceHighlights(highlights: Highlight[], active?: string | null): SourceDecorations {
  return SourceDecoration.set(visibleSpans(highlights, active).map((h) => SourceDecoration.mark({ attributes: attributes(h) }).range(h.from, h.to)));
}

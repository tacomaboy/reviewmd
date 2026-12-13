import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { Decoration, DecorationSet } from '@milkdown/kit/prose/view';
import { RangeSet } from '@codemirror/state';
import { Decoration as SourceDecoration, GutterMarker, type DecorationSet as SourceDecorations } from '@codemirror/view';
import type { SourceInfo } from '../doc/source';
import { sourcePosition } from '../doc/source-state';
import { lineAnchorPos, lineToPos, locateQuoteMatch, type QuoteBudget, type SourceMap } from '../doc/sourcemap';
import { orderByPosition } from './layout';
import type { Placement } from './threads';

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
  if (p.kind === 'anchored') return { start: p.line, end: p.line };
  if (p.kind === 'proposal') return { start: p.meta.startLine, end: p.meta.endLine };
  return null;
}

function addMark(marks: Map<number, PositionedMark>, pos: number, p: Placement): void {
  const kind = p.thread.comments[0]?.state === 'PENDING' ? 'outlined' : 'filled';
  const count = p.thread.comments.length;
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
  for (const p of placements) {
    if (!showResolved && p.thread.isResolved) continue;
    const range = threadLines(p);
    if (!range) continue;
    const thread = p.thread.id;
    const start = linePos(range.start);
    const pos = start === null ? null : lineAnchorPos(doc, start);
    const quote = p.kind === 'anchored' ? locateQuoteMatch(doc, map, p.line, p.quote, budget) : null;
    const anchor = quote?.from ?? pos;
    if (anchor === null) continue;
    anchors.set(thread, anchor);
    addMark(marks, pos ?? anchor, p);
    if (quote?.source) quotes.set(thread, quote.source);
    const from = quote?.from ?? pos;
    const to = quote?.to ?? linePos(range.end + 1);
    if (from !== null && to !== null && from < to) highlights.push({ from, to, thread });
  }
  return { anchors, quotes, highlights, marks: orderByPosition([...marks.values()], (m) => m.pos) };
}

type RenderedReview = ReturnType<typeof renderedReview>;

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

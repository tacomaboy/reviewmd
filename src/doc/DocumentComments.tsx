import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import type { LineIndex } from '../../shared/diff/hunks';
import type { OpResult } from '../../shared/gateway/types';
import type { AnchorQuote } from '../../shared/metadata';
import { Composer, focusedElement, type SubmitOutcome } from '../review/Composer';
import { commentTooLong, startComment, startFileComment, type CommentStart } from '../review/drafts';
import type { CommentActions } from '../review/ThreadCard';
import { reviewShortcut } from '../review/Margin';
import type { AddToPendingReview } from '../review/use-pending-review';
import type { ReviewEditor } from './renderer/editor';
import { lineOfOffset, type SourceInfo } from './source';
import { sourceOffset } from './source-state';
import type { SourceEditor } from './SourceView';
import { posToLine, renderedQuoteReader } from './sourcemap';

type Spot = { startLine: number; endLine: number; quote: AnchorQuote };
type Point = { left: number; bottom: number };
type Choice = { point: Point; spot?: () => Spot };
export type CommentGutter = { click(pos: number, event: MouseEvent): boolean };

const QUOTE_LIMIT = 1000;
const SELECTION_LIMIT_MESSAGE = 'Select up to 1,000 characters to comment on, or comment on the line from the margin.';

function safeSlice(text: string, from: number, to: number): string {
  const splitsPair = (at: number) => /[\uD800-\uDBFF]/.test(text.charAt(at - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(at));
  return text.slice(splitsPair(from) ? from + 1 : from, splitsPair(to) ? to - 1 : to);
}

function sourceSpot(info: SourceInfo, from: number, to: number, startLine: number, endLine: number): Spot {
  const { text } = info;
  return { startLine, endLine, quote: {
    exact: text.slice(from, to),
    prefix: safeSlice(text, Math.max(0, from - 32), from),
    suffix: safeSlice(text, to, Math.min(text.length, to + 32)),
  } };
}

function selectedRange(shadow?: ShadowRoot): Range | StaticRange | undefined {
  const root = shadow as (ShadowRoot & { getSelection?(): Selection | null }) | undefined;
  const selection = root?.getSelection?.() ?? document.getSelection();
  if (!selection?.rangeCount) return;
  if (shadow && !root?.getSelection && selection.getComposedRanges) {
    const range = selection.getComposedRanges({ shadowRoots: [shadow] })[0];
    if (range && !range.collapsed) return range;
  }
  if (!selection.isCollapsed) return selection.getRangeAt(0);
}

function pointAtStart(range: Range | StaticRange): Point {
  const start = document.createRange();
  start.setStart(range.startContainer, range.startOffset);
  start.collapse(true);
  return start.getBoundingClientRect();
}

const position = ({ left, bottom }: Point) => ({ '--rmd-comment-left': `${left}px`, '--rmd-comment-top': `${bottom + 4}px` }) as CSSProperties;

export function DocumentComments({ editor, source, actions, path, blobSha, lineIndex, add, onAdded, onShowSource, gutter }: {
  editor: ReviewEditor | null; source: SourceEditor | null; actions: CommentActions;
  path: string; blobSha: string; lineIndex: LineIndex; add: AddToPendingReview;
  onAdded(id: string): void; onShowSource(): void; gutter: Ref<CommentGutter>;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [open, setOpen] = useState<{ point: Point; spot: Spot } | null>(null);
  const currentOpen = useRef(open);
  currentOpen.current = open;
  const notice = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const info = source?.source.info;
  // Both walk the whole file, so each is built on first use (a selection in Source, a Comment press in Rendered), never
  // when a file opens (R108, R167): opening a large file stays within its budget whether or not anyone comments.
  const offset = useMemo(() => {
    if (!info) return null;
    let convert: ((pos: number) => number) | null = null;
    return (pos: number) => (convert ??= sourceOffset(info))(pos);
  }, [info]);
  const quoteReader = useMemo(() => {
    if (!editor || editor.sourceMap.coarse) return null;
    let read: ((from: number, to: number) => AnchorQuote) | null = null;
    return (from: number, to: number) => (read ??= renderedQuoteReader(editor.doc))(from, to);
  }, [editor]);

  useImperativeHandle(gutter, () => ({ click(pos, event) {
    // Existing earmarks still focus their comment card. The space beside them starts a new comment.
    if (!source || !info || !offset || (event.target instanceof Element && event.target.closest('.rmd-earmark'))) return false;
    const at = offset(pos);
    if (info.lineCount === 0 || (at === info.text.length && info.text.endsWith('\n'))) return false;
    if (!open) {
      const line = lineOfOffset(info, at);
      const from = info.lineStarts[line - 1];
      let end = info.lineStarts[line] ?? info.text.length;
      if (info.text.charAt(end - 1) === '\n') {
        end--;
        if (info.text.charAt(end - 1) === '\r') end--;
      }
      const to = from + safeSlice(info.text, from, Math.min(end, from + QUOTE_LIMIT)).length;
      const point = source.view.coordsAtPos(pos) ?? { left: event.clientX, bottom: event.clientY };
      setOpen({ point, spot: sourceSpot(info, from, to, line, line) });
    }
    return true;
  } }), [info, offset, open, source]);

  useEffect(() => {
    if (open) return;
    function read(): Choice | null {
      const range = selectedRange(source?.host.shadowRoot ?? undefined);
      if (!range) return null;
      const { startContainer, startOffset, endContainer, endOffset } = range;
      const dom = source?.view.contentDOM ?? editor?.view.dom;
      if (!dom?.contains(startContainer) || !dom.contains(endContainer)) return null;
      if (source && info && offset) {
        const from = offset(source.view.posAtDOM(startContainer, startOffset));
        const to = offset(source.view.posAtDOM(endContainer, endOffset));
        if (from >= to) return null;
        return { point: pointAtStart(range), spot: () => sourceSpot(info, from, to, lineOfOffset(info, from), lineOfOffset(info, to - 1)) };
      }
      if (!editor) return null;
      const from = editor.view.posAtDOM(startContainer, startOffset);
      const to = editor.view.posAtDOM(endContainer, endOffset);
      if (from >= to) return { point: pointAtStart(range) };
      const startLine = posToLine(editor.sourceMap, from);
      const endLine = posToLine(editor.sourceMap, to - 1);
      if (startLine === null || endLine === null || !quoteReader) return { point: pointAtStart(range) };
      return { point: pointAtStart(range), spot: () => {
        const { exact, prefix, suffix } = quoteReader(from, to);
        return { startLine, endLine, quote: {
          exact, prefix: safeSlice(prefix, Math.max(0, prefix.length - 32), prefix.length), suffix: safeSlice(suffix, 0, Math.min(32, suffix.length)),
        } };
      } };
    }

    let frame: number | null = null;
    let latest: Choice | null = null;
    function schedule() {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        latest = read();
        setChoice(latest);
      });
    }
    function shortcut(event: KeyboardEvent) {
      if (!reviewShortcut(event) || event.key !== 'c') return;
      const selected = frame === null ? latest : read();
      if (!selected) return;
      event.preventDefault();
      choose(selected);
    }
    schedule();
    document.addEventListener('selectionchange', schedule);
    document.addEventListener('keydown', shortcut);
    window.addEventListener('scroll', schedule, true);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      document.removeEventListener('selectionchange', schedule);
      document.removeEventListener('keydown', shortcut);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [editor, source, info, offset, quoteReader, open, onShowSource]);

  function choose(selected: Choice) {
    const spot = selected.spot?.();
    if (!spot) {
      setChoice(null);
      onShowSource();
    } else if (spot.quote.exact) {
      setOpen({ point: selected.point, spot });
    }
  }

  const tooMuchSelected = open !== null && open.spot.quote.exact.length > QUOTE_LIMIT;
  useLayoutEffect(() => {
    if (!tooMuchSelected) return;
    opener.current = focusedElement();
    notice.current?.focus();
  }, [tooMuchSelected]);
  function closeNotice() {
    setOpen(null);
    opener.current?.focus();
  }

  function comment(body: string): Omit<CommentStart, 'reviewId'> {
    return { ...open!.spot, path, blobSha, lineIndex, body };
  }
  async function submit(body: string, asFile = false): Promise<SubmitOutcome> {
    const draft = comment(body);
    const send = asFile ? startFileComment : startComment;
    let attempted: OpResult<'addDraftThread'> | undefined;
    const result = await add(async (reviewId) => (attempted = await send(actions.gateway, actions.pr, { ...draft, reviewId })));
    if (result.ok) {
      actions.refreshThreads();
      if (currentOpen.current === open) onAdded(result.data.threadId);
      return { ok: true };
    }
    if (result === attempted && !asFile && result.error.code === 'invalid' && lineIndex.sameHunk(draft.startLine, draft.endLine)) {
      return { ok: false, retryAsFile: () => submit(body, true) };
    }
    return { ok: false, message: result.error.message };
  }

  return <>
    {choice && <button type="button" ref={button} className="rmd-comment-choice" style={position(choice.point)} tabIndex={open ? -1 : undefined}
      onMouseDown={(event) => event.preventDefault()} onClick={() => { if (!open) { button.current?.focus(); choose(choice); } }}>
      {choice.spot ? 'Comment' : 'Comment in Source view'}
    </button>}
    {open && <div className="rmd-comment-panel" style={position(open.point)}>
      {tooMuchSelected ? <div onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); closeNotice(); } }}>
        <p role="alert">{SELECTION_LIMIT_MESSAGE}</p>
        <button type="button" ref={notice} onClick={closeNotice}>Cancel</button>
      </div> : <Composer kind="new" hasPending={actions.hasPending} participants={actions.participants} searchMentionable={actions.searchMentionable}
        tooLong={(body) => commentTooLong(comment(body))} submit={submit} onDone={() => setOpen(null)} onCancel={() => setOpen(null)} />}
    </div>}
  </>;
}


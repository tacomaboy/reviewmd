import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Ref } from 'react';
import { flushSync } from 'react-dom';
import type { LineIndex } from '../../shared/diff/hunks';
import type { OpResult } from '../../shared/gateway/types';
import type { AnchorQuote } from '../../shared/metadata';
import { Composer, focusedElement, type SubmitOutcome } from '../review/Composer';
import { commentTooLong, startComment, startFileComment, type CommentStart } from '../review/drafts';
import type { CommentActions } from '../review/ThreadCard';
import { reviewShortcut } from '../review/Margin';
import { isKeptSending, keepText, MAY_HAVE_SAVED_NOTE, onKeptSettled, readKept, type KeepState, type KeptScope } from '../review/kept-text';
import type { AddToPendingReview } from '../review/use-pending-review';
import type { UserKey } from '../storage/prefs';
import type { ReviewEditor } from './renderer/editor';
import { lineOfOffset, type SourceInfo } from './source';
import type { SourceEditor } from './SourceView';
import { renderedQuoteReader, renderedSelectionLines, trimRenderedSelection } from './sourcemap';

type Spot = { startLine: number; endLine: number; quote: AnchorQuote };
type Point = { left: number; bottom: number };
type Target = { measure(): Point | null; label: string; spot?: () => Spot };
type Choice = Target & { point: Point };
type Endpoints = Pick<Range, 'startContainer' | 'startOffset' | 'endContainer' | 'endOffset'>;
export type CommentGutter = { click(pos: number, event: MouseEvent): boolean };

const QUOTE_LIMIT = 1000;
const SELECTION_LIMIT_MESSAGE = 'Select up to 1,000 characters to comment on, or comment on the line from the margin.';
const FILE_NOTE = 'Your pending review started on an earlier version of this pull request, so this comment is added as a file comment.';
const NEWER_NOTE = 'This pull request has new commits since you opened it, so this comment is added as a file comment.';
const EARLIER_FILE_NOTE = 'You started this comment on an earlier version of this file, so it is added as a file comment.';
const CONFIRM_FILE_MESSAGE = 'Press Add to review again to add it as a file comment.';
const quoteReaders = new WeakMap<ReviewEditor, ReturnType<typeof renderedQuoteReader>>();

function readRenderedQuote(editor: ReviewEditor, from: number, to: number): AnchorQuote {
  let read = quoteReaders.get(editor);
  if (!read) {
    read = renderedQuoteReader(editor.doc);
    quoteReaders.set(editor, read);
  }
  return read(from, to);
}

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

function sourceLineAt(source: SourceEditor, pos: number): number | null {
  const { info } = source.source;
  const at = source.offset(pos);
  if (info.lineCount === 0 || (at === info.text.length && (info.text.endsWith('\n') || info.text.endsWith('\r')))) return null;
  const line = lineOfOffset(info, at);
  return source.blankLines.has(line) ? null : line;
}

function wholeLineSpot(info: SourceInfo, line: number): Spot {
  const from = info.lineStarts[line - 1];
  let end = info.lineStarts[line] ?? info.text.length;
  if (info.text.charAt(end - 1) === '\n') {
    end--;
    if (info.text.charAt(end - 1) === '\r') end--;
  }
  const to = from + safeSlice(info.text, from, Math.min(end, from + QUOTE_LIMIT)).length;
  return sourceSpot(info, from, to, line, line);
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

function measureStart(range: Range | StaticRange): () => Point {
  const start = document.createRange();
  start.setStart(range.startContainer, range.startOffset);
  start.collapse(true);
  return () => start.getBoundingClientRect();
}

const position = ({ left, bottom }: Point) => ({ '--rmd-comment-left': `${left}px`, '--rmd-comment-top': `${bottom + 4}px` }) as CSSProperties;

/** F-15: a comment restored after a reload: its text, the file version it was started on, and whether it was being sent. */
type Restored = { text: string; blobSha: string; maybeSaved: boolean };

export function DocumentComments({ editor, source, actions, path, blobSha, lineIndex, add, forceFile, newerReview, userKey, onShowSource, gutter }: {
  editor: ReviewEditor | null; source: SourceEditor | null; actions: CommentActions;
  path: string; blobSha: string; lineIndex: LineIndex; add: AddToPendingReview; forceFile: boolean; newerReview?: boolean;
  userKey?: UserKey | null; onShowSource(): void; gutter: Ref<CommentGutter>;
}) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const [open, setOpen] = useState<{ point: Point; spot: Spot; showFileNote?: true; restored?: Restored } | null>(null);
  const currentOpen = useRef(open);
  currentOpen.current = open;
  // F-15: the comment being written is kept in this tab, and offered again when the file is shown again.
  const { pr } = actions;
  const keptScope = useMemo<KeptScope | null>(() => userKey ? { userKey, pr } : null, [userKey, pr]);
  const keptSlot = `new:${path}`;
  const restoreHost = source?.view.contentDOM ?? editor?.view.dom ?? null;
  useEffect(() => {
    if (!keptScope || !restoreHost) return;
    const restore = () => {
      if (currentOpen.current || isKeptSending(keptScope, keptSlot)) return;
      const kept = readKept(keptScope, keptSlot);
      if (!kept?.spot || !kept.blobSha) return;
      const { left, top } = restoreHost.getBoundingClientRect();
      const next = { point: { left, bottom: Math.max(0, top) }, spot: kept.spot, restored: { text: kept.text, blobSha: kept.blobSha, maybeSaved: kept.sending === true } };
      currentOpen.current = next;
      setOpen(next);
    };
    restore();
    return onKeptSettled(restore);
  }, [keptScope, keptSlot, restoreHost]);
  const notice = useRef<HTMLButtonElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const choose = useCallback((selected: Choice) => {
    const spot = selected.spot?.();
    if (!spot) {
      setChoice(null);
      onShowSource();
    } else if (spot.quote.exact) {
      setChoice(selected);
      setOpen({ point: selected.point, spot });
    }
  }, [onShowSource]);
  useImperativeHandle(gutter, () => ({ click(pos, event) {
    // Existing earmarks still focus their comment card. The space beside them starts a new comment.
    if (!source || (event.target instanceof Element && event.target.closest('.rmd-earmark'))) return false;
    const line = sourceLineAt(source, pos);
    if (line === null) return false;
    if (!open) {
      const point = source.view.coordsAtPos(pos) ?? { left: event.clientX, bottom: event.clientY };
      setOpen({ point, spot: wholeLineSpot(source.source.info, line) });
    }
    return true;
  } }), [open, source]);

  useEffect(() => {
    let frame: number | null = null;
    let dirty = true;
    let target: Target | null = null;
    let endpoints: Endpoints | null = null;

    function sourceSelection(source: SourceEditor, start: number, end: number, measure: Target['measure']): Target | null {
      const { info } = source.source;
      if (start === end) {
        const line = sourceLineAt(source, start);
        return line === null ? null : { measure, label: `Comment on line ${line}`, spot: () => wholeLineSpot(info, line) };
      }
      const from = source.offset(start);
      const to = source.offset(end);
      const startLine = lineOfOffset(info, from);
      const endLine = lineOfOffset(info, to - 1);
      return { measure, label: 'Comment', spot: () => sourceSpot(info, from, to, startLine, endLine) };
    }

    function readTarget(): Target | null {
      // Moving focus to the button can clear the DOM selection. Keep the selection that offered that button.
      if (button.current && document.activeElement === button.current && target) return target;
      if (source && source.view.root.activeElement === source.view.contentDOM) {
        endpoints = null;
        const { from, to } = source.view.state.selection.main;
        return sourceSelection(source, from, to, () => source.view.coordsAtPos(from));
      }
      const range = selectedRange(source?.host.shadowRoot ?? undefined);
      if (!range) { endpoints = null; return null; }
      const { startContainer, startOffset, endContainer, endOffset } = range;
      const dom = source?.view.contentDOM ?? editor?.view.dom;
      if (!dom?.contains(startContainer) || !dom.contains(endContainer)) { endpoints = null; return null; }
      if (endpoints?.startContainer === startContainer && endpoints.startOffset === startOffset &&
        endpoints.endContainer === endContainer && endpoints.endOffset === endOffset) return target;
      endpoints = { startContainer, startOffset, endContainer, endOffset };
      const measure = measureStart(range);
      if (source) {
        const from = source.view.posAtDOM(startContainer, startOffset);
        const to = source.view.posAtDOM(endContainer, endOffset);
        return from < to ? sourceSelection(source, from, to, measure) : null;
      }
      if (!editor) return null;
      const trimmed = trimRenderedSelection(editor.doc, editor.view.posAtDOM(startContainer, startOffset),
        editor.view.posAtDOM(endContainer, endOffset));
      if (!trimmed) return null;
      const { from, to } = trimmed;
      const lines = renderedSelectionLines(editor.sourceMap, from, to);
      return lines ? { measure, label: 'Comment', spot: () => ({ ...lines, quote: readRenderedQuote(editor, from, to) }) }
        : { measure, label: 'Comment in Source view' };
    }

    function measureChoice(): Choice | null {
      if (dirty) {
        dirty = false;
        target = readTarget();
      }
      if (!target) return null;
      const point = target.measure();
      return point ? { ...target, point } : null;
    }
    function schedule() {
      if (frame !== null || (!dirty && !target)) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (!currentOpen.current) setChoice(measureChoice());
      });
    }
    function selectionChanged() {
      dirty = true;
      schedule();
    }
    function focusChanged(event: FocusEvent) {
      if (event.target === button.current || (source && event.composedPath().includes(source.view.contentDOM))) selectionChanged();
    }
    function shortcut(event: KeyboardEvent) {
      if (currentOpen.current || !reviewShortcut(event)) return;
      if (event.key === 'Tab' && !event.shiftKey && source && source.view.root.activeElement === source.view.contentDOM &&
          (dirty || !button.current)) {
        // Let the browser tab to the current choice even when Tab arrives before the frame paints it.
        if (frame !== null) cancelAnimationFrame(frame);
        frame = null;
        const selected = measureChoice();
        flushSync(() => setChoice(selected));
        return;
      }
      if (event.key !== 'c') return;
      const selected = measureChoice();
      if (!selected) return;
      event.preventDefault();
      choose(selected);
    }
    const unsubscribe = source?.onSelectionChange(selectionChanged);
    schedule();
    document.addEventListener('selectionchange', selectionChanged);
    document.addEventListener('keydown', shortcut);
    document.addEventListener('focusin', focusChanged);
    document.addEventListener('focusout', focusChanged);
    window.addEventListener('scroll', schedule, true);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      unsubscribe?.();
      document.removeEventListener('selectionchange', selectionChanged);
      document.removeEventListener('keydown', shortcut);
      document.removeEventListener('focusin', focusChanged);
      document.removeEventListener('focusout', focusChanged);
      window.removeEventListener('scroll', schedule, true);
    };
  }, [editor, source, choose]);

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

  // A restored comment started on another version of the file can only be a file comment, anchored to that version.
  const startedOn = open?.restored?.blobSha ?? blobSha;
  const earlierBlob = startedOn !== blobSha;
  function comment(body: string): Omit<CommentStart, 'reviewId'> {
    return { ...open!.spot, path, blobSha: startedOn, lineIndex, body };
  }
  const fileNoteShown = forceFile || open?.showFileNote || earlierBlob;
  const fileNote = earlierBlob ? EARLIER_FILE_NOTE : newerReview ? NEWER_NOTE : FILE_NOTE;
  const note = [fileNoteShown ? fileNote : null, open?.restored?.maybeSaved ? MAY_HAVE_SAVED_NOTE : null].filter(Boolean).join(' ');
  function keep(text: string, state: KeepState) {
    const spot = open?.spot;
    if (keptScope && spot) keepText(keptScope, keptSlot, state, { text, blobSha: startedOn, spot });
  }
  async function submit(body: string, signal: AbortSignal, asFile = earlierBlob): Promise<SubmitOutcome> {
    const draft = comment(body);
    let attempted: OpResult<'addDraftThread'> | undefined;
    let forcedFile = asFile;
    const result = await add(async (reviewId, reviewForcesFile) => {
      if (!asFile && reviewForcesFile && !fileNoteShown) {
        setOpen((current) => current && current === open ? { ...current, showFileNote: true } : current);
        return { ok: false, error: { code: 'invalid', message: CONFIRM_FILE_MESSAGE } };
      }
      forcedFile = asFile || reviewForcesFile;
      const send = forcedFile ? startFileComment : startComment;
      attempted = await send(actions.gateway, actions.pr, { ...draft, reviewId }, signal);
      return attempted;
    });
    if (result.ok) {
      actions.refreshThreads();
      return { ok: true };
    }
    // GitHub did not take the spot: `invalid` (no thread came back) or, F-13, `conflict` (its UNPROCESSABLE refusal, whose
    // own words are not plain language). Either way the comment can still go in as a file comment.
    const spotRefused = result.error.code === 'invalid' || result.error.code === 'conflict';
    if (result === attempted && !forcedFile && spotRefused && lineIndex.sameHunk(draft.startLine, draft.endLine)) {
      return { ok: false, retryAsFile: (again) => submit(body, again, true) };
    }
    return { ok: false, message: result.error.message };
  }

  return <>
    {choice && <button type="button" ref={button} className="rmd-comment-choice" style={position(choice.point)} tabIndex={open ? -1 : undefined}
      onMouseDown={(event) => event.preventDefault()} onClick={() => { if (!open) { button.current?.focus(); choose(choice); } }}>
      {choice.label}
    </button>}
    {open && <div className="rmd-comment-panel" style={position(open.point)}>
      {tooMuchSelected ? <div onKeyDown={(event) => { if (event.key === 'Escape') { event.stopPropagation(); closeNotice(); } }}>
        <p role="alert">{SELECTION_LIMIT_MESSAGE}</p>
        <button type="button" ref={notice} onClick={closeNotice}>Cancel</button>
      </div> : <Composer kind="new" hasPending={actions.hasPending} participants={actions.participants} searchMentionable={actions.searchMentionable}
        note={note || undefined} initialText={open.restored?.text} focusOnOpen={!open.restored} keep={keep}
        tooLong={(body) => commentTooLong(comment(body))} submit={(body, signal) => submit(body, signal)} onDone={() => setOpen(null)} onCancel={() => setOpen(null)}
        focusFallback={() => (button.current ?? source?.view.contentDOM)?.focus()} />}
    </div>}
  </>;
}


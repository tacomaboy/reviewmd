import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { FILE_FALLBACK_PROMPT, replyHint, TOO_LONG_MESSAGE } from './drafts';
import type { KeepState } from './kept-text';
import { mentionCandidates } from './mentions';

export type SubmitOutcome =
  | { ok: true }
  | { ok: false; message: string }
  | { ok: false; retryAsFile: (signal: AbortSignal) => Promise<SubmitOutcome> };

type ComposerProps = {
  kind: 'new' | 'reply' | 'edit';
  initialText?: string;
  hasPending: boolean;
  note?: string;
  participants: string[];
  searchMentionable: (query: string) => Promise<string[] | null>;
  tooLong?: (text: string) => boolean;
  /** `signal` aborts when the composer is cancelled: pass it to the write, so a write not yet sent is stopped (F-41). */
  submit: (text: string, signal: AbortSignal) => Promise<SubmitOutcome>;
  onDone: () => void;
  onCancel: () => void;
  focusFallback?: () => void;
  /**
   * F-15: told what the composer holds, so its owner can keep the text across a reload: on each change, when a send
   * starts, after a send fails (even once the composer has closed for a reload), and `done` once sent or cancelled.
   */
  keep?: (text: string, state: KeepState) => void;
  /** False for a composer restored after a reload: it shows its text without taking focus. */
  focusOnOpen?: boolean;
};

const COPY = {
  new: { label: 'Comment', button: 'Add to review' },
  reply: { label: 'Reply', button: 'Reply' },
  edit: { label: 'Edit draft', button: 'Save' },
};
const LOGIN_CHAR = /[A-Za-z0-9-]/;
const LOGIN_LIMIT = 39;
const SEARCH_DELAY = 200;
const NO_LOGINS: string[] = [];

type Mention = { start: number; end: number; caret: number; query: string };

/**
 * The element that really has focus, looking inside shadow roots: the Source view's editor lives in one, where
 * `document.activeElement` is only its host, which cannot take focus back.
 */
export function focusedElement(): HTMLElement | null {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active instanceof HTMLElement ? active : null;
}

function mentionAt(field: HTMLTextAreaElement): Mention | null {
  const { value, selectionStart: caret, selectionEnd } = field;
  if (caret !== selectionEnd) return null;
  let start = caret;
  while (start > 0 && caret - start <= LOGIN_LIMIT && LOGIN_CHAR.test(value[start - 1])) start--;
  if (caret - start > LOGIN_LIMIT || start === 0 || value[start - 1] !== '@') return null;
  if (start > 1 && /[\w@-]/.test(value[start - 2])) return null;
  let end = caret;
  while (end < value.length && end - start <= LOGIN_LIMIT && LOGIN_CHAR.test(value[end])) end++;
  if (end - start > LOGIN_LIMIT) return null;
  return { start: start - 1, end, caret, query: value.slice(start, caret).toLowerCase() };
}

function useMentionSearch(query: string | null, search: ComposerProps['searchMentionable']): string[] {
  const cache = useRef(new Map<string, string[]>());
  const inFlight = useRef(false);
  const queued = useRef<(() => void) | null>(null);
  const [result, setResult] = useState<{ query: string; logins: string[] } | null>(null);

  useEffect(() => {
    if (query === null) return;
    const cached = cache.current.get(query);
    if (cached) {
      setResult({ query, logins: cached });
      return;
    }
    let active = true;
    const run = () => {
      const cached = cache.current.get(query);
      if (cached) {
        setResult({ query, logins: cached });
        return;
      }
      inFlight.current = true;
      void (async () => {
        let logins = NO_LOGINS;
        try {
          logins = await search(query) ?? NO_LOGINS;
        } catch {
          // The repository may not allow this search. Participants are still available.
        }
        cache.current.set(query, logins);
        if (active) setResult({ query, logins });
        inFlight.current = false;
        const next = queued.current;
        queued.current = null;
        next?.();
      })();
    };
    const timer = setTimeout(() => {
      if (inFlight.current) queued.current = run;
      else run();
    }, SEARCH_DELAY);
    return () => {
      active = false;
      clearTimeout(timer);
      if (queued.current === run) queued.current = null;
    };
  }, [query, search]);

  return result?.query === query ? result.logins : NO_LOGINS;
}

export function Composer({
  kind, initialText = '', hasPending, note, participants, searchMentionable, tooLong, submit, onDone, onCancel, focusFallback, keep, focusOnOpen = true,
}: ComposerProps) {
  const id = useId();
  const listId = `${id}-mentions`;
  const field = useRef<HTMLTextAreaElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const inFlight = useRef(false);
  const cancelled = useRef(false);
  const saving$ = useRef<AbortController | null>(null);
  const [text, setText] = useState(initialText);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Extract<SubmitOutcome, { ok: false }> | null>(null);
  const [mention, setMention] = useState<Mention | null>(null);
  const [active, setActive] = useState(0);
  const assignable = useMentionSearch(mention?.query ?? null, searchMentionable);
  const candidates = mention ? mentionCandidates({ participants, assignable, query: mention.query }) : NO_LOGINS;
  const expanded = candidates.length > 0;
  const selected = active < candidates.length ? active : 0;
  const long = tooLong?.(text) ?? false;
  const canSubmit = !long && text.trim() !== '';
  const retry = failure && 'retryAsFile' in failure ? failure.retryAsFile : null;
  const message = long ? TOO_LONG_MESSAGE : retry ? FILE_FALLBACK_PROMPT : failure && 'message' in failure ? failure.message : null;

  const focusNow = useRef(focusOnOpen);
  useLayoutEffect(() => {
    if (!focusNow.current) return;
    const active = focusedElement();
    if (active === field.current) return;
    opener.current = active;
    field.current?.focus();
  }, []);

  function cancel() {
    cancelled.current = true;
    saving$.current?.abort();
    keep?.(text, 'done');
    onCancel();
    if (opener.current) opener.current.focus();
    else focusFallback?.();
  }

  function insertMention(login: string) {
    if (!field.current || !mention) return;
    field.current.setRangeText(`@${login} `, mention.start, mention.end, 'end');
    setText(field.current.value);
    keep?.(field.current.value, 'typing');
    setMention(null);
    setFailure(null);
  }

  async function save(send: (signal: AbortSignal) => Promise<SubmitOutcome>) {
    if (inFlight.current || !canSubmit) return;
    inFlight.current = true;
    setSaving(true);
    setMention(null);
    setFailure(null);
    const stop = new AbortController();
    saving$.current = stop;
    const sent = text;
    keep?.(sent, 'sending');
    let outcome: SubmitOutcome;
    try {
      outcome = await send(stop.signal);
    } catch {
      outcome = { ok: false, message: 'Could not save your comment. Try again.' };
    }
    if (saving$.current === stop) saving$.current = null;
    inFlight.current = false;
    // Cancel already dropped the text. Otherwise it is kept unless it was sent, even when the composer closed meanwhile.
    if (!cancelled.current) keep?.(sent, outcome.ok ? 'done' : 'typing');
    if (cancelled.current || !field.current) return;
    setSaving(false);
    if (outcome.ok) {
      onDone();
      const previous = opener.current;
      if (previous && previous !== document.body) previous.focus();
      if (!previous || previous === document.body || focusedElement() !== previous) focusFallback?.();
    } else setFailure(outcome);
  }

  function onKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (event.nativeEvent.isComposing) return;
    const { key } = event;
    if (key === 'Escape') {
      if (expanded) setMention(null);
      else cancel();
    } else if (key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      void save((signal) => submit(text, signal));
    } else if (event.target === field.current && expanded && (key === 'ArrowDown' || key === 'ArrowUp')) {
      const step = key === 'ArrowDown' ? 1 : -1;
      setActive((selected + step + candidates.length) % candidates.length);
    } else if (event.target === field.current && expanded && (key === 'Enter' || (key === 'Tab' && !event.shiftKey))) {
      insertMention(candidates[selected]);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return <form className="rmd-composer" onKeyDown={onKeyDown} onSubmit={(event) => {
    event.preventDefault();
    void save((signal) => submit(text, signal));
  }}>
    <label htmlFor={id}>{COPY[kind].label}</label>
    <textarea id={id} ref={field} value={text} readOnly={saving} role="combobox" aria-autocomplete="list"
      aria-expanded={expanded} aria-controls={expanded ? listId : undefined}
      aria-activedescendant={expanded ? `${listId}-${selected}` : undefined}
      onChange={(event) => {
        setText(event.currentTarget.value);
        keep?.(event.currentTarget.value, 'typing');
        setMention(mentionAt(event.currentTarget));
        setActive(0);
        setFailure(null);
      }}
      onSelect={(event) => {
        const { selectionStart, selectionEnd } = event.currentTarget;
        if (mention && (selectionStart !== mention.caret || selectionStart !== selectionEnd)) setMention(null);
      }}
      onBlur={() => setMention(null)} />
    {expanded && <ul id={listId} role="listbox" aria-label="People to mention" onMouseDown={(event) => event.preventDefault()}>
      {candidates.map((login, i) => <li key={login} id={`${listId}-${i}`} role="option" aria-selected={i === selected}
        style={i === selected ? { backgroundColor: 'Highlight', color: 'HighlightText', cursor: 'pointer' } : { cursor: 'pointer' }}
        onClick={() => insertMention(login)}>@{login}</li>)}
    </ul>}
    {(kind === 'new' || hasPending) && <p>People you mention are notified when you submit your review</p>}
    {kind === 'reply' && <p>{replyHint(hasPending)}</p>}
    {note && <p>{note}</p>}
    <div aria-live="polite">{message}</div>
    {retry && <button type="button" disabled={saving || !canSubmit} onClick={() => void save(retry)}>Post as a file comment</button>}
    <button type="submit" disabled={saving || !canSubmit}>{saving ? 'Saving…' : COPY[kind].button}</button>
    <button type="button" onClick={cancel}>Cancel</button>
  </form>;
}

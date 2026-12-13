import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import type { Gateway, OpData, OpVars, PrFile, PrRef } from '../../shared/gateway/types';
import { EXTERNAL_REL } from '../doc/links';
import { visibleControls } from '../doc/url';
import type { UserKey } from '../storage/prefs';
import { keepText, readKept, type KeptScope } from './kept-text';
import { canSubmit, unreviewedFiles, type FileOutcome } from './submit-rules';

type ReviewEvent = OpVars['submitReview']['event'];

export type SubmitReviewProps = {
  gateway: Gateway;
  pr: PrRef;
  /** The head commit the page shows. */
  headOid: string;
  viewerDidAuthor: boolean;
  files: PrFile[];
  /** The file list may be missing files. */
  incomplete: boolean;
  /** What the page learned about each opened file (R188). */
  outcomes: ReadonlyMap<string, FileOutcome>;
  /** PENDING comments in the loaded threads, or the pending review's own count; null when neither is known (F-42). */
  draftCount: number | null;
  hasPending: boolean;
  /** The adopted or known pending review, if any. */
  reviewId: string | null;
  forget(): void;
  refreshThreads(): void;
  /** F-15: whose summary is kept in this tab until it is submitted. */
  userKey?: UserKey | null;
};

const SUMMARY_LIMIT = 65_536;
const LIST_LIMIT = 50;
const HEAD_ROUNDS = 3;
const ACK_REASON = 'Tick the box to approve the files you have not reviewed here.';
const EVENTS: { value: ReviewEvent; label: string }[] = [
  { value: 'COMMENT', label: 'Comment' }, { value: 'APPROVE', label: 'Approve' }, { value: 'REQUEST_CHANGES', label: 'Request changes' },
];

/** New commits found from the page's head `from` to `head`. */
type Moved = { from: string; head: string; compare: OpData['compareHeads'] | null };

const NOTHING_TO_DISCARD = 'There was no pending review left to discard. It may have been submitted or discarded elsewhere.';

const files = (n: number) => `${n} ${n === 1 ? 'file' : 'files'}`;
const drafts = (n: number) => `${n} draft ${n === 1 ? 'comment' : 'comments'}`;

function FirstPaths({ paths }: { paths: readonly string[] }) {
  return <>
    <ul>{paths.slice(0, LIST_LIMIT).map((path, i) => <li key={`${i}:${path}`}>{visibleControls(path)}</li>)}</ul>
    {paths.length > LIST_LIMIT && <p>and {paths.length - LIST_LIMIT} more</p>}
  </>;
}

function NewCommits({ moved, prUrl, seen, onSeen, busy, seenBox }: {
  moved: Moved; prUrl: string; seen: boolean; onSeen(value: boolean): void; busy: boolean; seenBox: RefObject<HTMLInputElement | null>;
}) {
  const heading = useId();
  const { compare } = moved;
  return <section aria-labelledby={heading}>
    <h3 id={heading}>New commits since you opened this pull request</h3>
    {compare === null ? (
      <p>Review-MD couldn't list the new commits. <a href={prUrl} target="_blank" rel={EXTERNAL_REL}>Open the pull request on GitHub</a> to see them.</p>
    ) : <>
      {compare.status === 'diverged' && <p>This pull request's history was rewritten since you opened it.</p>}
      <ul>{compare.commits.map((c) => <li key={c.oid}>{c.author === null ? c.headline : `${c.headline} (${c.author})`}</li>)}</ul>
      {compare.totalCommits > compare.commits.length && <p>and {compare.totalCommits - compare.commits.length} more</p>}
      <p>Files changed:</p>
      <FirstPaths paths={compare.files.map((f) => f.path)} />
    </>}
    {/* R201: focus lands here when a submit stops on new commits; the heading says why. */}
    <label><input type="checkbox" ref={seenBox} checked={seen} disabled={busy} aria-describedby={heading}
      onChange={(event) => onSeen(event.currentTarget.checked)} /> I've seen these</label>
  </section>;
}

/** R185, R189, R190: the header's Submit review button, its panel, and Discard review. */
export function SubmitReview(p: SubmitReviewProps) {
  const { gateway, pr, headOid, viewerDidAuthor, draftCount } = p;
  const panelId = useId();
  const headingId = useId();
  const reasonId = useId();
  const summaryId = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const summaryField = useRef<HTMLTextAreaElement>(null);
  const discardButton = useRef<HTMLButtonElement>(null);
  const keepButton = useRef<HTMLButtonElement>(null);
  const seenBox = useRef<HTMLInputElement>(null);
  const focusSeen = useRef(false);
  const inFlight = useRef(false);
  const [open, setOpen] = useState(false);
  // F-15: the summary is kept in this tab per user and pull request, so a reload or "Show the latest version" keeps it.
  const keptScope = useMemo<KeptScope | null>(() => p.userKey ? { userKey: p.userKey, pr: { owner: pr.owner, repo: pr.repo, number: pr.number } } : null,
    [p.userKey, pr.owner, pr.repo, pr.number]);
  const keptSummary = () => (keptScope ? readKept(keptScope, 'summary')?.text : undefined) ?? '';
  const [summary, setSummary] = useState(keptSummary);
  const [summaryOf, setSummaryOf] = useState(keptScope);
  if (summaryOf !== keptScope) {
    setSummaryOf(keptScope);
    setSummary(keptSummary());
  }
  function changeSummary(text: string) {
    setSummary(text);
    if (keptScope) keepText(keptScope, 'summary', 'typing', { text });
  }
  const [chosen, setChosen] = useState<ReviewEvent>('COMMENT');
  // The acknowledgement holds for exactly the list it was ticked against (head, unreviewed paths, completeness).
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const [moved, setMoved] = useState<Moved | null>(null);
  const [seen, setSeen] = useState(false);
  // A new page head drops the new commits found from the old one, and their tick.
  const [movedFrom, setMovedFrom] = useState(headOid);
  if (movedFrom !== headOid) {
    setMovedFrom(headOid);
    setMoved(null);
    setSeen(false);
  }
  const [busy, setBusy] = useState<'submit' | 'discard' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const event: ReviewEvent = viewerDidAuthor ? 'COMMENT' : chosen;
  const prUrl = `https://github.com/${encodeURIComponent(pr.owner)}/${encodeURIComponent(pr.repo)}/pull/${pr.number}`;

  // R194: O(files) once per opening or change of the file facts, never per keystroke.
  const unreviewed = useMemo(() => open ? unreviewedFiles(p.files, p.outcomes) : [], [open, p.files, p.outcomes]);
  const ackKey = useMemo(() => `${headOid}\0${p.incomplete ? 'incomplete' : 'complete'}\0${unreviewed.join('\0')}`, [headOid, p.incomplete, unreviewed]);
  const acknowledged = acknowledgedKey === ackKey;
  // A moved head belongs to the head the page showed when it was found.
  const movedNow = moved !== null && moved.from === headOid && moved.head !== headOid ? moved : null;
  const rules = canSubmit({
    // Not known: a pending review is taken to hold drafts (GitHub refuses an empty one, and says so).
    event, summary, draftCount: draftCount ?? (p.hasPending ? 1 : 0), viewerDidAuthor, headMoved: movedNow !== null, newCommitsSeen: seen, unreviewed, acknowledged,
  });
  const check = rules.ok && event === 'APPROVE' && p.incomplete && !acknowledged ? { ok: false as const, reason: ACK_REASON } : rules;
  const showAck = event === 'APPROVE' && (unreviewed.length > 0 || p.incomplete);

  useEffect(() => { if (open) summaryField.current?.focus(); }, [open]);
  useEffect(() => { if (confirming) keepButton.current?.focus(); }, [confirming]);
  // R201: a submit that stopped on new commits moves focus to "I've seen these" once it is enabled again.
  useEffect(() => {
    if (busy !== null || !focusSeen.current) return;
    focusSeen.current = false;
    seenBox.current?.focus();
  }, [busy]);

  function close() {
    setOpen(false);
    setConfirming(false);
    setError(null);
    opener.current?.focus();
  }

  function finish(message: string) {
    p.refreshThreads();
    p.forget();
    changeSummary('');
    setChosen('COMMENT');
    setAcknowledgedKey(null);
    setMoved(null);
    setSeen(false);
    setAnnouncement(message);
    close();
  }

  /** The pending review as GitHub has it now. */
  async function readReview(): Promise<{ ok: true; id: string | null } | { ok: false; message: string }> {
    const pending = await gateway.call({ op: 'getPendingReview', pr, vars: {} });
    return pending.ok ? { ok: true, id: pending.data?.reviewId ?? null } : { ok: false, message: pending.error.message };
  }

  /** `undefined`: not known yet, so read. */
  async function findReview(known: string | null | undefined) {
    return known !== undefined ? { ok: true as const, id: known } : readReview();
  }

  /**
   * F-18: GitHub answers `forbidden` (and sometimes `not_found`) for a review that was sent or deleted elsewhere. Reads
   * the pending review again: the same one means the refusal is real.
   */
  const gone = (code: string) => code === 'forbidden' || code === 'not_found';

  async function submit() {
    if (inFlight.current || !check.ok) return;
    inFlight.current = true;
    setBusy('submit');
    setError(null);
    setAnnouncement('');
    const body = summary.trim() === '' ? '' : summary;
    let known = movedNow;
    let seenNow = seen;
    let review: string | null | undefined = p.reviewId ?? undefined;
    let recovered = false;
    try {
      for (let round = 0; ; round++) {
        // 1. The head as it is now.
        const fresh = await gateway.call({ op: 'getPullRequest', pr, vars: {} });
        if (!fresh.ok) { setError(fresh.error.message); return; }
        const head = fresh.data.headOid;
        // 2. New commits since the page's head: shown, and Approve or Request changes waits for "I've seen these".
        if (head === headOid) {
          known = null;
          setMoved(null);
        } else if (known?.head !== head) {
          const compare = await gateway.call({ op: 'compareHeads', pr, vars: { fromOid: headOid } }).catch(() => null);
          known = { from: headOid, head, compare: compare?.ok ? compare.data : null };
          seenNow = false;
          setMoved(known);
          setSeen(false);
        }
        if (event !== 'COMMENT' && known !== null && !seenNow) {
          focusSeen.current = true;
          return;
        }
        // 3. The pending review, or a new one on the head just read.
        const found = await findReview(review);
        if (!found.ok) { setError(found.message); return; }
        let reviewId = found.id;
        if (reviewId === null) {
          const created = await gateway.call({ op: 'createPendingReview', pr, vars: { commitOid: head } });
          if (!created.ok) { setError(created.error.message); return; }
          reviewId = created.data.reviewId;
        }
        // 4. Send, bound to that head.
        const result = await gateway.call({ op: 'submitReview', pr, vars: { reviewId, event, body, expectedHeadOid: head } });
        if (result.ok) {
          finish('Your review was submitted.');
          return;
        }
        if (result.error.code === 'head_moved' && round + 1 < HEAD_ROUNDS) continue;
        // The review may have been sent or deleted elsewhere: once per press, go on with what GitHub has now.
        if (gone(result.error.code) && !recovered) {
          const now = await readReview();
          if (now.ok && now.id !== reviewId) {
            recovered = true;
            if (p.reviewId !== null) p.forget();
            review = now.id;
            continue;
          }
        }
        setError(result.error.message);
        return;
      }
    } catch {
      setError('Could not submit your review. Try again.');
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  async function discard() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy('discard');
    setError(null);
    setAnnouncement('');
    try {
      const found = await findReview(p.reviewId ?? undefined);
      if (!found.ok) { setError(found.message); return; }
      if (found.id !== null) {
        const result = await gateway.call({ op: 'discardReview', pr, vars: { reviewId: found.id } });
        if (!result.ok) {
          const now = gone(result.error.code) ? await readReview() : null;
          // F-18: nothing pending any more (sent or discarded elsewhere): there is nothing left to do.
          if (now?.ok && now.id === null) { finish(NOTHING_TO_DISCARD); return; }
          // A different pending review (started elsewhere) is never deleted unseen: the page shows it first.
          if (now?.ok && now.id !== found.id) {
            p.forget();
            p.refreshThreads();
            setError('Your pending review changed elsewhere. Check your draft comments, then try again.');
            return;
          }
          setError(result.error.message);
          return;
        }
      }
      finish('Your pending review was discarded.');
    } catch {
      setError('Could not discard your pending review. Try again.');
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  function keep() {
    setConfirming(false);
    setError(null);
    discardButton.current?.focus();
  }

  function onKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Escape' || e.nativeEvent.isComposing || busy !== null) return;
    e.preventDefault();
    e.stopPropagation();
    if (confirming) keep();
    else close();
  }

  return <div className="rmd-submit">
    <button type="button" ref={opener} aria-expanded={open} aria-controls={open ? panelId : undefined}
      onClick={() => (open ? close() : setOpen(true))}>
      {draftCount !== null && draftCount > 0 ? `Submit review (${draftCount})` : 'Submit review'}
    </button>
    <div aria-live="polite" role="status">{announcement}</div>
    {open && <div id={panelId} role="dialog" aria-labelledby={headingId} className="panel" onKeyDown={onKeyDown}>
      <h2 id={headingId}>Submit review</h2>
      {!viewerDidAuthor && <div role="radiogroup" aria-label="Kind of review">
        {EVENTS.map(({ value, label }) => <label key={value}>
          <input type="radio" name={`${panelId}-event`} value={value} checked={chosen === value} disabled={busy !== null}
            onChange={() => setChosen(value)} /> {label}
        </label>)}
      </div>}
      <label htmlFor={summaryId}>Summary</label>
      <textarea id={summaryId} ref={summaryField} value={summary} maxLength={SUMMARY_LIMIT} readOnly={busy !== null}
        onChange={(e) => { changeSummary(e.currentTarget.value); }} />
      {showAck && <div data-role="acknowledgement">
        <label>
          <input type="checkbox" checked={acknowledged} disabled={busy !== null}
            onChange={(e) => setAcknowledgedKey(e.currentTarget.checked ? ackKey : null)} />{' '}
          {unreviewed.length > 0
            ? `Approving also approves ${files(unreviewed.length)} you have not reviewed here.`
            : 'This pull request has more files than Review-MD could list. Approving also approves them.'}
        </label>
        {unreviewed.length > 0 && <FirstPaths paths={unreviewed} />}
        {unreviewed.length > 0 && p.incomplete && <p>This pull request has more files than Review-MD could list. Approving also approves them.</p>}
      </div>}
      {movedNow && <NewCommits moved={movedNow} prUrl={prUrl} seen={seen} onSeen={setSeen} busy={busy !== null} seenBox={seenBox} />}
      {error && <p role="alert">{error}</p>}
      {/* R201: while busy the buttons keep focus (aria-disabled, guarded by inFlight) rather than being disabled. */}
      <button type="button" disabled={busy === null && !check.ok} aria-disabled={busy !== null ? true : undefined}
        aria-describedby={check.ok ? undefined : reasonId}
        onClick={() => void submit()}>{busy === 'submit' ? 'Submitting…' : 'Submit review'}</button>
      {!check.ok && <p id={reasonId}>{check.reason}</p>}
      {p.hasPending && <div>
        <button type="button" ref={discardButton} aria-expanded={confirming} aria-disabled={busy !== null ? true : undefined}
          onClick={() => { if (busy !== null) return; setError(null); setConfirming(true); }}>Discard review</button>
        {confirming && <div>
          <p>Discard your pending review? Its {draftCount === null ? 'draft comments' : drafts(draftCount)} will be deleted.</p>
          <button type="button" aria-disabled={busy !== null ? true : undefined}
            onClick={() => void discard()}>{busy === 'discard' ? 'Discarding…' : 'Discard'}</button>
          <button type="button" ref={keepButton} disabled={busy !== null} onClick={keep}>Keep</button>
        </div>}
      </div>}
    </div>}
  </div>;
}

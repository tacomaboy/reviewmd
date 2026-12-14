// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CATALOG } from '../../shared/gateway/catalog';
import type { CallOptions, Gateway, OpName, OpRequest, OpResult, PrFile, PrRef, PullRequestInfo, Thread, WriteAccess } from '../../shared/gateway/types';
import type { VaultStatus } from '../../shared/vault-protocol';
import type { SubmitReviewProps } from '../review/SubmitPanel';
import type { DocumentViewProps } from '../doc/DocumentView';

// R188 and R189: the page keeps each opened file's outcome for its PR and head, and offers Submit review.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const HEAD = 'a'.repeat(40);
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'T', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: HEAD, baseOid: 'b'.repeat(40), participants: [],
};
const access: WriteAccess = { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE' };
const file = (path: string): PrFile => ({ path, previousPath: null, status: 'modified', patch: '@@ -1 +1 @@', blobSha: 'c'.repeat(40), binary: false });
const draftThread: Thread = {
  id: 't1', path: 'docs/guide.md', subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, diffSide: 'RIGHT', startDiffSide: null,
  isResolved: false, isOutdated: false, viewerCanResolve: true, viewerCanUnresolve: false, viewerCanReply: true,
  comments: [1, 2].map((i) => ({
    id: `c${i}`, author: { login: 'me', avatarUrl: '' }, association: 'MEMBER', body: 'x', bodyHtml: '<p>x</p>',
    createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', state: 'PENDING' as const, editor: null,
  })),
};

function gateway(o: { access?: WriteAccess; threads?: Thread[] } = {}): Gateway {
  return {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      const answers: { [K in OpName]?: OpResult<K> } = {
        getPullRequest: { ok: true, data: info }, getWriteAccess: { ok: true, data: o.access ?? access },
        listPrFiles: { ok: true, data: { files: [file('docs/guide.md'), file('docs/other.md'), file('src/app.ts')], nextPage: null } },
        listThreads: { ok: true, data: { threads: o.threads ?? [], endCursor: null, hasNextPage: false } },
        getPendingReview: { ok: true, data: null },
      };
      return answers[req.op] as OpResult<N>;
    },
  };
}

let host: HTMLElement;
let root: Root;
let reported: DocumentViewProps['onOutcome'];
beforeEach(() => {
  vi.resetModules();
  reported = undefined;
  vi.doMock('../doc/DocumentView', () => ({
    DocumentView: (p: DocumentViewProps) => { reported = p.onOutcome; return <p data-role="dv">document view for {p.path}</p>; },
  }));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.doUnmock('../doc/DocumentView'); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
async function show(gw: Gateway, path?: string) {
  const { PrPage } = await import('./PrPage');
  await act(async () => { root.render(<PrPage gateway={gw} mode="worker" pr={PR} file={path} vault={null} appSlug={null} onOpenKeys={() => {}} />); });
  await settle();
  return (next?: string) => act(async () => { root.render(<PrPage gateway={gw} mode="worker" pr={PR} file={next} vault={null} appSlug={null} onOpenKeys={() => {}} />); });
}
const opener = () => host.querySelector<HTMLButtonElement>('.rmd-submit > button');
const ackLabel = () => [...host.querySelectorAll('[data-role="acknowledgement"] label')].map((l) => l.textContent?.trim())[0];

test('the header button counts the drafts in the loaded threads and is hidden when the page does not allow commenting', async () => {
  await show(gateway({ threads: [draftThread] }));
  expect(opener()?.textContent).toBe('Submit review (2)');
  act(() => root.unmount());
  root = createRoot(host);
  await show(gateway({ access: { ...access, appInstalled: false } }));
  expect(opener()).toBeNull();
});

test('a file the document view reports as ok drops out of the files to acknowledge; coarse keeps it in', async () => {
  const navigate = await show(gateway(), 'docs/guide.md');
  expect(reported).toBeTypeOf('function');
  act(() => opener()!.click());
  const approve = [...host.querySelectorAll('[role="radiogroup"] label')].find((l) => l.textContent?.trim() === 'Approve')!.querySelector('input')!;
  act(() => approve.click());
  expect(ackLabel()).toBe('Approving also approves 3 files you have not reviewed here.');
  act(() => reported!({ path: 'docs/guide.md', headOid: HEAD, outcome: 'ok' }));
  expect(ackLabel()).toBe('Approving also approves 2 files you have not reviewed here.');
  // A report for another head is not this page's.
  act(() => reported!({ path: 'docs/other.md', headOid: 'f'.repeat(40), outcome: 'ok' }));
  expect(ackLabel()).toBe('Approving also approves 2 files you have not reviewed here.');
  // Kept while moving between files of the same PR.
  await navigate('docs/other.md');
  await settle();
  act(() => reported!({ path: 'docs/other.md', headOid: HEAD, outcome: 'coarse' }));
  expect(ackLabel()).toBe('Approving also approves 2 files you have not reviewed here.');
  expect([...host.querySelectorAll('[data-role="acknowledgement"] li')].map((li) => li.textContent)).toEqual(['docs/other.md', 'src/app.ts']);
});

const pendingReview = (draftCount: number) => ({ reviewId: 'R9', commitOid: HEAD, draftCount });
function counting(base: Gateway, answers: Partial<{ [K in OpName]: () => OpResult<K> }>) {
  const calls: OpName[] = [];
  const gw: Gateway = {
    async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
      calls.push(req.op);
      const answer = answers[req.op] as (() => OpResult<N>) | undefined;
      return answer ? answer() : base.call(req);
    },
  };
  return { gw, calls };
}
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);

test('F-42: drafts started elsewhere count as a pending review, and the page reads the review again', async () => {
  const reads = [null, pendingReview(2)];
  const { gw, calls } = counting(gateway({ threads: [draftThread] }), { getPendingReview: () => ({ ok: true, data: reads.length > 1 ? reads.shift()! : reads[0] }) });
  await show(gw);
  expect(opener()?.textContent).toBe('Submit review (2)');
  act(() => opener()!.click());
  expect(button('Discard review')).toBeDefined();
  expect(calls.filter((op) => op === 'getPendingReview')).toHaveLength(2);
});

test('F-42: with the comments not loaded, the count comes from the pending review itself', async () => {
  const { gw } = counting(gateway(), {
    listThreads: () => ({ ok: false, error: { code: 'upstream', message: 'GitHub had a problem. Try again.' } }),
    getPendingReview: () => ({ ok: true, data: pendingReview(3) }),
  });
  await show(gw);
  expect(opener()?.textContent).toBe('Submit review (3)');
  act(() => opener()!.click());
  // A Comment review with drafts and no summary may be sent.
  expect([...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Submit review')?.disabled).toBe(false);
  act(() => button('Discard review')!.click());
  expect(host.textContent).toContain('Discard your pending review? Its 3 draft comments will be deleted.');
});

test('R289: with your own key, every write the page makes carries the account the vault reported for the owner; reads carry none', async () => {
  let doc: DocumentViewProps | undefined;
  let submit: SubmitReviewProps | undefined;
  vi.doMock('../doc/DocumentView', () => ({ DocumentView: (p: DocumentViewProps) => { doc = p; return null; } }));
  vi.doMock('../review/SubmitPanel', () => ({ SubmitReview: (p: SubmitReviewProps) => { submit = p; return null; } }));
  try {
    const seen: Array<[OpName, unknown]> = [];
    const base = gateway();
    const gw: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>> {
        seen.push([req.op, opts]);
        if (req.op === 'createPendingReview') return { ok: true, data: { reviewId: 'R1' } } as OpResult<N>;
        return base.call(req);
      },
    };
    const vault: VaultStatus = { locked: false, configured: true, owners: [{ owner: 'ACME', login: 'Octo', kind: 'fine-grained' }] };
    const { PrPage } = await import('./PrPage');
    await act(async () => { root.render(<PrPage gateway={gw} mode="vault" pr={PR} file="docs/guide.md" vault={vault} appSlug={null} onOpenKeys={() => {}} />); });
    await settle();
    await act(async () => { await doc!.commenting!.add(async () => ({ ok: true, data: { threadId: 'T', commentId: 'C' } }) as OpResult<'addDraftThread'>); });
    await act(async () => { await doc!.commenting!.writer!.call({ op: 'resolveThread', pr: PR, vars: { threadId: 'T' } }); });
    await act(async () => { await submit!.gateway.call({ op: 'discardReview', pr: PR, vars: { reviewId: 'R1' } }); });
    expect(seen.filter(([op]) => CATALOG[op].write)).toEqual([
      ['createPendingReview', { account: 'octo' }], ['resolveThread', { account: 'octo' }], ['discardReview', { account: 'octo' }],
    ]);
    expect(seen.filter(([op]) => !CATALOG[op].write).every(([, opts]) => opts === undefined)).toBe(true);
  } finally {
    vi.doUnmock('../review/SubmitPanel');
  }
});

const keyFor = (login: string): VaultStatus => ({ locked: false, configured: true, owners: [{ owner: 'acme', login, kind: 'fine-grained' }] });

test('R289: a submit clicked under one account sends its writes as that account when the page hears of another during its reads', async () => {
  const seen: Array<[OpName, unknown]> = [];
  let gate: Promise<void> | null = null;
  let open!: () => void;
  const base = gateway({ threads: [draftThread] });
  const gw: Gateway = {
    async call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>> {
      seen.push([req.op, opts]);
      if (req.op === 'getPullRequest' && gate) { const g = gate; gate = null; await g; }
      if (req.op === 'createPendingReview') return { ok: true, data: { reviewId: 'R1' } } as OpResult<N>;
      if (req.op === 'submitReview') return { ok: true, data: {} } as OpResult<N>;
      return base.call(req);
    },
  };
  const { PrPage } = await import('./PrPage');
  const render = (v: VaultStatus) => act(async () => { root.render(<PrPage gateway={gw} mode="vault" pr={PR} vault={v} appSlug={null} onOpenKeys={() => {}} />); });
  await render(keyFor('Alice'));
  await settle();
  act(() => opener()!.click());
  gate = new Promise((r) => { open = r; });
  const send = [...host.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((b) => b.textContent === 'Submit review')!;
  act(() => send.click());
  await settle();
  await render(keyFor('Bob')); // while the submit reads the head; the page reads the PR again as Bob
  await settle();
  open();
  await settle();
  expect(seen.filter(([op]) => CATALOG[op].write)).toEqual([['createPendingReview', { account: 'alice' }], ['submitReview', { account: 'alice' }]]);
});

test('R289: while the page is read again after a key change, its writes and pending review stay the shown data\'s account\'s, then move to the new one', async () => {
  let submit: SubmitReviewProps | undefined;
  vi.doMock('../review/SubmitPanel', () => ({ SubmitReview: (p: SubmitReviewProps) => { submit = p; return null; } }));
  try {
    const seen: Array<[OpName, unknown]> = [];
    let held: (() => void) | null = null;
    let hold = false;
    let holder = 'alice'; // whose key the vault holds: reads are answered for that account
    const base = gateway({ threads: [draftThread] });
    const gw: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>, opts?: CallOptions): Promise<OpResult<N>> {
        if (CATALOG[req.op].write) { seen.push([req.op, opts]); return { ok: true, data: {} } as OpResult<N>; }
        if (req.op === 'listThreads' && hold) { hold = false; await new Promise<void>((r) => { held = r; }); }
        if (req.op === 'getPendingReview') {
          return { ok: true, data: { reviewId: holder === 'alice' ? 'R_ALICE' : 'R_BOB', commitOid: HEAD, draftCount: 2 } } as OpResult<N>;
        }
        return base.call(req);
      },
    };
    const discard = () => act(async () => { await submit!.gateway.call({ op: 'discardReview', pr: PR, vars: { reviewId: 'R1' } }); });
    const { PrPage } = await import('./PrPage');
    const render = (v: VaultStatus) => act(async () => { root.render(<PrPage gateway={gw} mode="vault" pr={PR} vault={v} appSlug={null} onOpenKeys={() => {}} />); });
    await render(keyFor('Alice'));
    await settle();
    expect(submit!.reviewId).toBe('R_ALICE');
    hold = true;
    holder = 'bob';
    await render(keyFor('Bob'));
    await settle();
    expect(held).not.toBeNull(); // Bob's read of the threads is still out: the page shows what was read as Alice
    expect(submit!.reviewId).toBe('R_ALICE');
    await discard();
    held!();
    await settle();
    expect(submit!.reviewId).toBe('R_BOB');
    await discard();
    expect(seen).toEqual([['discardReview', { account: 'alice' }], ['discardReview', { account: 'bob' }]]);
  } finally {
    vi.doUnmock('../review/SubmitPanel');
  }
});

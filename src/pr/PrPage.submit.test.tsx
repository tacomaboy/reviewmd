// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrFile, PrRef, PullRequestInfo, Thread, WriteAccess } from '../../shared/gateway/types';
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

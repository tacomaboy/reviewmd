// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PollDigest, PrFile, PrRef, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';
import { PrPage, type PrPageProps } from './PrPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 4 };
const OLD = 'a'.repeat(40);
const NEW = 'f'.repeat(40);
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'Rewrite the guide', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: OLD, baseOid: 'b'.repeat(40), participants: [],
};
const access: WriteAccess = { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE' };
const file = (path: string): PrFile => ({ path, previousPath: null, status: 'modified', patch: '', blobSha: 'c'.repeat(40), binary: false });
const BANNER = 'This pull request has new commits since you opened it.';

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('navigator', { userAgent: 'test', language: 'en-US', languages: ['en-US'] });
  vi.stubGlobal('BroadcastChannel', undefined);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, 'visibilityState');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const banners = () => [...host.querySelectorAll('[role="status"]')].filter((el) => el.textContent === BANNER);
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name);

describe('PrPage new-commits banner (R205)', () => {
  test('shows once when the head moves, and "Show the latest version" loads it', async () => {
    let head = OLD;
    let opens = 0;
    const digest = (): PollDigest => ({ headOid: NEW, updatedAt: 'U1', threads: [] });
    const gateway: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
        const answers: { [K in OpName]?: OpResult<K> } = {
          getPullRequest: { ok: true, data: { ...info, headOid: head } },
          getWriteAccess: { ok: true, data: access },
          listPrFiles: { ok: true, data: { files: [file('docs/guide.md')], nextPage: null } },
          listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
          getPendingReview: { ok: true, data: null },
          pollPr: { ok: true, data: digest() },
        };
        if (req.op === 'getPullRequest') opens++;
        return answers[req.op] as OpResult<N>;
      },
    };
    const props: PrPageProps = { gateway, userKey: 'gh:1', mode: 'worker', pr: PR, vault: null, appSlug: null, onOpenKeys: vi.fn() };
    await act(async () => { root.render(<PrPage {...props} />); });
    expect(host.querySelector('h1')!.textContent).toBe('Rewrite the guide');
    expect(banners()).toHaveLength(0);

    await wait(30_000);
    expect(banners()).toHaveLength(1);
    await wait(60_000);
    expect(banners()).toHaveLength(1);

    head = NEW;
    await act(async () => { button('Show the latest version')!.click(); });
    expect(opens).toBe(2);
    expect(banners()).toHaveLength(0);
    expect(host.querySelector('h1')!.textContent).toBe('Rewrite the guide');
    await wait(30_000);
    expect(banners()).toHaveLength(0); // the page now shows the new head
  });

  test('no banner while the head is the one the page loaded', async () => {
    const gateway: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
        const answers: { [K in OpName]?: OpResult<K> } = {
          getPullRequest: { ok: true, data: info },
          getWriteAccess: { ok: true, data: access },
          listPrFiles: { ok: true, data: { files: [file('docs/guide.md')], nextPage: null } },
          listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
          getPendingReview: { ok: true, data: null },
          pollPr: { ok: true, data: { headOid: OLD.toUpperCase(), updatedAt: 'U1', threads: [] } },
        };
        return answers[req.op] as OpResult<N>;
      },
    };
    await act(async () => { root.render(<PrPage gateway={gateway} mode="worker" pr={PR} vault={null} appSlug={null} onOpenKeys={vi.fn()} />); });
    await wait(90_000);
    expect(banners()).toHaveLength(0);
    expect(button('Show the latest version')).toBeUndefined();
  });
});

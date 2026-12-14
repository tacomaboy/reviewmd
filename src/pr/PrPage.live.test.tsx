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
const status = () => host.querySelector('[data-role="new-commits"] [role="status"]');
const banners = () => [...host.querySelectorAll('[role="status"]')].filter((el) => el.textContent === BANNER);
const button = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name);

describe('PrPage new-commits banner (R205)', () => {
  test('announces in the mounted status region and focuses the heading once the button reload finishes', async () => {
    let head = OLD;
    let opens = 0;
    let finishReload!: () => void;
    const reloading = new Promise<void>((resolve) => { finishReload = resolve; });
    const digest = (): PollDigest => ({ headOid: NEW, updatedAt: 'U1', threads: [] });
    const gateway: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
        if (req.op === 'getPullRequest' && ++opens === 2) await reloading;
        const answers: { [K in OpName]?: OpResult<K> } = {
          getPullRequest: { ok: true, data: { ...info, headOid: head } },
          getWriteAccess: { ok: true, data: access },
          listPrFiles: { ok: true, data: { files: [file('docs/guide.md')], nextPage: null } },
          listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
          getPendingReview: { ok: true, data: null },
          pollPr: { ok: true, data: digest() },
        };
        return answers[req.op] as OpResult<N>;
      },
    };
    const props: PrPageProps = { gateway, userKey: 'gh:1', mode: 'worker', pr: PR, vault: null, appSlug: null, onOpenKeys: vi.fn() };
    await act(async () => { root.render(<PrPage {...props} />); });
    const heading = host.querySelector('h1')!;
    expect(heading.textContent).toBe('Rewrite the guide');
    expect(document.activeElement).not.toBe(heading);
    const region = status();
    expect(region?.textContent).toBe('');
    expect(banners()).toHaveLength(0);

    await wait(30_000);
    expect(banners()).toEqual([region]);
    await wait(60_000);
    expect(banners()).toEqual([region]);

    head = NEW;
    const latest = button('Show the latest version')!;
    latest.focus();
    await act(async () => { latest.click(); });
    expect(opens).toBe(2);
    expect(status()).toBe(region);
    expect(banners()).toHaveLength(0);
    expect(host.textContent).toContain('Opening this pull request…');
    expect(document.activeElement).not.toBe(heading);

    await act(async () => { finishReload(); });
    expect(heading.textContent).toBe('Rewrite the guide');
    expect(heading.tabIndex).toBe(-1);
    expect(document.activeElement).toBe(heading);
    expect(status()).toBe(region);
    await wait(30_000);
    expect(banners()).toHaveLength(0); // the page now shows the new head
  });

  test('the banner clears when the loaded head returns and reappears if it moves again', async () => {
    let head = OLD.toUpperCase();
    const gateway: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
        const answers: { [K in OpName]?: OpResult<K> } = {
          getPullRequest: { ok: true, data: info },
          getWriteAccess: { ok: true, data: access },
          listPrFiles: { ok: true, data: { files: [file('docs/guide.md')], nextPage: null } },
          listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
          getPendingReview: { ok: true, data: null },
          pollPr: { ok: true, data: { headOid: head, updatedAt: 'U1', threads: [] } },
        };
        return answers[req.op] as OpResult<N>;
      },
    };
    await act(async () => { root.render(<PrPage gateway={gateway} mode="worker" pr={PR} vault={null} appSlug={null} onOpenKeys={vi.fn()} />); });
    await wait(90_000);
    expect(banners()).toHaveLength(0);
    expect(button('Show the latest version')).toBeUndefined();

    head = NEW;
    await wait(30_000);
    expect(banners()).toHaveLength(1);

    head = OLD.toUpperCase();
    await wait(30_000);
    expect(status()?.textContent).toBe('');
    expect(button('Show the latest version')).toBeUndefined();

    head = NEW;
    await wait(30_000);
    expect(banners()).toHaveLength(1);
  });
});

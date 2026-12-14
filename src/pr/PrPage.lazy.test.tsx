// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrRef, PullRequestInfo, Thread, WriteAccess } from '../../shared/gateway/types';

// R93: the document view (Milkdown, CodeMirror, DOMPurify) is its own chunk, loaded only when a file is opened.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'T', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), participants: [],
};
const access: WriteAccess = { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE' };
const gw: Gateway = {
  async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
    const answers: { [K in OpName]?: OpResult<K> } = {
      getPullRequest: { ok: true, data: info }, getWriteAccess: { ok: true, data: access },
      listPrFiles: { ok: true, data: { files: ['docs/guide.md', 'docs/other.md'].map((path) => ({ path, previousPath: null, status: 'modified' as const, patch: '', blobSha: 'c'.repeat(40), binary: false })), nextPage: null } },
      listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
    };
    return answers[req.op] as OpResult<N>;
  },
};

let host: HTMLElement;
let root: Root;
beforeEach(() => { vi.resetModules(); host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); vi.doUnmock('../doc/DocumentView'); });

const settle = () => act(async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); });
async function show(file?: string) {
  const { PrPage } = await import('./PrPage');
  await act(async () => { root.render(<PrPage gateway={gw} mode="worker" pr={PR} file={file} vault={null} appSlug={null} onOpenKeys={() => {}} />); });
  await settle();
}
const okModule = () => ({ DocumentView: (p: { path: string; threads: Thread[] | null }) => <p data-role="dv" data-threads={p.threads?.length}>document view for {p.path}</p> });

describe('PrPage loads the document view on demand (R93)', () => {
  test('the file list does not load it; opening a file does', async () => {
    const loaded = vi.fn();
    vi.doMock('../doc/DocumentView', () => { loaded(); return okModule(); });
    await show();
    expect(loaded).not.toHaveBeenCalled();
    root.unmount();
    root = createRoot(host);
    await show('docs/guide.md');
    expect(loaded).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-role="dv"]')?.textContent).toBe('document view for docs/guide.md');
    expect(host.querySelector('[data-role="dv"]')?.getAttribute('data-threads')).toBe('0');
  });

  test('N9: a chunk that fails to load offers "Reload the page" (a newer deploy may have removed it), not Try again', async () => {
    vi.doMock('../doc/DocumentView', () => { throw new Error('Failed to fetch dynamically imported module'); });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = vi.spyOn(window.location, 'reload').mockImplementation(() => {});
    try {
      await show('docs/guide.md');
      const panel = host.querySelector('[data-role="open-file"] [role="alert"]')!;
      expect(panel.textContent).toContain('Review-MD may have been updated');
      expect([...panel.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Reload the page']);
      expect(host.querySelector('[data-role="dv"]')).toBeNull();
      await act(async () => { (panel.querySelector('button') as HTMLButtonElement).click(); });
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      quiet.mockRestore();
      reload.mockRestore();
    }
  });

  test('N9: a vite:preloadError while the chunk loads (one of its files failed) is a chunk-load failure too', async () => {
    vi.doMock('../doc/DocumentView', () => {
      window.dispatchEvent(Object.assign(new Event('vite:preloadError', { cancelable: true }), { payload: new Error('preload') }));
      return okModule();
    });
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await show('docs/guide.md');
      expect(host.querySelector('[data-role="dv"]')).toBeNull();
      expect([...host.querySelectorAll('button')].map((b) => b.textContent)).toContain('Reload the page');
    } finally {
      quiet.mockRestore();
    }
  });

  test("N9: a document view that fails while drawing is told apart from a failed chunk: \"couldn't show\" with Try again", async () => {
    let fail = true;
    vi.doMock('../doc/DocumentView', () => ({ DocumentView: (p: { path: string }) => { if (fail) throw new Error('render bug'); return <p data-role="dv">document view for {p.path}</p>; } }));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await show('docs/guide.md');
      const panel = host.querySelector('[data-role="open-file"] [role="alert"]')!;
      expect(panel.textContent).toContain("Review-MD couldn't show this file.");
      expect(panel.textContent).not.toContain('Reload');
      fail = false;
      const again = [...panel.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
      await act(async () => { again.click(); });
      await settle();
      expect(host.querySelector('[data-role="dv"]')?.textContent).toBe('document view for docs/guide.md');
    } finally {
      quiet.mockRestore();
    }
  });

  test("ci-lazy-e2e #2: going straight to another file (the address changes, the page stays) clears the previous file's \"couldn't show\" panel", async () => {
    vi.doMock('../doc/DocumentView', () => ({ DocumentView: (p: { path: string }) => { if (p.path === 'docs/guide.md') throw new Error('render bug'); return <p data-role="dv">document view for {p.path}</p>; } }));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await show('docs/guide.md');
      expect(host.querySelector('[data-role="open-file"] [role="alert"]')?.textContent).toContain("couldn't show this file");
      await show('docs/other.md');
      expect(host.querySelector('[data-role="open-file"] [role="alert"]')).toBeNull();
      expect(host.querySelector('[data-role="dv"]')?.textContent).toBe('document view for docs/other.md');
    } finally {
      quiet.mockRestore();
    }
  });
});

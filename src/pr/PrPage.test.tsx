// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, GatewayError, OpName, OpRequest, OpResult, PrFile, PrRef, PullRequestInfo, WriteAccess } from '../../shared/gateway/types';
import type { VaultStatus } from '../../shared/vault-protocol';
import { PrPage, type PrPageProps } from './PrPage';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'outsider', repo: 'docs', number: 4 };
const info: PullRequestInfo = {
  nodeId: 'PR_1', title: 'Rewrite <b>the</b> guide', state: 'OPEN', isDraft: false, locked: false, repoArchived: false, headRefDeleted: false,
  isCrossRepository: false, author: 'octo', viewerDidAuthor: false, headOid: 'a'.repeat(40), baseOid: 'b'.repeat(40), participants: [],
};
const access: WriteAccess = { viewerCanEditFiles: true, viewerCanPush: true, appInstalled: true, viewerPermission: 'WRITE' };
const file = (path: string): PrFile => ({ path, previousPath: null, status: 'modified', patch: '', blobSha: 'c'.repeat(40), binary: false });

type Over = { [N in OpName]?: OpResult<N> };
function gw(over: Over = {}): Gateway {
  const answers: Over = {
    getPullRequest: { ok: true, data: info }, getWriteAccess: { ok: true, data: access },
    listPrFiles: { ok: true, data: { files: [file('docs/guide.md'), file('src/app.ts')], nextPage: null } },
    listThreads: { ok: true, data: { threads: [], endCursor: null, hasNextPage: false } },
    ...over,
  };
  return { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> { return answers[req.op] as OpResult<N>; } };
}
const fail = (code: GatewayError['code'], extra: Partial<GatewayError> = {}): { ok: false; error: GatewayError } => ({ ok: false, error: { code, message: 'x', ...extra } });

let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

async function show(gateway: Gateway, o: Partial<PrPageProps> = {}): Promise<PrPageProps> {
  const props: PrPageProps = { gateway, mode: 'worker', pr: PR, vault: null, appSlug: 'reviewmd-e2e', onOpenKeys: vi.fn(), onLoaded: vi.fn(), ...o };
  await act(async () => { root.render(<PrPage {...props} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  return props;
}
const text = () => host.textContent ?? '';
const link = (name: RegExp) => [...host.querySelectorAll('a')].find((a) => name.test(a.textContent ?? ''));

describe('PrPage', () => {
  test('a loaded PR shows its title as text, the file list, and tells the app it loaded', async () => {
    const p = await show(gw());
    expect(host.querySelector('h1')!.textContent).toContain('Rewrite <b>the</b> guide');
    expect(host.querySelector('b')).toBeNull();
    expect(text()).toContain('outsider/docs#4');
    expect(link(/docs\/guide\.md/)).toBeDefined();
    expect(text()).toContain('not shown in ReviewMD');
    expect(p.onLoaded).toHaveBeenCalledWith(PR);
  });

  test('app not installed on a public repo: read-only banner with Install and Request links using the app slug', async () => {
    const p = await show(gw({ getWriteAccess: { ok: true, data: { ...access, appInstalled: false, viewerPermission: 'READ', viewerCanEditFiles: false } } }));
    expect(text()).toContain("ReviewMD isn't installed on outsider yet");
    const install = link(/^Install/)!;
    const request = link(/^Request/)!;
    for (const a of [install, request]) {
      expect(a.getAttribute('href')).toBe('https://github.com/apps/reviewmd-e2e/installations/new');
      expect(a.getAttribute('rel')).toBe('noopener noreferrer');
      expect(a.getAttribute('target')).toBe('_blank');
    }
    expect(link(/docs\/guide\.md/)).toBeDefined(); // it still opens, read-only
    expect(p.onLoaded).toHaveBeenCalled();
  });

  test('the banner has no links when the app slug is not known (or not a valid name)', async () => {
    await show(gw({ getWriteAccess: { ok: true, data: { ...access, appInstalled: false } } }), { appSlug: null });
    expect(text()).toContain("ReviewMD isn't installed on outsider yet");
    expect(link(/^Install/)).toBeUndefined();
    await show(gw({ getWriteAccess: { ok: true, data: { ...access, appInstalled: false } } }), { appSlug: '../evil' });
    expect(link(/^Install/)).toBeUndefined();
  });

  test('app not installed on a private repo: the PR does not open and the page says the app must be installed first', async () => {
    for (const code of ['not_installed', 'not_found'] as const) {
      const p = await show(gw({ getPullRequest: fail(code) }));
      expect(text()).toContain('ReviewMD must be installed on outsider before this pull request can open');
      expect(text()).not.toMatch(/exists|does not exist|doesn't exist/);
      expect(host.querySelector('h1')!.textContent).not.toContain('Rewrite');
      expect(host.querySelector('ul')).toBeNull(); // no file list
      expect(link(/^Install/)!.getAttribute('href')).toBe('https://github.com/apps/reviewmd-e2e/installations/new');
      expect(p.onLoaded).not.toHaveBeenCalled();
    }
  });

  test('your own key: no key for the owner offers "Add your own key for owner" and opens the keys window from the click', async () => {
    const vault: VaultStatus = { locked: false, configured: true, owners: [{ owner: 'acme', login: 'octo', kind: 'fine-grained' }] };
    const p = await show(gw({ getPullRequest: fail('locked', { owner: 'outsider' }) }), { mode: 'vault', vault });
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Add your own key for outsider')!;
    expect(btn).toBeDefined();
    expect(link(/^Install/)).toBeUndefined();
    expect(p.onLoaded).not.toHaveBeenCalled();
    act(() => { btn.click(); });
    expect(p.onOpenKeys).toHaveBeenCalledWith({ owner: 'outsider', pr: PR });
  });

  test('your own key, locked keys: the button says unlock', async () => {
    const vault: VaultStatus = { locked: true, configured: true, owners: [] };
    await show(gw({ getPullRequest: fail('locked', { owner: 'outsider' }) }), { mode: 'vault', vault });
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Unlock your keys')).toBe(true);
  });

  test('your own key that cannot see the PR names the owner and offers to add another key', async () => {
    const vault: VaultStatus = { locked: false, configured: true, owners: [{ owner: 'outsider', login: 'octo', kind: 'fine-grained' }] };
    await show(gw({ getPullRequest: fail('not_found') }), { mode: 'vault', vault });
    expect(text()).toContain("outsider's key can't see this pull request");
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Add your own key for outsider')).toBe(true);
  });

  test('merged PR: banner explains, comments are not blocked', async () => {
    await show(gw({ getPullRequest: { ok: true, data: { ...info, state: 'MERGED' } } }));
    expect(text()).toContain('This pull request is merged');
    expect(host.querySelector('[data-role="state-banner"]')).not.toBeNull();
  });

  test('locked, archived and deleted branch each get a plain sentence', async () => {
    await show(gw({ getPullRequest: { ok: true, data: { ...info, locked: true, repoArchived: true, headRefDeleted: true } }, getWriteAccess: { ok: true, data: { ...access, viewerPermission: 'READ', viewerCanEditFiles: false } } }));
    expect(text()).toContain('archived');
    expect(text()).toContain('conversation is locked');
    expect(text()).toContain('branch was deleted');
  });

  test('a normal open PR has no state banner', async () => {
    await show(gw());
    expect(host.querySelector('[data-role="state-banner"]')).toBeNull();
  });

  test('other failures say what happened, in plain words, with a way to retry', async () => {
    await show(gw({ getPullRequest: fail('upstream') }));
    expect(text()).toContain("GitHub didn't answer");
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Try again')).toBe(true);
  });

  test('a file in the address that is not one of the PR\'s Markdown files says so', async () => {
    await show(gw(), { file: 'src/app.ts' });
    expect(text()).toContain("isn't one of this pull request's Markdown files");
    expect(link(/Back to the file list/)!.getAttribute('href')).toBe('#/outsider/docs/pull/4');
  });

  test('opening a Markdown file shows its path as text', async () => {
    await show(gw(), { file: 'docs/guide.md' });
    expect(host.querySelector('[data-role="open-file"]')!.textContent).toContain('docs/guide.md');
  });
});

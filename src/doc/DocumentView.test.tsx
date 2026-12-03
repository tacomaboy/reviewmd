// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrRef } from '../../shared/gateway/types';
import { DocumentView, type DocumentViewProps } from './DocumentView';
import type { createReviewEditor, ReviewEditor } from './renderer/editor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 1 };
const OID = 'a'.repeat(40);
const GITHUB = `https://github.com/acme/docs/blob/${OID}/docs/spec.md`;

let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); document.documentElement.setAttribute('data-theme', 'dark'); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

function gateway(result: OpResult<'getFileText'>) {
  const calls: OpRequest[] = [];
  const gw: Gateway = { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> { calls.push(req as OpRequest); return result as unknown as OpResult<N>; } };
  return { gw, calls };
}
const fileOk = (text: string): OpResult<'getFileText'> => ({ ok: true, data: { text, blobSha: 'c'.repeat(40), size: text.length } });

function fakeEditor(): ReviewEditor & { destroyed: boolean } {
  const e = { destroyed: false, view: {} as never, doc: {} as never, sourceMap: {} as never, setDecorations() {}, destroy() { e.destroyed = true; } };
  return e;
}

async function show(gw: Gateway, deps: DocumentViewProps['deps'], more: Partial<DocumentViewProps> = {}) {
  await act(async () => { root.render(<DocumentView gateway={gw} pr={PR} headOid={OID} path="docs/spec.md" deps={deps} {...more} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe('DocumentView', () => {
  test('loads the file at the head commit, guards the parse, then builds the editor with the app theme', async () => {
    const { gw, calls } = gateway(fileOk('# hi\n'));
    const guard = vi.fn(async () => 'ok' as const);
    const ed = fakeEditor();
    const createEditor = vi.fn(async (_el: HTMLElement, _o: Parameters<typeof createReviewEditor>[1]) => ed);
    await show(gw, { guard, createEditor });
    expect(calls).toEqual([{ op: 'getFileText', pr: PR, vars: { ref: OID, path: 'docs/spec.md' } }]);
    expect(guard).toHaveBeenCalledWith('# hi\n');
    const o = createEditor.mock.calls[0]![1];
    expect(o).toMatchObject({ markdown: '# hi\n', theme: 'dark', links: { owner: 'acme', repo: 'docs', headOid: OID, path: 'docs/spec.md' } });
    expect(host.querySelector('[data-role="doc-body"]')).not.toBeNull();
  });

  test('guard runs before the editor, and the editor is destroyed when the view goes away', async () => {
    const order: string[] = [];
    const ed = fakeEditor();
    await show(gateway(fileOk('x')).gw, { guard: async () => { order.push('guard'); return 'ok'; }, createEditor: async () => { order.push('editor'); return ed; } });
    expect(order).toEqual(['guard', 'editor']);
    await act(async () => root.unmount());
    expect(ed.destroyed).toBe(true);
    root = createRoot(host);
  });

  test.each([
    ['too_large', 'too large'],
    ['timeout', 'too complicated'],
  ] as const)('%s: a plain message with a link to the file on GitHub, and no editor', async (verdict, words) => {
    const createEditor = vi.fn();
    await show(gateway(fileOk('x')).gw, { guard: async () => verdict, createEditor });
    expect(createEditor).not.toHaveBeenCalled();
    const panel = host.querySelector('[role="alert"],[data-role="doc-notice"]')!;
    expect(panel.textContent).toContain(words);
    const a = panel.querySelector('a')!;
    expect(a.getAttribute('href')).toBe(GITHUB);
    expect(a.getAttribute('target')).toBe('_blank');
    expect(a.getAttribute('rel')).toBe('noopener noreferrer nofollow'); // review Minor 9: EXTERNAL_REL
    expect(host.textContent).not.toMatch(/\bPAT\b|OAuth|hunk/);
  });

  test('a file that cannot be loaded says so and offers to try again', async () => {
    const { gw } = gateway({ ok: false, error: { code: 'upstream', message: 'x' } });
    const createEditor = vi.fn();
    await show(gw, { guard: async () => 'ok', createEditor });
    expect(createEditor).not.toHaveBeenCalled();
    expect(host.textContent).toContain("couldn't load this file");
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Try again')).toBe(true);
  });

  test('a file that is too large for GitHub to hand over is shown the same way as too_large', async () => {
    const { gw } = gateway({ ok: false, error: { code: 'invalid', message: 'x' } });
    await show(gw, { guard: async () => 'ok', createEditor: vi.fn() });
    expect(host.querySelector('a')?.getAttribute('href')).toBe(GITHUB);
  });

  test('Rendered | Source toggle: Source shows the file text read-only, Rendered brings the document back', async () => {
    const ed = fakeEditor();
    await show(gateway(fileOk('# hi\nline two\n')).gw, { guard: async () => 'ok', createEditor: async () => ed });
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
    expect(btn('Rendered').getAttribute('aria-pressed')).toBe('true');
    await act(async () => { btn('Source').click(); });
    expect(btn('Source').getAttribute('aria-pressed')).toBe('true');
    expect(host.querySelector('[data-role="source-view"]')?.textContent).toBeDefined();
    expect(host.querySelector('[data-role="doc-body"]')!.hasAttribute('hidden')).toBe(true);
    await act(async () => { btn('Rendered').click(); });
    expect(host.querySelector('[data-role="doc-body"]')!.hasAttribute('hidden')).toBe(false);
  });
});

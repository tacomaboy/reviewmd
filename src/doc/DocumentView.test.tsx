// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrRef, Thread } from '../../shared/gateway/types';
import { MermaidFrames } from '../mermaid/frame-manager';
import { DocumentView, type DocumentViewProps } from './DocumentView';
import type { HighlightPlan } from './guard-protocol';
import type { GuardedSource, GuardedText, GuardResult } from './parse-guard';
import { sourceInput } from './source-state';
import { createReviewEditor, type ReviewEditor } from './renderer/editor';
import { guarded } from './test-support/inprocess-worker';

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
const PLAN: HighlightPlan = { classes: ['hljs-keyword'], blocks: [] };
/** A guard answer for `t` (tests stand in for the guard, so they may make one). */
const okResult = (t: string, o: { sourceSyntax?: boolean; highlight?: HighlightPlan | null } = {}): GuardResult => ({
  status: 'ok',
  doc: { text: t, doc: { type: 'doc', content: [] }, map: { coarse: true, blocks: [] }, weight: 1, highlight: o.highlight === undefined ? PLAN : o.highlight, html: [true] } as unknown as GuardedText,
  source: { info: sourceInput(t), syntax: o.sourceSyntax ?? true } as unknown as GuardedSource,
});
const okGuard = (o: { sourceSyntax?: boolean } = {}) => vi.fn(async (t: string): Promise<GuardResult> => okResult(t, o));
const fileOk = (text: string): OpResult<'getFileText'> => ({ ok: true, data: { text, blobSha: 'c'.repeat(40), size: text.length } });
const lineThread = (line: number, more: Partial<Thread> = {}): Thread => ({
  id: `t${line}`, path: 'docs/spec.md', subjectType: 'LINE', line, startLine: null, originalLine: line,
  diffSide: 'RIGHT', startDiffSide: null, isResolved: false, isOutdated: false,
  viewerCanResolve: false, viewerCanUnresolve: false, viewerCanReply: false, comments: [], ...more,
});

function fakeEditor(): ReviewEditor & { destroyed: boolean } {
  const e = { destroyed: false, view: {} as never, doc: {} as never, sourceMap: {} as never, setDecorations() {}, destroy() { e.destroyed = true; } };
  return e;
}

async function show(gw: Gateway, deps: DocumentViewProps['deps'], more: Partial<DocumentViewProps> = {}) {
  await act(async () => { root.render(<DocumentView gateway={gw} pr={PR} headOid={OID} path="docs/spec.md" threads={[]} deps={deps} {...more} />); });
  await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe('DocumentView', () => {
  test('unavailable threads leave the document open with a link to the pull request', async () => {
    const createEditor = vi.fn(async () => fakeEditor());
    await show(gateway(fileOk('# hi\n')).gw, { guard: okGuard(), createEditor }, { threads: null });
    expect(createEditor).toHaveBeenCalledOnce();
    expect(host.textContent).toContain("Review-MD couldn't read this pull request's comments.");
    expect(host.querySelector('a[href="https://github.com/acme/docs/pull/1"]')).not.toBeNull();
  });
  test('loads the file at the head commit, guards the parse, then builds the editor with the app theme', async () => {
    const { gw, calls } = gateway(fileOk('# hi\n'));
    const guard = okGuard();
    const ed = fakeEditor();
    const createEditor = vi.fn(async (_el: HTMLElement, _o: Parameters<typeof createReviewEditor>[1]) => ed);
    await show(gw, { guard, createEditor });
    expect(calls).toEqual([{ op: 'getFileText', pr: PR, vars: { ref: OID, path: 'docs/spec.md' } }]);
    expect(guard).toHaveBeenCalledWith('# hi\n', { signal: expect.any(AbortSignal) });
    const o = createEditor.mock.calls[0]![1];
    expect(o).toMatchObject({ doc: { text: '# hi\n', highlight: PLAN }, theme: 'dark', links: { owner: 'acme', repo: 'docs', headOid: OID, path: 'docs/spec.md' } });
    expect(o.mermaid).toBeInstanceOf(MermaidFrames);
    expect(host.querySelector('[data-role="doc-body"]')).not.toBeNull();
  });

  test('guard runs before the editor, and the editor is destroyed when the view goes away', async () => {
    const order: string[] = [];
    const ed = fakeEditor();
    await show(gateway(fileOk('x')).gw, { guard: async (t) => { order.push('guard'); return okResult(t, { highlight: null }); }, createEditor: async () => { order.push('editor'); return ed; } });
    expect(order).toEqual(['guard', 'editor']);
    await act(async () => root.unmount());
    expect(ed.destroyed).toBe(true);
    root = createRoot(host);
  });

  test('rebuilding the Rendered editor retires its geometry before a pending margin frame runs', async () => {
    const { gw } = gateway(fileOk('first paragraph\n'));
    const threads = [lineThread(1)];
    const coordsAtPos = vi.fn(() => new DOMRect());
    const destroy = vi.fn();
    const createEditor: typeof createReviewEditor = async (el, options) => {
      const editor = await createReviewEditor(el, options);
      editor.view.coordsAtPos = coordsAtPos;
      return { ...editor, setDecorations() {}, destroy() { destroy(); editor.destroy(); } };
    };
    const requestFrame = vi.spyOn(globalThis, 'requestAnimationFrame').mockReturnValue(-1);
    try {
      await show(gw, { guard: guarded, createEditor }, { threads });
      expect(host.querySelector('[data-review-card="t1"]')).not.toBeNull();
      const frame = requestFrame.mock.lastCall?.[0];
      expect(frame).toBeDefined();
      await show(gw, { guard: guarded, createEditor: () => {
        expect(destroy).toHaveBeenCalledOnce();
        frame!(performance.now());
        return new Promise<ReviewEditor>(() => {});
      } }, { threads });
      expect(coordsAtPos).not.toHaveBeenCalled();
      expect(host.querySelector('[data-review-card="t1"]')).toBeNull();
    } finally {
      requestFrame.mockRestore();
    }
  });

  test.each([
    ['too_large', 'too large'],
    ['timeout', 'too complicated'],
    ['failed', 'too complicated'],
    ['too_complex', 'too complicated'], // R102: over the node budget
  ] as const)('%s: a plain message with a link to the file on GitHub, and no editor', async (verdict, words) => {
    const createEditor = vi.fn();
    const plain = { info: sourceInput('x'), syntax: false } as unknown as GuardedSource;
    await show(gateway(fileOk('x')).gw, { guard: async () => (verdict === 'too_large' ? { status: verdict } : { status: verdict, source: plain }), createEditor });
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
    await show(gw, { guard: okGuard(), createEditor });
    expect(createEditor).not.toHaveBeenCalled();
    expect(host.textContent).toContain("couldn't load this file");
    expect([...host.querySelectorAll('button')].some((b) => b.textContent === 'Try again')).toBe(true);
  });

  test('a file that is too large for GitHub to hand over is shown the same way as too_large', async () => {
    const { gw } = gateway({ ok: false, error: { code: 'invalid', message: 'x' } });
    await show(gw, { guard: okGuard(), createEditor: vi.fn() });
    expect(host.querySelector('a')?.getAttribute('href')).toBe(GITHUB);
  });

  test('Rendered | Source toggle: Source shows the file text read-only, Rendered brings the document back', async () => {
    const ed = fakeEditor();
    await show(gateway(fileOk('# hi\nline two\n')).gw, { guard: okGuard(), createEditor: async () => ed });
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
    expect(btn('Rendered').getAttribute('aria-pressed')).toBe('true');
    await act(async () => { btn('Source').click(); });
    expect(btn('Source').getAttribute('aria-pressed')).toBe('true');
    // review Minor 6: the Source view really is there: its host has a shadow root holding CodeMirror
    const sv = host.querySelector('[data-role="source-view"]');
    expect(sv).not.toBeNull();
    expect(sv!.shadowRoot?.querySelector('.cm-editor')).not.toBeNull();
    expect(sv!.shadowRoot?.querySelector('.cm-content')?.textContent).toContain('line two');
    // R126: the view that is not shown keeps its layout: it is put away with a class (and made inert), never `hidden`
    const body = host.querySelector('[data-role="doc-body"]')!;
    expect([body.classList.contains('rmd-view-off'), body.hasAttribute('inert'), body.getAttribute('aria-hidden'), body.hasAttribute('hidden')]).toEqual([true, true, 'true', false]);
    expect([sv!.classList.contains('rmd-view-off'), sv!.hasAttribute('inert'), sv!.hasAttribute('hidden')]).toEqual([false, false, false]);
    await act(async () => { btn('Rendered').click(); });
    expect([body.classList.contains('rmd-view-off'), body.hasAttribute('inert'), body.getAttribute('aria-hidden'), body.hasAttribute('hidden')]).toEqual([false, false, null, false]);
  });

  test('first Source open with threads dispatches no transaction, then selecting a thread dispatches once', async () => {
    const threads = [lineThread(1), lineThread(2)];
    await show(gateway(fileOk('# hi\nline two\n')).gw, { guard: guarded }, { threads });
    const update = vi.spyOn(EditorView.prototype, 'update');
    const transactions = () => update.mock.calls.flatMap(([trs]) => trs);
    try {
      const source = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Source')!;
      await act(async () => { source.click(); });
      const shadow = host.querySelector('[data-role="source-view"]')?.shadowRoot;
      expect(shadow?.querySelectorAll('.cm-earmark-gutter .rmd-earmark')).toHaveLength(2);
      expect(shadow?.querySelector('.rmd-hl[data-thread="t2"]')?.textContent).toBe('line two');
      expect(transactions()).toHaveLength(0);

      const card = host.querySelector<HTMLButtonElement>('[data-review-card="t2"] button')!;
      await act(async () => { card.click(); });
      expect(transactions()).toHaveLength(1);
      expect(shadow?.querySelector('.rmd-hl-active[data-thread="t2"]')).not.toBeNull();
    } finally {
      update.mockRestore();
    }
  });

  test('coarse Rendered maps group line cards below Outdated and offer to open Source', async () => {
    const text = '# Guide\n\nfirst\rsecond\nlast\n';
    const threads = [lineThread(4, { startLine: 3 }), lineThread(2), lineThread(1, { id: 'old', isOutdated: true })];
    await show(gateway(fileOk(text)).gw, { guard: guarded }, { threads });
    const group = host.querySelector('.rmd-margin section')!;
    expect([...host.querySelectorAll('.rmd-margin h3')].map((h) => h.textContent?.trim()))
      .toEqual(['Outdated', "Comments on lines this view can't show"]);
    expect([...group.querySelectorAll('.rmd-thread-header')].map((b) => b.textContent?.trim().match(/Lines? .+$/)?.[0]))
      .toEqual(['Line 2', 'Lines 3–4']);
    expect(host.querySelector('.rmd-card-stack')).toBeNull();
    expect(host.querySelector('[data-role="doc-body"] :is(.rmd-hl, .rmd-earmark)')).toBeNull();

    for (const [key, id] of [['n', 'old'], ['n', 't2'], ['n', 't4'], ['p', 't2']]) {
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })); });
      expect(document.activeElement?.closest('[data-review-card]')?.getAttribute('data-review-card')).toBe(id);
    }
    const source = [...group.querySelectorAll('button')].find((b) => b.textContent === 'Show the source')!;
    await act(async () => { source.click(); });
    expect(host.querySelector('[data-role="source-view"]')?.hasAttribute('inert')).toBe(false);
    expect(host.querySelector('.rmd-margin section')).toBeNull();
    expect(host.querySelectorAll('.rmd-card-stack [data-review-card]')).toHaveLength(2);
  });

  test('the Worker could not be loaded (load_failed): the "couldn\'t load" message with Try again, which runs the guard again', async () => {
    const guard = vi.fn(async (): Promise<GuardResult> => ({ status: 'load_failed' }));
    const createEditor = vi.fn();
    await show(gateway(fileOk('x')).gw, { guard, createEditor });
    expect(host.textContent).toContain("couldn't load this file");
    expect(host.textContent).not.toContain('too complicated');
    const again = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Try again')!;
    await act(async () => { again.click(); });
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(guard).toHaveBeenCalledTimes(2);
    expect(createEditor).not.toHaveBeenCalled();
  });

  test('a document the page cannot draw (e.g. content would be dropped) says so and offers the source', async () => {
    await show(gateway(fileOk('# hi\n')).gw, { guard: okGuard(), createEditor: async () => { throw new Error('content could not be built'); } });
    expect(host.textContent).toContain("couldn't draw this document");
    const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Show the source')!;
    await act(async () => { btn.click(); });
    expect(host.querySelector('[data-role="source-view"]')?.shadowRoot?.querySelector('.cm-editor')).not.toBeNull();
  });

  test('Source view gets Markdown syntax only when the Worker cleared it', async () => {
    for (const sourceSyntax of [true, false]) {
      await show(gateway(fileOk('# hi\n')).gw, { guard: okGuard({ sourceSyntax }), createEditor: async () => fakeEditor() });
      const btn = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Source')!;
      await act(async () => { btn.click(); });
      expect(host.querySelector('[data-role="source-view"]')!.getAttribute('data-syntax')).toBe(sourceSyntax ? 'markdown' : 'plain');
      await act(async () => root.unmount());
      root = createRoot(host);
    }
  });

  test('changing the theme never rebuilds the editor or the Source view (R96)', async () => {
    const createEditor = vi.fn(async () => fakeEditor());
    await show(gateway(fileOk('# hi\nline two\n')).gw, { guard: okGuard(), createEditor });
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
    await act(async () => { btn('Source').click(); });
    const cm = host.querySelector('[data-role="source-view"]')!.shadowRoot!.querySelector('.cm-editor');
    expect(cm).not.toBeNull();
    for (const t of ['light', 'dark', 'light']) {
      await act(async () => { document.documentElement.setAttribute('data-theme', t); await new Promise((r) => setTimeout(r, 0)); });
    }
    expect(host.querySelector('.doc')!.getAttribute('data-theme')).toBe('light');
    expect(createEditor).toHaveBeenCalledTimes(1);
    const now = host.querySelector('[data-role="source-view"]')!.shadowRoot!.querySelector('.cm-editor');
    expect(now).toBe(cm);
    expect(cm!.isConnected).toBe(true);
  });

  test('R105: the Source view is built once per file and kept, hidden, while the document is shown', async () => {
    await show(gateway(fileOk('# hi\nline two\n')).gw, { guard: okGuard(), createEditor: async () => fakeEditor() });
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
    const sv = () => host.querySelector('[data-role="source-view"]') as HTMLElement | null;
    expect(sv()).toBeNull(); // not built until it is first asked for
    await act(async () => { btn('Source').click(); });
    const cm = sv()!.shadowRoot!.querySelector('.cm-editor');
    expect(cm).not.toBeNull();
    for (const [mode, hidden] of [['Rendered', true], ['Source', false], ['Rendered', true], ['Source', false]] as const) {
      await act(async () => { btn(mode).click(); });
      expect([sv()!.classList.contains('rmd-view-off'), sv()!.hasAttribute('inert'), sv()!.getAttribute('aria-hidden') === 'true', sv()!.hasAttribute('hidden')], mode).toEqual([hidden, hidden, hidden, false]);
      expect(sv()!.shadowRoot!.querySelector('.cm-editor')).toBe(cm);
    }
  });

  test("N6: switching files never builds the editor from the previous document with the new file's links", async () => {
    const texts: Record<string, string> = { 'a.md': '# A\n', 'b.md': '# B\n' };
    const gw: Gateway = {
      async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> {
        const path = (req.vars as { path: string }).path;
        if (path === 'b.md') await new Promise((r) => setTimeout(r, 5));
        return fileOk(texts[path]!) as unknown as OpResult<N>;
      },
    };
    const createEditor = vi.fn(async (_el: HTMLElement, _o: Parameters<typeof createReviewEditor>[1]) => fakeEditor());
    await show(gw, { guard: okGuard(), createEditor }, { path: 'a.md' });
    await show(gw, { guard: okGuard(), createEditor }, { path: 'b.md' });
    await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
    expect(createEditor.mock.calls.map(([, o]) => [o.doc.text, o.links?.path])).toEqual([['# A\n', 'a.md'], ['# B\n', 'b.md']]);
    const [first, second] = createEditor.mock.calls.map(([, o]) => o.mermaid);
    expect(first).toBeInstanceOf(MermaidFrames);
    expect(second).toBeInstanceOf(MermaidFrames);
    expect(first).not.toBe(second);
    const diagram = document.createElement('div');
    await expect(first!.render(diagram, 'graph TD', 'light')).resolves.toBe('error');
    await act(async () => root.unmount());
    await expect(second!.render(diagram, 'graph TD', 'light')).resolves.toBe('error');
    root = createRoot(host);
  });

  test('R112 (protocol #5): switching files or unmounting stops the previous file\'s guard Worker', async () => {
    const signals: Record<string, AbortSignal> = {};
    const guard = vi.fn((t: string, o?: { signal?: AbortSignal }) => {
      signals[t] = o!.signal!;
      return new Promise<GuardResult>(() => {}); // never answers: the Worker is still parsing
    });
    const texts: Record<string, string> = { 'a.md': '# A\n', 'b.md': '# B\n' };
    const gw: Gateway = { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> { return fileOk(texts[(req.vars as { path: string }).path]!) as unknown as OpResult<N>; } };
    await show(gw, { guard, createEditor: async () => fakeEditor() }, { path: 'a.md' });
    expect(signals['# A\n']!.aborted).toBe(false);
    await show(gw, { guard, createEditor: async () => fakeEditor() }, { path: 'b.md' });
    expect(signals['# A\n']!.aborted).toBe(true);
    expect(signals['# B\n']!.aborted).toBe(false);
    await act(async () => root.unmount());
    expect(signals['# B\n']!.aborted).toBe(true);
    root = createRoot(host);
  });

  test('R112 (protocol #6): reopening a file once shown in Source builds no hidden Source view until Source is asked for', async () => {
    const texts: Record<string, string> = { 'a.md': '# same\n', 'b.md': '# same\n' };
    const gw: Gateway = { async call<N extends OpName>(req: OpRequest<N>): Promise<OpResult<N>> { return fileOk(texts[(req.vars as { path: string }).path]!) as unknown as OpResult<N>; } };
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;
    const sv = () => host.querySelector('[data-role="source-view"]');
    const deps = { guard: okGuard(), createEditor: async () => fakeEditor() };
    await show(gw, deps, { path: 'a.md' });
    await act(async () => { btn('Source').click(); });
    expect(sv()).not.toBeNull();
    await act(async () => { btn('Rendered').click(); });
    for (const path of ['b.md', 'a.md']) {
      await show(gw, deps, { path });
      expect(sv(), path).toBeNull();
    }
  });

  test('ci-lazy-e2e #0: the Worker\'s script did not load (script_failed): the app may have been updated, with Reload the page', async () => {
    const guard = vi.fn(async (): Promise<GuardResult> => ({ status: 'script_failed' }));
    await show(gateway(fileOk('x')).gw, { guard, createEditor: vi.fn() });
    expect(host.textContent).toContain('may have been updated since you opened it');
    const reload = [...host.querySelectorAll('button')].find((b) => b.textContent === 'Reload the page');
    expect(reload).toBeDefined();
  });

  // R114/R122: the notice keeps a large or slow file readable in Review-MD.
  describe('R114: "Show the source" from the notice', () => {
    const plain = (t: string) => ({ info: sourceInput(t), syntax: false }) as unknown as GuardedSource;
    const btn = (name: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement | undefined;
    const sv = () => host.querySelector('[data-role="source-view"]');
    const gitHubLink = () => host.querySelector(`a[href="${GITHUB}"]`);

    test.each(['too_complex', 'timeout', 'failed'] as const)('%s: the notice offers Show the source, which opens the Source view as plain text', async (status) => {
      const guard = vi.fn(async (t: string): Promise<GuardResult> => ({ status, source: plain(t) }));
      const createEditor = vi.fn();
      await show(gateway(fileOk('# Changelog\n\n* one\n')).gw, { guard, createEditor });
      expect(host.querySelector('[data-role="doc-notice"]')!.textContent).toContain('too complicated');
      expect(sv()).toBeNull();
      await act(async () => { btn('Show the source')!.click(); });
      expect(sv()!.getAttribute('data-syntax')).toBe('plain');
      expect(sv()!.shadowRoot!.querySelector('.cm-content')!.textContent).toContain('Changelog');
      expect(host.querySelector('[data-role="doc-notice"]')).not.toBeNull();
      expect(gitHubLink()).not.toBeNull();
      expect(createEditor).not.toHaveBeenCalled();
    });

    test('too_large keeps only the GitHub link', async () => {
      await show(gateway(fileOk('x')).gw, { guard: vi.fn(async (): Promise<GuardResult> => ({ status: 'too_large' })), createEditor: vi.fn() });
      expect(btn('Show the source')).toBeUndefined();
      expect(btn('Try again')).toBeUndefined();
      expect(gitHubLink()).not.toBeNull();
    });

    test('R122: a timeout also offers Try again, which guards the file again', async () => {
      let n = 0;
      const guard = vi.fn(async (t: string): Promise<GuardResult> => (n++ === 0 ? { status: 'timeout', source: plain(t) } : okResult(t)));
      const createEditor = vi.fn(async () => fakeEditor());
      await show(gateway(fileOk('# hi\n')).gw, { guard, createEditor });
      expect(btn('Show the source')).toBeDefined();
      await act(async () => { btn('Try again')!.click(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(guard).toHaveBeenCalledTimes(2);
      expect(host.querySelector('[data-role="doc-notice"]')).toBeNull();
      expect(createEditor).toHaveBeenCalledTimes(1);
    });

    test('too_complex and failed do not offer Try again (the answer would be the same)', async () => {
      await show(gateway(fileOk('x')).gw, { guard: vi.fn(async (t: string): Promise<GuardResult> => ({ status: 'too_complex', source: plain(t) })), createEditor: vi.fn() });
      expect(btn('Try again')).toBeUndefined();
    });

    test('R116: an editor that refuses the document as too complex shows the same notice, with the source on offer', async () => {
      const { DocumentTooComplex } = await import('./renderer/editor');
      const createEditor = vi.fn(async () => { throw new DocumentTooComplex(); });
      await show(gateway(fileOk('# hi\n')).gw, { guard: okGuard({ sourceSyntax: true }), createEditor });
      expect(host.querySelector('[data-role="doc-notice"]')!.textContent).toContain('too complicated');
      await act(async () => { btn('Show the source')!.click(); });
      expect(sv()!.getAttribute('data-syntax')).toBe('plain');
    });
  });
});

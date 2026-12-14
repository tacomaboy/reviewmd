// @vitest-environment happy-dom
import { EditorView } from '@codemirror/view';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { Gateway, OpName, OpRequest, OpResult, PrRef, Thread } from '../../shared/gateway/types';
import { encodeAnchorComment, parseReviewMdMeta } from '../../shared/metadata';
import { MermaidFrames } from '../mermaid/frame-manager';
import { FILE_FALLBACK_PROMPT } from '../review/drafts';
import { DocumentView, type DocumentViewProps } from './DocumentView';
import type { HighlightPlan } from './guard-protocol';
import type { GuardedSource, GuardedText, GuardResult } from './parse-guard';
import { sourceInput } from './source-state';
import { createReviewEditor, DocumentTooComplex, type ReviewEditor } from './renderer/editor';
import * as sourcemap from './sourcemap';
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

describe('document commenting', () => {
  const path = 'docs/spec.md';
  const blobSha = 'd'.repeat(40);
  const patch = '@@ -1,3 +1,3 @@\n one\n-two\n+two\n three';
  const invalid = { ok: false, error: { code: 'invalid', message: 'GitHub did not accept this comment.' } } as const;
  const saved = { ok: true, data: { threadId: 'new-thread', commentId: 'new-comment' } } as const;
  const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
  const field = () => host.querySelector('textarea');
  const click = (label: string) => act(async () => { button(label)!.click(); });
  const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  const post = async (body: string) => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), body);
      field()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click('Add to review');
  };

  async function open(text: string, options: { patch?: string | null; responses?: OpResult<'addDraftThread'>[]; canComment?: boolean; forceFile?: boolean;
    forceFileOnAdd?: boolean | (() => boolean);
    createEditor?: typeof createReviewEditor; hold?: boolean | (() => Promise<OpResult<'addDraftThread'>>); newerReview?: boolean;
    userKey?: string; viaWriter?: string[] } = {}) {
    const writes: OpRequest<'addDraftThread'>['vars'][] = [];
    const signals: (AbortSignal | undefined)[] = [];
    const responses = [...(options.responses ?? [])];
    const refreshThreads = vi.fn();
    const gateway: Gateway = { async call<N extends OpName>(req: OpRequest<N>, opts?: { signal?: AbortSignal }): Promise<OpResult<N>> {
      if (req.op === 'getFileText') return fileOk(text) as OpResult<N>;
      if (req.op === 'addDraftThread') {
        writes.push((req as OpRequest<'addDraftThread'>).vars);
        signals.push(opts?.signal);
        if (typeof options.hold === 'function') return await options.hold() as OpResult<N>;
        if (options.hold) return new Promise<OpResult<N>>(() => {});
        return (responses.shift() ?? saved) as OpResult<N>;
      }
      throw new Error(`Unexpected ${req.op}`);
    } };
    const commenting: DocumentViewProps['commenting'] = options.canComment === false ? undefined : {
      blobSha, patch: options.patch === undefined ? patch : options.patch, hasPending: false,
      participants: ['alice'], refreshThreads, forceFile: options.forceFile ?? false, newerReview: options.newerReview,
      add: (write) => write('review', typeof options.forceFileOnAdd === 'function'
        ? options.forceFileOnAdd() : options.forceFileOnAdd ?? options.forceFile ?? false),
      ...(options.viaWriter ? { writer: { call: (req, opts) => { options.viaWriter!.push(req.op); return gateway.call(req, opts); } } as Gateway } : {}),
    };
    const deps = { guard: guarded, createEditor: options.createEditor };
    const userKey = options.userKey;
    await show(gateway, deps, { commenting, userKey });
    const reload = (threads: Thread[]) => show(gateway, deps, { commenting, threads, userKey });
    /** The page loaded again: everything unmounts, then mounts from scratch. */
    const reopen = async () => {
      act(() => root.unmount());
      root = createRoot(host);
      await show(gateway, deps, { commenting, userKey });
    };
    return { writes, signals, refreshThreads, reload, reopen };
  }

  async function select(start: Node, from: number, end: Node, to: number, shadow?: ShadowRoot) {
    await act(async () => {
      const range = document.createRange();
      range.setStart(start, from);
      range.setEnd(end, to);
      if (shadow) {
        Object.defineProperty(shadow, 'getSelection', { configurable: true, value: () => ({
          rangeCount: 1, isCollapsed: false, getRangeAt: () => range,
        }) });
      } else {
        document.getSelection()!.removeAllRanges();
        document.getSelection()!.addRange(range);
      }
      document.dispatchEvent(new Event('selectionchange'));
      await frame();
    });
  }

  test('Comment opens from a rendered selection, sends a LINE draft and restores focus through refresh', async () => {
    const { writes, refreshThreads, reload } = await open('one\n\ntwo');
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(two, 1, two, 3);
    expect(button('Comment')).toBeDefined();
    const opener = button('Comment');
    await click('Comment');
    expect(document.activeElement).toBe(field());
    await post('A line comment');
    expect(writes).toEqual([expect.objectContaining({ reviewId: 'review', subjectType: 'LINE', line: 3 })]);
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { blobSha, line: 3, quote: { exact: 'wo', prefix: 't', suffix: '' } } });
    expect(refreshThreads).toHaveBeenCalledOnce();
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener);
    await reload([lineThread(3, { id: saved.data.threadId })]);
    expect(host.querySelector(`[data-review-card="${saved.data.threadId}"]`)).not.toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  test('R289: the comments write through the page\'s writer when it gives one', async () => {
    const viaWriter: string[] = [];
    const { writes } = await open('one\n\ntwo', { viaWriter });
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(two, 1, two, 3);
    await click('Comment');
    await post('A line comment');
    expect(writes).toHaveLength(1);
    expect(viaWriter).toEqual(['addDraftThread']);
  });

  test('F-41: cancelling a new comment while it waits to be sent stops the write', async () => {
    const { signals } = await open('one\n\ntwo', { hold: true });
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(two, 1, two, 3);
    await click('Comment');
    await post('Not this one');
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
    await click('Cancel');
    expect(signals[0]?.aborted).toBe(true);
    expect(field()).toBeNull();
  });

  test('scroll frames measure the button without resolving DOM endpoints again', async () => {
    const positions = vi.fn();
    const measure = vi.spyOn(Range.prototype, 'getBoundingClientRect');
    try {
      await open('one\n\ntwo', { createEditor: async (el, options) => {
        const editor = await createReviewEditor(el, options);
        const posAtDOM = editor.view.posAtDOM.bind(editor.view);
        editor.view.posAtDOM = (node, offset) => { positions(); return posAtDOM(node, offset); };
        return editor;
      } });
      const node = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
      await select(node, 0, node, 3);
      expect(button('Comment')).toBeDefined();
      expect(positions).toHaveBeenCalledTimes(2);
      measure.mockClear();
      await act(async () => {
        window.dispatchEvent(new Event('scroll'));
        window.dispatchEvent(new Event('scroll'));
        await frame();
      });
      expect(positions).toHaveBeenCalledTimes(2);
      expect(measure).toHaveBeenCalledOnce();
      await select(node, 0, node, 3);
      expect(positions).toHaveBeenCalledTimes(2);
      await select(node, 1, node, 3);
      expect(positions).toHaveBeenCalledTimes(4);
    } finally {
      measure.mockRestore();
    }
  });

  test('the rendered quote index is lazy and survives a round trip through Source', async () => {
    const index = vi.spyOn(sourcemap, 'renderedQuoteReader');
    try {
      await open('one');
      const one = host.querySelector('.ProseMirror p')!.firstChild!;
      await select(one, 0, one, 3);
      expect(index).not.toHaveBeenCalled();
      await click('Comment');
      await click('Cancel');
      await click('Source');
      await click('Rendered');
      await select(one, 1, one, 3);
      await click('Comment');
      expect(field()).not.toBeNull();
      expect(index).toHaveBeenCalledOnce();
    } finally {
      index.mockRestore();
    }
  });

  test('an earlier pending review warns before sending and forces a quoted file comment', async () => {
    const { writes } = await open('one\n\ntwo', { forceFile: true, responses: [invalid] });
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(two, 1, two, 3);
    await click('Comment');
    expect(host.querySelector('form')?.textContent).toContain('Your pending review started on an earlier version of this pull request, so this comment is added as a file comment.');
    expect(writes).toHaveLength(0);
    await post('A file comment');
    expect(writes).toEqual([{ reviewId: 'review', path, subjectType: 'FILE', body: expect.stringMatching(/^> ```\n> wo\n> ```\n\nA file comment/) }]);
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { blobSha, line: 3, quote: { exact: 'wo', prefix: 't', suffix: '' } } });
    expect(button('Post as a file comment')).toBeUndefined();
  });

  test('discovering an earlier pending review on Add asks for confirmation before sending', async () => {
    const { writes, refreshThreads } = await open('one\n\ntwo', { forceFileOnAdd: true });
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    const note = 'Your pending review started on an earlier version of this pull request, so this comment is added as a file comment.';
    await select(two, 1, two, 3);
    await click('Comment');
    expect(host.querySelector('form')?.textContent).not.toContain(note);
    await post('A file comment');
    expect(writes).toHaveLength(0);
    expect(refreshThreads).not.toHaveBeenCalled();
    expect(field()?.value).toBe('A file comment');
    expect(host.querySelector('form')?.textContent).toContain(note);
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe('Press Add to review again to add it as a file comment.');
    await click('Add to review');
    expect(writes).toEqual([{ reviewId: 'review', path, subjectType: 'FILE', body: expect.stringMatching(/^> ```\n> wo\n> ```\n\nA file comment/) }]);
    expect(refreshThreads).toHaveBeenCalledOnce();
  });

  test('F-15: a review started on newer commits says why the comment becomes a file comment', async () => {
    const { writes } = await open('one\n\ntwo', { forceFileOnAdd: true, newerReview: true });
    const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(two, 1, two, 3);
    await click('Comment');
    await post('A file comment');
    expect(writes).toHaveLength(0);
    expect(host.querySelector('form')?.textContent).toContain('This pull request has new commits since you opened it, so this comment is added as a file comment.');
    expect(host.querySelector('form')?.textContent).not.toContain('earlier version');
    await click('Add to review');
    expect(writes).toEqual([expect.objectContaining({ subjectType: 'FILE' })]);
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { blobSha, line: 3, quote: { exact: 'wo' } } });
  });

  describe('F-15: a comment being written survives a reload', () => {
    const KEY = 'rmd:kept:gh:1|acme/docs#1|new:docs/spec.md';
    const EARLIER = 'You started this comment on an earlier version of this file, so it is added as a file comment.';
    const MAYBE = 'Review-MD may have saved this comment before the page reloaded. Check the comments before you add it again.';
    beforeEach(() => sessionStorage.clear());
    afterEach(() => sessionStorage.clear());

    test('on the same version it comes back where it was, without taking focus, and posts as before', async () => {
      const { writes, reopen } = await open('one\n\ntwo', { userKey: 'gh:1' });
      const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
      await select(two, 1, two, 3);
      await click('Comment');
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), 'Half a thought');
        field()!.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await reopen();
      expect(field()?.value).toBe('Half a thought');
      expect(document.activeElement).not.toBe(field());
      expect(host.querySelector('form')?.textContent).not.toContain(EARLIER);
      await click('Add to review');
      expect(writes).toEqual([expect.objectContaining({ subjectType: 'LINE', line: 3 })]);
      expect(sessionStorage.getItem(KEY)).toBeNull();
      await reopen();
      expect(field()).toBeNull();
    });

    test('Cancel drops it, and another user or pull request never sees it', async () => {
      sessionStorage.setItem(KEY, JSON.stringify({ text: 'Kept', blobSha, spot: { startLine: 3, endLine: 3, quote: { exact: 'wo', prefix: 't', suffix: '' } } }));
      const other = await open('one\n\ntwo', { userKey: 'gh:2' });
      expect(field()).toBeNull();
      void other;
      act(() => root.unmount());
      root = createRoot(host);
      const { reopen } = await open('one\n\ntwo', { userKey: 'gh:1' });
      expect(field()?.value).toBe('Kept');
      await click('Cancel');
      expect(field()).toBeNull();
      expect(sessionStorage.getItem(KEY)).toBeNull();
      await reopen();
      expect(field()).toBeNull();
    });

    test('on a newer version of the file it becomes a file comment anchored to the version it was written on', async () => {
      const earlier = 'e'.repeat(40);
      sessionStorage.setItem(KEY, JSON.stringify({ text: 'About two', blobSha: earlier, spot: { startLine: 3, endLine: 3, quote: { exact: 'wo', prefix: 't', suffix: '' } } }));
      const { writes } = await open('one\n\ntwo', { userKey: 'gh:1' });
      expect(field()?.value).toBe('About two');
      expect(host.querySelector('form')?.textContent).toContain(EARLIER);
      await click('Add to review');
      expect(writes).toEqual([expect.objectContaining({ subjectType: 'FILE' })]);
      expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { blobSha: earlier, line: 3, quote: { exact: 'wo' } } });
    });

    test('one that was being sent when the page reloaded comes back with a warning', async () => {
      sessionStorage.setItem(KEY, JSON.stringify({ text: 'Maybe sent', sending: true, blobSha, spot: { startLine: 3, endLine: 3, quote: { exact: 'wo', prefix: 't', suffix: '' } } }));
      await open('one\n\ntwo', { userKey: 'gh:1' });
      expect(field()?.value).toBe('Maybe sent');
      expect(host.querySelector('form')?.textContent).toContain(MAYBE);
    });

    test('one still being sent in this tab waits: it comes back only if that send fails', async () => {
      let fail!: () => void;
      const { reopen } = await open('one\n\ntwo', { userKey: 'gh:1', hold: () => new Promise((resolve) => { fail = () => resolve(invalid); }) });
      const two = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
      await select(two, 1, two, 3);
      await click('Comment');
      await post('In flight');
      await reopen();
      expect(field()).toBeNull();
      await act(async () => { fail(); });
      await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
      expect(field()?.value).toBe('In flight');
      expect(host.querySelector('form')?.textContent).not.toContain(MAYBE);
    });
  });

  test('an explicit file comment retry sends when an earlier pending review is discovered', async () => {
    let forceFile = false;
    const { writes, refreshThreads } = await open('one', { forceFileOnAdd: () => forceFile, responses: [invalid] });
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    await click('Comment');
    await post('Keep this');
    expect(writes.map(({ subjectType }) => subjectType)).toEqual(['LINE']);
    forceFile = true;
    await click('Post as a file comment');
    expect(writes.map(({ subjectType }) => subjectType)).toEqual(['LINE', 'FILE']);
    expect(writes[1].body).toMatch(/^> ```\n> one\n> ```\n\nKeep this\n/);
    expect(refreshThreads).toHaveBeenCalledOnce();
    expect(field()).toBeNull();
  });

  test('a rendered selection across blocks outside the patch becomes a FILE draft with the visible quote', async () => {
    const { writes, refreshThreads } = await open('Intro **pick**\n\nLast line', { patch: null });
    const start = host.querySelector('.ProseMirror strong')!.firstChild!;
    const end = host.querySelector('.ProseMirror p:last-child')!.firstChild!;
    await select(start, 1, end, 4);
    await click('Comment');
    await post('A file comment');
    expect(writes[0]).toMatchObject({ subjectType: 'FILE', body: expect.stringMatching(/^> ```\n> ick\n> Last\n> ```\n\nA file comment\n/) });
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { quote: { exact: 'ick\nLast', prefix: 'Intro p', suffix: ' line' } } });
    expect(refreshThreads).toHaveBeenCalledOnce();
  });

  test('c ignores editable controls and modifiers, opens the selection, and Escape restores focus', async () => {
    await open('one');
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    const input = document.createElement('input');
    host.append(input);
    const key = (target: EventTarget, mods: KeyboardEventInit = {}) => act(() => {
      target.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true, cancelable: true, ...mods }));
    });
    key(input);
    key(document.body, { ctrlKey: true });
    expect(field()).toBeNull();
    const opener = button('Comment')!;
    opener.focus();
    key(opener);
    expect(document.activeElement).toBe(field());
    act(() => { field()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(opener);
    input.remove();
  });

  test.each(['\n', '\r\n', 'mixed'] as const)('Source selection uses GitHub lines and original text for %j', async (eol) => {
    const text = eol === 'mixed' ? 'one\rtwo\r\nthree\nfour' : ['one', 'two', 'three', 'four'].join(eol);
    const { writes, refreshThreads } = await open(text);
    await click('Source');
    const shadow = host.querySelector('[data-role="source-view"]')!.shadowRoot!;
    const lines = shadow.querySelectorAll('.cm-line');
    await select(lines[1].firstChild!, 1, lines[2].firstChild!, 2, shadow);
    await click('Comment');
    await post('Source comment');
    const startLine = eol === 'mixed' ? 1 : 2;
    const line = eol === 'mixed' ? 2 : 3;
    expect(writes).toEqual([expect.objectContaining({ subjectType: 'LINE', startLine, line })]);
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { line: startLine, quote: {
      exact: `wo${eol === '\n' ? '\n' : '\r\n'}th`, prefix: eol === 'mixed' ? 'one\rt' : `one${eol}t`,
    } } });
    expect(refreshThreads).toHaveBeenCalledOnce();
  });

  test('the Source gutter opens a whole-line draft, capped without cutting a surrogate pair', async () => {
    const { writes } = await open(`${'a'.repeat(999)}😀z\r\nsecond`);
    await click('Source');
    const shadow = host.querySelector('[data-role="source-view"]')!.shadowRoot!;
    await act(async () => { shadow.querySelector('.cm-earmark-gutter')!.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true })); });
    expect(field()).not.toBeNull();
    // Posting hands focus back to the Source text, and CodeMirror draws its caret there 10 ms later. happy-dom fires
    // selectionchange synchronously inside that update (browsers queue it), which throws, so give it no selection to
    // write, as focusSource does. CI was slow enough to reach that timer before the test ended; wait for it here.
    Object.defineProperty(shadow, 'getSelection', { value: () => null });
    await post('Whole line');
    await act(() => new Promise<void>((resolve) => { setTimeout(resolve, 50); }));
    expect(shadow.activeElement).toBe(sourceContent());
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { line: 1, quote: {
      exact: 'a'.repeat(999), prefix: '', suffix: '😀z\r\nsecond',
    } } });
  });

  const sourceContent = () => host.querySelector('[data-role="source-view"]')!.shadowRoot!.querySelector<HTMLElement>('.cm-content')!;
  function sourceView(content: HTMLElement) {
    return EditorView.findFromDOM(content.closest('.cm-editor') as HTMLElement)!;
  }
  async function focusSource(content: HTMLElement, afterFocus?: () => void) {
    // happy-dom fires selectionchange synchronously inside CM's update and gives text no layout.
    Object.defineProperty(content.getRootNode(), 'getSelection', { value: () => null });
    sourceView(content).coordsAtPos = () => new DOMRect();
    await act(async () => { content.focus(); afterFocus?.(); await frame(); });
  }
  async function sourceKey(content: HTMLElement, key: string, shiftKey = false) {
    await act(async () => {
      content.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true, shiftKey }));
      await frame();
    });
  }

  test('the focused Source caret offers Tab and c even when document.hasFocus is false', async ({ onTestFinished }) => {
    const { writes } = await open(`first\r\n${'a'.repeat(999)}😀z`);
    await click('Source');
    const content = sourceContent();
    const documentFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    onTestFinished(() => { documentFocus.mockRestore(); });
    await focusSource(content, () => {
      expect(sourceView(content).root.activeElement).toBe(content);
      const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, composed: true, cancelable: true });
      content.dispatchEvent(tab);
      expect(tab.defaultPrevented).toBe(false);
      expect(button('Comment on line 1')).toBeDefined();
    });
    await sourceKey(content, 'End');
    await sourceKey(content, 'ArrowRight');
    const choice = button('Comment on line 2')!;
    expect(choice).toBeDefined();
    expect(choice.tabIndex).toBe(0);
    // The light-DOM button immediately follows the Source host in the tab order.
    expect(content.getRootNode()).toBe(choice.previousElementSibling?.shadowRoot);
    await sourceKey(content, 'c');
    expect(document.activeElement).toBe(field());
    await post('Whole line with the keyboard');
    expect((content.getRootNode() as ShadowRoot).activeElement).toBe(content);
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { line: 2, quote: { exact: 'a'.repeat(999) } } });
  });

  test('Shift+Arrow selects exact Source text and the Comment button keeps it when focused', async () => {
    const { writes } = await open('one');
    await click('Source');
    const content = sourceContent();
    await focusSource(content);
    await sourceKey(content, 'ArrowRight');
    await sourceKey(content, 'ArrowRight', true);
    const choice = button('Comment')!;
    expect(choice).toBeDefined();
    await act(async () => { choice.focus(); await frame(); });
    await click('Comment');
    await post('Selected with the keyboard');
    expect(parseReviewMdMeta(writes[0].body, path)).toMatchObject({ meta: { quote: { exact: 'n', prefix: 'o', suffix: 'e' } } });
    expect(document.activeElement).toBe(choice);
  });

  test('blank Source lines offer no comment from the gutter or caret', async () => {
    const { writes } = await open('one\n\n \t\n');
    await click('Source');
    const content = sourceContent();
    const shadow = content.getRootNode() as ShadowRoot;
    const gutter = shadow.querySelector('.cm-earmark-gutter')!;
    const cm = sourceView(content);
    const lineAtHeight = vi.spyOn(cm, 'lineBlockAtHeight');
    for (const line of [2, 3, 4]) {
      lineAtHeight.mockReturnValueOnce(cm.lineBlockAt(cm.state.doc.line(line).from));
      await act(async () => { gutter.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true })); });
      expect(field()).toBeNull();
    }
    lineAtHeight.mockRestore();
    await focusSource(content);
    await sourceKey(content, 'End');
    for (const line of [2, 3, 4]) {
      await sourceKey(content, 'ArrowRight');
      expect(cm.state.doc.lineAt(cm.state.selection.main.head).number).toBe(line);
      expect(host.querySelector('.rmd-comment-choice')).toBeNull();
      await sourceKey(content, 'c');
      expect(field()).toBeNull();
      await sourceKey(content, 'End');
    }
    expect(writes).toHaveLength(0);
  });

  test.each(['one\nlast\r', 'one\r\nlast\r\n', 'one\nlast\n'])('Source offers no comment past the last line break in %j', async (text) => {
    const { writes } = await open(text);
    await click('Source');
    const content = sourceContent();
    const cm = sourceView(content);
    const end = cm.state.doc.length;
    const gutter = (content.getRootNode() as ShadowRoot).querySelector('.cm-earmark-gutter')!;
    const gutterRow = cm.lineBlockAt(end);
    expect(gutterRow.from).toBe(end);
    const lineAtHeight = vi.spyOn(cm, 'lineBlockAtHeight').mockReturnValueOnce(gutterRow);
    await act(async () => { gutter.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true })); });
    lineAtHeight.mockRestore();
    expect(field()).toBeNull();
    await focusSource(content, () => cm.dispatch({ selection: { anchor: cm.state.doc.line(2).from } }));
    expect(button('Comment on line 2')).toBeDefined();
    await act(async () => { cm.dispatch({ selection: { anchor: end } }); await frame(); });
    expect(host.querySelector('.rmd-comment-choice')).toBeNull();
    await sourceKey(content, 'c');
    expect(field()).toBeNull();
    expect(writes).toHaveLength(0);
  });

  test('a coarse rendered map offers Source view, without starting a draft', async () => {
    const { writes } = await open('one\rtwo\n');
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    expect(button('Comment')).toBeUndefined();
    await click('Comment in Source view');
    expect(host.querySelector('[data-role="source-view"]')).not.toBeNull();
    expect(field()).toBeNull();
    expect(writes).toHaveLength(0);
  });

  test('an oversized selection shows the limit and makes no write', async () => {
    const { writes } = await open('a'.repeat(1001));
    const node = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(node, 0, node, 1001);
    await click('Comment');
    expect(host.querySelector('[role="alert"]')?.textContent).toBe('Select up to 1,000 characters to comment on, or comment on the line from the margin.');
    expect(button('Add to review')).toBeUndefined();
    expect(writes).toHaveLength(0);
  });

  test.each([true, false])('FILE retry is offered only after an invalid LINE attempt (line=%s)', async (line) => {
    const { writes, refreshThreads } = await open('one', { patch: line ? patch : null, responses: [invalid] });
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    await click('Comment');
    await post('Keep this');
    expect(field()?.value).toBe('Keep this');
    expect(refreshThreads).not.toHaveBeenCalled();
    expect(writes[0].subjectType).toBe(line ? 'LINE' : 'FILE');
    if (line) {
      await click('Post as a file comment');
      expect(writes[1]).toMatchObject({ subjectType: 'FILE', body: expect.stringMatching(/^> ```\n> one\n> ```\n\nKeep this\n/) });
      expect(writes[1]).not.toHaveProperty('line');
      expect(refreshThreads).toHaveBeenCalledOnce();
    } else {
      expect(writes[0].body).toMatch(/^> ```\n> one\n> ```\n\nKeep this\n/);
      expect(button('Post as a file comment')).toBeUndefined();
      expect(host.textContent).toContain(invalid.error.message);
    }
  });

  // F-13: GitHub's GraphQL refuses a line outside its diff with UNPROCESSABLE, which the gateway reads as `conflict` with
  // GitHub's own words. Those words ("pull_request_review_thread.line must be part of the diff") are not plain language:
  // the page offers the file comment, as for `invalid`.
  test('a LINE comment GitHub refuses as outside its diff offers the file comment in plain words', async () => {
    const refusal = { ok: false, error: { code: 'conflict', message: 'pull_request_review_thread.line must be part of the diff' } } as const;
    const { writes, refreshThreads } = await open('one', { patch, responses: [refusal] });
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    await click('Comment');
    await post('Keep this');
    expect(writes.map((w) => w.subjectType)).toEqual(['LINE']);
    expect(field()?.value).toBe('Keep this');
    expect(host.textContent).not.toContain('pull_request_review_thread');
    expect(host.querySelector('[aria-live="polite"]')?.textContent).toBe(FILE_FALLBACK_PROMPT);
    await click('Post as a file comment');
    expect(writes[1]).toMatchObject({ subjectType: 'FILE', body: expect.stringMatching(/^> ```\n> one\n> ```\n\nKeep this\n/) });
    expect(refreshThreads).toHaveBeenCalledOnce();
    expect(field()).toBeNull();
  });

  test('a FILE comment GitHub refuses still says what GitHub said', async () => {
    const refusal = { ok: false, error: { code: 'conflict', message: 'GitHub could not apply that change.' } } as const;
    const { writes } = await open('one', { patch: null, responses: [refusal] });
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    await click('Comment');
    await post('Keep this');
    expect(writes.map((w) => w.subjectType)).toEqual(['FILE']);
    expect(button('Post as a file comment')).toBeUndefined();
    expect(host.textContent).toContain('GitHub could not apply that change.');
  });

  test('a read-only page has no selection button, c shortcut or Source gutter composer', async () => {
    const { writes } = await open('one', { canComment: false });
    const one = host.querySelector('.ProseMirror p')!.firstChild!;
    await select(one, 0, one, 3);
    expect(button('Comment')).toBeUndefined();
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'c', bubbles: true })); });
    expect(field()).toBeNull();
    await click('Source');
    const shadow = host.querySelector('[data-role="source-view"]')!.shadowRoot!;
    await act(async () => { shadow.querySelector('.cm-earmark-gutter')!.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true })); });
    expect(field()).toBeNull();
    expect(writes).toHaveLength(0);
  });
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

  test('R188: reports the opened file as ok, coarse or too_large, with its path and head', async () => {
    const fine = (t: string): GuardResult => {
      const r = okResult(t) as Extract<GuardResult, { status: 'ok' }>;
      return { ...r, doc: { ...r.doc, map: { coarse: false, blocks: [] } } as unknown as GuardedText };
    };
    const plain = { info: sourceInput('x'), syntax: false } as unknown as GuardedSource;
    const cases: [string, DocumentViewProps['deps'], OpResult<'getFileText'>, string][] = [
      ['ok', { guard: async (t) => fine(t), createEditor: async () => fakeEditor() }, fileOk('# hi\n'), 'ok'],
      ['coarse', { guard: okGuard(), createEditor: async () => fakeEditor() }, fileOk('# hi\n'), 'coarse'],
      ['guard too_large', { guard: async () => ({ status: 'too_large' }), createEditor: vi.fn() }, fileOk('x'), 'too_large'],
      ['guard timeout', { guard: async () => ({ status: 'timeout', source: plain }), createEditor: vi.fn() }, fileOk('x'), 'too_large'],
      ['GitHub refused', { guard: okGuard(), createEditor: vi.fn() }, { ok: false, error: { code: 'invalid', message: 'x' } }, 'too_large'],
      ['too complex to draw', { guard: async (t) => fine(t), createEditor: async () => { throw new DocumentTooComplex(); } }, fileOk('# hi\n'), 'too_large'],
    ];
    for (const [, deps, file, outcome] of cases) {
      const onOutcome = vi.fn();
      await show(gateway(file).gw, deps, { onOutcome });
      expect(onOutcome).toHaveBeenLastCalledWith({ path: 'docs/spec.md', headOid: OID, outcome });
      await act(async () => root.unmount());
      root = createRoot(host);
    }
    // Nothing is reported while the file cannot be read at all.
    const onOutcome = vi.fn();
    await show(gateway({ ok: false, error: { code: 'upstream', message: 'x' } }).gw, { guard: okGuard(), createEditor: vi.fn() }, { onOutcome });
    expect(onOutcome).not.toHaveBeenCalled();
  });

  test('R200: a file the guard passed but that failed to draw is reported too_large after ok', async () => {
    const fine = (t: string): GuardResult => {
      const r = okResult(t) as Extract<GuardResult, { status: 'ok' }>;
      return { ...r, doc: { ...r.doc, map: { coarse: false, blocks: [] } } as unknown as GuardedText };
    };
    const onOutcome = vi.fn();
    await show(gateway(fileOk('# hi\n')).gw, {
      guard: async (t) => fine(t), createEditor: async () => { throw new Error('content could not be built'); },
    }, { onOutcome });
    expect(host.textContent).toContain("couldn't draw this document");
    expect(onOutcome.mock.calls.map((call) => (call[0] as { outcome: string }).outcome)).toEqual(['ok', 'too_large']);
    expect(onOutcome).toHaveBeenLastCalledWith({ path: 'docs/spec.md', headOid: OID, outcome: 'too_large' });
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

  test('F-39: file comments written on an earlier version follow their text, or go to Outdated when it is gone', async () => {
    const text = '# Guide\n\nA new first paragraph.\n\nAnother new one.\n\nThe moved sentence lives here.\n';
    const fileComment = (id: string, exact: string): Thread => lineThread(1, {
      id, subjectType: 'FILE', line: null, originalLine: null,
      comments: [{ id: `${id}c`, author: null, association: 'MEMBER', createdAt: '', updatedAt: '', state: 'SUBMITTED', editor: null, bodyHtml: '<p>Note</p>',
        body: encodeAnchorComment('Note', { v: 1, path: 'docs/spec.md', line: 1, blobSha: 'e'.repeat(40), quote: { exact, prefix: '', suffix: '' } }, { visibleQuote: true }) }],
    });
    await show(gateway(fileOk(text)).gw, { guard: guarded }, { threads: [fileComment('moved', 'moved sentence'), fileComment('gone', 'vanished words')] });
    expect([...host.querySelectorAll('.rmd-margin h3')].map((h) => h.textContent?.trim())).toEqual(['Outdated']);
    expect(host.querySelector('.rmd-margin-group [data-review-card="gone"]')).not.toBeNull();
    expect(host.querySelector('.rmd-card-stack [data-review-card="moved"]')).not.toBeNull();
    expect([...host.querySelectorAll('[data-role="doc-body"] .rmd-hl')].map((h) => [h.getAttribute('data-thread'), h.textContent])).toEqual([['moved', 'moved sentence']]);
    await act(async () => { [...host.querySelectorAll('button')].find((b) => b.textContent === 'Source')!.click(); });
    const shadow = host.querySelector('[data-role="source-view"]')!.shadowRoot!;
    expect([...shadow.querySelectorAll('.rmd-hl')].map((h) => h.textContent)).toEqual(['moved sentence']);
    expect(shadow.querySelectorAll('.cm-earmark-gutter .rmd-earmark')).toHaveLength(1);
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

    // F-52 (R270): over the draw budget alone, the file is too long to show, not too complicated.
    test('F-52: a file refused for the draw budget is called too long, with the source on offer and no Try again', async () => {
      await show(gateway(fileOk('# Data\n\n| a |\n| - |\n| 1 |\n')).gw, { guard: vi.fn(async (t: string): Promise<GuardResult> => ({ status: 'too_complex', source: plain(t), long: true })), createEditor: vi.fn() });
      const notice = host.querySelector('[data-role="doc-notice"]')!.textContent!;
      expect(notice).toContain('This file is too long to show here. You can still read it as plain text.');
      expect(notice).not.toContain('too complicated');
      expect(btn('Try again')).toBeUndefined();
      await act(async () => { btn('Show the source')!.click(); });
      expect(sv()!.getAttribute('data-syntax')).toBe('plain');
      expect(gitHubLink()).not.toBeNull();
    });

    test('F-52: refused for depth or attribute text (long: false), or by the page\'s own count, it is still too complicated', async () => {
      await show(gateway(fileOk('x')).gw, { guard: vi.fn(async (t: string): Promise<GuardResult> => ({ status: 'too_complex', source: plain(t), long: false })), createEditor: vi.fn() });
      expect(host.querySelector('[data-role="doc-notice"]')!.textContent).toContain('too complicated');
      expect(host.querySelector('[data-role="doc-notice"]')!.textContent).not.toContain('too long');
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

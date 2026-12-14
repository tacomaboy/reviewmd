// @vitest-environment jsdom
import { act, StrictMode, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Composer, type SubmitOutcome } from './Composer';
import { FILE_FALLBACK_PROMPT, TOO_LONG_MESSAGE } from './drafts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const note = 'People you mention are notified when you submit your review';
const field = () => host.querySelector('textarea')!;
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label)!;
const live = () => host.querySelector('[aria-live]')!;
const options = () => [...host.querySelectorAll('[role="option"]')].map((option) => option.textContent);
const click = (label: string) => act(async () => { button(label).click(); });

function render(overrides: Partial<ComponentProps<typeof Composer>> = {}) {
  const props = {
    kind: 'new', hasPending: false, participants: [], searchMentionable: vi.fn(async () => []),
    submit: vi.fn(async (): Promise<SubmitOutcome> => ({ ok: true })), onDone: vi.fn(), onCancel: vi.fn(), ...overrides,
  } satisfies ComponentProps<typeof Composer>;
  act(() => root.render(<StrictMode><Composer {...props} /></StrictMode>));
  return props;
}

function type(text: string, caret = text.length) {
  act(() => {
    const input = field();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
    input.setSelectionRange(caret, caret);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function key(key: string, modifiers: KeyboardEventInit = {}) {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...modifiers });
  act(() => { field().dispatchEvent(event); });
  return event.defaultPrevented;
}

test.each([
  ['new', false, 'Comment', 'Add to review', true, ''],
  ['reply', false, 'Reply', 'Reply', false, 'Replies post right away'],
  ['reply', true, 'Reply', 'Reply', true, 'Your reply will be sent with your review'],
  ['edit', false, 'Edit draft', 'Save', false, ''],
  ['edit', true, 'Edit draft', 'Save', true, ''],
] as const)('labels the %s composer and shows the notes for pending=%s', (kind, hasPending, label, submit, mentions, hint) => {
  render({ kind, hasPending, initialText: 'Existing text' });
  expect(field().labels?.[0]?.textContent).toBe(label);
  expect(field().value).toBe('Existing text');
  expect(button(submit).disabled).toBe(false);
  expect(button('Cancel')).toBeDefined();
  expect(host.textContent?.includes(note)).toBe(mentions);
  expect([...host.querySelectorAll('p')].map((p) => p.textContent)).toEqual([mentions ? note : '', hint].filter(Boolean));
});

test('keeps a single save in flight and retains the text on an announced error', async () => {
  let finish!: (outcome: SubmitOutcome) => void;
  const submit = vi.fn(() => new Promise<SubmitOutcome>((resolve) => { finish = resolve; }));
  const { onDone } = render({ submit });
  type('  Keep my words\n');
  await click('Add to review');
  expect(button('Saving…').disabled).toBe(true);
  expect(field().readOnly).toBe(true);
  expect(key('Enter', { ctrlKey: true })).toBe(true);
  expect(submit).toHaveBeenCalledExactlyOnceWith('  Keep my words\n', expect.any(AbortSignal));

  await act(async () => { finish({ ok: false, message: 'GitHub is unavailable.' }); });
  expect(button('Add to review').disabled).toBe(false);
  expect(live().textContent).toBe('GitHub is unavailable.');
  expect(field().value).toBe('  Keep my words\n');
  expect(onDone).not.toHaveBeenCalled();
});

test('offers an explicit file comment retry and reports success once it completes', async () => {
  const retryAsFile = vi.fn(async (): Promise<SubmitOutcome> => ({ ok: true }));
  const submit = vi.fn(async (): Promise<SubmitOutcome> => ({ ok: false, retryAsFile }));
  const { onDone } = render({ submit, initialText: 'At this spot' });
  await click('Add to review');
  expect(live().textContent).toBe(FILE_FALLBACK_PROMPT);
  expect(field().value).toBe('At this spot');
  expect(retryAsFile).not.toHaveBeenCalled();
  expect(onDone).not.toHaveBeenCalled();
  await click('Post as a file comment');
  expect(retryAsFile).toHaveBeenCalledOnce();
  expect(submit).toHaveBeenCalledExactlyOnceWith('At this spot', expect.any(AbortSignal));
  expect(onDone).toHaveBeenCalledOnce();
});

test.each(['Cancel', 'Escape'])('F-41: %s while saving stops a write that has not been sent yet', async (how) => {
  const signals: AbortSignal[] = [];
  const submit = vi.fn((_text: string, signal: AbortSignal) => {
    signals.push(signal);
    return new Promise<SubmitOutcome>((resolve) => signal.addEventListener('abort', () => resolve({ ok: false, message: 'Cancelled before it was sent.' })));
  });
  const { onCancel, onDone } = render({ submit });
  type('Never mind');
  await click('Add to review');
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(false);
  if (how === 'Cancel') await click('Cancel');
  else key('Escape');
  expect(signals[0].aborted).toBe(true);
  expect(onCancel).toHaveBeenCalledOnce();
  expect(onDone).not.toHaveBeenCalled();
});

test('F-15: reports its text while typing, sending, after a failure, and when done or cancelled', async () => {
  const keep = vi.fn();
  const outcomes: SubmitOutcome[] = [{ ok: false, message: 'GitHub is unavailable.' }, { ok: true }];
  const submit = vi.fn(async () => outcomes.shift()!);
  render({ submit, keep });
  type('Keep');
  type('Keep me');
  await click('Add to review');
  await click('Add to review');
  expect(keep.mock.calls).toEqual([['Keep', 'typing'], ['Keep me', 'typing'], ['Keep me', 'sending'], ['Keep me', 'typing'],
    ['Keep me', 'sending'], ['Keep me', 'done']]);
  keep.mockClear();
  act(() => root.unmount());
  root = createRoot(host);
  render({ keep, submit: vi.fn(() => new Promise<SubmitOutcome>(() => {})) });
  type('Never mind');
  await click('Add to review');
  await click('Cancel');
  expect(keep.mock.calls).toEqual([['Never mind', 'typing'], ['Never mind', 'sending'], ['Never mind', 'done']]);
});

test('F-15: a failure after the composer closed for a reload still keeps the text; one after Cancel does not', async () => {
  const keep = vi.fn();
  let finish!: (outcome: SubmitOutcome) => void;
  render({ keep, submit: vi.fn(() => new Promise<SubmitOutcome>((resolve) => { finish = resolve; })) });
  type('Mid-flight');
  await click('Add to review');
  act(() => root.unmount());
  await act(async () => { finish({ ok: false, message: 'GitHub is unavailable.' }); });
  expect(keep.mock.calls.at(-1)).toEqual(['Mid-flight', 'typing']);
  root = createRoot(host);
  keep.mockClear();
  render({ keep, submit: vi.fn(() => new Promise<SubmitOutcome>((resolve) => { finish = resolve; })) });
  type('Gone');
  await click('Add to review');
  await click('Cancel');
  await act(async () => { finish({ ok: false, message: 'Cancelled before it was sent.' }); });
  expect(keep.mock.calls.at(-1)).toEqual(['Gone', 'done']);
});

test('F-15: a restored composer shows its text without taking focus', () => {
  const opener = document.createElement('button');
  host.before(opener);
  opener.focus();
  try {
    render({ initialText: 'Restored words', focusOnOpen: false });
    expect(field().value).toBe('Restored words');
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

test('shows the length error and blocks both the submit button and shortcut', async () => {
  const { submit } = render({ tooLong: (text) => text.length > 4 });
  type('Too long');
  expect(live().textContent).toBe(TOO_LONG_MESSAGE);
  expect(button('Add to review').disabled).toBe(true);
  await click('Add to review');
  key('Enter', { ctrlKey: true });
  expect(submit).not.toHaveBeenCalled();
  type('Fits');
  expect(live().textContent).toBe('');
  expect(button('Add to review').disabled).toBe(false);
});

test('navigates the listbox and inserts a mention with Enter or Tab at the caret', () => {
  const { submit } = render({ participants: ['Abe', 'Alice', 'Alina'] });
  type('Please @a, thanks.', 'Please @a'.length);
  const list = host.querySelector('[role="listbox"]')!;
  expect(field().getAttribute('role')).toBe('combobox');
  expect(field().getAttribute('aria-expanded')).toBe('true');
  expect(field().getAttribute('aria-controls')).toBe(list.id);
  expect(options()).toEqual(['@Abe', '@Alice', '@Alina']);
  expect(key('ArrowDown')).toBe(true);
  expect(document.getElementById(field().getAttribute('aria-activedescendant')!)?.textContent).toBe('@Alice');
  expect(key('ArrowUp')).toBe(true);
  expect(key('ArrowUp')).toBe(true);
  expect(list.querySelector('[aria-selected="true"]')?.textContent).toBe('@Alina');
  expect(key('Enter')).toBe(true);
  expect(field().value).toBe('Please @Alina , thanks.');
  expect(field().selectionStart).toBe('Please @Alina '.length);
  expect(field().getAttribute('aria-expanded')).toBe('false');
  expect(field().hasAttribute('aria-activedescendant')).toBe(false);
  expect(document.activeElement).toBe(field());
  expect(submit).not.toHaveBeenCalled();

  type('Hi @aliREST', 'Hi @ali'.length);
  expect(key('Tab')).toBe(true);
  expect(field().value).toBe('Hi @Alice ');
});

test('only opens for a login fragment of up to 39 characters', () => {
  const login = 'a'.repeat(39);
  render({ participants: [login] });
  type(`@${login}`);
  expect(options()).toEqual([`@${login}`]);
  type(`@${login}a`);
  expect(options()).toEqual([]);
  type('name@a');
  expect(options()).toEqual([]);
});

test('debounces searches, retains only the newest queued query and caches results for revisits', async () => {
  vi.useFakeTimers();
  let finish!: (logins: string[]) => void;
  const first = new Promise<string[]>((resolve) => { finish = resolve; });
  const searchMentionable = vi.fn((query: string) => query === 'a' ? first : Promise.resolve(['alin-remote']));
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  render({ searchMentionable, participants: ['Alice'] });

  type('@a');
  await advance(199);
  expect(searchMentionable).not.toHaveBeenCalled();
  await advance(1);
  expect(searchMentionable.mock.calls).toEqual([['a']]);
  type('@al');
  await advance(200);
  type('@ali');
  await advance(200);
  expect(searchMentionable.mock.calls).toEqual([['a']]);
  expect(options()).toEqual(['@Alice']);

  await act(async () => { finish(['alicia']); });
  expect(searchMentionable.mock.calls).toEqual([['a'], ['ali']]);
  expect(options()).toEqual(['@Alice', '@alin-remote']);
  type('@A');
  expect(options()).toEqual(['@Alice', '@alicia']);
  await advance(200);
  expect(searchMentionable).toHaveBeenCalledTimes(2);
});

test.each(['null', 'rejection'])('keeps participants and shows no error when a search returns %s', async (failure) => {
  vi.useFakeTimers();
  const searchMentionable = vi.fn(async () => {
    if (failure === 'rejection') throw new Error('unavailable');
    return null;
  });
  render({ searchMentionable, participants: ['Alice', 'Bob'] });
  type('@al');
  await act(async () => { await vi.advanceTimersByTimeAsync(200); });
  expect(searchMentionable).toHaveBeenCalledExactlyOnceWith('al');
  expect(options()).toEqual(['@Alice']);
  expect(live().textContent).toBe('');
});

test('focuses the textarea on open, then Escape closes the list and Escape again cancels', () => {
  const opener = document.createElement('button');
  host.before(opener);
  opener.focus();
  try {
    const { onCancel } = render({ participants: ['Alice'] });
    expect(document.activeElement).toBe(field());
    type('@');
    expect(key('Escape')).toBe(true);
    expect(options()).toEqual([]);
    expect(field().value).toBe('@');
    expect(onCancel).not.toHaveBeenCalled();
    expect(key('Escape')).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(opener);
  } finally {
    opener.remove();
  }
});

test.each(['ctrlKey', 'metaKey'])('submits with %s+Enter even when the list is open', async (modifier) => {
  const { submit, onDone } = render({ participants: ['Alice'] });
  type('Thanks @a');
  await act(async () => { expect(key('Enter', { [modifier]: true })).toBe(true); });
  expect(submit).toHaveBeenCalledExactlyOnceWith('Thanks @a', expect.any(AbortSignal));
  expect(onDone).toHaveBeenCalledOnce();
});

test('Cancel returns focus inside a shadow root, as from the Source view, not to its host', () => {
  const shadowHost = document.createElement('div');
  host.before(shadowHost);
  const shadow = shadowHost.attachShadow({ mode: 'open' });
  const scroller = document.createElement('div');
  scroller.tabIndex = -1;
  shadow.append(scroller);
  scroller.focus();
  try {
    expect(document.activeElement).toBe(shadowHost);
    expect(shadow.activeElement).toBe(scroller);
    const { onCancel } = render();
    expect(document.activeElement).toBe(field());
    expect(key('Escape')).toBe(true);
    expect(onCancel).toHaveBeenCalledOnce();
    expect(shadow.activeElement).toBe(scroller);
  } finally {
    shadowHost.remove();
  }
});

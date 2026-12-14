// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MermaidFrames } from './frame-manager';

const SOURCE = 'flowchart TD\n  A --> B';
const SANDBOX = '/sandbox/mermaid';

class TestPort {
  onmessage: ((event: MessageEvent) => void) | null = null;
  onmessageerror: ((event: MessageEvent) => void) | null = null;
  postMessage = vi.fn<(data: { id: number; type: string; source: string; theme: string }) => void>();
  close = vi.fn();
}

let channels: TestChannel[];
class TestChannel {
  port1 = new TestPort();
  port2 = new TestPort();

  constructor() { channels.push(this); }
}

let visibility: IntersectionObserverCallback;
const disconnect = vi.fn();
const observe = vi.fn();
const unobserve = vi.fn();
class TestObserver {
  observe = observe;
  unobserve = unobserve;
  disconnect = disconnect;

  constructor(callback: IntersectionObserverCallback) { visibility = callback; }
}

let frames: MermaidFrames;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', TestObserver);
  vi.stubGlobal('MessageChannel', TestChannel);
  observe.mockReset(); // also drops an implementation a test gave the fake observer
  unobserve.mockReset();
  disconnect.mockClear();
  channels = [];
  frames = new MermaidFrames({ sandboxUrl: SANDBOX, maxDiagrams: 50, timeoutMs: 10_000 });
});
afterEach(() => {
  frames.disposeAll();
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function render() {
  const host = document.createElement('div');
  document.body.append(host);
  return { host, result: frames.render(host, SOURCE, 'dark') };
}

function makeVisible(...hosts: HTMLElement[]) {
  const rect = new DOMRect();
  const entries: IntersectionObserverEntry[] = hosts.map((target) => ({
    target, isIntersecting: true, intersectionRatio: 1, time: 0,
    boundingClientRect: rect, intersectionRect: rect, rootBounds: rect,
  }));
  visibility(entries, {} as IntersectionObserver);
}

function load(host: HTMLElement) {
  makeVisible(host);
  const frame = host.querySelector('iframe')!;
  // No real delivery: jsdom queues each postMessage on a timer, which would count as a leaked timer.
  const post = vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => undefined);
  frame.dispatchEvent(new Event('load'));
  const { port1, port2 } = channels.at(-1)!;
  const { id } = port1.postMessage.mock.calls[0]![0];
  return { frame, post, port1, port2, id };
}

test('the 51st diagram returns over_limit without observing or creating a frame', async () => {
  for (let i = 0; i < 50; i++) render();
  const { host, result } = render();
  await expect(result).resolves.toBe('over_limit');
  expect(observe).toHaveBeenCalledTimes(50);
  expect(host.children).toHaveLength(0);
});

test('a forced draw bypasses the document cap and still takes a normal render slot', async () => {
  const automatic = Array.from({ length: 50 }, render);
  const { host, result } = render();
  await expect(result).resolves.toBe('over_limit');
  const forced = frames.render(host, SOURCE, 'dark', { force: true });
  expect(observe).toHaveBeenLastCalledWith(host);
  const active = automatic.slice(0, 4).map(({ host }) => load(host));
  makeVisible(host);
  expect(host.children).toHaveLength(0);
  const first = active[0]!;
  first.port1.onmessage?.(new MessageEvent('message', { data: { id: first.id, type: 'rendered', height: 100 } }));
  const { frame, port1, id } = load(host);
  port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height: 100 } }));
  await expect(forced).resolves.toBe('rendered');
  expect(frame.height).toBe('100');
  await expect(render().result).resolves.toBe('over_limit');
});

test('a diagram the reader asks to draw starts before the diagrams already waiting for a slot', async () => {
  const automatic = Array.from({ length: 50 }, render);
  const asked = [render(), render()];
  await expect(Promise.all(asked.map(({ result }) => result))).resolves.toEqual(['over_limit', 'over_limit']);
  // A long document: every placeholder near the view is queued at once. Four draw, 46 wait.
  makeVisible(...automatic.map(({ host }) => host));
  expect(document.querySelectorAll('iframe')).toHaveLength(4);
  const [first, second] = asked.map(({ host }) => {
    const result = frames.render(host, SOURCE, 'dark', { force: true });
    makeVisible(host);
    return { host, result };
  });
  // Still a normal render slot: nothing starts until one frees.
  expect(first!.host.querySelector('iframe')).toBeNull();
  const finish = (host: HTMLElement) => {
    const { port1, id } = load(host);
    port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height: 100 } }));
  };
  finish(automatic[0]!.host);
  expect(first!.host.querySelector('iframe')).not.toBeNull();
  expect(second!.host.querySelector('iframe')).toBeNull();
  expect(automatic[4]!.host.querySelector('iframe')).toBeNull();
  finish(automatic[1]!.host);
  expect(second!.host.querySelector('iframe')).not.toBeNull();
  expect(automatic[4]!.host.querySelector('iframe')).toBeNull();
  finish(first!.host);
  await expect(first!.result).resolves.toBe('rendered');
  // Then the queue goes on in its own order.
  expect(automatic[4]!.host.querySelector('iframe')).not.toBeNull();
});

test('a frame that loads twice transfers its port once and is removed', async () => {
  const { host, result } = render();
  const { frame, post, port1, port2, id } = load(host);
  expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
  expect(frame.getAttribute('tabindex')).toBe('-1');
  expect(frame.getAttribute('title')).toBe('Diagram');
  expect(frame.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(frame.hasAttribute('inert')).toBe(true);
  expect(frame.getAttribute('src')).toBe(SANDBOX);
  expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'rmd-mermaid-port', v: 1 }, '*', [port2]);
  expect(port1.postMessage).toHaveBeenCalledExactlyOnceWith({ id, type: 'render', source: SOURCE, theme: 'dark' });

  frame.dispatchEvent(new Event('load'));
  await expect(result).resolves.toBe('error');
  expect(post).toHaveBeenCalledTimes(1);
  expect(port1.close).toHaveBeenCalledTimes(1);
  expect(host.children).toHaveLength(0);
});

test('a frame that loads again after rendering is also removed', async () => {
  const { host, result } = render();
  const { frame, port1, id } = load(host);
  port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height: 100 } }));
  await expect(result).resolves.toBe('rendered');
  frame.dispatchEvent(new Event('load'));
  expect(host.children).toHaveLength(0);
});

test('the watchdog starts at frame creation and removes a frame without a reply', async () => {
  const { host, result } = render();
  vi.advanceTimersByTime(10_000);
  expect(host.children).toHaveLength(0);
  makeVisible(host);
  vi.advanceTimersByTime(9_999);
  expect(host.querySelector('iframe')).not.toBeNull();
  vi.advanceTimersByTime(1);
  await expect(result).resolves.toBe('timeout');
  expect(host.children).toHaveLength(0);
});

test.each([
  ['non-object', () => 'rendered'],
  ['wrong id', (id: number) => ({ id: id + 1, type: 'rendered', height: 100 })],
  ['wrong type', (id: number) => ({ id, type: 'other', height: 100 })],
  ['non-numeric height', (id: number) => ({ id, type: 'rendered', height: '100' })],
  ['non-finite height', (id: number) => ({ id, type: 'rendered', height: Infinity })],
  ['oversized reply', (id: number) => ({ id, type: 'rendered', height: 100, extra: 'x'.repeat(1_025) })],
  ['error reply', (id: number) => ({ id, type: 'error', message: 'diagram source' })],
] as const)('rejects a %s and removes its frame', async (_reason, reply) => {
  const { host, result } = render();
  const { port1, id } = load(host);
  port1.onmessage?.(new MessageEvent('message', { data: reply(id) }));
  await expect(result).resolves.toBe('error');
  expect(host.children).toHaveLength(0);
  expect(port1.close).toHaveBeenCalledTimes(1);
});

test.each([[-100, 1], [12.25, 13], [15_000, 10_000]])('clamps height %s to %s CSS pixels', async (height, expected) => {
  const { host, result } = render();
  const { frame, port1, id } = load(host);
  port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height } }));
  await expect(result).resolves.toBe('rendered');
  expect(frame.height).toBe(String(expected));
  expect(port1.close).toHaveBeenCalledTimes(1);
});

test('only four visible frames render at once, and disposal clears pending work', async () => {
  const diagrams = Array.from({ length: 6 }, render);
  makeVisible(...diagrams.slice(0, 5).map(({ host }) => host));
  expect(document.querySelectorAll('iframe')).toHaveLength(4);
  vi.advanceTimersByTime(10_000);
  await expect(Promise.all(diagrams.slice(0, 4).map(({ result }) => result))).resolves.toEqual(Array(4).fill('timeout'));
  expect(diagrams[4]!.host.querySelector('iframe')).not.toBeNull();
  expect(diagrams[5]!.host.querySelector('iframe')).toBeNull();
  frames.disposeAll();
  await expect(Promise.all(diagrams.slice(4).map(({ result }) => result))).resolves.toEqual(['error', 'error']);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(document.querySelectorAll('iframe')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});

function report(visible: boolean, ...hosts: HTMLElement[]) {
  const rect = new DOMRect();
  visibility(hosts.map((target) => ({
    target, isIntersecting: visible, intersectionRatio: visible ? 1 : 0, time: 0,
    boundingClientRect: rect, intersectionRect: rect, rootBounds: rect,
  })), {} as IntersectionObserver);
}

/** Draws diagrams one at a time (each gets a frame and a reply), then reports them all in view. */
async function drawn(count: number) {
  const out: ReturnType<typeof render>[] = [];
  for (let i = 0; i < count; i++) {
    const diagram = render();
    const { port1, id } = load(diagram.host);
    port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height: 100 + i } }));
    await expect(diagram.result).resolves.toBe('rendered');
    out.push(diagram);
  }
  report(true, ...out.map(({ host }) => host));
  return out;
}

test('a ninth diagram unloads the least recently visible frame that is not in view', async () => {
  const diagrams = await drawn(8);
  const [a, b, c] = [diagrams[0]!.host, diagrams[1]!.host, diagrams[2]!.host];
  report(false, c); // left first
  report(false, a);
  report(false, b);
  const next = render();
  makeVisible(next.host);
  expect(document.querySelectorAll('iframe')).toHaveLength(8);
  expect(c.querySelector('iframe')).toBeNull();
  expect(c.style.minHeight).toBe('102px'); // its last drawn height, from the reply
  expect(a.querySelector('iframe')).not.toBeNull();
  expect(b.querySelector('iframe')).not.toBeNull();
  expect(next.host.querySelector('iframe')).not.toBeNull();
});

test('a diagram in view draws even when all eight resident frames are in view; room is made once one leaves', async () => {
  const diagrams = await drawn(8);
  const next = render();
  makeVisible(next.host);
  expect(next.host.querySelector('iframe')).not.toBeNull();
  expect(document.querySelectorAll('iframe')).toHaveLength(9);
  report(false, diagrams[5]!.host);
  const later = render();
  makeVisible(later.host);
  expect(diagrams[5]!.host.querySelector('iframe')).toBeNull();
  expect(later.host.querySelector('iframe')).not.toBeNull();
  expect(document.querySelectorAll('iframe')).toHaveLength(9);
});

test('frames that are still rendering are never unloaded', async () => {
  const diagrams = await drawn(5);
  const rendering = Array.from({ length: 3 }, render);
  makeVisible(...rendering.map(({ host }) => host));
  report(false, ...diagrams.map(({ host }) => host), ...rendering.map(({ host }) => host));
  const next = render();
  makeVisible(next.host);
  expect(rendering.every(({ host }) => host.querySelector('iframe') !== null)).toBe(true);
  expect(next.host.querySelector('iframe')).not.toBeNull();
  expect(diagrams[0]!.host.querySelector('iframe')).toBeNull();
});

test('an unloaded diagram draws again when it returns, with its first theme and a new watchdog', async () => {
  const diagrams = await drawn(8);
  const first = diagrams[0]!.host;
  report(false, first);
  const next = render();
  makeVisible(next.host);
  expect(first.querySelector('iframe')).toBeNull();
  report(false, diagrams[1]!.host);
  report(true, first);
  const frame = first.querySelector('iframe')!;
  expect(frame).not.toBeNull();
  frame.dispatchEvent(new Event('load'));
  const redraw = channels.at(-1)!.port1;
  expect(redraw.postMessage).toHaveBeenCalledExactlyOnceWith({ id: 1, type: 'render', source: SOURCE, theme: 'dark' });
  redraw.onmessage?.(new MessageEvent('message', { data: { id: 1, type: 'rendered', height: 77 } }));
  expect(frame.height).toBe('77');
  expect(first.style.minHeight).toBe('');

  // A fresh watchdog: unload it again, bring it back, and a redraw with no reply is removed after the full timeout.
  report(false, first);
  report(false, diagrams[2]!.host);
  const after = render();
  makeVisible(after.host); // takes first's slot: it left the view first
  expect(first.querySelector('iframe')).toBeNull();
  report(true, first);
  expect(first.querySelector('iframe')).not.toBeNull();
  vi.advanceTimersByTime(9_999);
  expect(first.querySelector('iframe')).not.toBeNull();
  vi.advanceTimersByTime(1);
  expect(first.querySelector('iframe')).toBeNull();
});

test('forced draws count toward the eight', async () => {
  const diagrams = await drawn(7);
  const host = document.createElement('div');
  document.body.append(host);
  void frames.render(host, SOURCE, 'dark', { force: true });
  const { port1, id } = load(host);
  port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height: 50 } }));
  report(true, host);
  expect(document.querySelectorAll('iframe')).toHaveLength(8);
  report(false, diagrams[0]!.host);
  const next = render();
  makeVisible(next.host);
  expect(diagrams[0]!.host.querySelector('iframe')).toBeNull();
  expect(host.querySelector('iframe')).not.toBeNull();
  expect(document.querySelectorAll('iframe')).toHaveLength(8);
});

test('disposeAll leaves no timers, ports or frames, including unloaded and waiting diagrams', async () => {
  const diagrams = await drawn(8);
  report(false, diagrams[0]!.host);
  const waiting = render();
  makeVisible(waiting.host);
  const pending = render();
  frames.disposeAll();
  await expect(pending.result).resolves.toBe('error');
  expect(document.querySelectorAll('iframe')).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
  for (const { port1 } of channels) expect(port1.close).toHaveBeenCalled();
});

/** Seven drawn diagrams plus one with an `onLost` callback; that one is unloaded, then comes back into view. */
async function lostSetup() {
  const onLost = vi.fn();
  const others = await drawn(7);
  const host = document.createElement('div');
  document.body.append(host);
  const result = frames.render(host, SOURCE, 'dark', { onLost });
  const first = load(host);
  first.port1.onmessage?.(new MessageEvent('message', { data: { id: first.id, type: 'rendered', height: 60 } }));
  await expect(result).resolves.toBe('rendered');
  report(true, host);
  report(false, host);
  const next = render();
  makeVisible(next.host); // takes the slot of the diagram that left the view
  expect(host.querySelector('iframe')).toBeNull();
  report(false, others[0]!.host); // room for the redraw
  report(true, host);
  const frame = host.querySelector('iframe')!;
  expect(frame).not.toBeNull();
  return { onLost, host, frame };
}

test('a redraw that errors after an unload calls onLost once', async () => {
  const { onLost, frame } = await lostSetup();
  frame.dispatchEvent(new Event('load'));
  channels.at(-1)!.port1.onmessage?.(new MessageEvent('message', { data: { id: 1, type: 'error', message: 'x' } }));
  expect(onLost).toHaveBeenCalledOnce();
});

test('a redraw that times out after an unload calls onLost once', async () => {
  const { onLost, host } = await lostSetup();
  vi.advanceTimersByTime(10_000);
  expect(host.querySelector('iframe')).toBeNull();
  expect(onLost).toHaveBeenCalledOnce();
});

test('a redraw that succeeds does not call onLost', async () => {
  const { onLost, frame } = await lostSetup();
  frame.dispatchEvent(new Event('load'));
  channels.at(-1)!.port1.onmessage?.(new MessageEvent('message', { data: { id: 1, type: 'rendered', height: 61 } }));
  expect(onLost).not.toHaveBeenCalled();
});

test('disposeAll during an in-flight redraw does not call onLost', async () => {
  const { onLost, host } = await lostSetup();
  expect(host.querySelector('iframe')).not.toBeNull();
  report(false, host);
  frames.disposeAll();
  expect(onLost).not.toHaveBeenCalled();
});

test('disposeAll while the host is unloaded and waiting does not call onLost', async () => {
  const onLost = vi.fn();
  await drawn(7);
  const host = document.createElement('div');
  document.body.append(host);
  const result = frames.render(host, SOURCE, 'dark', { onLost });
  const first = load(host);
  first.port1.onmessage?.(new MessageEvent('message', { data: { id: first.id, type: 'rendered', height: 60 } }));
  await expect(result).resolves.toBe('rendered');
  report(true, host);
  report(false, host);
  const next = render();
  makeVisible(next.host); // takes the slot of the diagram that left the view
  expect(host.querySelector('iframe')).toBeNull(); // unloaded, and not yet back in view
  frames.disposeAll();
  expect(host.querySelector('iframe')).toBeNull();
  expect(onLost).not.toHaveBeenCalled();
});

test('twelve drawn frames that are all off screen drop to eight when a new diagram comes into view', async () => {
  const diagrams = await drawn(12);
  expect(document.querySelectorAll('iframe')).toHaveLength(12);
  report(false, ...diagrams.map(({ host }) => host));
  const next = render();
  makeVisible(next.host);
  expect(document.querySelectorAll('iframe')).toHaveLength(8);
  expect(next.host.querySelector('iframe')).not.toBeNull();
});

test('a redrawn frame starts at the last drawn height, before any reply', async () => {
  const diagrams = await drawn(8);
  const first = diagrams[0]!.host; // drawn at height 100
  report(false, first);
  const next = render();
  makeVisible(next.host);
  expect(first.querySelector('iframe')).toBeNull();
  report(false, diagrams[1]!.host);
  report(true, first);
  expect(first.querySelector('iframe')!.height).toBe('100');
});

/** Answers the newest frame's render request as drawn, at `height`. */
function answer(port1: TestPort, id: number, height = 100) {
  port1.onmessage?.(new MessageEvent('message', { data: { id, type: 'rendered', height } }));
}

test('a theme change draws a drawn diagram again in the new theme, marking the host only once it is drawn (§7.14)', async () => {
  const { host, result } = render();
  const first = load(host);
  expect(first.port1.postMessage.mock.calls[0]![0].theme).toBe('dark');
  expect(host.hasAttribute('data-drawn-theme')).toBe(false);
  answer(first.port1, first.id, 120);
  await expect(result).resolves.toBe('rendered');
  expect(host.getAttribute('data-drawn-theme')).toBe('dark');

  frames.setTheme('dark'); // the theme it was drawn in: nothing to do
  expect(host.querySelector('iframe')).toBe(first.frame);

  observe.mockClear();
  unobserve.mockClear();
  frames.setTheme('light');
  // In view: the old frame is gone and a new one starts at once, without waiting for an observer callback (F5).
  expect(first.frame.isConnected).toBe(false);
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
  expect(host.hasAttribute('data-drawn-theme')).toBe(false);
  expect(host.style.minHeight).toBe('120px'); // the page keeps its place while it draws again
  // The host is observed afresh (unobserve, then observe), so its visibility is still tracked.
  expect(unobserve).toHaveBeenCalledWith(host);
  expect(observe).toHaveBeenCalledWith(host);
  expect(unobserve.mock.invocationCallOrder.at(-1)!).toBeLessThan(observe.mock.invocationCallOrder.at(-1)!);
  const again = load(host);
  expect(again.port1.postMessage.mock.calls[0]![0].theme).toBe('light');
  expect(host.hasAttribute('data-drawn-theme')).toBe(false);
  answer(again.port1, again.id, 130);
  expect(host.getAttribute('data-drawn-theme')).toBe('light');
  expect(host.style.minHeight).toBe('');
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
});

test('a diagram still drawing when the theme changes finishes, then draws again in the new theme', async () => {
  const { host, result } = render();
  const first = load(host);
  frames.setTheme('light');
  expect(host.querySelector('iframe')).toBe(first.frame); // not interrupted
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  expect(first.frame.isConnected).toBe(false);
  expect(host.hasAttribute('data-drawn-theme')).toBe(false);
  const again = load(host);
  expect(again.frame).not.toBe(first.frame);
  expect(again.port1.postMessage.mock.calls[0]![0].theme).toBe('light');
});

test('a draw scrolled out of view before it finishes in the old theme waits for the view instead of starting a replacement (G3)', async () => {
  // The fake observer tracks what is observed, so a report reaches only a host that is observed at that moment.
  const watched = new Set<Element>();
  observe.mockImplementation((target: Element) => { watched.add(target); });
  unobserve.mockImplementation((target: Element) => { watched.delete(target); });
  const reportIfObserved = (visible: boolean, host: HTMLElement) => { if (watched.has(host)) report(visible, host); };
  const { host, result } = render();
  const first = load(host);
  // Queueing stopped observing the host; starting its frame observed it again, so visibility updates arrive during the draw.
  expect(watched.has(host), 'the host is observed while its frame draws').toBe(true);
  const lastCallFor = (mock: typeof observe) => mock.mock.calls.flatMap((args, i) => (args[0] === host ? [mock.mock.invocationCallOrder[i]!] : [])).at(-1);
  expect(lastCallFor(unobserve), 'the host was unobserved when it was queued').toBeDefined();
  expect(lastCallFor(observe)!, 'the latest observe(host) comes after the latest unobserve(host)').toBeGreaterThan(lastCallFor(unobserve)!);
  frames.setTheme('light');
  reportIfObserved(false, host); // the reader scrolls away while it is still drawing in dark
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  expect(first.frame.isConnected).toBe(false);
  expect(host.querySelector('iframe')).toBeNull(); // no off-screen replacement
  expect(watched.has(host), 'the host is observed again while it waits for the view').toBe(true);
  reportIfObserved(true, host);
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
  expect(loadQuietly(host).theme).toBe('light');
});

test('a diagram not yet drawn, and one asked for after the change, draw in the theme of the moment', () => {
  const waiting = render(); // asked for in dark, not yet near the view
  frames.setTheme('light');
  expect(load(waiting.host).port1.postMessage.mock.calls[0]![0].theme).toBe('light');
  const later = render(); // DocumentView built the editor in dark, but the app is light now
  expect(load(later.host).port1.postMessage.mock.calls[0]![0].theme).toBe('light');
});

test('redraws after a theme change do not count against the limit', async () => {
  frames.disposeAll();
  frames = new MermaidFrames({ sandboxUrl: SANDBOX, maxDiagrams: 2, timeoutMs: 10_000 });
  const { host, result } = render();
  const first = load(host);
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  for (const theme of ['light', 'dark', 'light'] as const) {
    frames.setTheme(theme);
    const again = load(host);
    answer(again.port1, again.id);
  }
  const second = render();
  const drawnSecond = load(second.host);
  answer(drawnSecond.port1, drawnSecond.id);
  await expect(second.result).resolves.toBe('rendered');
  await expect(render().result).resolves.toBe('over_limit');
});

test('a redraw after a theme change that fails shows the source (onLost once)', async () => {
  const onLost = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const result = frames.render(host, SOURCE, 'dark', { onLost });
  const first = load(host);
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  frames.setTheme('light');
  const again = load(host);
  again.port1.onmessage?.(new MessageEvent('message', { data: { id: again.id, type: 'error', message: 'x' } }));
  expect(onLost).toHaveBeenCalledOnce();
  expect(host.querySelector('iframe')).toBeNull();
  expect(host.hasAttribute('data-drawn-theme')).toBe(false);
});

test('without IntersectionObserver a theme change still draws the diagram again', async () => {
  frames.disposeAll();
  vi.stubGlobal('IntersectionObserver', undefined);
  frames = new MermaidFrames({ sandboxUrl: SANDBOX, maxDiagrams: 50, timeoutMs: 10_000 });
  const host = document.createElement('div');
  document.body.append(host);
  const result = frames.render(host, SOURCE, 'dark');
  const answerFrame = async () => {
    await vi.waitFor(() => expect(host.querySelector('iframe')).not.toBeNull());
    const frame = host.querySelector('iframe')!;
    vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => undefined);
    frame.dispatchEvent(new Event('load'));
    const { port1 } = channels.at(-1)!;
    const { id, theme } = port1.postMessage.mock.calls[0]![0];
    answer(port1, id);
    return theme;
  };
  expect(await answerFrame()).toBe('dark');
  await expect(result).resolves.toBe('rendered');
  frames.setTheme('light');
  expect(host.querySelector('iframe')).toBeNull();
  expect(await answerFrame()).toBe('light');
  expect(host.getAttribute('data-drawn-theme')).toBe('light');
});

/** Loads the host's current frame without any observer report, and returns its port and the theme it was asked for. */
function loadQuietly(host: HTMLElement) {
  const frame = host.querySelector('iframe')!;
  vi.spyOn(frame.contentWindow!, 'postMessage').mockImplementation(() => undefined);
  frame.dispatchEvent(new Event('load'));
  const { port1 } = channels.at(-1)!;
  const { id, theme } = port1.postMessage.mock.calls[0]![0];
  return { frame, port1, id, theme };
}

test('a visible drawn diagram starts a new frame at once on a theme change, with no observer callback (F5)', async () => {
  const { host, result } = render();
  const first = load(host); // the only observer callback this diagram ever gets
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  frames.setTheme('light');
  const frame = host.querySelector('iframe');
  expect(frame).not.toBeNull();
  expect(frame).not.toBe(first.frame);
  const again = loadQuietly(host);
  expect(again.theme).toBe('light');
  answer(again.port1, again.id);
  expect(host.getAttribute('data-drawn-theme')).toBe('light');
});

test('a diagram unloaded for room when the theme changes draws in the new theme when it comes back', async () => {
  const diagrams = await drawn(8);
  const first = diagrams[0]!.host;
  report(false, first);
  const next = render();
  makeVisible(next.host); // takes first's slot
  expect(first.querySelector('iframe')).toBeNull();
  report(false, ...diagrams.slice(1).map(({ host }) => host)); // off screen: they wait to be seen before drawing again
  frames.setTheme('light');
  expect(first.querySelector('iframe')).toBeNull(); // not in view: no frame yet
  report(true, first);
  expect(first.querySelector('iframe')).not.toBeNull();
  expect(loadQuietly(first).theme).toBe('light');
});

test('dark, light, then dark again while a diagram is drawing ends with no redraw', async () => {
  const { host, result } = render();
  const first = load(host);
  frames.setTheme('light');
  frames.setTheme('dark');
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  expect(host.querySelector('iframe')).toBe(first.frame);
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
  expect(host.getAttribute('data-drawn-theme')).toBe('dark');
  expect(channels).toHaveLength(1);
});

test('a theme change while a redraw is in flight ends with the newest theme', async () => {
  const { host, result } = render();
  const first = load(host);
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  frames.setTheme('light');
  const redraw = loadQuietly(host);
  expect(redraw.theme).toBe('light');
  frames.setTheme('dark'); // the light redraw is still in flight
  expect(host.querySelector('iframe')).toBe(redraw.frame);
  answer(redraw.port1, redraw.id);
  expect(redraw.frame.isConnected).toBe(false);
  const last = loadQuietly(host);
  expect(last.theme).toBe('dark');
  answer(last.port1, last.id);
  expect(host.getAttribute('data-drawn-theme')).toBe('dark');
  expect(host.querySelectorAll('iframe')).toHaveLength(1);
});

test('a first draw that times out after a theme change draws once more in the current theme (F6)', async () => {
  const { host, result } = render();
  const first = load(host);
  expect(first.port1.postMessage.mock.calls[0]![0].theme).toBe('dark');
  frames.setTheme('light');
  vi.advanceTimersByTime(10_000); // the dark draw times out
  expect(first.frame.isConnected).toBe(false);
  const retry = loadQuietly(host);
  expect(retry.theme).toBe('light');
  answer(retry.port1, retry.id);
  await expect(result).resolves.toBe('rendered');
  expect(host.getAttribute('data-drawn-theme')).toBe('light');
});

test('a redraw that fails after a further theme change draws again and does not call onLost (F6)', async () => {
  const onLost = vi.fn();
  const host = document.createElement('div');
  document.body.append(host);
  const result = frames.render(host, SOURCE, 'dark', { onLost });
  const first = load(host);
  answer(first.port1, first.id);
  await expect(result).resolves.toBe('rendered');
  frames.setTheme('light');
  const redraw = loadQuietly(host);
  frames.setTheme('dark');
  vi.advanceTimersByTime(10_000); // the light redraw times out after the change to dark
  const retry = loadQuietly(host);
  expect(retry.theme).toBe('dark');
  expect(retry.frame).not.toBe(redraw.frame);
  answer(retry.port1, retry.id);
  expect(onLost).not.toHaveBeenCalled();
  expect(host.getAttribute('data-drawn-theme')).toBe('dark');
});

test('a draw that fails in the current theme still falls back, with no second try (F6)', async () => {
  frames.setTheme('light');
  const { host, result } = render();
  const first = load(host);
  expect(first.port1.postMessage.mock.calls[0]![0].theme).toBe('light');
  vi.advanceTimersByTime(10_000);
  await expect(result).resolves.toBe('timeout');
  expect(host.querySelector('iframe')).toBeNull();
  expect(channels).toHaveLength(1);
});

test('setTheme after disposeAll does nothing', () => {
  frames.disposeAll();
  frames.setTheme('light');
  expect(vi.getTimerCount()).toBe(0);
});

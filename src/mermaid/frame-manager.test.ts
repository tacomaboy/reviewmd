// @vitest-environment jsdom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { MermaidFrames } from './frame-manager';

const SOURCE = 'flowchart TD\n  A --> B';
const SANDBOX = '/sandbox/mermaid.html';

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
class TestObserver {
  observe = observe;
  unobserve = vi.fn();
  disconnect = disconnect;

  constructor(callback: IntersectionObserverCallback) { visibility = callback; }
}

let frames: MermaidFrames;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IntersectionObserver', TestObserver);
  vi.stubGlobal('MessageChannel', TestChannel);
  observe.mockClear();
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
  const post = vi.spyOn(frame.contentWindow!, 'postMessage');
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

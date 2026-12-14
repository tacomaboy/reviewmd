import type { MermaidRenderer } from '../doc/renderer/nodes/mermaid';

const MAX_IN_FLIGHT = 4;
/** Frames that stay in the page at once (rendering or drawn). Beyond this, a drawn frame that is off screen is unloaded. */
const MAX_RESIDENT = 8;
const MAX_SOURCE_CHARS = 50_000;
const MAX_HEIGHT = 10_000;

type FrameResult = 'rendered' | 'error' | 'timeout';
type RenderJob = {
  host: HTMLElement;
  source: string;
  theme: 'light' | 'dark';
  resolve: (result: FrameResult) => void;
  /** Called if a drawn diagram later fails to draw again, after it was unloaded. */
  onLost?: () => void;
  /** The last drawn height, for a redraw: the frame starts at it so the page does not jump. */
  height?: number;
  /** The reader asked for this diagram ("Draw this diagram"): it starts before the diagrams waiting on their own. */
  asked?: boolean;
};

/** A frame in the page: rendering, or drawn and kept while it can be seen. */
type Resident = { visible: boolean; leftAt: number; drawn: boolean; height: number; theme: 'light' | 'dark'; unload: () => void };

/** The only successful reply shape has three fixed keys and finite numbers, well under 1 KB. */
function replyHeight(reply: unknown, id: number): number | null {
  if (typeof reply !== 'object' || reply === null || Object.getPrototypeOf(reply) !== Object.prototype) return null;
  const data = reply as Record<string, unknown>;
  if (data.id !== id || data.type !== 'rendered' || typeof data.height !== 'number' || !Number.isFinite(data.height)) return null;
  // Reject extra fields without walking or serializing their contents. An error reply always fails the render.
  for (const key in data) if (key !== 'id' && key !== 'type' && key !== 'height') return null;
  return Math.min(MAX_HEIGHT, Math.max(1, Math.ceil(data.height)));
}

/** One manager per document. The app communicates with each opaque-origin frame only over its own port. */
export class MermaidFrames implements MermaidRenderer {
  private readonly observed = new Map<Element, RenderJob>();
  private readonly waiting: RenderJob[] = [];
  private readonly cancelFrames = new Set<() => void>();
  private readonly resident = new Map<Element, Resident>();
  private tick = 0;
  private observer: IntersectionObserver | null = null;
  private disposed = false;
  private count = 0;
  private active = 0;
  /** The app's theme, once the document has said (setTheme). Every draw from then on uses it. */
  private theme: 'light' | 'dark' | null = null;

  constructor(private readonly o: { sandboxUrl: string; maxDiagrams: number; timeoutMs: number }) {}

  render(host: HTMLElement, source: string, theme: 'light' | 'dark', options?: { force?: boolean; onLost?: () => void }): Promise<FrameResult | 'over_limit'> {
    if (this.disposed || this.observed.has(host)) return Promise.resolve('error');
    if (!options?.force) {
      if (this.count >= this.o.maxDiagrams) return Promise.resolve('over_limit');
      this.count++;
    }
    if (source.length > MAX_SOURCE_CHARS) return Promise.resolve('error');

    return new Promise((resolve) => {
      this.observed.set(host, { host, source, theme: this.theme ?? theme, resolve, onLost: options?.onLost, asked: options?.force });
      if (typeof IntersectionObserver === 'undefined') {
        queueMicrotask(() => { this.enqueue(host); this.drain(); });
        return;
      }
      this.observer ??= new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const frame = this.resident.get(entry.target);
          if (frame !== undefined) {
            if (frame.visible && !entry.isIntersecting) frame.leftAt = ++this.tick;
            frame.visible = entry.isIntersecting;
          } else if (entry.isIntersecting) this.enqueue(entry.target);
        }
        this.drain();
      }, { rootMargin: '600px 0px' });
      this.observer.observe(host);
    });
  }

  /**
   * §7.14: diagrams follow the theme. A diagram waiting to draw uses the new theme; one drawn in another theme is
   * unloaded and draws again in this one (straight away if it is near the view, otherwise when it comes near); one still
   * drawing draws again once it finishes. Redraws do not count against the limit. A redraw that fails calls `onLost`.
   * A draw that fails after the theme changed is tried again in the current theme before it counts as failed: once per
   * theme change, so the retries are bounded by the reader's theme changes, not once in total.
   */
  setTheme(theme: 'light' | 'dark'): void {
    if (this.disposed || theme === this.theme) return;
    this.theme = theme;
    for (const job of this.observed.values()) job.theme = theme;
    for (const job of this.waiting) job.theme = theme;
    for (const frame of [...this.resident.values()]) if (frame.drawn && frame.theme !== theme) frame.unload();
    this.drain();
  }

  private enqueue(host: Element): void {
    const job = this.observed.get(host);
    if (job === undefined) return;
    this.observed.delete(host);
    this.observer?.unobserve(host);
    // Every diagram that came near the view is queued, and stays queued after the reader scrolls past it; in a long
    // document that is dozens. One the reader asked for goes ahead of them (after any asked for earlier).
    const at = job.asked ? this.waiting.findIndex((waiting) => !waiting.asked) : -1;
    this.waiting.splice(at === -1 ? this.waiting.length : at, 0, job);
  }

  private drain(): void {
    while (!this.disposed && this.active < MAX_IN_FLIGHT && this.waiting.length > 0) {
      // Without an observer nothing is known about visibility, so nothing is ever unloaded.
      // A diagram in view always draws. When every resident frame is on screen or still rendering, the page holds
      // more than the cap until frames leave and new diagrams need the room; residency is then bounded by what is in view.
      while (this.observer !== null && this.resident.size >= MAX_RESIDENT) {
        let victim: Resident | undefined;
        for (const frame of this.resident.values()) {
          if (frame.drawn && !frame.visible && (victim === undefined || frame.leftAt < victim.leftAt)) victim = frame;
        }
        if (victim === undefined) break;
        victim.unload();
      }
      this.start(this.waiting.shift()!);
    }
  }

  private start(job: RenderJob): void {
    // Each private port serves exactly one render, so the pending ID can be the same on distinct ports.
    const id = 1;
    const frame = job.host.ownerDocument.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('inert', '');
    frame.tabIndex = -1;
    frame.title = 'Diagram';
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.style.width = '100%';
    frame.style.border = '0';
    if (job.height !== undefined) frame.height = String(job.height);
    frame.src = this.o.sandboxUrl;

    let pending = true;
    let loaded = false;
    let port: MessagePort | undefined;
    const entry: Resident = {
      visible: true, leftAt: 0, drawn: false, height: 0, theme: job.theme,
      // Back to the pending state at the last drawn height, in the app's theme now; the next time it is seen it draws again.
      unload: () => {
        const wasVisible = entry.visible;
        remove();
        job.host.style.minHeight = `${entry.height}px`;
        this.observed.set(job.host, {
          ...job,
          theme: this.theme ?? job.theme,
          height: entry.height,
          resolve: (result) => { if (result !== 'rendered' && !this.disposed) job.onLost?.(); },
        });
        if (this.observer !== null) {
          // A diagram known to be in view (a theme change) is queued now: nothing needs to wait for an observer
          // callback. The caller drains. Unloads for room are always of frames out of view, and wait until it is seen.
          if (wasVisible) this.enqueue(job.host);
          else this.observer.unobserve(job.host);
          // Observed afresh either way, so visibility tracking continues (an observer reports a target when observing starts).
          this.observer.observe(job.host);
        }
        // Without an observer nothing is known about visibility (and nothing is unloaded for room): draw again now.
        else queueMicrotask(() => { this.enqueue(job.host); this.drain(); });
      },
    };
    const remove = () => {
      frame.removeEventListener('load', load);
      frame.remove();
      job.host.removeAttribute('data-drawn-theme');
      this.cancelFrames.delete(cancel);
      if (this.resident.get(job.host) === entry) this.resident.delete(job.host);
    };
    const finish = (result: FrameResult) => {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      if (port !== undefined) {
        port.onmessage = null;
        port.onmessageerror = null;
        port.close();
      }
      const current = this.theme;
      if (result !== 'rendered') {
        remove();
        // Drawn in a theme the app has since left: before giving up (the source, or onLost), draw again in the
        // current one. Once per theme change (bounded by the reader's theme changes): a draw in the current theme that
        // fails is a failure as before.
        this.observer?.unobserve(job.host); // nothing is resident now; a retry waits in the queue unobserved
        if (!this.disposed && current !== null && job.theme !== current) {
          this.active--;
          this.waiting.push({ ...job, theme: current });
          this.drain();
          return;
        }
      } else {
        entry.drawn = true;
        job.host.style.minHeight = '';
        // The theme this frame was drawn in, set only once the draw finishes (R244's test hook).
        job.host.setAttribute('data-drawn-theme', job.theme);
        // Reports whether it is on screen now, and each time that changes. Observed afresh: a host queued straight from a
        // theme change was already observed while it waited, and observing it again alone would report nothing.
        this.observer?.unobserve(job.host);
        this.observer?.observe(job.host);
      }
      this.active--;
      job.resolve(result);
      // The theme changed while this one was drawing: draw it again in the new one.
      if (result === 'rendered' && !this.disposed && this.theme !== null && job.theme !== this.theme) entry.unload();
      this.drain();
    };
    const cancel = () => { if (pending) finish('error'); else remove(); };
    const load = () => {
      if (loaded) { cancel(); return; }
      loaded = true;
      const target = frame.contentWindow;
      if (target === null) { finish('error'); return; }
      let peer: MessagePort | undefined;
      try {
        const channel = new MessageChannel();
        port = channel.port1;
        peer = channel.port2;
        port.onmessage = (event: MessageEvent<unknown>) => {
          const height = replyHeight(event.data, id);
          if (height === null) { finish('error'); return; }
          frame.height = String(height);
          entry.height = height;
          finish('rendered');
        };
        port.onmessageerror = () => finish('error');
        target.postMessage({ type: 'rmd-mermaid-port', v: 1 }, '*', [peer]);
        port.postMessage({ id, type: 'render', source: job.source, theme: job.theme });
      } catch {
        peer?.close();
        finish('error');
      }
    };

    this.active++;
    this.resident.set(job.host, entry);
    this.cancelFrames.add(cancel);
    const timer = setTimeout(() => finish('timeout'), this.o.timeoutMs);
    frame.addEventListener('load', load);
    job.host.append(frame);
    // enqueue stopped observing the host; observe it again so `visible` stays current while the frame draws (an observer
    // reports a target when observing starts). If the reader scrolls away before the draw ends, `unload` then knows.
    this.observer?.observe(job.host);
  }

  disposeAll(): void {
    this.disposed = true;
    this.observer?.disconnect();
    this.observer = null;
    for (const job of this.observed.values()) job.resolve('error');
    this.observed.clear();
    for (const job of this.waiting) job.resolve('error');
    this.waiting.length = 0;
    for (const cancel of [...this.cancelFrames]) cancel();
    this.resident.clear();
  }
}

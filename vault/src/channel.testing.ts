// Test-only stand-in for BroadcastChannel: every channel made by one hub sees what the others post, never its own posts.
import type { SessionChannel } from './session';

export class FakeChannel implements SessionChannel {
  onmessage: ((e: MessageEvent) => void) | null = null;
  /** Everything this channel posted, in order. */
  readonly posted: unknown[] = [];
  constructor(private readonly hub: Hub) {}
  postMessage(data: unknown): void {
    this.posted.push(data);
    this.hub.deliver(this, data);
  }
  /** Hand a message to this page as if another page had posted it. */
  receive(data: unknown): void {
    this.onmessage?.({ data } as MessageEvent);
  }
  close(): void {
    this.hub.remove(this);
  }
}

export class Hub {
  private readonly chans = new Set<FakeChannel>();
  create(): FakeChannel {
    const c = new FakeChannel(this);
    this.chans.add(c);
    return c;
  }
  remove(c: FakeChannel): void {
    this.chans.delete(c);
  }
  deliver(from: FakeChannel, data: unknown): void {
    for (const c of this.chans) if (c !== from) queueMicrotask(() => { if (this.chans.has(c)) c.receive(data); });
  }
}

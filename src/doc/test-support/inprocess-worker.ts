// Tests only (nothing in the app imports this): the parse Worker's real work, run in-process behind the GuardWorker
// interface, so tests get a GuardResult from the real guardParse without a browser Worker and without casting.
import type { Node as PmNode } from '@milkdown/kit/prose/model';
import { answerText } from '../guard-work';
import { guardParse, type GuardOptions, type GuardResult, type GuardWorker } from '../parse-guard';
import { createDocParser } from '../renderer/schema';

let shared: Promise<(markdown: string) => PmNode> | null = null;

export class InProcessWorker implements GuardWorker {
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onerror: ((e: unknown) => void) | null = null;
  terminated = false;
  constructor(private readonly parse: Promise<(markdown: string) => PmNode> = (shared ??= createDocParser())) {}
  postMessage(msg: { text: string }): void {
    void this.parse.then((parse) => {
      const say = (data: unknown) => { if (!this.terminated) this.onmessage?.({ data: structuredClone(data) }); };
      say({ type: 'ready' });
      answerText(parse, msg.text, say);
    });
  }
  terminate(): void { this.terminated = true; }
}

/** guardParse with the Worker's work done in-process. */
export function guardInProcess(text: string, opts: Omit<GuardOptions, 'createWorker'> = {}): Promise<GuardResult> {
  return guardParse(text, { ...opts, createWorker: () => new InProcessWorker() });
}

/** The ok result for `text`, or a thrown error naming the status. */
export async function guarded(text: string): Promise<Extract<GuardResult, { status: 'ok' }>> {
  const r = await guardInProcess(text);
  if (r.status !== 'ok') throw new Error(`guard said ${r.status}`);
  return r;
}

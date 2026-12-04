/// <reference lib="webworker" />
// The parse guard's Worker (R96, R104, R109, R112). It says 'ready' once its parser is built, then for the text it is
// sent: 'parsed' (did the editor's own pipeline finish without throwing or dropping content; the document it built, as
// JSON, with its source map; and what the page would draw), then one answer per category, cheapest first: whether the
// Source view may use Markdown syntax, which raw HTML blocks may be previewed, and the highlighting plan. Everything
// slow happens here, where the page's timers can terminate it. See guard-work.ts (answerText).
import type { GuardRequest, WorkerMessage } from './guard-protocol';
import { answerText } from './guard-work';
import { createDocParser } from './renderer/schema';

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);

const parser = createDocParser().then(
  (parse) => { post({ type: 'ready' }); return parse; },
  (e: unknown) => {
    // Rethrown from a task of its own, so the page gets the Worker's error event (and answers 'script_failed').
    setTimeout(() => { throw e; });
    return new Promise<never>(() => {});
  },
);

let busy = false;
self.onmessage = async (e: MessageEvent<GuardRequest>) => {
  if (busy) return; // one text per Worker
  busy = true;
  const parse = await parser;
  answerText(parse, typeof e.data?.text === 'string' ? e.data.text : '', post);
};

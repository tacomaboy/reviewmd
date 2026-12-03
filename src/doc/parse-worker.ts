/// <reference lib="webworker" />
// The parse guard's Worker (R96). It says 'ready' once its parser is built, then for the text it is sent: 'parsed' (did the
// editor's own pipeline finish without throwing or dropping content) and 'extras' (the highlighting plan, and whether the
// Source view may use Markdown syntax). Its answers carry no document content. Everything slow happens here, where the
// page's timers can terminate it.
import { NODE_BUDGET, type GuardRequest, type WorkerMessage } from './guard-protocol';
import { extrasFor, parseChecked } from './guard-work';
import { createDocParser } from './renderer/schema';

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);

const parser = createDocParser().then(
  (parse) => { post({ type: 'ready' }); return parse; },
  (e: unknown) => {
    // Rethrown from a task of its own, so the page gets the Worker's error event (and answers 'load_failed').
    setTimeout(() => { throw e; });
    return new Promise<never>(() => {});
  },
);

let busy = false;
self.onmessage = async (e: MessageEvent<GuardRequest>) => {
  if (busy) return; // one text per Worker
  busy = true;
  const parse = await parser;
  const text = typeof e.data?.text === 'string' ? e.data.text : '';
  const r = parseChecked(parse, text);
  post({ type: 'parsed', ok: r.ok, nodes: r.ok ? r.nodes : 0 });
  if (!r.ok || r.nodes > NODE_BUDGET) return;
  const { highlight, sourceSyntax } = extrasFor(r.doc, r.text);
  post({ type: 'extras', highlight, sourceSyntax });
};

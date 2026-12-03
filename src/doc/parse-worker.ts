/// <reference lib="webworker" />
// The parse guard's Worker (R96, R104). It says 'ready' once its parser is built, then for the text it is sent: 'parsed'
// (did the editor's own pipeline finish without throwing or dropping content, and how many nodes the page would draw),
// then one answer per category: the highlighting plan, which raw HTML blocks may be previewed, and whether the Source
// view may use Markdown syntax. Its answers carry no document content. Everything slow happens here, where the page's
// timers can terminate it.
import { NODE_BUDGET, type GuardRequest, type WorkerMessage } from './guard-protocol';
import { buildHighlightPlan, htmlClearance, parseChecked, sourceSyntaxCleared } from './guard-work';
import { createDocParser } from './renderer/schema';

const post = (m: WorkerMessage) => (self as unknown as { postMessage(m: WorkerMessage): void }).postMessage(m);
/** A category's answer, or its conservative default if working it out threw. */
const attempt = <T,>(work: () => T, fallback: T): T => { try { return work(); } catch { return fallback; } };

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
  post({ type: 'highlight', plan: attempt(() => buildHighlightPlan(r.doc, r.nodes), null) });
  post({ type: 'html', cleared: attempt(() => htmlClearance(r.doc), null) });
  post({ type: 'source', syntax: attempt(() => sourceSyntaxCleared(r.text), false) });
};

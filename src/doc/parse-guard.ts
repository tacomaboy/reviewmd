// Parse guard: a file is parsed in a Worker, under timers, before the page touches it, so a hostile or pathological file
// cannot freeze the tab (R96). Anything whose cost on the text can be worse than linear (the parse, code highlighting, the
// Source view's syntax parse) runs in the Worker; the page only does linear work over the Worker's validated answers.
import workerUrl from './parse-worker.ts?worker&url';
import { workerScriptUrl } from './trusted';
import {
  EXTRAS_TIMEOUT_MS, LOAD_TIMEOUT_MS, MAX_DOC_BYTES, NODE_BUDGET, PARSE_TIMEOUT_MS, readWorkerMessage, type GuardRequest, type HighlightPlan,
} from './guard-protocol';

export { MAX_DOC_BYTES, PARSE_TIMEOUT_MS };

declare const guarded: unique symbol;
/**
 * Document text that has been through the parse guard. Only this module makes one (R95): the editor takes nothing else,
 * so no caller can build it from unguarded text.
 */
export type GuardedText = string & { readonly [guarded]: true };

export type GuardResult =
  | { status: 'ok'; doc: GuardedText; highlight: HighlightPlan | null; html: boolean[] | null; sourceSyntax: boolean }
  | { status: 'too_large' | 'timeout' | 'failed' | 'too_complex' | 'load_failed' };

/** The part of a Worker this module uses (so tests can stand in for one). */
export type GuardWorker = {
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(msg: GuardRequest): void;
  terminate(): void;
};

export type GuardOptions = { createWorker?: () => GuardWorker };

// A module Worker built by Vite lands under /assets/, which the page's script-src allows; its address goes through the
// `reviewmd-worker` Trusted Types policy (trusted.ts). No blob: workers.
const defaultWorker = (): GuardWorker => new Worker(workerScriptUrl(workerUrl) as unknown as string, { type: 'module' }) as unknown as GuardWorker;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * 'too_large' above 1,048,576 bytes (checked before any parsing). Otherwise the Worker loads (15 s, else 'load_failed'),
 * parses (2 s from 'ready', else 'timeout'; a parser that throws or would drop content is 'failed'; a document of more
 * than 60,000 drawn nodes is 'too_complex'), then answers each category (R104) within 2 s of 'parsed': whatever has not
 * arrived by then takes its conservative default (no highlighting, no previews, a plain Source view), and the document
 * still renders. The Worker is terminated on every path, and anything it says out of turn, in the wrong shape, twice, or
 * late is ignored.
 */
export function guardParse(text: string, opts: GuardOptions = {}): Promise<GuardResult> {
  // A string's length in UTF-16 units is at most its byte length, and at least a third of it: only measure bytes when it could matter.
  if (text.length * 3 > MAX_DOC_BYTES && byteLength(text) > MAX_DOC_BYTES) return Promise.resolve({ status: 'too_large' });
  return new Promise((resolve) => {
    let worker: GuardWorker | null = null;
    let stage: 'loading' | 'parsing' | 'answers' | 'done' = 'loading';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const got: { highlight?: HighlightPlan | null; html?: boolean[] | null; source?: boolean } = {};
    const finish = (result: GuardResult) => {
      if (stage === 'done') return;
      stage = 'done';
      clearTimeout(timer);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        try { worker.terminate(); } catch { /* already gone */ }
      }
      resolve(result);
    };
    const settle = () => finish({ status: 'ok', doc: text as GuardedText, highlight: got.highlight ?? null, html: got.html ?? null, sourceSyntax: got.source ?? false });
    const arm = (ms: number, onTimeout: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, ms);
    };

    try {
      worker = (opts.createWorker ?? defaultWorker)();
    } catch {
      finish({ status: 'load_failed' });
      return;
    }
    worker.onmessage = (e) => {
      const m = readWorkerMessage(e?.data);
      if (m === null) return;
      if (stage === 'loading' && m.type === 'ready') {
        stage = 'parsing';
        arm(PARSE_TIMEOUT_MS, () => finish({ status: 'timeout' }));
      } else if (stage === 'parsing' && m.type === 'parsed') {
        if (!m.ok) { finish({ status: 'failed' }); return; }
        // R102: drawing it would take more nodes than the page can draw in time.
        if (m.nodes > NODE_BUDGET) { finish({ status: 'too_complex' }); return; }
        stage = 'answers';
        arm(EXTRAS_TIMEOUT_MS, settle);
      } else if (stage === 'answers') {
        // R104: each category once; the first answer for it stands.
        if (m.type === 'highlight' && !('highlight' in got)) got.highlight = m.plan;
        else if (m.type === 'html' && !('html' in got)) got.html = m.cleared;
        else if (m.type === 'source' && !('source' in got)) got.source = m.syntax;
        if ('highlight' in got && 'html' in got && 'source' in got) settle();
      }
    };
    worker.onerror = () => {
      if (stage === 'loading') finish({ status: 'load_failed' });
      else if (stage === 'parsing') finish({ status: 'failed' });
      else if (stage === 'answers') settle();
    };
    arm(LOAD_TIMEOUT_MS, () => finish({ status: 'load_failed' }));
    try {
      worker.postMessage({ text }); // queued by the browser until the Worker's script has run
    } catch {
      finish({ status: 'load_failed' });
    }
  });
}

// Parse guard: a file is parsed in a Worker, under timers, before the page touches it, so a hostile or pathological file
// cannot freeze the tab (R96). Anything whose cost on the text can be worse than linear (the Markdown parse, code
// highlighting, the Source view's syntax parse) runs in the Worker; the page only does linear work over the Worker's
// validated answers. The Worker sends the document it built (R109): the page never parses Markdown.
import workerUrl from './parse-worker.ts?worker&url';
import { workerScriptUrl } from './trusted';
import {
  DRAW_BUDGET, EXTRAS_TIMEOUT_MS, fnv1a, LOAD_TIMEOUT_MS, MAX_DOC_BYTES, MAX_DOC_DEPTH, PARSE_TIMEOUT_MS, readWorkerMessage, type DocJson, type DocMap,
  type GuardRequest, type HighlightPlan,
} from './guard-protocol';
import type { SourceInfo } from './source';
import { sourceInput } from './source-state';

export { MAX_DOC_BYTES, PARSE_TIMEOUT_MS };

declare const guarded: unique symbol;
/**
 * A document that has been through the parse guard (R95, R109): the file's text, the document the Worker built from it
 * (shape-checked here; the editor materializes it with the schema and checks it), its source map, its drawn weight and
 * the categories that arrived in time. Only this module makes one: the editor takes nothing else.
 */
export type GuardedText = {
  readonly text: string;
  readonly doc: DocJson;
  readonly map: DocMap;
  /** The DOM elements and text nodes the page will draw (R111): the document's, plus previews and highlight spans. */
  readonly weight: number;
  readonly highlight: HighlightPlan | null;
  readonly html: boolean[] | null;
} & { readonly [guarded]: 'document' };

/**
 * The Source view's input (R112): exactly the string CodeMirror will hold (sourceInput), and whether the Worker cleared
 * Markdown syntax for that same string (its length and hash matched). Only this module makes one.
 */
export type GuardedSource = { readonly info: SourceInfo; readonly syntax: boolean } & { readonly [guarded]: 'source' };

export type GuardResult =
  | { status: 'ok'; doc: GuardedText; source: GuardedSource }
  | { status: 'too_large' | 'timeout' | 'failed' | 'too_complex' | 'load_failed' | 'script_failed' | 'aborted' };

/** The part of a Worker this module uses (so tests can stand in for one). */
export type GuardWorker = {
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(msg: GuardRequest): void;
  terminate(): void;
};

export type GuardOptions = {
  createWorker?: () => GuardWorker;
  /** R112: leaving the file (or switching, or unmounting) stops its Worker at once; the guard answers 'aborted'. */
  signal?: AbortSignal;
};

// A module Worker built by Vite lands under /assets/, which the page's script-src allows; its address goes through the
// `reviewmd-worker` Trusted Types policy (trusted.ts). No blob: workers.
const defaultWorker = (): GuardWorker => new Worker(workerScriptUrl(workerUrl) as unknown as string, { type: 'module' }) as unknown as GuardWorker;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * 'too_large' above 1,048,576 bytes (checked before any parsing). Otherwise the Worker loads (15 s, else 'load_failed';
 * its script failing to load or start is 'script_failed'), parses (2 s from 'ready', else 'timeout'; a parser that
 * throws or would drop content, or a malformed document, is 'failed'; more than 50,000 drawn elements or 100 levels is
 * 'too_complex'), then answers each category (R104, R112) within 2 s of 'parsed': whatever has not arrived by then takes
 * its conservative default (no highlighting, no previews, a plain Source view), and the document still renders. The
 * Worker is terminated on every path, aborting included, and anything it says out of turn, in the wrong shape, twice,
 * or late is ignored.
 */
export function guardParse(text: string, opts: GuardOptions = {}): Promise<GuardResult> {
  // A string's length in UTF-16 units is at most its byte length, and at least a third of it: only measure bytes when it could matter.
  if (text.length * 3 > MAX_DOC_BYTES && byteLength(text) > MAX_DOC_BYTES) return Promise.resolve({ status: 'too_large' });
  if (opts.signal?.aborted) return Promise.resolve({ status: 'aborted' });
  return new Promise((resolve) => {
    let worker: GuardWorker | null = null;
    let stage: 'loading' | 'parsing' | 'answers' | 'done' = 'loading';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let parsed: { weight: number; doc: DocJson; map: DocMap } | null = null;
    const got: { highlight?: HighlightPlan | null; html?: boolean[] | null; source?: boolean; extra: number } = { extra: 0 };
    const onAbort = () => finish({ status: 'aborted' });
    const finish = (result: GuardResult) => {
      if (stage === 'done') return;
      stage = 'done';
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        try { worker.terminate(); } catch { /* already gone */ }
      }
      resolve(result);
    };
    let sourceAnswer: { length: number; hash: number } | null = null;
    const settle = () => {
      const p = parsed!;
      const info = sourceInput(text);
      // R112: syntax only if the Worker cleared exactly this string.
      const syntax = got.source === true && sourceAnswer !== null && sourceAnswer.length === info.text.length && sourceAnswer.hash === fnv1a(info.text);
      const doc = { text, doc: p.doc, map: p.map, weight: p.weight + got.extra, highlight: got.highlight ?? null, html: got.html ?? null } as GuardedText;
      finish({ status: 'ok', doc, source: { info, syntax } as GuardedSource });
    };
    const arm = (ms: number, onTimeout: () => void) => {
      clearTimeout(timer);
      timer = setTimeout(onTimeout, ms);
    };

    opts.signal?.addEventListener('abort', onAbort);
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
        // R111: drawing it would take more than the page can draw in time.
        if (m.weight > DRAW_BUDGET || m.depth > MAX_DOC_DEPTH) { finish({ status: 'too_complex' }); return; }
        if (m.doc === null || m.map === null) { finish({ status: 'failed' }); return; }
        parsed = { weight: m.weight, doc: m.doc, map: m.map };
        stage = 'answers';
        arm(EXTRAS_TIMEOUT_MS, settle);
      } else if (stage === 'answers') {
        // R104: each category once; the first answer for it stands.
        if (m.type === 'highlight' && !('highlight' in got)) { got.highlight = m.plan; got.extra += m.weight; }
        else if (m.type === 'html' && !('html' in got)) { got.html = m.cleared; got.extra += m.weight; }
        else if (m.type === 'source' && !('source' in got)) { got.source = m.syntax; sourceAnswer = { length: m.length, hash: m.hash }; }
        if ('highlight' in got && 'html' in got && 'source' in got) settle();
      }
    };
    worker.onerror = () => {
      // Before 'ready', an error means the Worker's script did not load or start: after a deploy, its old address is gone.
      if (stage === 'loading') finish({ status: 'script_failed' });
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

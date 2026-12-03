// Parse guard: a file is parsed in a Worker with a time limit before the page touches it, so a hostile or
// pathological file cannot freeze the tab. Nothing is parsed on the main thread first.
import workerUrl from './parse-worker.ts?worker&url';
import { workerScriptUrl } from './trusted';
import { MAX_DOC_BYTES, PARSE_TIMEOUT_MS, type GuardRequest, type GuardResponse } from './guard-protocol';

export { MAX_DOC_BYTES, PARSE_TIMEOUT_MS };

/** The part of a Worker this module uses (so tests can stand in for one). */
export type GuardWorker = {
  onmessage: ((e: { data: unknown }) => void) | null;
  onerror: ((e: unknown) => void) | null;
  postMessage(msg: GuardRequest): void;
  terminate(): void;
};

export type GuardOptions = {
  createWorker?: () => GuardWorker;
  timeoutMs?: number;
};

// A module Worker built by Vite lands under /assets/, which the page's script-src allows. No blob: workers.
const defaultWorker = (): GuardWorker => new Worker(workerScriptUrl(workerUrl), { type: 'module' }) as unknown as GuardWorker;

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * 'too_large' above 1,048,576 bytes (checked before any parsing). Otherwise the file is parsed in a Worker:
 * 'ok' if it finishes in time, 'timeout' if it does not, or if the parse crashes (too complex either way).
 */
export function guardParse(text: string, opts: GuardOptions = {}): Promise<'ok' | 'too_large' | 'timeout'> {
  // A string's length in UTF-16 units is at most its byte length, and at least a third of it: only measure bytes when it could matter.
  if (text.length * 3 > MAX_DOC_BYTES && byteLength(text) > MAX_DOC_BYTES) return Promise.resolve('too_large');
  return new Promise((resolve) => {
    let worker: GuardWorker | null = null;
    const timer: { id?: ReturnType<typeof setTimeout> } = {}; // set once the worker is wired up
    let done = false;
    const finish = (verdict: 'ok' | 'timeout') => {
      if (done) return;
      done = true;
      clearTimeout(timer.id);
      try { worker?.terminate(); } catch { /* already gone */ }
      resolve(verdict);
    };
    try {
      worker = (opts.createWorker ?? defaultWorker)();
    } catch {
      resolve('timeout');
      return;
    }
    worker.onmessage = (e) => finish((e.data as Partial<GuardResponse> | null)?.ok === true ? 'ok' : 'timeout');
    worker.onerror = () => finish('timeout');
    timer.id = setTimeout(() => finish('timeout'), opts.timeoutMs ?? PARSE_TIMEOUT_MS);
    try {
      worker.postMessage({ text });
    } catch {
      finish('timeout');
    }
  });
}

/// <reference lib="webworker" />
// Runs the same parse the editor will run (syntax tree, document, source map) so a file that hangs or crashes it is stopped
// here, in a Worker the page can terminate. The answer carries no document content, only whether the parse finished.
import type { GuardRequest, GuardResponse } from './guard-protocol';
import { createDocParser } from './renderer/schema';
import { analyzeSource, parseMdast } from './source';
import { buildSourceMap } from './sourcemap';

const parser = createDocParser();

self.onmessage = async (e: MessageEvent<GuardRequest>) => {
  let ok: boolean;
  try {
    const text = typeof e.data?.text === 'string' ? e.data.text : '';
    const info = analyzeSource(text);
    const root = parseMdast(info.text);
    const doc = (await parser)(info.text);
    buildSourceMap(info, root, doc);
    ok = true;
  } catch {
    ok = false;
  }
  (self as unknown as { postMessage(m: GuardResponse): void }).postMessage({ ok });
};

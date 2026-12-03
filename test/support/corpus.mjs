// Reads the Markdown corpus for the app tests. It lives under test/ so Node types stay out of the app type-check
// (tsconfig.app.json); tsconfig.node.json compiles this file and corpus.d.mts describes it to the app tests.
import { readdirSync, readFileSync } from 'node:fs';

const DIR = new URL('../corpus/markdown/', import.meta.url);

export function corpusNames() {
  return readdirSync(DIR).filter((f) => f.endsWith('.md')).sort();
}

export function corpusBytes(name) {
  return new Uint8Array(readFileSync(new URL(name, DIR)));
}

/** The file's text exactly as stored: a byte-order mark stays as U+FEFF and \r bytes stay. */
export function corpusText(name) {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(corpusBytes(name));
}

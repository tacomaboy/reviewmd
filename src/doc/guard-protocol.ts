// What the main thread and the parse Worker agree on. No imports: the Worker bundle stays small.
export const MAX_DOC_BYTES = 1_048_576;
export const PARSE_TIMEOUT_MS = 2000;
export type GuardRequest = { text: string };
export type GuardResponse = { ok: boolean };

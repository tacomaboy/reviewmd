import type { OpName, OpRequest, PrRef } from './types';

export const MAX_BODY_CHARS = 65_536;
/** Maximum rendered HTML length scanned for Camo image URLs, in UTF-16 code units. */
export const CAMO_HTML_CHARS = 2 * 1024 * 1024;

type Field =
  | { k: 'str'; min: number; max: number; re?: RegExp }
  | { k: 'path' }
  | { k: 'int'; min: number; max: number; opt?: true }
  | { k: 'bool' }
  | { k: 'enum'; values: readonly string[] }
  | { k: 'cursor' };

type Fields = Record<string, Field>;

export type OpSpec = {
  /** Mutation: goes through the write limiter. */
  write: boolean;
  /** Body is not needed by any server-side rule: the Worker pipes it, the app runs `decode`. */
  stream: boolean;
  /** Needs the freshly read PR (BoundPr) before the request can be built. */
  bind: boolean;
  /** The named node must belong to the PR (and, for `mine`, be the viewer's own item). */
  own?: { field: 'reviewId' | 'threadId' | 'commentId'; kind: 'review' | 'thread' | 'comment'; mine: boolean; liveDraft?: true };
  /** GraphQL (POST /graphql) or REST. */
  gql: boolean;
  /** Fixed `Accept` header. */
  accept: string;
  fields: Fields;
};

const JSON_ACCEPT = 'application/vnd.github+json';
const SHA = /^[0-9a-fA-F]{40}$/;
const NODE_ID = /^[A-Za-z0-9_=-]{1,200}$/;

const sha: Field = { k: 'str', min: 40, max: 40, re: SHA };
const nodeId: Field = { k: 'str', min: 1, max: 200, re: NODE_ID };
const body = (min: number): Field => ({ k: 'str', min, max: MAX_BODY_CHARS });

function op(o: Partial<OpSpec> & { fields?: Fields }): OpSpec {
  return { write: false, stream: false, bind: false, gql: true, accept: JSON_ACCEPT, fields: {}, ...o };
}

export const CATALOG: Record<OpName, OpSpec> = {
  getViewer: op({}),
  getPullRequest: op({}),
  listPrFiles: op({ gql: false, stream: true, fields: { page: { k: 'int', min: 1, max: 30 } } }),
  compareHeads: op({ gql: false, bind: true, fields: { fromOid: sha } }),
  getFileText: op({ gql: false, stream: true, bind: true, fields: { ref: sha, path: { k: 'path' } } }),
  getImageBlob: op({ gql: false, stream: true, fields: { sha } }),
  resolvePath: op({ bind: true, fields: { ref: sha, path: { k: 'path' } } }),
  renderMarkdown: op({ gql: false, stream: true, fields: { text: body(1) } }),
  listThreads: op({ stream: true, fields: { after: { k: 'cursor' } } }),
  pollPr: op({ stream: true }),
  getPendingReview: op({}),
  createPendingReview: op({ write: true, bind: true, fields: { commitOid: sha } }),
  addDraftThread: op({
    write: true, bind: true, own: { field: 'reviewId', kind: 'review', mine: true },
    fields: {
      reviewId: nodeId, path: { k: 'path' }, body: body(1), subjectType: { k: 'enum', values: ['LINE', 'FILE'] },
      line: { k: 'int', min: 1, max: 1_000_000, opt: true }, startLine: { k: 'int', min: 1, max: 1_000_000, opt: true },
    },
  }),
  replyToThread: op({
    write: true, own: { field: 'threadId', kind: 'thread', mine: false },
    fields: { threadId: nodeId, body: body(1), expectedPending: { k: 'bool' } },
  }),
  updateDraft: op({ write: true, own: { field: 'commentId', kind: 'comment', mine: true, liveDraft: true }, fields: { commentId: nodeId, body: body(1) } }),
  deleteDraft: op({ write: true, own: { field: 'commentId', kind: 'comment', mine: true, liveDraft: true }, fields: { commentId: nodeId } }),
  submitReview: op({
    write: true, bind: true, own: { field: 'reviewId', kind: 'review', mine: true },
    fields: { reviewId: nodeId, event: { k: 'enum', values: ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'] }, body: body(0), expectedHeadOid: sha },
  }),
  discardReview: op({ write: true, own: { field: 'reviewId', kind: 'review', mine: true }, fields: { reviewId: nodeId } }),
  resolveThread: op({ write: true, own: { field: 'threadId', kind: 'thread', mine: false }, fields: { threadId: nodeId } }),
  unresolveThread: op({ write: true, own: { field: 'threadId', kind: 'thread', mine: false }, fields: { threadId: nodeId } }),
  searchMentionable: op({ stream: true, fields: { query: { k: 'str', min: 0, max: 39 } } }),
  getWriteAccess: op({}),
};

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const CURSOR_RE = /^[A-Za-z0-9+/=_-]{1,200}$/;
const MAX_PATH = 4096;

const isRecord = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

/** `..` or `.` segments, empty segments, a leading `/`, a backslash, NUL or `%` are all refused. */
export function isSafePath(p: string): boolean {
  if (p.length === 0 || p.length > MAX_PATH) return false;
  if (p.includes('\\') || p.includes('\0') || p.includes('%') || p.startsWith('/')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function checkField(f: Field, v: unknown): { ok: true; value: unknown } | { ok: false } {
  switch (f.k) {
    case 'str':
      if (typeof v !== 'string' || v.length < f.min || v.length > f.max) return { ok: false };
      if (f.re && !f.re.test(v)) return { ok: false };
      return { ok: true, value: v };
    case 'path':
      return typeof v === 'string' && isSafePath(v) ? { ok: true, value: v } : { ok: false };
    case 'int':
      return typeof v === 'number' && Number.isSafeInteger(v) && v >= f.min && v <= f.max ? { ok: true, value: v } : { ok: false };
    case 'bool':
      return typeof v === 'boolean' ? { ok: true, value: v } : { ok: false };
    case 'enum':
      return typeof v === 'string' && f.values.includes(v) ? { ok: true, value: v } : { ok: false };
    case 'cursor':
      return v === null || (typeof v === 'string' && CURSOR_RE.test(v)) ? { ok: true, value: v } : { ok: false };
  }
}

export function validatePr(x: unknown): PrRef | null {
  if (!isRecord(x)) return null;
  const keys = Object.keys(x);
  if (keys.length !== 3 || !('owner' in x) || !('repo' in x) || !('number' in x)) return null;
  const { owner, repo, number } = x;
  if (typeof owner !== 'string' || !OWNER_RE.test(owner)) return null;
  if (typeof repo !== 'string' || !REPO_RE.test(repo) || repo === '.' || repo === '..') return null;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < 1) return null;
  return { owner, repo, number };
}

const BAD = (message: string) => ({ ok: false as const, message });

export function validateRequest(x: unknown): { ok: true; req: OpRequest } | { ok: false; message: string } {
  if (!isRecord(x)) return BAD('That request was not valid.');
  const keys = Object.keys(x);
  if (keys.length !== 3 || !keys.every((k) => k === 'op' || k === 'pr' || k === 'vars')) return BAD('That request was not valid.');
  const name = x['op'];
  if (typeof name !== 'string' || !Object.hasOwn(CATALOG, name)) return BAD('That action is not available.');
  const opName = name as OpName;
  const pr = validatePr(x['pr']);
  if (!pr) return BAD('That pull request reference was not valid.');
  const rawVars = x['vars'];
  if (!isRecord(rawVars)) return BAD('That request was not valid.');
  const spec = CATALOG[opName];
  for (const k of Object.keys(rawVars)) {
    if (!Object.hasOwn(spec.fields, k)) return BAD('That request had details it should not have.');
  }
  const vars: Record<string, unknown> = {};
  for (const [k, f] of Object.entries(spec.fields)) {
    if (!Object.hasOwn(rawVars, k) || rawVars[k] === undefined) {
      if (f.k === 'cursor') { vars[k] = null; continue; }
      if (f.k === 'int' && f.opt) continue;
      return BAD('That request was missing something it needs.');
    }
    const r = checkField(f, rawVars[k]);
    if (!r.ok) return BAD('That request had a value that was not valid.');
    vars[k] = r.value;
  }
  if (opName === 'addDraftThread') {
    const { subjectType, line, startLine } = vars as { subjectType: string; line?: number; startLine?: number };
    if (subjectType === 'LINE') {
      if (line === undefined) return BAD('A line comment needs a line.');
      if (startLine !== undefined && startLine > line) return BAD('The first line must not come after the last line.');
    } else if (line !== undefined || startLine !== undefined) {
      return BAD('A whole-file comment cannot name lines.');
    }
  }
  return { ok: true, req: { op: opName, pr, vars } as OpRequest };
}

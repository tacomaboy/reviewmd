// shared/metadata.ts

export type AnchorQuote = { exact: string; prefix: string; suffix: string };
export type AnchorMeta = { v: 1; path: string; line: number; blobSha: string; quote: AnchorQuote };
export type ProposalMeta = { v: 1; path: string; startLine: number; endLine: number; blobSha: string; original: string; replacement: string };

const MAX_COMMENT_CHARS = 65536;
const MAX_ANCHOR_JSON_BYTES = 4096;
const MAX_PROPOSAL_JSON_BYTES = 60000;
const MAX_CONTEXT_CHARS = 32;
const MAX_EXACT_CHARS = 1000;
const HEX40 = /^[0-9a-f]{40}$/;

function base64urlEncode(data: string): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(data);
  const binary = String.fromCharCode(...Array.from(bytes));
  const base64 = btoa(binary);
  return base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function assertJsonCap(json: string, maxBytes: number): void {
  if (new TextEncoder().encode(json).length > maxBytes) {
    throw new Error('Metadata JSON too large');
  }
}

function base64urlDecode(encoded: string, maxBytes: number): string | null {
  if (!/^[A-Za-z0-9_-]*$/.test(encoded) || encoded.length % 4 === 1) {
    return null;
  }
  let padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - padded.length % 4) % 4;
  padded += '='.repeat(padLen);
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    if (bytes.length > maxBytes) {
      return null;
    }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    return decoder.decode(bytes);
  } catch {
    return null;
  }
}

function longestBacktickRun(text: string): number {
  let max = 0;
  let count = 0;
  for (const ch of text) {
    if (ch === '`') {
      count++;
      if (count > max) max = count;
    } else {
      count = 0;
    }
  }
  return max;
}

function buildDiffBlock(original: string, replacement: string): string {
  const fenceLen = Math.max(3, longestBacktickRun(original + replacement) + 1);
  const fence = '`'.repeat(fenceLen);
  const originalLines = original.split('\n');
  const replacementLines = replacement.split('\n');
  const lines: string[] = [];
  lines.push(fence + 'diff');
  for (const line of originalLines) {
    lines.push('-' + line);
  }
  for (const line of replacementLines) {
    lines.push('+' + line);
  }
  lines.push(fence);
  return lines.join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateAnchorMeta(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== 5) return false;
  if (!keys.includes('v') || !keys.includes('path') || !keys.includes('line') || !keys.includes('blobSha') || !keys.includes('quote')) return false;
  if (obj.v !== 1) return false;
  if (typeof obj.path !== 'string') return false;
  if (typeof obj.line !== 'number' || !Number.isSafeInteger(obj.line) || obj.line < 1) return false;
  if (typeof obj.blobSha !== 'string' || !HEX40.test(obj.blobSha)) return false;
  const quote = obj.quote;
  if (!isRecord(quote)) return false;
  const quoteKeys = Object.keys(quote);
  if (quoteKeys.length !== 3) return false;
  if (!quoteKeys.includes('exact') || !quoteKeys.includes('prefix') || !quoteKeys.includes('suffix')) return false;
  if (typeof quote.exact !== 'string' || typeof quote.prefix !== 'string' || typeof quote.suffix !== 'string') return false;
  if (quote.exact.length > MAX_EXACT_CHARS) return false;
  if (quote.prefix.length > MAX_CONTEXT_CHARS) return false;
  if (quote.suffix.length > MAX_CONTEXT_CHARS) return false;
  return true;
}

function validateProposalMeta(obj: Record<string, unknown>): boolean {
  const keys = Object.keys(obj);
  if (keys.length !== 7) return false;
  if (!keys.includes('v') || !keys.includes('path') || !keys.includes('startLine') || !keys.includes('endLine') || !keys.includes('blobSha') || !keys.includes('original') || !keys.includes('replacement')) return false;
  if (obj.v !== 1) return false;
  if (typeof obj.path !== 'string') return false;
  if (typeof obj.startLine !== 'number' || !Number.isSafeInteger(obj.startLine) || obj.startLine < 1) return false;
  if (typeof obj.endLine !== 'number' || !Number.isSafeInteger(obj.endLine) || obj.endLine < 1) return false;
  if (obj.startLine > obj.endLine) return false;
  if (typeof obj.blobSha !== 'string' || !HEX40.test(obj.blobSha)) return false;
  if (typeof obj.original !== 'string' || typeof obj.replacement !== 'string') return false;
  return true;
}

function validatePath(path: string, threadPath: string): boolean {
  if (path === '' || path.includes('\\') || path.includes('\0') || path.startsWith('/')) return false;
  const segments = path.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  return path === threadPath;
}

function parseDiffBlock(body: string): { block: string; consistent: boolean } | null {
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(/^(`{3,})diff$/);
    if (match) {
      const fenceLen = match[1].length;
      const openingFence = '`'.repeat(fenceLen);
      let closingIndex = -1;
      for (let j = i + 1; j < lines.length; j++) {
        if (lines[j].match(new RegExp(`^${openingFence}+$`))) {
          closingIndex = j;
          break;
        }
      }
      if (closingIndex === -1) continue;
      const blockLines = lines.slice(i, closingIndex + 1);
      const block = blockLines.join('\n');
      return { block, consistent: true };
    }
  }
  return null;
}

export function encodeAnchorComment(body: string, a: AnchorMeta, o: { visibleQuote: boolean }): string {
  if (a.quote.prefix.length > MAX_CONTEXT_CHARS || a.quote.suffix.length > MAX_CONTEXT_CHARS) {
    throw new Error('Quote prefix or suffix too long');
  }
  if (a.quote.exact.length > MAX_EXACT_CHARS) {
    throw new Error('Quote exact too long');
  }

  let content = body;
  if (o.visibleQuote) {
    const quoteLines = a.quote.exact.split('\n').map(line => '> ' + line);
    content = quoteLines.join('\n') + '\n\n' + body;
  }

  const json = JSON.stringify(a);
  assertJsonCap(json, MAX_ANCHOR_JSON_BYTES);
  const encoded = base64urlEncode(json);
  const marker = `<!-- reviewmd:anchor v1 ${encoded} -->`;
  const result = content + '\n' + marker;

  if (result.length > MAX_COMMENT_CHARS) {
    throw new Error('Comment too long');
  }

  return result;
}

export function encodeProposalComment(intro: string, p: ProposalMeta): string {
  const diffBlock = buildDiffBlock(p.original, p.replacement);
  const json = JSON.stringify(p);
  assertJsonCap(json, MAX_PROPOSAL_JSON_BYTES);
  const encoded = base64urlEncode(json);
  const marker = `<!-- reviewmd:proposal v1 ${encoded} -->`;
  const result = intro + '\n\n' + diffBlock + '\n' + marker;

  if (result.length > MAX_COMMENT_CHARS) {
    throw new Error('Comment too long');
  }

  return result;
}

export function parseReviewMdMeta(firstCommentBody: string, threadPath: string):
  | { kind: 'anchor'; meta: AnchorMeta }
  | { kind: 'proposal'; meta: ProposalMeta; consistent: boolean }
  | null {
  if (firstCommentBody.length > MAX_COMMENT_CHARS) {
    return null;
  }

  const normalized = firstCommentBody.replace(/\r\n/g, '\n');

  const lines = normalized.split('\n');
  let markerMatch: RegExpMatchArray | null = null;
  let markerKind: 'anchor' | 'proposal' | null = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    const match = line.match(/^<!-- reviewmd:(anchor|proposal) v1 ([A-Za-z0-9_-]+) -->$/);
    if (match) {
      markerMatch = match;
      markerKind = match[1] as 'anchor' | 'proposal';
      break;
    }
  }

  if (markerKind === null || markerMatch === null) {
    return null;
  }

  const payload = base64urlDecode(
    markerMatch[2],
    markerKind === 'anchor' ? MAX_ANCHOR_JSON_BYTES : MAX_PROPOSAL_JSON_BYTES,
  );
  if (payload === null) {
    return null;
  }

  let obj;
  try {
    obj = JSON.parse(payload);
  } catch {
    return null;
  }

  let meta: AnchorMeta | ProposalMeta;
  if (markerKind === 'anchor') {
    if (!isRecord(obj) || !validateAnchorMeta(obj)) {
      return null;
    }
    meta = obj as AnchorMeta;
  } else {
    if (!isRecord(obj) || !validateProposalMeta(obj)) {
      return null;
    }
    meta = obj as ProposalMeta;
  }

  if (!validatePath(meta.path, threadPath)) {
    return null;
  }

  if (markerKind === 'proposal') {
    const proposalMeta = meta as ProposalMeta;
    const diffBlock = buildDiffBlock(proposalMeta.original, proposalMeta.replacement);
    const parsedDiff = parseDiffBlock(normalized);
    const consistent = parsedDiff !== null && parsedDiff.block === diffBlock;
    return { kind: 'proposal', meta: proposalMeta, consistent };
  } else {
    return { kind: 'anchor', meta: meta as AnchorMeta };
  }
}

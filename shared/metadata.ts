// shared/metadata.ts

export type AnchorQuote = { exact: string; prefix: string; suffix: string };
export type AnchorMeta = { v: 1; path: string; line: number; blobSha: string; quote: AnchorQuote };
export type ProposalMeta = { v: 1; path: string; startLine: number; endLine: number; blobSha: string; original: string; replacement: string };

const MAX_COMMENT_CHARS = 65536;
/**
 * H1: the largest anchor the app can write must always be read back. Worst case, as JSON escapes it: a 4,096-character
 * path (the gateway's limit) and a 1,000-character quote with 32 characters of context each side, every character
 * escaped to 6 bytes (control characters, lone surrogates): about 31,100 bytes with the keys and the line.
 */
const MAX_ANCHOR_JSON_BYTES = 32768;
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

/**
 * H2: the quote shown above a file comment. A fenced block inside a block quote, so GitHub shows the selected text as
 * written: no Markdown, @mentions or #references re-emitted from it. CRLF and a bare CR become line breaks, so a CR
 * cannot end a quote line early. The fence is longer than any run of backticks in the text.
 */
export function visibleQuoteBlock(exact: string): string {
  const text = exact.replace(/\r\n?/g, '\n');
  const fence = '`'.repeat(Math.max(3, longestBacktickRun(text) + 1));
  return [fence, ...text.split('\n'), fence].map((line) => (line === '' ? '>' : `> ${line}`)).join('\n');
}

/** The visible quote as file comments were written before H2: each line of the text after `> `. Still read. */
export function legacyQuoteBlock(exact: string): string {
  return exact.split('\n').map((line) => '> ' + line).join('\n');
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
    content = visibleQuoteBlock(a.quote.exact) + '\n\n' + body;
  }
  content = closeOpenFence(content);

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
  const result = closeOpenFence(intro) + '\n\n' + diffBlock + '\n' + marker;

  if (result.length > MAX_COMMENT_CHARS) {
    throw new Error('Comment too long');
  }

  return result;
}

function openFenceAfter(lines: string[], count: number): { char: string; length: number } | null {
  let fenceChar: string | null = null;
  let fenceLength: number = 0;
  let fenceOpen = false;

  for (let i = 0; i < count; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (line.length - trimmed.length > 3) {
      continue; // more than 3 spaces of indent is not a fence
    }

    if (fenceOpen) {
      // Check if this line closes the fence
      if (trimmed.length >= 3) {
        const firstThree = trimmed.slice(0, 3);
        const char = firstThree[0];
        if ((char === '`' || char === '~') && char === fenceChar) {
          let len = 0;
          while (len < trimmed.length && trimmed[len] === char) {
            len++;
          }
          if (len >= fenceLength && trimmed.slice(len).trim() === '') {
            fenceOpen = false;
            fenceChar = null;
            fenceLength = 0;
          }
        }
      }
    } else {
      // Check if this line opens a fence
      if (trimmed.length >= 3) {
        const firstThree = trimmed.slice(0, 3);
        const char = firstThree[0];
        if ((char === '`' || char === '~')) {
          let len = 0;
          while (len < trimmed.length && trimmed[len] === char) {
            len++;
          }
          if (len >= 3) {
            // Check for backtick fence with backtick in info string
            if (char === '`') {
              const rest = trimmed.slice(len).trimStart();
              if (rest.includes('`')) {
                continue; // Skip if info string contains backtick
              }
            }
            fenceOpen = true;
            fenceChar = char;
            fenceLength = len;
          }
        }
      }
    }
  }
  
  return fenceOpen ? { char: fenceChar!, length: fenceLength } : null;
}

function closeOpenFence(text: string): string {
  const lines = text.split('\n');
  const open = openFenceAfter(lines, lines.length);
  if (open === null) {
    return text;
  }
  return text + '\n' + open.char.repeat(open.length);
}

function isInsideFence(lines: string[], index: number): boolean {
  return openFenceAfter(lines, index) !== null;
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

  // Find last non-empty line
  let L = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].trim() !== '') {
      L = i;
      break;
    }
  }
  if (L === -1) {
    return null;
  }

  const markerMatch = lines[L].match(/^<!-- reviewmd:(anchor|proposal) v1 ([A-Za-z0-9_-]+) -->$/);
  if (!markerMatch) {
    return null;
  }

  const kind = markerMatch[1] as 'anchor' | 'proposal';
  if (isInsideFence(lines, L)) {
    return null;
  }

  const payload = base64urlDecode(
    markerMatch[2],
    kind === 'anchor' ? MAX_ANCHOR_JSON_BYTES : MAX_PROPOSAL_JSON_BYTES,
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
  if (kind === 'anchor') {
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

  if (kind === 'proposal') {
    const proposalMeta = meta as ProposalMeta;
    const regenerated = buildDiffBlock(proposalMeta.original, proposalMeta.replacement).replace(/\r\n/g, '\n');
    const parsed = parseDiffBlock(normalized);
    const consistent = parsed !== null && parsed.block === regenerated;
    return { kind: 'proposal', meta: proposalMeta, consistent };
  } else {
    return { kind: 'anchor', meta: meta as AnchorMeta };
  }
}

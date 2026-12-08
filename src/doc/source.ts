// Source analysis: what the bytes of a Markdown file look like, and the syntax tree with positions.
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkFrontmatter from 'remark-frontmatter';
import remarkMath from 'remark-math';
import type { Root } from 'mdast';
import { remarkLinearText } from './linear-text';

export type MdastRoot = Root;

export type SourceInfo = {
  /** The text with any byte-order mark removed. Every offset in this module is an offset into this string. */
  text: string;
  bom: boolean;
  eol: 'lf' | 'crlf' | 'mixed' | 'cr';
  /** Offset of the first character of each line (1-indexed lines: line n starts at lineStarts[n - 1]). */
  lineStarts: number[];
  /** Lines as GitHub numbers them: split on \n only; a final newline does not start another line. */
  lineCount: number;
};

/**
 * Lines are split on \n only, which is how GitHub numbers them (a \r stays at the end of its line).
 * A leading byte-order mark is recorded and dropped from `text`, so offsets and line starts match what GitHub shows.
 */
export function analyzeSource(input: string): SourceInfo {
  const bom = input.charCodeAt(0) === 0xfeff;
  const text = bom ? input.slice(1) : input;
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  const lineStarts: number[] = text.length > 0 ? [0] : [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
      if (i + 1 < text.length) lineStarts.push(i + 1);
    } else if (c === 13 && text.charCodeAt(i + 1) !== 10) {
      cr++;
    }
  }
  let eol: SourceInfo['eol'] = 'lf';
  if (cr > 0 && crlf === 0 && lf === 0) eol = 'cr';
  else if ((crlf > 0 ? 1 : 0) + (lf > 0 ? 1 : 0) + (cr > 0 ? 1 : 0) > 1) eol = 'mixed';
  else if (crlf > 0) eol = 'crlf';
  return { text, bom, eol, lineStarts, lineCount: lineStarts.length };
}

/** True when the text holds a bare \r (one not followed by \n); parsers treat it as a line end, GitHub does not. */
export function hasLoneCr(text: string): boolean {
  return /\r(?!\n)/.test(text);
}

/** Line (1-indexed) holding `offset`; offsets past the end land on the last line. */
export function lineOfOffset(info: SourceInfo, offset: number): number {
  const starts = info.lineStarts;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/**
 * Remark plugins, shared with the editor's parser (see renderer/schema.ts) so both agree on the structure.
 * Only block `$$` math: with singleDollarTextMath off, `$5 and $10` stays prose.
 */
export const REMARK_MATH_OPTIONS = { singleDollarTextMath: false } as const;

export function parseMdast(text: string): MdastRoot {
  return unified()
    .use(remarkParse)
    .use(remarkFrontmatter, ['yaml'])
    .use(remarkGfm)
    .use(remarkMath, REMARK_MATH_OPTIONS)
    // R122: no tree changes; it keeps the parser's work on one long paragraph linear (linear-text.ts).
    .use(remarkLinearText)
    .parse(text);
}

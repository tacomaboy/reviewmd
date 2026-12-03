// A cheap, linear look at a raw HTML block before it may be previewed (R96, sweep S9). DOMPurify's attribute loop is
// quadratic in one element's attribute count and runs on the page's thread, so a block that is long, or has a tag with
// many attributes, is shown as its source instead of being sanitized. No DOM, no regular expressions over the block.

export const MAX_PREVIEW_BLOCK_CHARS = 20_000;
export const MAX_PREVIEW_ATTRS = 64;
export const MAX_PREVIEW_DOC_CHARS = 200_000;

const isSpace = (c: number) => c === 32 || c === 9 || c === 10 || c === 12 || c === 13;
const isLetter = (c: number) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);

/**
 * True when the block is at most 20,000 characters and no tag in it has more than 64 attributes. Counts the way an HTML
 * tokenizer splits attributes (quoted values are skipped), erring towards counting more, never fewer. One pass; it stops at
 * the 65th attribute of a tag.
 */
export function isPreviewable(html: string): boolean {
  const n = html.length;
  if (n > MAX_PREVIEW_BLOCK_CHARS) return false;
  let i = 0;
  while (i < n) {
    if (html.charCodeAt(i) !== 60 /* < */) { i++; continue; }
    i++;
    if (html.charCodeAt(i) === 47 /* / */) i++;
    if (!isLetter(html.charCodeAt(i))) continue;
    // the tag name
    while (i < n && !isSpace(html.charCodeAt(i)) && html.charCodeAt(i) !== 47 && html.charCodeAt(i) !== 62) i++;
    let attrs = 0;
    while (i < n && html.charCodeAt(i) !== 62 /* > */) {
      const c = html.charCodeAt(i);
      if (isSpace(c) || c === 47) { i++; continue; }
      attrs++;
      if (attrs > MAX_PREVIEW_ATTRS) return false;
      // the name: up to space, '/', '>' or '=' (a leading '=' belongs to the name, as in the tokenizer)
      i++;
      while (i < n) {
        const d = html.charCodeAt(i);
        if (isSpace(d) || d === 47 || d === 62 || d === 61) break;
        i++;
      }
      while (i < n && isSpace(html.charCodeAt(i))) i++;
      if (html.charCodeAt(i) !== 61 /* = */) continue;
      i++;
      while (i < n && isSpace(html.charCodeAt(i))) i++;
      const q = html.charCodeAt(i);
      if (q === 34 || q === 39) {
        const end = html.indexOf(q === 34 ? '"' : "'", i + 1);
        i = end === -1 ? n : end + 1;
      } else {
        while (i < n && !isSpace(html.charCodeAt(i)) && html.charCodeAt(i) !== 62) i++;
      }
    }
  }
  return true;
}

/**
 * One document's preview allowance: answers, block by block in document order, whether this block may be previewed. A
 * block is previewed only if it passes `isPreviewable` and fits in what is left of the document's 200,000 characters.
 */
export function previewBudget(): (html: string) => boolean {
  let used = 0;
  return (html) => {
    if (!isPreviewable(html) || used + html.length > MAX_PREVIEW_DOC_CHARS) return false;
    used += html.length;
    return true;
  };
}

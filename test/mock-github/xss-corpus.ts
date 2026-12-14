import { readFileSync } from 'node:fs';

export const XSS_REPO = { owner: 'acme', repo: 'xss-corpus' };
export const XSS_COMMENT_FILE = 'docs/comments.md';
export const XSS_COMMENT_TEXT = 'Review this ordinary paragraph.';

export const corpusText = (name: string) => readFileSync(new URL(`../corpus/xss/${name}`, import.meta.url), 'utf8');
const corpusJson = <T>(name: string): T => JSON.parse(corpusText(name)) as T;

export const corpusTitles = () => corpusJson<{ name: string; title: string }[]>('titles.json');
export const corpusPaths = () => corpusJson<{ path: string; label: string; openable: boolean }[]>('paths.json');
export const corpusComments = () => corpusJson<{ class: string; html: string }[]>('comment-html.json');

/**
 * R229: `{{nest N tag}}…{{/nest}}` in a corpus document becomes N levels of `<tag>` around the content, so the deep
 * nesting vectors stay readable in the file. One line each; never nested inside one another.
 */
export function expandNesting(text: string): string {
  return text.replace(/\{\{nest (\d+) ([a-z]+)\}\}(.*?)\{\{\/nest\}\}/g, (_, count: string, tag: string, inner: string) =>
    `<${tag}>`.repeat(Number(count)) + inner + `</${tag}>`.repeat(Number(count)));
}

/**
 * R229: each URL class's `value` is a live payload. `{id}` in it becomes the vector's id, so a request it makes names
 * the vector (`https://xss.invalid/url-3-2`). Values are percent-encoded where a Markdown destination or an HTML
 * attribute would end them (`<`, `>`, `"`, space).
 */
export function urlDocument(): string {
  const groups = corpusJson<{ class: string; scheme: string; value: string }[]>('urls.json');
  const lines = ['# URL cases', '', '<div><strong>Corpus preview</strong></div>'];
  for (const [group, { class: label, scheme, value }] of groups.entries()) {
    const [first, ...rest] = scheme;
    const tail = rest.join('');
    const forms = [scheme, `&#${first!.charCodeAt(0)};${tail}`, `${first}\t${tail}`, `${first}\n${tail}`, `\u001f${first}${tail}`];
    lines.push('', `## ${label}`);
    for (const [variant, form] of forms.entries()) {
      const id = `url-${group + 1}-${variant + 1}`;
      const href = `${form}:${value.split('{id}').join(id)}`;
      // R231: a literal line ending cannot sit in a Markdown destination, so the newline variant's Markdown forms carry it
      // as an entity, which CommonMark decodes into the URL. The HTML forms keep the literal newline.
      const md = variant === 3 ? `${first}&#10;${tail}:${value.split('{id}').join(id)}` : href;
      lines.push('', `[Link ${id}](<${md}>)`);
      // CommonMark requires a plain scheme in an autolink.
      if (variant === 0) lines.push('', `<${href}>`);
      lines.push(
        '', `![Image ${id}](<${md}>)`,
        '', `[Reference ${id}][${id}]`, '', `[${id}]: <${md}>`,
        '', `<div><a href="${href}">HTML link ${id}</a></div>`,
        '', `<div><img src="${href}" alt="HTML image ${id}"></div>`,
        '', `<div><map><area href="${href}" alt="Area ${id}"></map></div>`,
      );
    }
  }
  return lines.join('\n') + '\n';
}

function fenceDocument(): string {
  const entries = corpusJson<({ info: string } | { repeat: number })[]>('fence-languages.json');
  const blocks = entries.map((entry, i) => {
    const info = 'info' in entry ? entry.info : 'x'.repeat(entry.repeat);
    return `\`\`\`${info}\nFence marker ${i + 1}\n\`\`\``;
  });
  return ['# Fence language cases', ...blocks, ''].join('\n\n');
}

export const XSS_DOCUMENTS = [
  { path: 'docs/dompurify.md', heading: 'HTML sanitizer cases', html: true },
  { path: 'docs/urls.md', heading: 'URL cases', html: true },
  { path: 'docs/clobbering.md', heading: 'DOM clobbering cases', html: true },
  { path: 'docs/fence-languages.md', heading: 'Fence language cases', html: false },
] as const;

/** R233: the `<base>` vectors live apart, so only one test opens them and carries the `allow-base-uri` annotation. */
export const XSS_BASE_DOCUMENT = { path: 'docs/base.md', heading: 'Base element cases' } as const;
export const XSS_BASE_THREAD = 'PRRT_xss_base';
export const corpusBaseComments = () => corpusJson<{ class: string; html: string }[]>('comment-base.json');
/** The `<base>` comment PR comes after the title PRs (#3 on) and the path PR. */
export const xssBasePrNumber = () => corpusTitles().length + 4;

export function corpusDocuments(): string[] {
  return [expandNesting(corpusText('dompurify.md')), urlDocument(), corpusText('clobbering.md'), fenceDocument()];
}

import { expect, test } from 'vitest';
import '../../src/vitest.setup';
import { createDocParser } from '../../src/doc/renderer/schema';
import { parseMdast } from '../../src/doc/source';
import { corpusText, urlDocument } from './xss-corpus';

test('the parse Worker parser recognizes the supported URL corpus forms (R231)', async () => {
  const markdown = urlDocument();
  const { root } = (await createDocParser()).withTree(markdown);
  const blocks = root.children ?? [];
  const find = (prefix: string) => blocks.find((node) => node.position && markdown.startsWith(prefix, node.position.start.offset));
  // The app's tree copy keeps no URLs, so read each destination as remark decoded it from the app's own remark parse.
  type Raw = { type: string; url?: string; position?: { start: { offset?: number } }; children?: Raw[] };
  const raw = parseMdast(markdown).children as Raw[];
  const decodedUrl = (prefix: string) => {
    const node = raw.find((n) => n.position && markdown.startsWith(prefix, n.position.start.offset));
    const target = node?.type === 'definition' ? node : node?.children?.[0];
    return target?.url ?? '';
  };
  const schemes = (JSON.parse(corpusText('urls.json')) as { scheme: string }[]).map(({ scheme }) => scheme);

  for (const [group, scheme] of schemes.entries()) {
    for (const variant of [1, 2, 3, 4, 5]) {
      const id = `url-${group + 1}-${variant}`;
      for (const marker of [`HTML link ${id}`, `HTML image ${id}`, `Area ${id}`]) {
        expect(blocks.some((node) => node.type === 'html' && node.value?.includes(marker)), marker).toBe(true);
      }

      // Each Markdown form must reach the URL check with the dangerous scheme once a browser strips controls and white space.
      // eslint-disable-next-line no-control-regex
      const dangerous = (prefix: string) => decodedUrl(prefix).replace(/[\u0000-\u0020]/g, '').toLowerCase().startsWith(`${scheme}:`);
      const link = find(`[Link ${id}]`);
      expect(link?.children?.[0]?.type, `link ${id}`).toBe('link');
      expect(dangerous(`[Link ${id}]`), `link url ${id}`).toBe(true);
      const imageBlock = find(`![Image ${id}]`);
      expect(imageBlock?.children?.[0]?.type, `image ${id}`).toBe('image');
      expect(dangerous(`![Image ${id}]`), `image url ${id}`).toBe(true);
      const reference = find(`[Reference ${id}]`)?.children?.[0];
      expect(reference?.type, `reference ${id}`).toBe('linkReference');
      expect(reference?.identifier, `reference id ${id}`).toBe(id);
      expect(find(`[${id}]:`)?.type, `definition ${id}`).toBe('definition');
      expect(dangerous(`[${id}]:`), `definition url ${id}`).toBe(true);

      if (variant === 1) {
        const autolink = blocks[blocks.indexOf(link!) + 1]?.children?.[0];
        expect(autolink?.type, `autolink ${id}`).toBe('link');
        expect(autolink?.children?.[0]?.value?.startsWith(`${scheme}:`), `autolink scheme ${id}`).toBe(true);
      }
    }
  }
});

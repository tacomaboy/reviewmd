import { expect, test } from 'vitest';
import '../../src/vitest.setup';
import { createDocParser } from '../../src/doc/renderer/schema';
import { corpusText, urlDocument } from './xss-corpus';

test('the parse Worker parser recognizes the supported URL corpus forms (R231)', async () => {
  const markdown = urlDocument();
  const { root } = (await createDocParser()).withTree(markdown);
  const blocks = root.children ?? [];
  const find = (prefix: string) => blocks.find((node) => node.position && markdown.startsWith(prefix, node.position.start.offset));
  const schemes = (JSON.parse(corpusText('urls.json')) as { scheme: string }[]).map(({ scheme }) => scheme);

  for (const [group, scheme] of schemes.entries()) {
    for (const variant of [1, 2, 3, 4, 5]) {
      const id = `url-${group + 1}-${variant}`;
      for (const marker of [`HTML link ${id}`, `HTML image ${id}`, `Area ${id}`]) {
        expect(blocks.some((node) => node.type === 'html' && node.value?.includes(marker)), marker).toBe(true);
      }

      // Each Markdown form must reach the URL check with the dangerous scheme once a browser strips controls and white space.
      // The parser keeps no URL on these nodes, so read the destination from the formed node's own source, decode its
      // numeric entities as CommonMark does, and strip what a browser's URL parser strips.
      const dangerous = (node: { position?: { start: { offset?: number }; end: { offset?: number } } } | undefined) => {
        const source = node?.position ? markdown.slice(node.position.start.offset, node.position.end.offset) : '';
        const destination = /(?:\]\(<|\]: <)([^>]*)>/.exec(source)?.[1] ?? '';
        const decoded = destination.replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)));
        // eslint-disable-next-line no-control-regex
        return decoded.replace(/[\u0000-\u0020]/g, '').toLowerCase().startsWith(`${scheme}:`);
      };
      const link = find(`[Link ${id}]`);
      expect(link?.children?.[0]?.type, `link ${id}`).toBe('link');
      expect(dangerous(link), `link url ${id}`).toBe(true);
      const imageBlock = find(`![Image ${id}]`);
      expect(imageBlock?.children?.[0]?.type, `image ${id}`).toBe('image');
      expect(dangerous(imageBlock), `image url ${id}`).toBe(true);
      const reference = find(`[Reference ${id}]`)?.children?.[0];
      expect(reference?.type, `reference ${id}`).toBe('linkReference');
      expect(reference?.identifier, `reference id ${id}`).toBe(id);
      expect(find(`[${id}]:`)?.type, `definition ${id}`).toBe('definition');
      expect(dangerous(find(`[${id}]:`)), `definition url ${id}`).toBe(true);

      if (variant === 1) {
        const autolink = blocks[blocks.indexOf(link!) + 1]?.children?.[0];
        expect(autolink?.type, `autolink ${id}`).toBe('link');
        expect(autolink?.children?.[0]?.value?.startsWith(`${scheme}:`), `autolink scheme ${id}`).toBe(true);
      }
    }
  }
});

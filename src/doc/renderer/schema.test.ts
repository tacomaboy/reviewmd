import { Node as PmNode } from '@milkdown/kit/prose/model';
import { describe, expect, test } from 'vitest';
import { createDocParser } from './schema';

describe('createDocParser (R86)', () => {
  test('never writes to globalThis; the test setup supplies the event target Milkdown needs', async () => {
    const before = new Set(Reflect.ownKeys(globalThis));
    const parse = await createDocParser();
    const added = Reflect.ownKeys(globalThis).filter((k) => !before.has(k));
    expect(added).toEqual([]);
    expect(parse('hi\n').childCount).toBe(1);
  });
});

type Json = { type: string; attrs?: Record<string, unknown>; marks?: { type: string; attrs?: Record<string, unknown> }[]; content?: Json[]; text?: string };
function collect(node: PmNode): { links: string[]; images: string[]; text: string } {
  const out = { links: [] as string[], images: [] as string[], text: '' };
  node.descendants((n) => {
    if (n.type.name === 'image') out.images.push(String(n.attrs.src));
    if (n.isText) {
      out.text += n.text;
      for (const m of n.marks) if (m.type.name === 'link') out.links.push(String(m.attrs.href));
    }
  });
  return out;
}

describe('URL validation on the schema (R13)', () => {
  test('every link and image attribute has a validator: a hostile value fails the check', async () => {
    const parse = await createDocParser();
    const schema = parse('x').type.schema;
    const link = (href: string): Json => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'a', marks: [{ type: 'link', attrs: { href, title: null } }] }] }] });
    const image = (src: string): Json => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'image', attrs: { src, alt: '', title: '' } }] }] });
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.example', ' javascript:x', 'vbscript:x']) {
      expect(() => PmNode.fromJSON(schema, link(bad)).check(), `link ${bad}`).toThrow();
      expect(() => PmNode.fromJSON(schema, image(bad)).check(), `image ${bad}`).toThrow();
    }
    for (const good of ['https://example.com/', 'mailto:a@example.com', '#x', 'docs/a.md']) expect(() => PmNode.fromJSON(schema, link(good)).check(), good).not.toThrow();
    for (const good of ['https://example.com/a.png', 'img/a.png']) expect(() => PmNode.fromJSON(schema, image(good)).check(), good).not.toThrow();
    // mailto and a bare fragment are for links only
    expect(() => PmNode.fromJSON(schema, image('mailto:a@example.com')).check()).toThrow();
  });

  test('hostile Markdown links open as plain text: the document still parses and no link or image carries a bad address', async () => {
    const parse = await createDocParser();
    const md = [
      '[inline](javascript:alert(1)) and [ref][r] and <javascript:alert(2)> and [tab](java\tscript:alert(3)) and [ws]( javascript:alert(4)).',
      '',
      '![img](javascript:alert(5) "t") ![ref img][i] ![data](data:image/svg+xml;base64,AAAA) ![proto](//evil.example/a.png)',
      '',
      '[good](https://example.com/ok) ![fine](img/a.png "title") [rel](../x.md#h) [mail](mailto:a@example.com)',
      '',
      '[r]: javascript:alert(6)',
      '[i]: vbscript:alert(7)',
      '',
    ].join('\n');
    const d = parse(md);
    const { links, images, text } = collect(d);
    expect(links).toEqual(['https://example.com/ok', '../x.md#h', 'mailto:a@example.com']);
    expect(images).toEqual(['img/a.png']);
    expect(text).toContain('inline');
    expect(text).toContain('ref img');
    expect(() => d.check()).not.toThrow();
  });
});

describe('inline raw HTML', () => {
  test('stays a text-bearing inline node (shown as text, never parsed as HTML)', async () => {
    const parse = await createDocParser();
    const d = parse('a <img src=x onerror=alert(1)> b <script>alert(1)</script> c\n');
    const html: string[] = [];
    d.descendants((n) => { if (n.type.name === 'html') html.push(String(n.attrs.value)); });
    expect(html.join('')).toContain('<img src=x onerror=alert(1)>');
  });
});

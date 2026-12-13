// @vitest-environment jsdom
// R110: raw HTML previews draw only what GitHub draws: explicit tag and attribute allow-lists, the text of anything not
// drawn kept (except script and style), and a result DOMPurify cannot give (a frameset document) is null, never a throw.
import { describe, expect, test } from 'vitest';
import { sanitizeHtml, SANITIZE_CONFIG } from './sanitize';

const ALLOWED_TAGS = [
  'body', // R228: DOMPurify's own parse root only; it never reaches the output
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'b', 'i', 'strong', 'em', 'a', 'pre', 'code', 'img', 'picture', 'source', 'tt', 'div', 'span', 'ins',
  'del', 'sup', 'sub', 's', 'strike', 'ol', 'ul', 'li', 'dl', 'dt', 'dd', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'blockquote', 'q', 'kbd',
  'samp', 'var', 'details', 'summary', 'figure', 'figcaption', 'abbr', 'cite', 'dfn', 'mark', 'small', 'time', 'wbr', 'ruby', 'rt', 'rp',
];
const ALLOWED_ATTR = [
  'href', 'src', 'srcset', 'media', 'alt', 'title', 'width', 'height', 'align', 'valign', 'colspan', 'rowspan', 'scope', 'headers', 'start', 'open',
  'cite', 'datetime', 'lang',
];
const tags = (f: DocumentFragment) => Array.from(f.querySelectorAll('*')).map((e) => e.localName);
const attrs = (f: DocumentFragment) => Array.from(f.querySelectorAll('*')).flatMap((e) => Array.from(e.attributes).map((a) => `${e.localName}[${a.name}]`));

describe('R110: explicit allow-lists', () => {
  test('the configuration names exactly the agreed tags and attributes, keeps content, and drops only script and style content', () => {
    const c = SANITIZE_CONFIG as unknown as Record<string, unknown>;
    expect(c.ALLOWED_TAGS).toEqual(ALLOWED_TAGS);
    expect(c.ALLOWED_ATTR).toEqual(ALLOWED_ATTR);
    expect(c.USE_PROFILES).toBeUndefined();
    expect(c.KEEP_CONTENT).toBe(true);
    expect(c.FORBID_CONTENTS).toEqual(['script', 'style']);
    expect(Object.isFrozen(c.ALLOWED_TAGS)).toBe(true);
    expect(Object.isFrozen(c.ALLOWED_ATTR)).toBe(true);
  });

  test.each([
    ['marquee', '<div>Status <marquee>ZQ1 text</marquee></div>'],
    ['audio', '<div><audio controls>ZQ1 text</audio></div>'],
    ['video', '<div><video controls>ZQ1 text</video></div>'],
    ['meter', '<div>Status <meter value="1">ZQ1 text</meter></div>'],
    ['progress', '<div><progress value="1">ZQ1 text</progress></div>'],
    ['canvas', '<div><canvas>ZQ1 text</canvas></div>'],
    ['label', '<div><label for="submit-review"><h2>ZQ1 text</h2></label></div>'],
    ['nobr', '<p>Install: <nobr>ZQ1 text</nobr></p>'],
    ['bdi', '<div><bdi>ZQ1 text</bdi></div>'],
    ['datalist', '<div><datalist><option>ZQ1 text</option></datalist></div>'],
    ['select', '<div><select><option>ZQ1 text</option></select></div>'],
    ['big', '<div><big>ZQ1 text</big></div>'],
    ['font', '<div><font color="red">ZQ1 text</font></div>'],
    ['center', '<center>ZQ1 text</center>'],
    ['fieldset', '<fieldset><legend>ZQ1</legend> text</fieldset>'],
    ['svg', '<div><svg><text>ZQ1 text</text></svg></div>'],
    ['math', '<div><math><mi>ZQ1 text</mi></math></div>'],
    ['iframe', '<div><iframe>ZQ1 text</iframe></div>'],
    ['xmp', '<div><xmp>ZQ1 text</xmp></div>'],
    ['noscript', '<div><noscript>ZQ1 text</noscript></div>'],
  ])('%s is not drawn, and its text is kept', (tag, html) => {
    const f = sanitizeHtml(html)!;
    expect(f.textContent).toContain('ZQ1');
    expect(f.textContent).toContain('text');
    expect(tags(f)).not.toContain(tag);
    for (const t of tags(f)) expect(ALLOWED_TAGS, t).toContain(t);
  });

  test('script and style lose their content too (GitHub drops it)', () => {
    const f = sanitizeHtml('<div>a<script>ZQ2()</script><style>ZQ3{}</style>b</div>')!;
    expect(f.textContent).toBe('ab');
  });

  test('no tabindex, for, dir, hidden, id, class, style, data-*, name or event handler survives on any element', () => {
    const f = sanitizeHtml('<div dir="auto" id="x" class="y" style="color:red" data-x="1" hidden name="n"><a tabindex="1" href="https://evil.example/tab1" onclick="x()">Back to the file list</a><span tabindex="2">s</span><details tabindex="3" open><summary tabindex="4">t</summary>u</details><bdo dir="rtl">v</bdo></div>')!;
    for (const a of attrs(f)) expect(a).toMatch(/\[(href|target|rel|open)\]$/);
    expect(f.querySelector('a')!.getAttribute('href')).toBe('https://evil.example/tab1');
  });

  test('allowed attributes survive where they are used', () => {
    const f = sanitizeHtml('<div align="center"><ol start="3"><li>x</li></ol><table><tr><td colspan="2" rowspan="1" valign="top" headers="h" scope="row">c</td></tr></table><time datetime="2024-01-01">t</time><span lang="fr" title="t">f</span><img alt="a" width="10" height="10"><details open><summary>s</summary>d</details></div>')!;
    const got = attrs(f);
    for (const want of ['div[align]', 'ol[start]', 'td[colspan]', 'td[valign]', 'time[datetime]', 'span[lang]', 'span[title]', 'img[alt]', 'img[width]', 'details[open]']) expect(got).toContain(want);
  });

  test('parse5-gate #4, drops #5: a frameset document gives null, never a throw', () => {
    for (const html of ['<frameset cols="50%,50%"><frame src="a.html"><frame src="b.html"></frameset>', '<div><frameset>x</frameset></div>', '<html><frameset>']) {
      expect(() => sanitizeHtml(html), html).not.toThrow();
    }
    expect(sanitizeHtml('<frameset><frame src="a.html"></frameset>')).toBeNull();
  });
});

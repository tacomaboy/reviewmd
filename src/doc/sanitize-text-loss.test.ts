// @vitest-environment jsdom
// R117: a preview never silently loses text. DOMPurify removes some elements with everything in them whatever
// KEEP_CONTENT says; when that happens sanitizeHtml answers null, and the block shows its source instead.
import { describe, expect, test } from 'vitest';
import { sanitizeHtml, SANITIZE_CONFIG } from './sanitize';

/** The text is drawn in the preview, or there is no preview (the chip falls back to the source). Never a preview without it. */
function drawnOrSource(html: string, ...texts: string[]): 'drawn' | 'source' {
  const f = sanitizeHtml(html);
  if (f === null) return 'source';
  const got = (f.textContent ?? '').replace(/\s+/g, ' ');
  for (const t of texts) expect(got).toContain(t);
  return 'drawn';
}

const LOSSY: Array<[string, string, string[]]> = [
  ['an is attribute', '<div is="note">IS-TEXT before merging, run the script</div>', ['IS-TEXT']],
  ['a comment next to escaped markup in a text-only element', '<p align="center">\n  <!-- logo -->\n  Wrap your app in &lt;Provider&gt; first.\n</p>', ['Wrap your app in <Provider> first.']],
  ['a table cell with escaped markup and a comment', '<table><tr><td>name</td><td>&lt;div&gt; TD-CMT <!-- see #12 --></td></tr></table>', ['name', 'TD-CMT']],
  ['svg > a', '<div><svg><a href="https://e.example">SVG-A-TEXT</a></svg></div>', ['SVG-A-TEXT']],
  ['svg > mark and details', '<div><svg><mark>SVG-MARK</mark><details>SVG-DET</details></svg></div>', ['SVG-MARK', 'SVG-DET']],
  ['math > a', '<div><math><a href="https://e.example">MATH-A-TEXT</a></math></div>', ['MATH-A-TEXT']],
  ['a form holding <img name="attributes">', '<div><form><img name="attributes">FORM-IMG-TEXT</form></div>', ['FORM-IMG-TEXT']],
  ['a form holding <input name="nodeName">', '<div><form><input name="nodeName">FORM-INPUT-TEXT</form></div>', ['FORM-INPUT-TEXT']],
  ['noembed', '<div><noembed><b>NOEMBED-TEXT</b></noembed></div>', ['NOEMBED-TEXT']],
  ['xmp', '<p>XMP-A<xmp><b>XMP-B</b></xmp></p>', ['XMP-A', 'XMP-B']],
  ['iframe', '<div><iframe><b>IFR-B</b></iframe>IFR-C</div>', ['IFR-B', 'IFR-C']],
  ['plaintext', '<div><plaintext>PLAIN-<b>x</b></div>', ['PLAIN-']],
  ['title at the start of a block', '<title>TITLE-TEXT rotate the signing key</title>\n<p>after-title</p>', ['TITLE-TEXT', 'after-title']],
  ['noframes at the start of a block', '<noframes>NOFRAMES-TEXT</noframes>\n<p>after-noframes</p>', ['NOFRAMES-TEXT', 'after-noframes']],
  ['E49: head > title', '<head><title>ZQ49</title></head>', ['ZQ49']],
  ['a partial hide inside a normal block', '<div><p>Setup is described below.</p><div is="x">PARTIAL-HIDDEN do not merge before the key is rotated.</div><p>That is all.</p></div>', ['Setup is described below.', 'PARTIAL-HIDDEN', 'That is all.']],
  ['a partial hide inside <details>', '<details><summary>Steps</summary><p>One.</p><div is="x">PARTIAL-HIDDEN two.</div><p>Three.</p></details>', ['Steps', 'One.', 'PARTIAL-HIDDEN', 'Three.']],
];

describe('R117: previews never silently lose text', () => {
  test.each(LOSSY)('%s: the text is drawn, or the block falls back to its source', (_name, html, texts) => {
    drawnOrSource(html, ...texts);
  });

  test('the partial-hide block is not previewed with a sentence missing', () => {
    expect(drawnOrSource(LOSSY[15]![1], 'PARTIAL-HIDDEN')).toBe('source');
    expect(drawnOrSource(LOSSY[0]![1], 'IS-TEXT')).toBe('source');
  });

  test('ordinary blocks are still previewed: nothing is lost, so nothing falls back', () => {
    expect(drawnOrSource('<p align="center">Wrap your app in &lt;Provider&gt; first.</p>', 'Wrap your app in <Provider> first.')).toBe('drawn');
    expect(drawnOrSource('<div align="center"><!-- logo --><a href="https://example.com">Docs</a> and <b>more</b></div>', 'Docs and more')).toBe('drawn');
    expect(drawnOrSource('<details><summary>More</summary>\n\nBody.\n\n</details>', 'More', 'Body.')).toBe('drawn');
    expect(drawnOrSource('<marquee>kept <video controls>inside</video></marquee>', 'kept inside')).toBe('drawn');
    expect(drawnOrSource('<table><tr><td>a</td><td>b</td></tr></table>', 'a', 'b')).toBe('drawn');
  });

  test('a template anywhere in the block means no preview: its content is outside the text the check can read (E18)', () => {
    expect(sanitizeHtml('<div><template>ZQ18 template</template>shown</div>')).toBeNull();
    expect(sanitizeHtml('<table><tr><td><template><p>inner</p></template></td></tr></table>')).toBeNull();
  });

  test('script and style content is left out on purpose (R110): that is not a loss', () => {
    const f = sanitizeHtml('<div><style>.x{color:red}</style><script>alert(1)</script>kept</div>');
    expect(f).not.toBeNull();
    expect(f!.textContent).toBe('kept');
    expect(f!.querySelector('script, style')).toBeNull();
  });

  test('FORCE_BODY is on, and reversed and bdo are off the allowlist (bdo keeps its text)', () => {
    expect((SANITIZE_CONFIG as { FORCE_BODY?: boolean }).FORCE_BODY).toBe(true);
    expect(SANITIZE_CONFIG.ALLOWED_ATTR).not.toContain('reversed');
    expect(SANITIZE_CONFIG.ALLOWED_TAGS).not.toContain('bdo');
    const f = sanitizeHtml('<ol reversed start="3"><li>a</li></ol><p><bdo dir="rtl">BDO-TEXT</bdo></p>')!;
    expect(f.querySelector('ol')!.hasAttribute('reversed')).toBe(false);
    expect(f.querySelector('ol')!.getAttribute('start')).toBe('3');
    expect(f.querySelector('bdo')).toBeNull();
    expect(f.textContent).toContain('BDO-TEXT');
  });

  test('the check is linear: 2,000 text nodes take no time to speak of', () => {
    const html = '<div>' + '<b>x</b> y '.repeat(650) + '</div>';
    const t0 = performance.now();
    expect(sanitizeHtml(html)).not.toBeNull();
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

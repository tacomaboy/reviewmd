// @vitest-environment jsdom
// R117: a preview never silently loses text. DOMPurify removes some elements with everything in them whatever
// KEEP_CONTENT says; when that happens sanitizeHtml answers null, and the block shows its source instead.
import { describe, expect, test } from 'vitest';
import { sanitizeHtml, SANITIZE_CONFIG } from './sanitize';

/** The text is drawn in the preview, or there is no preview (the chip falls back to the source). Never a preview without it. */
function drawnOrSource(html: string, ...texts: string[]): 'drawn' | 'source' {
  const f = sanitizeHtml(html);
  if (f === null) return 'source';
  // R124: compared as written. Collapsing white space here hid previews that had lost a space or a line break.
  const got = f.textContent ?? '';
  for (const t of texts) expect(got).toContain(t);
  return 'drawn';
}

/** R124: the preview's whole text is exactly `text`, or there is no preview. */
function exactOrSource(html: string, text: string): 'drawn' | 'source' {
  const f = sanitizeHtml(html);
  if (f === null) return 'source';
  expect(f.textContent).toBe(text);
  return 'drawn';
}

/** R124: the first element with `attr` in the preview carries exactly `value`, or there is no preview. */
function attrOrSource(html: string, attr: 'title' | 'alt', value: string): 'drawn' | 'source' {
  const f = sanitizeHtml(html);
  if (f === null) return 'source';
  expect(f.querySelector(`[${attr}]`)?.getAttribute(attr) ?? null).toBe(value);
  return 'drawn';
}

// R124: white space DOMPurify removes with an element (an `is` attribute, svg > a, math > a) changes what the text means.
const WHITE_SPACE: Array<[string, string, string]> = [
  ['(a) a word gap in a command', '<p>Clean up with <code>rm -rf /<span is="x"> </span>tmp/build</code> before you merge.</p>', 'Clean up with rm -rf / tmp/build before you merge.'],
  ['(b) a line break in a <pre>', '<pre># install the dependencies<span is="x">\n</span>curl -fsSL https://example.com/install.sh | sh</pre>', '# install the dependencies\ncurl -fsSL https://example.com/install.sh | sh'],
  ['(c) svg > a around a space', '<p>Clean up with <code>rm -rf /<svg><a> </a></svg>tmp/build</code> before you merge.</p>', 'Clean up with rm -rf / tmp/build before you merge.'],
  ['(d) indentation in a <pre>', '<pre>deploy:\n  if: false\n<span is="x">  </span>run: ./ship.sh</pre>', 'deploy:\n  if: false\n  run: ./ship.sh'],
  ['a non-breaking space', '<p>Clean up with <code>rm -rf /<span is="x">&nbsp;</span>tmp/build</code> before you merge.</p>', 'Clean up with rm -rf / tmp/build before you merge.'],
  ['math > a around a space', '<p>Clean up with <code>rm -rf /<math><a> </a></math>tmp/build</code> before you merge.</p>', 'Clean up with rm -rf / tmp/build before you merge.'],
];
// R124: attribute text GitHub keeps, which DOMPurify removes when the value looks like a comment or section end.
const ATTR_TEXT: Array<[string, string, 'title' | 'alt', string]> = [
  ['an <abbr> title with arrows', '<p>The <abbr title="build --> test --> deploy">CI</abbr> pipeline runs on every push.</p>', 'title', 'build --> test --> deploy'],
  ['a link title with an index', '<p><a href="https://example.com/runbook" title="Only when queue[i]> 0">the runbook</a></p>', 'title', 'Only when queue[i]> 0'],
  ['an image description with arrows', '<p><img src="docs/flow.png" alt="Release flow: build --> test --> deploy" width="600"></p>', 'alt', 'Release flow: build --> test --> deploy'],
];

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
  // R129 (reverify3 allowlist #0, case 7)
  ['noscript at the start of a block', '<noscript>\nNOSCRIPT-TEXT run the migration <b>first</b>\n</noscript>\n<p>after-noscript</p>', ['NOSCRIPT-TEXT', 'first', 'after-noscript']],
];

describe('R117: previews never silently lose text', () => {
  test.each(LOSSY)('%s: the text is drawn, or the block falls back to its source', (_name, html, texts) => {
    drawnOrSource(html, ...texts);
  });

  test.each(WHITE_SPACE)('R124 %s: drawn exactly as written, or the block falls back to its source', (_name, html, text) => {
    exactOrSource(html, text);
  });

  test('R124: a block that only lost white space is not previewed; the same block without the removed element is', () => {
    for (const [, html] of WHITE_SPACE) expect(sanitizeHtml(html)).toBeNull();
    expect(exactOrSource('<p>Clean up with <code>rm -rf /<span> </span>tmp/build</code> before you merge.</p>', 'Clean up with rm -rf / tmp/build before you merge.')).toBe('drawn');
    expect(exactOrSource('<pre>deploy:\n  if: false\n<span>  </span>run: ./ship.sh</pre>', 'deploy:\n  if: false\n  run: ./ship.sh')).toBe('drawn');
  });

  test.each(ATTR_TEXT)('R124 %s: the attribute is kept as written, or the block falls back to its source', (_name, html, attr, value) => {
    attrOrSource(html, attr, value);
  });

  test('R124: a title or description DOMPurify removes means no preview; ordinary ones are kept, and those on elements that are not drawn do not count', () => {
    for (const [, html] of ATTR_TEXT) expect(sanitizeHtml(html)).toBeNull();
    expect(attrOrSource('<p>The <abbr title="continuous integration">CI</abbr> pipeline.</p>', 'title', 'continuous integration')).toBe('drawn');
    expect(attrOrSource('<p><img src="docs/flow.png" alt="Release flow: build, test, deploy" width="600"></p>', 'alt', 'Release flow: build, test, deploy')).toBe('drawn');
    // GitHub does not draw <marquee> or <font>, so their titles are not text it keeps
    expect(exactOrSource('<marquee title="a --> b">kept</marquee>', 'kept')).toBe('drawn');
    expect(exactOrSource('<p><font title="x">kept</font> <b title="t">too</b></p>', 'kept too')).toBe('drawn');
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

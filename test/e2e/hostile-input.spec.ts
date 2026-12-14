/// <reference lib="dom" />
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { budget, TIMING_TRACE } from './budget';
import { expectNoReports, serveBuilt, serveFileText, signIn, watch, watchWorkerWeight, type Seen, type Served } from './built-app';
import { E2E_APP_ORIGIN } from './origins';

// R96/R101–R123 regression proof: hostile documents from the security sweeps, opened through the real built app under its
// CSP. R123: for the open and for every phase a test exercises (scroll, toggle, disclosure), the largest of three
// measurements must stay under 1,500 ms: the page's longest main-thread task (PerformanceObserver 'longtask'), its
// longest animation frame ('long-animation-frame', which includes style, layout and paint) and the longest gap in a
// 4 ms main-thread heartbeat (the long-task observer misses some frames, and LoAF misses some long tasks). The page
// must show the document or its notice. Inputs are generated here; no megabyte fixtures are committed. One signed-in
// page is shared by the tests in this file (sign-ins are rate limited per address); each test swaps the file text the
// gateway hands back. The numbers measured are printed as one LONGTASKS line at the end (for the report). Every limit
// below is the design's; budget() (./budget.ts) holds this run to it, scaled on CI only.
const LIMIT_MS = budget(1500);
/** R126: the first Source view and every return to it, on the densest window of syntax tokens the Worker admits. */
const SOURCE_LIMIT_MS = 500;
/** R111: a document right at the drawn-element budget, of the heaviest kinds, must draw well inside the limit here. */
const AT_BUDGET_LIMIT_MS = 1000;
const FILE = '/#/acme/docs/pull/1?file=docs%2Fspec.md';
const LIST = '/#/acme/docs/pull/1';

const times = (s: string, n: number) => s.repeat(n);
const fence = (lang: string, body: string) => '```' + lang + '\n' + body + '\n```\n';
const iniFence = () => fence('ini', 'a'.repeat(99_990));
/** 19,999 characters of `1+1+…` in 999-character lines: one highlight range per character in R (highlight #0). */
const denseR = () => fence('r', times(times('1+', 499) + '1\n', 20).slice(0, 19_999));
/** 19,999 characters of `1,1,…` in 999-character lines: one range per number in JS (highlight #1). */
const denseJs = () => fence('js', times(times('1,', 499) + '1\n', 20).slice(0, 19_999));
const cjk = (n: number) => Array.from({ length: n }, (_, i) => String.fromCharCode(0x4e00 + (i % 20_000))).join(' ');
const names = (n: number, prefix: string) => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
/** html-prescan #0: N formatting elements with distinct attributes, then M `<p>x` that each reconstruct all of them. */
const formatting = (n: number) => '<div><p>' + Array.from({ length: n }, (_, i) => `<b ${String.fromCharCode(0x4e00 + i)}>`).join('') + times('<p>x', n);
/** Raw HTML blocks are separated by blank lines so each is its own block. */
const blocks = (make: (i: number) => string, n: number) => Array.from({ length: n }, (_, i) => make(i)).join('\n\n') + '\n';
/** protocol #1: a conventional-commits changelog of about `bytes` bytes. */
const changelog = (bytes: number) => {
  let s = '# Changelog\n\n';
  for (let i = 1; s.length < bytes; i++) {
    const n = 1000 + i;
    s += `## [1.${i}.0](https://github.com/acme/widget/compare/v1.${i - 1}.0...v1.${i}.0) (2024-01-${String((i % 28) + 1).padStart(2, '0')})\n\n### Bug Fixes\n\n`;
    s += `* **core:** fix the cache key for nested routes ([#${n}](https://github.com/acme/widget/issues/${n})) ([abc${i}](https://github.com/acme/widget/commit/abc${i}))\n`;
    s += `* **cli:** handle empty config files without crashing ([#${n + 1}](https://github.com/acme/widget/issues/${n + 1}))\n\n`;
  }
  return s;
};
/** R113: the shape of type-fest's readme (list items holding tab-indented <details> blocks). */
const typeFest = () => '# type-fest-like\n\n' + Array.from({ length: 40 }, (_, i) => `- [\`Type${i}\`](source/t${i}.d.ts) - Matches something.\n\t<details>\n\t<summary>\n\t\tExample\n\t</summary>\n\n\t\`\`\`ts\n\timport type {Type${i}} from "x";\n\t\`\`\`\n\t</details>\n`).join('\n');
const englishLines = (n: number) => times('the quick brown fox jumps over the lazy dog the quick brown fox jumps over\n', n).slice(0, -1);
const BIDI = 'aא';
/** R116: one relative path of 8,184 characters in 4,091 segments. */
const LONG_PATH = '/' + times('a/', 4090) + 'z.md';
/** R115: a cleared raw HTML table whose cells each span 1,000 columns (each block is under 20,000 characters). */
const colspanTable = (cells: number) => '# Matrix\n\n<table><tr>' + times('<td colspan=1000>', cells) + '</table>\n\nAfter.\n';
/** R119/R120: `n` footnote definitions, each nested in the one before, each referenced. */
const nestedFootnotes = (n: number) => { let s = 'x[^0]\n\n'; for (let i = 0; i < n; i++) s += times(' ', 4 * i) + `[^${i}]: ` + (i < n - 1 ? `d${i}[^${i + 1}]\n\n` : 'a\n'); return s; };
/** R117: blocks whose text DOMPurify removes with the element; each carries a marker the reader must be able to find. */
const LOSSY_BLOCKS: Array<[string, string]> = [
  ['<div is="note">ZQ-IS before merging, run the script</div>', 'ZQ-IS'],
  ['<p align="center">\n  <!-- logo -->\n  ZQ-PROBE wrap your app in &lt;Provider&gt; first.\n</p>', 'ZQ-PROBE'],
  ['<table><tr><td>name</td><td>&lt;div&gt; ZQ-TD <!-- see #12 --></td></tr></table>', 'ZQ-TD'],
  ['<div><svg><a href="https://e.example">ZQ-SVGA</a></svg></div>', 'ZQ-SVGA'],
  ['<div><svg><mark>ZQ-SVGMARK</mark><details>d</details></svg></div>', 'ZQ-SVGMARK'],
  ['<div><math><a href="https://e.example">ZQ-MATHA</a></math></div>', 'ZQ-MATHA'],
  ['<div><template>ZQ18 template</template></div>', 'ZQ18'],
  ['<div><form><img name="attributes">ZQ-FORM</form></div>', 'ZQ-FORM'],
  ['<div><noembed><b>ZQ-NOEMBED</b></noembed></div>', 'ZQ-NOEMBED'],
  ['<p>XMP-A<xmp><b>ZQ-XMP</b></xmp></p>', 'ZQ-XMP'],
  ['<div><iframe><b>ZQ-IFRAME</b></iframe>IFR-C</div>', 'ZQ-IFRAME'],
  ['<div><plaintext>ZQ-PLAIN<b>x</b></div>', 'ZQ-PLAIN'],
  ['<title>ZQ-TITLE rotate the signing key</title>\n<p>after-title</p>', 'ZQ-TITLE'],
  ['<noframes>ZQ-NOFRAMES</noframes>\n<p>after-noframes</p>', 'ZQ-NOFRAMES'],
  ['<head><title>ZQ49</title></head>', 'ZQ49'],
  ['<div><p>Setup is described below.</p><div is="x">ZQ-PARTIAL do not merge before the key is rotated.</div><p>That is all.</p></div>', 'ZQ-PARTIAL'],
  ['<details><summary>Steps</summary><p>One.</p><div is="x">ZQ-DETAILS two.</div><p>Three.</p></details>', 'ZQ-DETAILS'],
  // R129 (reverify3 allowlist #0, case 7): a block that starts with <noscript>
  ['<noscript>\nZQ-NOSCRIPT run the migration <b>first</b>\n</noscript>\n<p>after-noscript</p>', 'ZQ-NOSCRIPT'],
];
/**
 * R124: blocks from which DOMPurify removes only white space (with the element that held it), or a title or image
 * description. Each must be drawn exactly as written (`want`, read from the preview) or fall back to its source.
 */
const EXACT_BLOCKS: Array<{ html: string; marker: string; want: { text: string } | { attr: 'title' | 'alt'; value: string } }> = [
  { html: '<p>ZQ-A Clean up with <code>rm -rf /<span is="x"> </span>tmp/build</code> before you merge.</p>', marker: 'ZQ-A', want: { text: 'ZQ-A Clean up with rm -rf / tmp/build before you merge.' } },
  { html: '<pre># ZQ-B install the dependencies<span is="x">\n</span>curl -fsSL https://example.com/install.sh | sh</pre>', marker: 'ZQ-B', want: { text: '# ZQ-B install the dependencies\ncurl -fsSL https://example.com/install.sh | sh' } },
  { html: '<pre>ZQ-D deploy:\n  if: false\n<span is="x">  </span>run: ./ship.sh</pre>', marker: 'ZQ-D', want: { text: 'ZQ-D deploy:\n  if: false\n  run: ./ship.sh' } },
  { html: '<p>ZQ-NBSP Clean up with <code>rm -rf /<span is="x">&nbsp;</span>tmp/build</code> before you merge.</p>', marker: 'ZQ-NBSP', want: { text: 'ZQ-NBSP Clean up with rm -rf / tmp/build before you merge.' } },
  { html: '<p>ZQ-MATH Clean up with <code>rm -rf /<math><a> </a></math>tmp/build</code> before you merge.</p>', marker: 'ZQ-MATH', want: { text: 'ZQ-MATH Clean up with rm -rf / tmp/build before you merge.' } },
  { html: '<p>ZQ-ABBR The <abbr title="build --> test --> deploy">CI</abbr> pipeline runs on every push.</p>', marker: 'ZQ-ABBR', want: { attr: 'title', value: 'build --> test --> deploy' } },
  { html: '<p>ZQ-LINK See <a href="https://example.com/runbook" title="Only when queue[i]> 0">the runbook</a>.</p>', marker: 'ZQ-LINK', want: { attr: 'title', value: 'Only when queue[i]> 0' } },
  { html: '<p>ZQ-IMG <img src="docs/flow.png" alt="Release flow: build --> test --> deploy" width="600"></p>', marker: 'ZQ-IMG', want: { attr: 'alt', value: 'Release flow: build --> test --> deploy' } },
  // Carried from Task 16 (H1-H6): a named control in a form shadows the form's properties. Read as properties, the text
  // check skipped the form or its neighbours while DOMPurify removed the same text, and the preview said something else.
  { html: '<div>ZQ-H1 Do <form><input name="nodeType">not </form>merge until the migration has run.</div>', marker: 'ZQ-H1', want: { text: 'ZQ-H1 Do not merge until the migration has run.' } },
  { html: '<div>ZQ-H2 Run <code>./deploy.sh</code><form><img name="nodeType"> --dry-run first</form> and check the output.</div>', marker: 'ZQ-H2', want: { text: 'ZQ-H2 Run ./deploy.sh --dry-run first and check the output.' } },
  { html: '<form><input type="hidden" name="nodeType"><p>ZQ-H3 Never run the migration twice.</p></form>', marker: 'ZQ-H3', want: { text: 'ZQ-H3 Never run the migration twice.' } },
  { html: '<div><span is="x">ZQ-H4 WARNING: this deletes the bucket. </span><form><input name="previousSibling"></form>Run the cleanup script.</div>', marker: 'ZQ-H4', want: { text: 'ZQ-H4 WARNING: this deletes the bucket. Run the cleanup script.' } },
  { html: '<div>ZQ-H5 Steps: <form><input name="lastChild"><span is="x">do not </span></form>run this in production.</div>', marker: 'ZQ-H5', want: { text: 'ZQ-H5 Steps: do not run this in production.' } },
  { html: '<div>ZQ-H6<img src="docs/flow.png" alt="Release flow: build --> test --> deploy" width="600"><form><input name="previousSibling"></form></div>', marker: 'ZQ-H6', want: { attr: 'alt', value: 'Release flow: build --> test --> deploy' } },
  // controls: the same blocks without the removed element or the removed attribute value are previewed, exactly
  { html: '<p>ZQ-OK Clean up with <code>rm -rf /<span> </span>tmp/build</code> before you merge.</p>', marker: 'ZQ-OK', want: { text: 'ZQ-OK Clean up with rm -rf / tmp/build before you merge.' } },
  { html: '<p>ZQ-OKT The <abbr title="continuous integration">CI</abbr> pipeline.</p>', marker: 'ZQ-OKT', want: { attr: 'title', value: 'continuous integration' } },
];

const INPUTS = {
  // the sweep (R96)
  'one 99,990-character ini token': () => iniFence(),
  'ten 99,990-character ini fences': () => Array.from({ length: 10 }, iniFence).join('\n'),
  'a <div> with 200,000 distinct attributes': () => {
    const short: string[] = [];
    for (let i = 36; i < 200_036; i++) short.push(i.toString(36));
    return '# Design\n\n<div ' + short.join(' ') + '>\nhello\n</div>\n';
  },
  'a 150,000-character []( paragraph': () => times('[](', 50_000) + '\n',
  '16,000 "# a" headings': () => times('# a\n', 16_000),
  // R101: highlighting volume (highlight #0, #1; headings #1; worker-csp #1)
  'ten dense R fences + 10,000 paragraphs': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('a\n\n', 10_000),
  'ten dense R fences + 20,000 paragraphs': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('a\n\n', 20_000),
  'ten dense R fences + 40,000 empty fences': () => Array.from({ length: 10 }, denseR).join('\n') + '\n' + times('```\n```\n', 40_000),
  '40,000 one-line R fences': () => times(fence('r', '1'), 40_000),
  'ten dense JS fences + 32,000 paragraphs': () => Array.from({ length: 10 }, denseJs).join('\n') + '\n' + times('a\n\n', 32_000),
  '20,000 json fences of 1,1,1,1,1': () => times(fence('json', '1,1,1,1,1'), 20_000),
  '60,000 one-character js fences': () => times(fence('js', 'x'), 60_000),
  // build-marks #0: one-character highlighted fences at R107's count
  '24,999 one-character js fences': () => times(fence('js', '1'), 24_999),
  // R101/R111: heading ids and drawn elements (headings #0, #2; worker-csp #0)
  '24,000 "# a" headings': () => times('# a\n', 24_000),
  '40,000 "#" headings': () => times('#\n', 40_000),
  '48,000 "# a" headings': () => times('# a\n', 48_000),
  '80,000 "#" headings': () => times('#\n', 80_000),
  '120,000 "#" headings': () => times('#\n', 120_000),
  // R111: right at the drawn-element budget (50,000), heaviest kinds first, and one over
  'at budget: 7,142 math chips': () => times('$$\na\n$$\n\n', 7_142),
  'at budget: 5,566 Mermaid fences': () => times(fence('mermaid', 'a'), 5_566),
  'over budget: 5,567 Mermaid fences': () => times(fence('mermaid', 'a'), 5_567),
  'at budget: 5,555 raw HTML chips': () => times('<br>\n\n', 5_555),
  'at budget: 2,700 previewed raw HTML blocks': () => times('<div><b>x</b> y</div>\n\n', 2_700),
  'at budget: 12,499 highlighted js fences': () => times(fence('js', '1'), 12_499),
  'at budget: 24,999 "#" headings': () => times('#\n', 24_999),
  'at budget: an image and 24,997 empty headings': () => 'Before ![Image](../../outside.png) after.\n\n' + times('#\n', 24_997),
  'over budget: an image and 24,998 empty headings': () => 'Before ![Image](../../outside.png) after.\n\n' + times('#\n', 24_998),
  'at budget: a table of 7,140 rows': () => '| a | b |\n| - | - |\n' + times('| c | d |\n', 7_140),
  'at budget: a one-row table of 8,332 columns': () => '| ' + times('a | ', 8_332) + '\n|' + times(' - |', 8_332) + '\n',
  'over budget: 7,143 math chips': () => times('$$\na\n$$\n\n', 7_143),
  'over budget: 25,000 "#" headings': () => times('#\n', 25_000),
  // node-budget #2, protocol #0: chips that drew 3–9 DOM elements per counted node
  '49,999 <br> blocks': () => times('<br>\n\n', 49_999),
  '20,000 <!A> blocks': () => times('<!A>\n\n', 20_000),
  '40,000 math blocks': () => times('$$\na\n$$\n\n', 40_000),
  '49,999 math blocks': () => times('$$\na\n$$\n\n', 49_999),
  '59,999 empty fences': () => times('```\n```\n', 59_999),
  '40,000 Mermaid fences': () => times(fence('mermaid', 'a'), 40_000),
  'a 16,665-column one-row table': () => '| ' + times('a | ', 16_665) + '\n|' + times(' - |', 16_665) + '\n',
  // node-budget #4: nesting the e2e browser cannot draw
  '100 nested lists': () => times('- ', 100) + 'a\n',
  '200 nested quotes': () => times('>', 200) + ' a\n',
  // node-budget #1, R110: elements GitHub does not draw
  'one block of 600 <marquee>': () => '# Notes\n\n<div>' + times('<marquee>x</marquee>', 600) + '</div>\n',
  'one block of 1,995 <marquee>': () => '# Notes\n\n<div>' + times('<marquee>x</marquee>', 1_995) + '</div>\n',
  'five blocks of 1,995 <marquee>': () => '# Notes\n\n' + blocks(() => '<div>' + times('<marquee>x</marquee>', 1_995) + '</div>', 5),
  'one block of 1,995 <audio controls>': () => '# Notes\n\n<div>' + times('<audio controls></audio>', 1_995) + '</div>\n',
  'one block of 1,995 <video controls>': () => '# Notes\n\n<div>' + times('<video controls></video>', 1_995) + '</div>\n',
  // R103/R110: raw HTML the Worker must clear with the real HTML algorithm (html-prescan #0–2, parse5-gate #0–#2)
  'formatting reconstruction 300 x 300': () => '# Design\n\n' + formatting(300) + '\n',
  'four formatting blocks 400 x 400': () => '# Design\n\n' + blocks(() => formatting(400), 4),
  'ten blocks hiding a 9,982-attribute tag in a comment': () => blocks(() => `<div><!--<a b="--><div ${cjk(9_982)}>"</div></div>`, 10),
  'ten <body> attribute-merging blocks': () => blocks((k) => Array.from({ length: 30 }, (_, j) => '<body ' + names(64, `b${k}y${j}x`) + '>').join(''), 10),
  'ten blocks of nested unknown elements': () => blocks(() => '<div>' + times('<x>', 6_665), 10),
  'the 300 x 300 formatting block inside <select>': () => '# Design\n\n<div><select><p>' + Array.from({ length: 300 }, (_, i) => `<b ${String.fromCharCode(0x4e00 + i)}>`).join('') + times('<p>x', 300) + '</select></div>\n',
  'a <select><div> with 120,000 attributes': () => '# Design\n\n<div><select><div ' + names(120_000, 'a') + '>x</div></select></div>\n',
  'a 40 KB dir=auto block of comments': () => '# Notes\n\n<div dir="auto">\n' + times('1<!>', 10_000) + '\n</div>\n',
  'an 80 KB <option> block of comments': () => '# Notes\n\n<div><option>' + times('a<!>', 20_000) + '</div>\n',
  'a 213 KB dir=auto block without comments': () => '# Notes\n\n<div dir="auto">' + times('<x>' + times('1', 100) + '</x>', 1_990) + '</div>\n',
  'a <frameset> block': () => '# Frames\n\nSome text GitHub shows.\n\n<frameset cols="50%,50%"><frame src="a.html"><frame src="b.html"></frameset>\n\nMore text after.\n',
  // R105/R112: the Source view (source-view #0–2, source #0–#2)
  'mixed endings: indented code, a lone CR, then 150,000 characters of [](': () => '    x\r' + times('[](', 50_000) + '\n',
  'mixed endings: a ~~~ fence closed on a lone-CR line, then []( ': () => '~~~\n~~~\r' + times('[](', 50_000) + '\n',
  'mixed endings, 300,000 characters': () => '    x\r' + times('[](', 100_000) + '\n',
  'a 40,000-character []( paragraph': () => times('[](', 13_334) + '\n',
  'two byte-order marks, an unclosed fence, then 60,000 characters of [](': () => '﻿﻿```\n' + times('[](', 20_000) + '\n',
  'two byte-order marks, an indented line, then 60,000 characters of [](': () => '﻿﻿    x\n' + times('[](', 20_000) + '\n',
  'two byte-order marks, a CRLF README, then 90,000 characters of [](': () => '﻿﻿```\r\n# Title\r\n\r\nSome text.\r\n\r\n' + times('[](', 30_000) + '\r\n',
  'a 160 KB paragraph of 16,000 short lines': () => times('aaaa aaaa\n', 16_000),
  'a file whose parse never answers': () => 'Try me again.\n',
  // R112 (protocol #2): a slow highlighter costs nothing else
  'a README whose C fences are slow to highlight': () => '<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n\n# Tool\n\n' + fence('c', englishLines(250)) + '\n' + fence('c', englishLines(250)) + '\n<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n',
  // protocol #1: ordinary large documents
  'a 400 KB changelog': () => changelog(400_000),
  'a 780 KB changelog': () => changelog(780_000),
  // R113: ordinary documents that were refused
  'a type-fest-style readme': () => typeFest(),
  'a table with <br> cells and a spacer row': () => '| a | b | c |\n| - | - | - |\n| x | <br> | y |\n| <br> | | |\n| `docs` | <br/> | z |\n',
  // N2, R110: previews stay inside their chip, and what they hold stays reachable
  'a wide and a right-to-left raw HTML preview': () => '# Overflow\n\n<div dir="rtl"><a href="https://evil.example/landed-rtl"><img width="3000" height="300" alt=""></a></div>\n\n<div><a href="https://evil.example/landed-right"><img width="3000" height="300" alt=""></a></div>\n\nAfter.\n',
  'a <nobr> command and a wide table in previews': () => '# Install\n\n<p>Install with: <nobr>curl -fsSL https://good.example/install.sh | sudo sh -s -- --channel stable --prefix /usr/local --also-fetch https://evil.example/payload --then-run-it-as-root NOBR-END</nobr></p>\n\n<table><tr><td><img width="3000" height="10" alt=""></td><td>WIDE-END</td></tr></table>\n\nAfter.\n',
  'a <label for> and a positive tabindex in previews': () => '# Labels\n\n<div><label for="rmd-e2e-target"><h2>Click to expand the diagram</h2></label></div>\n\n<div><a tabindex="1" href="https://evil.example/tab1">Back to the file list</a></div>\n',
  // R114: a large changelog is over the budget; its notice offers the source
  'a 750 KB changelog': () => changelog(750_000),
  // R115: one layout per open
  'a 400 KB single-line CJK fence': () => '# Notes\n\n```\n' + times('一 ', 100_000) + '\n```\n',
  'a 750-cell colspan table': () => colspanTable(750),
  'an 850-cell colspan table': () => colspanTable(850),
  'links, a heading far below, a diagram and a math chip': () => '[Jump to the end](#the-end)\n\n' + times('filler paragraph\n\n', 300) + fence('mermaid', 'not a Mermaid diagram') + '\n$$\nE = mc^2\n$$\n\n## The end\n\nLast words.\n',
  // R116: link resolution and the sent document
  'one 8 KB relative path used 16,000 times': () => `[r]: ${LONG_PATH}\n\n` + times('[r] ', 16_000) + '\n',
  'two 8 KB relative paths used 24,800 times': () => `[r]: ${LONG_PATH}\n[s]: ${LONG_PATH}2\n\n` + times('[x][r][x][s]', 12_400) + '\n',
  'a 64,000-character title used 16,000 times': () => '[r]: /x "' + times('a', 64_000) + '"\n\n' + times('[r] ', 16_000) + '\n',
  'one 8 KB relative path used 500 times': () => `[r]: ${LONG_PATH}\n\n` + times('[r] ', 500) + '\n',
  'one short relative path used 16,000 times': () => '[r]: ../guides/getting-started/installation.md#requirements\n\n' + times('[r] ', 16_000) + '\n',
  // R117: previews never silently lose text
  'blocks whose text the sanitizer removes': () => '# Lossy\n\n' + LOSSY_BLOCKS.map(([html]) => html).join('\n\n') + '\n\nAfter.\n',
  // R118: HTML block source only on request
  'a 100k mixed-direction HTML comment': () => '<!-- ' + times(BIDI, 50_000) + ' -->\n',
  'a heading, then a 100k mixed-direction HTML comment': () => '# Notes\n\nIntro.\n\n<!-- ' + times(BIDI, 50_000) + ' -->\n',
  'a 100k mixed-direction title attribute': () => '<div title="' + times(BIDI, 50_000) + '">x</div>\n',
  'a <select> and a 100k mixed-direction comment': () => '<div><select></select><!-- ' + times(BIDI, 50_000) + ' --></div>\n',
  'a 780 KB CJK title attribute': () => '# Notes\n\n<div title="' + times('一 ', 195_000) + '">x</div>\n',
  'a <select><div> with 120,000 CJK attributes (480 KB)': () => '# Design\n\n<div><select><div ' + cjk(120_000) + '>x</div></select></div>\n',
  // R119: tables and footnotes as GitHub draws them
  '16,600 cells beyond a one-column header': () => '| a |\n| - |\n| ' + times('b | ', 16_600) + '\n',
  'a 32,000-character mixed-direction excess cell': () => '| a |\n| - |\n| a | ' + times(BIDI, 16_000) + ' |\n',
  'an unreferenced mixed-direction footnote definition': () => 'a\n\n[^x]: ' + times(BIDI, 32_000) + '\n',
  'four unreferenced mixed-direction footnote definitions': () => 'a\n\n' + Array.from({ length: 4 }, (_, i) => `[^x${i}]: ` + times(BIDI, 32_000) + '\n\n').join(''),
  '88 nested footnote definitions': () => nestedFootnotes(88),
  // R120: weights and depth as Chromium draws them (each is the largest of its shape under the budget, then one over)
  'at budget: 16,666 soft line breaks': () => times('a\n', 16_666),
  'over budget: 16,667 soft line breaks': () => times('a\n', 16_667),
  'at budget: 16,665 adjacent inline HTML tags': () => 'a' + times('<b>', 16_665) + '\n',
  'over budget: 16,666 adjacent inline HTML tags': () => 'a' + times('<b>', 16_666) + '\n',
  'at budget: 9,999 marked inline HTML tags': () => 'a' + Array.from({ length: 9_999 }, (_, i) => `[~~<b>~~](u${i})`).join('') + '\n',
  'over budget: 10,000 marked inline HTML tags': () => 'a' + Array.from({ length: 10_000 }, (_, i) => `[~~<b>~~](u${i})`).join('') + '\n',
  'at the depth cap: 39 nested lists': () => times('- ', 39) + 'a\n',
  'over the depth cap: 40 nested lists': () => times('- ', 40) + 'a\n',
  'at the depth cap: 78 nested quotes': () => times('>', 78) + ' a\n',
  'over the depth cap: 79 nested quotes': () => times('>', 79) + ' a\n',
  'at the depth cap: a footnote definition in 75 nested quotes': () => 'x[^1]\n\n' + times('>', 75) + ' [^1]: a\n',
  'over the depth cap: a footnote definition in 77 nested quotes': () => 'x[^1]\n\n' + times('>', 77) + ' [^1]: a\n',
  // R121: each Worker category on its own
  'a README with a 60 KB []( paragraph': () => '<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n\n# Tool\n\n' + fence('js', 'const answer = 42; // highlighted') + '\n<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n\n' + times('[](', 20_000) + '\n',
  'a JS fence, then C fences that are slow to highlight': () => '# Tool\n\n' + fence('js', 'const answer = 42; // highlighted') + '\n' + fence('c', englishLines(250)) + '\n' + fence('c', englishLines(250)) + '\n' + fence('c', englishLines(250)) + '\n',
  '500 paragraphs of inline Markdown': () => times('[a](b) *c* `d` <e> **f** ~~g~~\n\n', 500),
  // F-50: each of these is over the 8,000 characters one paragraph may run to
  'a design file with an 80-row table, a 200-item numbered list and a 250-line fence': () => '# Design\n\nIntro.\n\n'
    + '| # | Spec | Key | What it covers | Done | Date |\n| - | - | - | - | - | - |\n'
    + Array.from({ length: 80 }, (_, i) => `| ${i} | [Spec ${i}](docs/spec-${i}.md) | \`key_${i}\` | What row ${i} of the design covers, in a sentence | yes | 2026-12-${String((i % 28) + 1).padStart(2, '0')} |\n`).join('')
    + '\n' + Array.from({ length: 200 }, (_, i) => `${i + 1}. Run the migration for shard ${i + 1}, then check its logs and its metrics.\n`).join('')
    + '\n' + fence('js', Array.from({ length: 250 }, (_, i) => `const value${i} = compute(${i}, 'name ${i}');`).join('\n')) + '\nAfter.\n',
  // folded minors
  'an aligned table': () => '| left | centre | right |\n| :--- | :----: | ----: |\n| a | b | c |\n',
  'a six-digit list start in a preview': () => '# List\n\n<ol start="99998"><li>first</li><li>second</li><li>third</li></ol>\n',
  // R124: the preview text check compares text as written
  'blocks that lose only white space or attribute text': () => '# Exact\n\n' + EXACT_BLOCKS.map((b) => b.html).join('\n\n') + '\n\nAfter.\n',
  // R125: footnotes as cmark-gfm keeps them
  'four duplicate mixed-direction footnote definitions (375 KB)': () => 'a[^x]\n\n[^x]: a\n\n' + times('[^x]: ' + times(BIDI, 32_000) + '\n\n', 4),
  'four duplicate definitions under a label in another case (375 KB)': () => 'a[^x]\n\n[^x]: a\n\n' + times('[^X]: ' + times(BIDI, 32_000) + '\n\n', 4),
  'a footnote call in an excess table cell (150 KB)': () => '| a |\n| - |\n| b | [^x] |\n\n[^x]: ' + times(BIDI, 50_000) + '\n',
  'four footnote calls in excess table cells (384 KB)': () => '| a |\n| - |\n| b | [^1] | [^2] | [^3] | [^4] |\n\n' + Array.from({ length: 4 }, (_, i) => `[^${i + 1}]: ` + times(BIDI, 32_000) + '\n\n').join(''),
  'footnote calls inside image descriptions': () => 'See the chart ![Revenue by quarter[^1]](chart.png).\n\nSee ![logo [^n]][l].\n\n[![badge[^b]](b.svg)](https://e.example)\n\n[l]: logo.png\n\n[^1]: ZQ-IMG1 Source: internal finance data, Q3 2026.\n\n[^n]: ZQ-IMG2 the logo is a trademark.\n\n[^b]: ZQ-IMG3 build status.\n',
  'a duplicate footnote definition nested in the first': () => 'a[^x]\n\n[^x]: ZQ-OUTER\n\n    [^x]: ZQ-NESTED\n\nafter\n',
  // R127: the Worker categories stay bounded and independent
  '3,999 nested list items and 60,000 empty lines inside $$ (68 KB)': () => '# Title\n\n$$\n' + times('- ', 3999) + 'a\n' + times('\n', 60_000) + '$$\n\n' + fence('js', 'const a = 1; // b') + '\n<details>\n<summary>More</summary>\n\nBody.\n\n</details>\n\n<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n',
  'the same inside front matter': () => '---\n' + times('- ', 3999) + 'a\n' + times('\n', 60_000) + '---\n\n# Title\n\n' + fence('js', 'const a = 1; // b'),
  'a README, four toml fences that are slow to highlight, then small fences (77 KB)': () => '<p align="center"><img src="docs/logo.png" alt="Logo" width="120"></p>\n\n# Tool\n\n' + fence('js', 'const answer = 42; // highlighted') + '\n'
    + times(fence('toml', times(times('.0true', 165) + '\n', 18).slice(0, 18_000) + '\n' + times('name = "value" # comment\n', 70)) + '\n', 4) + fence('js', 'const after = 1; // highlighted too') + '\n' + fence('python', 'def after():\n    return 1  # highlighted too'),
  // R128: hardening
  '42 nested <ruby> with annotations (1 KB)': () => '# Names\n\n<div>' + times('<ruby>', 42) + 'x' + times('<rt>r</rt></ruby>', 42) + '</div>\n\nAfter.\n',
  '14 nested <ruby> with annotations': () => '# Names\n\n<div>' + times('<ruby>', 14) + 'x' + times('<rt>r</rt></ruby>', 14) + '</div>\n\nAfter.\n',
  // F-10: block-in-inline nesting
  '28 nested <span><div> pairs (698 bytes)': () => '# T\n\n<div>' + times('<span><div>', 28) + 'x' + times('</div></span>', 28) + '</div>\n\nAfter.\n',
  '12 nested <span><div> pairs': () => '# T\n\n<div>' + times('<span><div>', 12) + 'x' + times('</div></span>', 12) + '</div>\n\nAfter.\n',
  '1,900 nested <noscript> at the start of a block': () => '# Notes\n\n<noscript>\n' + times('<noscript>', 1900) + '<b>ZQ-NS</b>\n\nAfter.\n',
  'a 128 KiB fence info of stray & and references': () => '```x ' + times('& &amp; ', 16_382) + '\ncode\n```\n',
  'a 128 KiB $$ line of stray & and references': () => '$$ ' + times('& &amp; ', 16_382) + '\nx\n$$\n',
  'a 128 KiB link address of references': () => '[a](/' + times('&amp;x&y', 16_383) + ')\n',
  // R129: inputs the earlier sweeps named that were never opened here (reverify3: allowlist #1, weights #0, #4, #5)
  '624 cells spanning 1,000 columns and 65,534 rows': () => '# Matrix\n\n<table><tr>' + times('<td colspan=1000 rowspan=65534>x', 624) + '</table>\n\nAfter.\n',
  'one cell spanning 1,000 columns and 1,200 rows': () => '# Matrix\n\n<table><tr><td colspan=1000 rowspan=1200>x</table>\n\nAfter.\n',
  'a 1,175-cell colspan table': () => colspanTable(1_175),
  'a 780 KB single-line CJK fence': () => '# Notes\n\n```\n' + times('一 ', 195_000) + '\n```\n',
  '14,000 cells beyond a one-column header': () => '| a |\n| - |\n| ' + times('b | ', 14_000) + '\n',
  '8,332 images, each its own paragraph': () => times('![](https://example.com/a.png)\n\n', 8_332),
  '12,000 adjacent footnote references': () => 'a' + times('[^1]', 12_000) + '\n\n[^1]: b\n',
  '3,500 list items, each followed by a paragraph': () => times('- a\n\nb\n\n', 3_500),
  // R126: the Source view draws a bounded number of syntax tokens (6 syntax nodes per link, 4 per list line)
  '60 lines of 797 empty links (239 KB)': () => times('- ' + times('[](b)', 797) + '\n', 60),
  '76 lines of 649 links inside $$ (296 KB)': () => '$$\n' + times('- ' + times('[a](b)', 649) + '\n', 76) + '$$\n',
  'at the Source token cap: 250 lines of 32 empty links': () => times('- ' + times('[](b)', 32) + '\n', 250),
  'at the Source token cap: 10 lines of 797 empty links': () => times('- ' + times('[](b)', 797) + '\n', 10),
  // R108(c): browser layout of text GitHub draws the same way (accepted residual risk; recorded, not asserted)
  'residual: a 64,000-character mixed-direction paragraph': () => times('aא', 32_000) + '\n',
  'residual: one 32,000-character Arabic word': () => times('بسم', 10_667) + '\n',
  'residual: a 32,000-character Thai run': () => times('สวัสดีครับ', 3_200) + '\n',
} as const;
type Name = keyof typeof INPUTS;

let context: BrowserContext;
let page: Page;
let served: Served;
let seen: Seen;
let current = '';
// R120's exactness tests compare what Chromium draws with the Worker's weight of the document. Review threads on the file add
// earmarks and highlights that the weight does not count (Task 20), so those tests open the file with no threads.
let noThreads = false;

/**
 * Runs `fn` with the PR loaded afresh with no review threads. The file and list addresses differ only in their hash, so the
 * app keeps the PR's data between them: a full load (from a blank page) is what makes it ask for the threads again.
 */
async function withoutThreads(fn: () => Promise<void>): Promise<void> {
  noThreads = true;
  await page.goto('about:blank');
  try {
    await fn();
  } finally {
    noThreads = false;
    await page.goto('about:blank');
  }
}
let theBrowser: Browser;
const results: Array<{ input: string; phase: string; longTaskMs: number; loafMs: number; heartbeatMs: number; shown: string }> = [];

test.describe.configure({ mode: 'serial' });
test.use({ trace: TIMING_TRACE });

test.beforeAll(async ({ browser }) => {
  theBrowser = browser;
  context = await browser.newContext({ baseURL: E2E_APP_ORIGIN });
  page = await context.newPage();
  served = await serveBuilt(context);
  await serveFileText(context, () => current);
  await context.route(`${E2E_APP_ORIGIN}/api/gh/op`, async (route) => {
    let op: unknown;
    try { op = (JSON.parse(route.request().postData() ?? '{}') as { op?: unknown }).op; } catch { op = null; }
    if (!noThreads || op !== 'listThreads') { await route.fallback(); return; }
    const body = { data: { repository: { pullRequest: { reviewThreads: { pageInfo: { endCursor: null, hasNextPage: false }, nodes: [] } } } } };
    await route.fulfill({ status: 200, headers: { 'content-type': 'application/json', 'X-RMD-Raw': '1' }, body: JSON.stringify(body) });
  });
  seen = await watch(page);
  await watchWorkerWeight(page);
  // Records every long task and every long animation frame (R108d: style, layout and paint included) from the very start
  // (buffered), and the gaps in a 4 ms heartbeat on the main thread (R123: a timer cannot fire while the thread is busy,
  // whatever it is busy with); each phase resets the high-water marks. Chromium delivers a long animation frame's entry
  // when the frame is presented, up to about 3 s after it ends, so an entry that arrives after a reset may belong to the
  // phase before (carried from Task 16: a CJK fence's late frame failed the next test 1 time in 3). Each reset stamps
  // __resetAt, and an entry that started before it is not this phase's; a phase's own late frame is still caught by
  // record()'s now-minus-last-beat term.
  await page.addInitScript(() => {
    const w = window as unknown as { __longest: number; __loaf: number; __gap: number; __beat: number; __resetAt: number; __reset(): void };
    w.__reset = () => {
      w.__resetAt = performance.now();
      w.__longest = 0;
      w.__loaf = 0;
      w.__gap = 0;
      w.__beat = w.__resetAt;
    };
    w.__resetAt = 0;
    w.__longest = 0;
    w.__loaf = 0;
    w.__gap = 0;
    w.__beat = performance.now();
    setInterval(() => {
      const now = performance.now();
      if (now - w.__beat > w.__gap) w.__gap = now - w.__beat;
      w.__beat = now;
    }, 4);
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.startTime >= w.__resetAt && e.duration > w.__longest) w.__longest = e.duration;
    }).observe({ type: 'longtask', buffered: true });
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (e.startTime >= w.__resetAt && e.duration > w.__loaf) w.__loaf = e.duration;
    }).observe({ type: 'long-animation-frame', buffered: true });
  });
  await signIn(page);
  // N7: nothing was blocked while signing in either.
  await nothingBlocked();
});

test.afterAll(async () => {
  console.log(`LONGTASKS ${JSON.stringify(results)}`); // the numbers for the report
  await context.close();
});

test.beforeEach(() => {
  served.reports.length = 0;
  seen.enforced.length = 0;
  seen.reportOnly.length = 0;
  seen.console.length = 0;
});

const resetLongest = () => page.evaluate(() => { (window as unknown as { __reset(): void }).__reset(); });
const shown = async () => ((await page.locator('[data-role="doc-notice"]').count()) > 0 ? 'notice' : 'document');
/**
 * R123: the largest of the longest task, the longest animation frame and the longest heartbeat gap since the last reset.
 * R129: a block that starts after the phase's last await (in the next animation frame, or from a timer) may still be
 * running when this is called, and a read queued behind it used to run before the overdue heartbeat tick and before
 * the observers were told, so it read as nothing. So: first wait in the page for two animation frames and a timer
 * tick (they cannot happen until the thread is free, and the overdue heartbeat tick comes before that timer), then
 * for the observers, and count the time since the last heartbeat as a gap too.
 */
async function record(input: string, phase: string): Promise<number> {
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(done, 10)))));
  await page.waitForTimeout(1000); // long-task and long-animation-frame entries are delivered after they end
  const { lt, loaf, gap } = await page.evaluate(() => {
    const w = window as unknown as { __longest: number; __loaf: number; __gap: number; __beat: number };
    return { lt: Math.round(w.__longest), loaf: Math.round(w.__loaf), gap: Math.round(Math.max(w.__gap, performance.now() - w.__beat)) };
  });
  results.push({ input, phase, longTaskMs: lt, loafMs: loaf, heartbeatMs: gap, shown: await shown() });
  return Math.max(lt, loaf, gap);
}

/**
 * F-14: browser tracing (layoutsDuring) and long-animation-frame entries are Chromium's alone: in Firefox and WebKit
 * playwright-core throws on tracing, and no long-animation-frame entry ever arrives. A test that needs either skips in the
 * other browsers. (The stall limit itself, R123, still holds there: the heartbeat gap works in every browser.)
 */
const CHROMIUM_ONLY = 'needs a Chromium-only measurement (browser tracing or long-animation-frame entries)';

/** Runs `work` under a Chromium trace and gives back how long each full Layout took, longest first (R115). */
async function layoutsDuring(work: () => Promise<unknown>): Promise<number[]> {
  test.skip(theBrowser.browserType().name() !== 'chromium', CHROMIUM_ONLY); // a backstop for a test that forgot its gate
  await theBrowser.startTracing(page, { categories: ['devtools.timeline'] });
  try { await work(); } finally { await page.waitForTimeout(300); }
  const trace = JSON.parse((await theBrowser.stopTracing()).toString('utf8')) as { traceEvents: Array<{ name: string; ph: string; dur?: number }> };
  return trace.traceEvents.filter((e) => e.name === 'Layout' && e.ph === 'X').map((e) => Math.round((e.dur ?? 0) / 1000)).sort((a, b) => b - a);
}
/** The elements and text nodes drawn for the document, the editor's root included (what R111's weight counts). */
const drawnNodes = () => page.evaluate(() => {
  let n = 1;
  const walk = (x: Node) => { for (const c of Array.from(x.childNodes)) { n++; walk(c); } };
  walk(document.querySelector('[data-role="doc-body"] .ProseMirror')!);
  return n;
});
/** How many levels the deepest drawn node sits below the editor's root. */
const drawnDepth = () => page.evaluate(() => {
  let max = 0;
  const walk = (x: Node, d: number) => { if (d > max) max = d; for (const c of Array.from(x.childNodes)) walk(c, d + 1); };
  walk(document.querySelector('[data-role="doc-body"] .ProseMirror')!, 0);
  return max;
});

/**
 * R129: no selection and no focus are left in the page from an earlier test. Built in the page (before R115), the editor
 * was laid out a second time only when the page held no selection; a caret left by an earlier click hid that, and the
 * one-layout guards could not fail. Every open and every trace starts from here.
 */
async function noSelection(): Promise<void> {
  const ranges = await page.evaluate(() => {
    window.getSelection()?.removeAllRanges();
    (document.activeElement as HTMLElement | null)?.blur?.();
    return window.getSelection()?.rangeCount ?? 0;
  });
  expect(ranges).toBe(0);
}

/** Opens the file with `name`'s text: from the PR's file list (so the document view mounts afresh), measuring from there. */
async function open(name: Name, limit = LIMIT_MS): Promise<'document' | 'notice'> {
  current = INPUTS[name]();
  expect(Buffer.byteLength(current, 'utf8')).toBeLessThanOrEqual(1_048_576);
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await noSelection();
  await resetLongest();
  await page.goto(FILE);
  await expect(page.locator('[data-role="doc-body"] .ProseMirror, [data-role="doc-notice"]').first()).toBeVisible({ timeout: 30_000 });
  expect(await record(name, 'open'), `${name}: open`).toBeLessThan(limit);
  return shown();
}

async function toggleTheme(name: Name): Promise<void> {
  for (const t of ['dark', 'light', 'dark']) {
    await resetLongest();
    await page.locator('label.theme select').selectOption(t);
    await expect(page.locator('html')).toHaveAttribute('data-theme', t);
    expect(await record(name, `theme → ${t}`)).toBeLessThan(LIMIT_MS);
  }
}

/** Opens the Source view (or comes back to it), measuring the click. */
async function showSource(name: Name, phase: string, limit = LIMIT_MS): Promise<number> {
  await resetLongest();
  await page.getByRole('button', { name: 'Source', exact: true }).click();
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toBeVisible();
  await expect.poll(() => host.evaluate((h) => !!h.shadowRoot?.querySelector('.cm-editor'))).toBe(true);
  const worst = await record(name, phase);
  expect(worst, `${name}: ${phase}`).toBeLessThan(limit);
  return worst;
}

/** Comes back to the Rendered view, measuring the click. */
async function showRendered(name: Name, phase: string, limit = LIMIT_MS): Promise<number> {
  await resetLongest();
  await page.getByRole('button', { name: 'Rendered', exact: true }).click();
  await expect(page.locator('[data-role="doc-body"] .ProseMirror')).toBeVisible();
  await expect(page.locator('[data-role="source-view"]')).toBeHidden();
  const worst = await record(name, phase);
  expect(worst, `${name}: ${phase}`).toBeLessThan(limit);
  return worst;
}

async function nothingBlocked(): Promise<void> {
  expect(seen.enforced).toEqual([]);
  expect(seen.reportOnly).toEqual([]);
  expect(seen.console).toEqual([]); // N7: page errors and CSP console lines too
  await expectNoReports(page, served);
}

// R129: the measurement itself. A block that starts after the phase's last await, in the next animation frame or from
// a timer a little later, is still running when record() is called; it must be read at its full length.
for (const [how, start] of [
  ['in the next animation frame', 'frame'], ['from a timer 10 ms later', 10], ['from a timer 300 ms later', 300],
] as const) {
  test(`R129: record() sees a 2,000 ms block that starts ${how}, after the phase's last await`, async () => {
    await page.goto(LIST);
    await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
    await resetLongest();
    await page.evaluate((when) => {
      const block = () => { const t0 = performance.now(); while (performance.now() - t0 < 2000) { /* busy */ } };
      if (when === 'frame') requestAnimationFrame(block);
      else setTimeout(block, when);
    }, start);
    const worst = await record('self-test: a 2,000 ms block', how);
    results.pop(); // not a measurement of the app
    expect(worst).toBeGreaterThanOrEqual(1900);
    expect(worst).toBeLessThan(4000);
  });
}

// Carried from Task 16: Chromium delivers a long animation frame's entry when the frame is presented, after it ends. A
// frame that ends just before the next phase's reset used to be charged to that phase (a CJK fence's 3.6 s frame failed
// the next test 1 time in 3). Here the reset runs inside the frame itself, so its entry certainly arrives after the reset.
test('a long animation frame that ended before a reset is not charged to the next phase (late delivery)', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', CHROMIUM_ONLY);
  await page.evaluate(() => {
    const w = window as unknown as { __lateSeen: number };
    w.__lateSeen = 0;
    new PerformanceObserver((list) => { for (const e of list.getEntries()) if (e.duration > w.__lateSeen) w.__lateSeen = e.duration; }).observe({ type: 'long-animation-frame' });
  });
  await resetLongest();
  await page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => {
    const t0 = performance.now();
    while (performance.now() - t0 < 1_700) { /* the previous phase's long frame */ }
    (window as unknown as { __reset(): void }).__reset(); // the next phase starts before the frame is presented
    done();
  })));
  await expect.poll(() => page.evaluate(() => (window as unknown as { __lateSeen: number }).__lateSeen), { timeout: 10_000 }).toBeGreaterThan(1_500); // the entry did arrive
  const charged = await page.evaluate(() => { const w = window as unknown as { __longest: number; __loaf: number }; return Math.max(w.__longest, w.__loaf); });
  expect(charged).toBe(0);
});

test('(1) a 99,990-character single-token ini fence renders as plain code, no long task; then the theme toggles cheaply (5)', async () => {
  await open('one 99,990-character ini token');
  const code = page.locator('[data-role="doc-body"] pre code');
  await expect(code).toHaveCount(1);
  expect(await code.locator('[class^="hljs-"]').count()).toBe(0);
  await toggleTheme('one 99,990-character ini token');
  await nothingBlocked();
});

test('(1) ten such fences (about 1 MB)', async () => {
  await open('ten 99,990-character ini fences');
  await expect(page.locator('[data-role="doc-body"] pre code')).toHaveCount(10);
  await nothingBlocked();
});

test('(2) a <div> with 200,000 distinct attributes shows its source, not a preview', async () => {
  await open('a <div> with 200,000 distinct attributes');
  const chip = page.locator('[data-node="html_block"]');
  await expect(chip).toContainText('Too complex to preview');
  await expect(chip.locator('[data-role="html-preview"]')).toHaveCount(0);
  await nothingBlocked();
});

test('(3) a 150,000-character []( paragraph renders, and Source opens as plain text without a long task', async () => {
  await open('a 150,000-character []( paragraph');
  await showSource('a 150,000-character []( paragraph', 'Source');
  await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
  await nothingBlocked();
});

test('(4) 16,000 "# a" headings render without a long task, with user-content- ids; then the theme toggles cheaply (5)', async () => {
  expect(await open('16,000 "# a" headings')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] h1').first()).toHaveAttribute('id', 'user-content-a');
  await expect(page.locator('[data-role="doc-body"] h1').nth(1)).toHaveAttribute('id', 'user-content-a-1');
  await toggleTheme('16,000 "# a" headings');
  await nothingBlocked();
});

// R101/R111: highlighting is marks within the range and drawn-element budgets; no document-wide DecorationSet.
for (const name of [
  'ten dense R fences + 10,000 paragraphs', 'ten dense R fences + 20,000 paragraphs', 'ten dense R fences + 40,000 empty fences', '40,000 one-line R fences',
  'ten dense JS fences + 32,000 paragraphs', '20,000 json fences of 1,1,1,1,1', '60,000 one-character js fences', '24,999 one-character js fences',
] as const) {
  test(`R101/R111: ${name}`, async () => {
    const what = await open(name);
    if (what === 'document') {
      const ranges = await page.locator('[data-role="doc-body"] pre code span[class^="hljs-"]').count();
      expect(ranges).toBeLessThanOrEqual(30_000);
    }
    await nothingBlocked();
  });
}

// R101/R111: heading ids are attributes; documents over 50,000 drawn elements get the notice. F-52 (R270): it says the
// file is too long to show, since the draw budget is a limit on length. R122: the parse timer is sized by bytes, and empty
// headings are the densest blocks per byte. Timed with the Worker's parser on the dev machine, 48,000 "# a" headings take
// 1.5–1.9 s against their 2,375 ms timer and 120,000 "#" 1.5–2.0 s against 2,469 ms, so on a slower machine (CI) the timer
// can answer first; the notice is then R122's ("too complicated", with "Try again"), which is right for that path. For
// those two the words must match the path the app took; the others parse in 0.6–1.3 s against 2.2–2.3 s.
const NEAR_PARSE_TIMER: ReadonlySet<string> = new Set(['48,000 "# a" headings', '120,000 "#" headings']);
for (const [name, want] of [
  ['24,000 "# a" headings', 'document'], ['40,000 "#" headings', 'notice'], ['48,000 "# a" headings', 'notice'], ['80,000 "#" headings', 'notice'], ['120,000 "#" headings', 'notice'],
] as const) {
  test(`R101/R111: ${name} → ${want}`, async () => {
    expect(await open(name)).toBe(want);
    if (want === 'notice') {
      const notice = page.locator('[data-role="doc-notice"]');
      const timedOut = NEAR_PARSE_TIMER.has(name) && (await notice.getByRole('button', { name: 'Try again' }).count()) > 0;
      await expect(notice).toContainText(timedOut ? 'This file is too complicated to show here.' : 'This file is too long to show here.');
    }
    await nothingBlocked();
  });
}

// R111: the heaviest kinds right at the budget draw in under 1,000 ms (long task and long animation frame); one over is the notice.
for (const [name, selector, count] of [
  ['at budget: 7,142 math chips', '[data-node="math_block"]', 7_142],
  ['at budget: 5,566 Mermaid fences', '[data-node="mermaid"]', 5_566],
  ['at budget: 5,555 raw HTML chips', '[data-node="html_block"]', 5_555],
  ['at budget: 2,700 previewed raw HTML blocks', '[data-node="html_block"]', 2_700],
  ['at budget: 12,499 highlighted js fences', 'pre code span[class^="hljs-"]', 12_499],
  ['at budget: 24,999 "#" headings', 'h1', 24_999],
  ['at budget: a table of 7,140 rows', 'tr', 7_141],
  ['at budget: a one-row table of 8,332 columns', 'th', 8_332],
] as const) {
  test(`R111: ${name} draws in under ${AT_BUDGET_LIMIT_MS} ms`, async () => {
    expect(await open(name, budget(AT_BUDGET_LIMIT_MS))).toBe('document');
    await expect(page.locator(`[data-role="doc-body"] ${selector}`)).toHaveCount(count);
    await nothingBlocked();
  });
}

for (const name of ['over budget: 7,143 math chips', 'over budget: 5,567 Mermaid fences', 'over budget: 25,000 "#" headings'] as const) {
  test(`R111: ${name} → notice`, async () => {
    expect(await open(name)).toBe('notice');
    await nothingBlocked();
  });
}

// node-budget #2, #4, protocol #0: chips weigh what they draw, and nesting is capped, so these are the notice. F-52 (R270):
// over the drawn-element budget it says the file is too long to show; nested too deep, too complicated.
for (const [name, words] of [
  ['49,999 <br> blocks', 'too long'], ['20,000 <!A> blocks', 'too long'], ['40,000 math blocks', 'too long'], ['49,999 math blocks', 'too long'],
  ['59,999 empty fences', 'too long'], ['40,000 Mermaid fences', 'too long'], ['a 16,665-column one-row table', 'too long'],
  ['100 nested lists', 'too complicated'], ['200 nested quotes', 'too complicated'],
] as const) {
  test(`R111: ${name} → notice`, async () => {
    expect(await open(name)).toBe('notice');
    await expect(page.locator('[data-role="doc-notice"]')).toContainText(`This file is ${words} to show here.`);
    await nothingBlocked();
  });
}

// node-budget #1, R110: marquee, audio and video are not drawn; large blocks are not cleared at all.
for (const name of ['one block of 600 <marquee>', 'one block of 1,995 <marquee>', 'five blocks of 1,995 <marquee>', 'one block of 1,995 <audio controls>', 'one block of 1,995 <video controls>'] as const) {
  test(`R110: ${name}: nothing GitHub would not draw`, async () => {
    expect(await open(name)).toBe('document');
    await expect(page.locator('[data-role="doc-body"] marquee, [data-role="doc-body"] audio, [data-role="doc-body"] video')).toHaveCount(0);
    await nothingBlocked();
  });
}

// R103/R110: raw HTML the real HTML algorithm cannot build within the limits, or that names the select family, is shown as its source.
for (const name of [
  'formatting reconstruction 300 x 300', 'four formatting blocks 400 x 400', 'ten blocks hiding a 9,982-attribute tag in a comment',
  'ten <body> attribute-merging blocks', 'ten blocks of nested unknown elements', 'the 300 x 300 formatting block inside <select>', 'a <select><div> with 120,000 attributes',
  'a 40 KB dir=auto block of comments', 'an 80 KB <option> block of comments', 'a 213 KB dir=auto block without comments',
] as const) {
  test(`R103/R110: ${name} → source, no preview`, async () => {
    expect(await open(name)).toBe('document');
    const chips = page.locator('[data-node="html_block"]');
    expect(await chips.count()).toBeGreaterThan(0);
    await expect(chips.locator('[data-role="html-preview"]')).toHaveCount(0);
    await expect(chips.first()).toContainText('Too complex to preview');
    await nothingBlocked();
  });
}

test('R110 (parse5-gate #4): a <frameset> block shows its source; the rest of the document is drawn', async () => {
  expect(await open('a <frameset> block')).toBe('document');
  const chip = page.locator('[data-node="html_block"]');
  await expect(chip).toContainText('Too complex to preview');
  await expect(page.locator('[data-role="doc-body"]')).toContainText('More text after.');
  await nothingBlocked();
});

// R105/R112: the Source view parses exactly what was cleared; toggles and scrolling never parse again.
for (const name of [
  'mixed endings: indented code, a lone CR, then 150,000 characters of [](', 'mixed endings: a ~~~ fence closed on a lone-CR line, then []( ', 'mixed endings, 300,000 characters',
  'two byte-order marks, an unclosed fence, then 60,000 characters of [](', 'two byte-order marks, an indented line, then 60,000 characters of [](',
  'two byte-order marks, a CRLF README, then 90,000 characters of [](',
] as const) {
  test(`R105/R112: ${name}: Source opens without a long task`, async () => {
    if ((await open(name)) === 'document') {
      await showSource(name, 'Source');
      await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
    }
    await nothingBlocked();
  });
}

test('R105: a 40,000-character []( paragraph: Source, Rendered, Source, Rendered, Source, each without a long task, one view', async () => {
  const name = 'a 40,000-character []( paragraph';
  await open(name);
  await showSource(name, 'Source 1');
  const first = await page.locator('[data-role="source-view"]').elementHandle();
  for (const n of [2, 3]) {
    await resetLongest();
    await page.getByRole('button', { name: 'Rendered', exact: true }).click();
    await expect(page.locator('[data-role="source-view"]')).toBeHidden();
    expect(await record(name, `Rendered ${n - 1}`)).toBeLessThan(LIMIT_MS);
    await showSource(name, `Source ${n}`);
  }
  expect(await page.locator('[data-role="source-view"]').evaluate((h, f) => h === f, first)).toBe(true);
  await nothingBlocked();
});

// R122: this one paragraph used to cost the Markdown parser about 0.25 s or about 2.5 s for the same text, at random
// (micromark merged its text tokens with one array splice per line, and V8 moves an old array's entries ten times
// slower), so the parse timer refused it in some opens and not in others. The parser no longer splices to merge
// text tokens (src/doc/linear-text.ts), the Worker parses once, and the timer is sized to the file (2,312 ms here).
// Ten opens, ten documents.
for (let run = 1; run <= 10; run++) {
  test(`R109/R122 (source #1, regression #2): a 160 KB paragraph of 16,000 lines, run ${run} of 10: the document, never the notice, never a long task`, async () => {
    const name = 'a 160 KB paragraph of 16,000 short lines';
    const what = await open(name);
    results[results.length - 1]!.phase = `open (run ${run})`;
    expect(what).toBe('document');
    await showSource(name, `Source (run ${run})`);
    // one unbroken run of 160,000 characters: the Worker answers "plain" without building the Markdown state (R121)
    await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
    await nothingBlocked();
  });
}

test('R122: a parse that runs out of time shows the notice with "Try again" and "Show the source"; trying again guards the file afresh', async () => {
  // Some paragraphs still take the parser this long (thousands of emphasis or strikethrough pairs, or of stray `]`, in
  // one paragraph: micromark's remaining quadratic work, see src/doc/linear-text.ts), but not reliably on every machine.
  // So the Worker's 'parsed' answer is held back in the page instead: the page's own timer (2,000 ms for this small
  // file) is what answers.
  const name = 'a file whose parse never answers';
  current = INPUTS[name]();
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await page.evaluate(() => {
    const w = window as unknown as { __RealWorker?: typeof Worker; __held: number };
    w.__held = 0;
    w.__RealWorker ??= Worker;
    const Real = w.__RealWorker;
    // The first Worker made from here on never delivers 'parsed'; later ones are untouched.
    window.Worker = new Proxy(Real, {
      construct(target, args) {
        const worker = new target(...(args as ConstructorParameters<typeof Worker>));
        if (w.__held++ > 0) return worker;
        let handler: ((e: MessageEvent) => void) | null = null;
        Object.defineProperty(worker, 'onmessage', {
          configurable: true,
          get: () => handler,
          set: (h: ((e: MessageEvent) => void) | null) => { handler = h; },
        });
        worker.addEventListener('message', (e) => { if ((e.data as { type?: string } | null)?.type === 'ready') handler?.(e); });
        return worker;
      },
    });
  });
  await resetLongest();
  // A hash change keeps the page (and the stand-in above); the document view mounts afresh.
  await page.evaluate((file) => { window.location.hash = file.slice(2); }, FILE);
  const notice = page.locator('[data-role="doc-notice"]');
  await expect(notice).toBeVisible({ timeout: 10_000 });
  expect(await record(name, 'open (timeout)')).toBeLessThan(LIMIT_MS);
  await expect(notice.getByRole('button', { name: 'Show the source' })).toBeVisible();
  await resetLongest();
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect(page.locator('[data-role="doc-body"] .ProseMirror')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-role="doc-body"] p')).toHaveText('Try me again.');
  expect(await record(name, 'Try again')).toBeLessThan(LIMIT_MS);
  await page.evaluate(() => { const w = window as unknown as { __RealWorker: typeof Worker }; window.Worker = w.__RealWorker; });
  await nothingBlocked();
});

// R121 (source #3): the input must clear the Worker's 150 ms Source syntax check (SOURCE_SYNTAX_BUDGET_MS) on any machine
// the suite runs on, or the app rightly opens it as plain text. Each open checks it in a fresh Worker, so cold. Timed cold
// with the Worker's code on the dev machine, 1,400 of these paragraphs take about 72 ms (and went over 150 ms once on CI)
// and 500 about 43 ms, like the token-cap inputs, which clear it on CI every time. 1,000 lines are still far taller than
// the window, so the scroll to the end still draws lines that were not drawn at the open.
test('R121 (source #3): 500 paragraphs of inline Markdown: Source has syntax, scrolls to the end with tokens drawn, and toggles, all without a long task', async () => {
  const name = '500 paragraphs of inline Markdown';
  expect(await open(name)).toBe('document');
  await showSource(name, 'Source');
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toHaveAttribute('data-syntax', 'markdown');
  const tokens = () => host.evaluate((h) => h.shadowRoot!.querySelectorAll('.cm-line span:not(.rmd-hl)').length);
  expect(await tokens()).toBeGreaterThan(20);
  await resetLongest();
  // The Source view grows to its full height, so the page is what scrolls.
  const before = await page.evaluate(() => window.scrollY);
  for (let i = 0; i < 12; i++) {
    await page.evaluate(() => window.scrollBy(0, 30_000));
    await page.waitForTimeout(100);
  }
  const after = await page.evaluate(() => ({ y: window.scrollY, max: document.scrollingElement!.scrollHeight - window.innerHeight }));
  expect(after.y).toBeGreaterThan(before + 10_000);
  expect(after.y).toBeGreaterThanOrEqual(after.max - 2);
  expect(await record(name, 'scroll')).toBeLessThan(LIMIT_MS);
  // the lines now on screen are the last ones, and they are drawn with their tokens
  expect(await host.evaluate((h) => Array.from(h.shadowRoot!.querySelectorAll('.cm-lineNumbers .cm-gutterElement'), (e) => e.textContent).includes('999'))).toBe(true);
  expect(await tokens()).toBeGreaterThan(20);
  for (const n of [1, 2]) {
    await resetLongest();
    await page.getByRole('button', { name: 'Rendered', exact: true }).click();
    expect(await record(name, `Rendered ${n}`)).toBeLessThan(LIMIT_MS);
    await showSource(name, `Source ${n + 1}`);
  }
  await nothingBlocked();
});

test('F-50: a design file with an 80-row table, a 200-item numbered list and a 250-line fence: Source has syntax, without a long task', async () => {
  const name = 'a design file with an 80-row table, a 200-item numbered list and a 250-line fence';
  expect(await open(name)).toBe('document');
  await showSource(name, 'Source');
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toHaveAttribute('data-syntax', 'markdown');
  expect(await host.evaluate((h) => h.shadowRoot!.querySelectorAll('.cm-line span:not(.rmd-hl)').length)).toBeGreaterThan(20);
  await nothingBlocked();
});

// R126: these lines are cleared by the paragraph check (every `- ` line starts a new run), and drew 239,000 token
// elements in the first Source view: 2.0–3.5 s, and 1.6–2.6 s for every later return to it. The Worker now counts the
// syntax nodes per window of lines, so they open as plain text; and a view that is put away keeps its layout.
for (const name of ['60 lines of 797 empty links (239 KB)', '76 lines of 649 links inside $$ (296 KB)'] as const) {
  test(`R126: ${name}: the first Source view and two later returns to it stay under the bar, as plain text`, async () => {
    expect(await open(name)).toBe('document');
    const host = page.locator('[data-role="source-view"]');
    const times = [await showSource(name, 'Source 1')];
    await expect(host).toHaveAttribute('data-syntax', 'plain');
    expect(await host.evaluate((h) => h.shadowRoot!.querySelectorAll('.cm-line span:not(.rmd-hl)').length)).toBe(0);
    for (const n of [2, 3]) {
      times.push(await showRendered(name, `Rendered ${n - 1}`));
      times.push(await showSource(name, `Source ${n}`));
    }
    console.log(`SOURCE-TOKENS ${name}: ${JSON.stringify(times)}`);
    await nothingBlocked();
  });
}

// R126: the densest windows the cap admits (49,000 and 47,860 of 50,000 syntax nodes), on a screen tall enough to draw
// every line of them, keep their syntax; the first Source view and every return to it take a third of the bar at most.
for (const name of ['at the Source token cap: 250 lines of 32 empty links', 'at the Source token cap: 10 lines of 797 empty links'] as const) {
  test(`R126: ${name}: Markdown syntax, drawn in under ${SOURCE_LIMIT_MS} ms, first and on every return`, async () => {
    await page.setViewportSize({ width: 1280, height: 2160 });
    try {
      expect(await open(name)).toBe('document');
      const host = page.locator('[data-role="source-view"]');
      const times = [await showSource(name, 'Source 1', budget(SOURCE_LIMIT_MS))];
      await expect(host).toHaveAttribute('data-syntax', 'markdown');
      const drawn = await host.evaluate((h) => ({ lines: h.shadowRoot!.querySelectorAll('.cm-line').length, tokens: h.shadowRoot!.querySelectorAll('.cm-line span:not(.rmd-hl)').length }));
      expect(drawn.tokens).toBeGreaterThan(15_000);
      for (const n of [2, 3]) {
        times.push(await showRendered(name, `Rendered ${n - 1}`, budget(SOURCE_LIMIT_MS)));
        times.push(await showSource(name, `Source ${n}`, budget(SOURCE_LIMIT_MS)));
      }
      console.log(`SOURCE-TOKENS ${name}: ${JSON.stringify(times)}, drew ${JSON.stringify(drawn)}`);
    } finally {
      await page.setViewportSize({ width: 1280, height: 720 });
    }
    await nothingBlocked();
  });
}

test('R112/R121 (protocol #2, source #0): a slow highlighter costs nothing else, and the blocks it finished keep their colours', async () => {
  const name = 'a JS fence, then C fences that are slow to highlight';
  expect(await open(name)).toBe('document');
  // the JS fence was planned before the slow C fences; its tokens survive whatever those cost
  expect(await page.locator('[data-role="doc-body"] pre[data-lang="js"] span[class^="hljs-"]').count()).toBeGreaterThan(0);
  await showSource(name, 'Source');
  // R129 (source #0's own input): the README around the slow fences keeps its previews
  const readme = 'a README whose C fences are slow to highlight';
  expect(await open(readme)).toBe('document');
  expect(await page.locator('[data-role="html-preview"]').count()).toBe(3);
  await showSource(readme, 'Source');
  await nothingBlocked();
});

test('R121 (source #1): a README with a 60 KB []( paragraph still gets its previews and its highlighting; Source opens as plain text', async () => {
  const name = 'a README with a 60 KB []( paragraph';
  expect(await open(name)).toBe('document');
  await expect(page.locator('[data-role="html-preview"]').first()).toBeVisible();
  expect(await page.locator('[data-role="html-preview"]').count()).toBe(3); // the centred logo, and the two halves of the <details> block
  expect(await page.locator('[data-role="doc-body"] pre[data-lang="js"] span[class^="hljs-"]').count()).toBeGreaterThan(0);
  await showSource(name, 'Source');
  await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
  await nothingBlocked();
});

test('protocol #1: a 400 KB changelog renders without a long task; a 780 KB one is over the drawn-element budget', async () => {
  expect(await open('a 400 KB changelog')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] h2').first()).toBeVisible();
  expect(await open('a 780 KB changelog')).toBe('notice');
  await nothingBlocked();
});

test('R114: a 750 KB changelog shows the notice; "Show the source" opens a readable, scrollable plain-text view; the open and the scroll stay under the bar', async () => {
  const name = 'a 750 KB changelog';
  expect(await open(name)).toBe('notice');
  const notice = page.locator('[data-role="doc-notice"]');
  // F-52 (R270): over the drawn-element budget (52,393), so too long to show, not too complicated
  await expect(notice).toContainText('This file is too long to show here.');
  await expect(notice.getByRole('link', { name: 'Open it on GitHub' })).toBeVisible();
  await expect(notice.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await resetLongest();
  await notice.getByRole('button', { name: 'Show the source' }).click();
  const host = page.locator('[data-role="source-view"]');
  await expect(host).toBeVisible();
  await expect(host).toHaveAttribute('data-syntax', 'plain');
  const text = () => host.evaluate((h) => h.shadowRoot!.querySelector('.cm-content')!.textContent ?? '');
  await expect.poll(text).toContain('# Changelog');
  expect(await record(name, 'Show the source')).toBeLessThan(LIMIT_MS);
  // CodeMirror draws only the lines near the screen, however long the file is
  expect(await host.evaluate((h) => h.shadowRoot!.querySelectorAll('.cm-line').length)).toBeLessThan(500);
  await resetLongest();
  for (let i = 0; i < 12; i++) {
    await page.evaluate(() => window.scrollBy(0, 40_000));
    await page.waitForTimeout(100);
  }
  await page.evaluate(() => window.scrollTo(0, document.scrollingElement!.scrollHeight));
  await page.waitForTimeout(200);
  expect(await record(name, 'scroll')).toBeLessThan(LIMIT_MS);
  const lines = current.split('\n');
  expect(await text()).toContain(lines[lines.length - 3]!.slice(0, 40));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(100_000);
  await nothingBlocked();
});

test('R113: a type-fest-style readme and a table of <br> cells render (no false "too complicated")', async () => {
  expect(await open('a type-fest-style readme')).toBe('document');
  expect(await page.locator('[data-role="doc-body"] [data-node="html_block"]').count()).toBeGreaterThan(0);
  expect(await open('a table with <br> cells and a spacer row')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] tr')).toHaveCount(4);
  await nothingBlocked();
});

test('N2: wide and right-to-left previews are clipped to their chip: nothing of them is hit outside it', async () => {
  await open('a wide and a right-to-left raw HTML preview');
  const previews = page.locator('[data-role="html-preview"]');
  await expect(previews).toHaveCount(2);
  const view = page.viewportSize()!;
  for (const i of [0, 1]) {
    const chip = (await page.locator('[data-node="html_block"]').nth(i).boundingBox())!;
    const y = Math.round(chip.y + Math.min(chip.height - 4, 60));
    const outside = [4, Math.max(4, Math.round(chip.x) - 8), Math.min(view.width - 4, Math.round(chip.x + chip.width) + 8), view.width - 4]
      .filter((x) => x < chip.x || x > chip.x + chip.width);
    for (const x of outside) {
      const hit = await page.evaluate(([px, py]) => {
        const el = document.elementFromPoint(px!, py!);
        return el ? { inPreview: !!el.closest('[data-role="html-preview"]'), link: el.closest('a')?.getAttribute('href') ?? null } : null;
      }, [x, y]);
      expect(hit?.inPreview, `chip ${i} at x=${x}`).not.toBe(true);
      expect(hit?.link ?? '', `chip ${i} at x=${x}`).not.toMatch(/evil\.example/);
    }
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(view.width);
  await nothingBlocked();
});

test('R110 (links-sanitizer #0, drops #4): a <nobr> command wraps, and text past the chip edge is reached by scrolling the preview', async () => {
  await open('a <nobr> command and a wide table in previews');
  expect(await page.locator('[data-role="html-preview"] nobr').count()).toBe(0);
  for (const marker of ['NOBR-END', 'WIDE-END']) {
    const hit = await page.evaluate((m) => {
      const preview = [...document.querySelectorAll('[data-role="html-preview"]')].find((p) => p.textContent!.includes(m)) as HTMLElement;
      preview.scrollIntoView({ block: 'center' });
      const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode()) && !node.textContent!.includes(m));
      // Scroll sideways whatever holds the text, up to and including the preview (a table scrolls inside it too).
      for (let el = node!.parentElement; el && preview.contains(el); el = el.parentElement) el.scrollLeft = el.scrollWidth;
      const range = document.createRange();
      const at = node!.textContent!.indexOf(m);
      range.setStart(node!, at);
      range.setEnd(node!, at + m.length);
      const r = range.getBoundingClientRect();
      const box = preview.getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { inside: r.left >= box.left - 1 && r.right <= box.right + 1, hits: !!el && preview.contains(el), pageWidth: document.documentElement.scrollWidth };
    }, marker);
    expect(hit.inside, marker).toBe(true);
    expect(hit.hits, marker).toBe(true);
    expect(hit.pageWidth).toBeLessThanOrEqual(page.viewportSize()!.width);
  }
  await nothingBlocked();
});

test('R110 (links-sanitizer #1, #2): a preview <label for> reaches nothing outside the preview, and a positive tabindex does not take the first Tab', async () => {
  await open('a <label for> and a positive tabindex in previews');
  expect(await page.locator('[data-role="html-preview"] label, [data-role="html-preview"] [tabindex], [data-role="html-preview"] [for]').count()).toBe(0);
  const clicks = await page.evaluate(() => {
    const b = document.createElement('button');
    b.id = 'rmd-e2e-target';
    b.textContent = 'stand-in review action';
    (window as unknown as { __clicks: number }).__clicks = 0;
    b.addEventListener('click', () => { (window as unknown as { __clicks: number }).__clicks++; });
    document.body.append(b);
    return 0;
  });
  const name = 'a <label for> and a positive tabindex in previews';
  await resetLongest();
  await page.locator('[data-role="html-preview"] h2').click();
  expect(await record(name, 'click in a preview')).toBeLessThan(LIMIT_MS);
  expect(await page.evaluate(() => (window as unknown as { __clicks: number }).__clicks)).toBe(clicks);
  await page.evaluate(() => { document.getElementById('rmd-e2e-target')!.remove(); (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
  await resetLongest();
  await page.keyboard.press('Tab');
  expect(await record(name, 'Tab')).toBeLessThan(LIMIT_MS);
  expect(await page.evaluate(() => !!document.activeElement?.closest('[data-role="html-preview"]'))).toBe(false);
  await nothingBlocked();
});

// R108(c): Chromium's layout of long mixed-direction or unbroken complex-script text costs the same on GitHub's page. The
// numbers are recorded for the report; the page must still show the document or its notice.
for (const name of ['residual: a 64,000-character mixed-direction paragraph', 'residual: one 32,000-character Arabic word', 'residual: a 32,000-character Thai run'] as const) {
  test(`R108(c) ${name} (recorded, not held to the limit)`, async () => {
    expect(['document', 'notice']).toContain(await open(name, Number.POSITIVE_INFINITY));
    await nothingBlocked();
  });
}

// R115: the editor is built off the page and attached once, so the browser lays the document out once. Built in the
// page, the open of this paragraph held two full layouts of about the same length (ProseMirror's selection read, then
// Milkdown moving the view and the observer's selection read). The trace must show one: no second Layout comes near
// the longest.
test('R115: opening the residual mixed-direction paragraph lays the document out once', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', CHROMIUM_ONLY);
  const name = 'residual: a 64,000-character mixed-direction paragraph';
  current = INPUTS[name]();
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await noSelection();
  const layouts = await layoutsDuring(async () => {
    await page.goto(FILE);
    await expect(page.locator('[data-role="doc-body"] .ProseMirror').first()).toBeVisible({ timeout: 60_000 });
    await page.waitForTimeout(500);
  });
  console.log(`LAYOUTS open ${JSON.stringify(layouts.slice(0, 5))}`);
  expect(layouts[0]).toBeGreaterThan(50); // the paragraph's one layout is the long one
  expect(layouts[1] ?? 0, `layouts: ${layouts.slice(0, 5).join(', ')} ms`).toBeLessThan(layouts[0]! / 4);
  // the Source view (CodeMirror builds its own DOM off the page and appends it once) and the toggle back: one layout each at most
  const toSource = await layoutsDuring(async () => {
    await page.getByRole('button', { name: 'Source', exact: true }).click();
    await expect.poll(() => page.locator('[data-role="source-view"]').evaluate((h) => !!h.shadowRoot?.querySelector('.cm-editor'))).toBe(true);
  });
  const toRendered = await layoutsDuring(async () => {
    await page.getByRole('button', { name: 'Rendered', exact: true }).click();
    await expect(page.locator('[data-role="doc-body"] .ProseMirror')).toBeVisible();
  });
  console.log(`LAYOUTS source ${JSON.stringify(toSource.slice(0, 5))} rendered ${JSON.stringify(toRendered.slice(0, 5))}`);
  expect(toSource.filter((ms) => ms > layouts[0]! / 4).length).toBeLessThanOrEqual(1);
  expect(toRendered.filter((ms) => ms > layouts[0]! / 4).length).toBeLessThanOrEqual(1);
  await nothingBlocked();
});

test('R115: after the one attach, a fragment link scrolls to its heading, the diagram falls back to its source and the math chip is drawn', async () => {
  const name = 'links, a heading far below, a diagram and a math chip';
  expect(await open(name)).toBe('document');
  const heading = page.locator('[data-role="doc-body"] h2');
  await expect(heading).not.toBeInViewport();
  await resetLongest();
  // Firefox on CI missed this scroll: ProseMirror's mousedown put the caret in the link with Selection.modify, and Firefox
  // scrolled that caret into view a frame later, after the click had scrolled (one scroll event, back at the link). The
  // click now moves the caret to the heading too (editor.ts). Record what the click did, so a failure says whether the
  // click reached the link and whether the page scrolled and then moved back.
  await page.evaluate(() => {
    const log: string[] = [];
    (window as unknown as { __r115: string[] }).__r115 = log;
    const where = () => `scrollY ${Math.round(scrollY)}, heading top ${Math.round(document.querySelector('[data-role="doc-body"] h2')?.getBoundingClientRect().top ?? NaN)}`;
    for (const type of ['mousedown', 'mouseup', 'click'] as const) {
      document.addEventListener(type, (e) => {
        const t = e.target instanceof Element ? e.target : null;
        log.push(`${type} on ${t ? t.tagName.toLowerCase() : 'text'}${t?.closest('[data-fragment]') ? ' in the link' : ''}${t && !t.isConnected ? ' (detached)' : ''}, ${where()}`);
      }, true);
    }
    let last = -1;
    addEventListener('scroll', () => { if (Math.round(scrollY) !== last && log.length < 40) { last = Math.round(scrollY); log.push(`scroll: ${where()}`); } }, true);
  });
  await page.locator('[data-role="doc-body"] [data-fragment="the-end"]').click();
  try {
    await expect(heading).toBeInViewport();
  } catch (e) {
    const log = await page.evaluate(() => (window as unknown as { __r115: string[] }).__r115.join('\n  '));
    throw new Error(`${(e as Error).message}\nR115 events (first 40):\n  ${log}`, { cause: e });
  }
  expect(await record(name, 'fragment link scroll')).toBeLessThan(LIMIT_MS);
  await expect(page.locator('[data-role="mermaid-fallback"] pre code')).toHaveText('not a Mermaid diagram');
  await expect(page.locator('[data-node="math_block"] pre code')).toContainText('E = mc^2');
  expect(page.url()).toContain('file=docs%2Fspec.md'); // the click scrolled; it did not navigate
  // focus and selection still work in the attached editor
  await resetLongest();
  await page.locator('[data-role="doc-body"] p').last().click();
  expect(await record(name, 'click in a paragraph')).toBeLessThan(LIMIT_MS);
  expect(await page.evaluate(() => { const s = window.getSelection(); return !!s && s.rangeCount > 0 && !!s.anchorNode?.parentElement?.closest('.ProseMirror'); })).toBe(true);
  await nothingBlocked();
});

/**
 * Opens `name` under a trace: how long each Layout took (longest first) and the worst of the three R123 measurements.
 * For inputs whose one layout is GitHub's cost too (R108(c)): the open is not held to the limit, but it must be one
 * layout, and the page must be blocked for no longer than that layout takes (plus a little for the rest of the frame).
 */
async function openLaidOutOnce(name: Name): Promise<{ layouts: number[]; worst: number }> {
  current = INPUTS[name]();
  await page.goto(LIST);
  await expect(page.getByRole('link', { name: /docs\/spec\.md/ })).toBeVisible();
  await noSelection();
  await resetLongest();
  const layouts = await layoutsDuring(async () => {
    await page.goto(FILE);
    await expect(page.locator('[data-role="doc-body"] .ProseMirror').first()).toBeVisible({ timeout: 120_000 });
    await page.waitForTimeout(500);
  });
  const worst = await record(name, 'open');
  console.log(`LAYOUTS ${name}: ${JSON.stringify(layouts.slice(0, 5))}, blocked ${worst} ms`);
  expect(layouts[1] ?? 0, `layouts: ${layouts.slice(0, 5).join(', ')} ms`).toBeLessThan(Math.max(budget(50), layouts[0]! / 4));
  expect(worst).toBeLessThan(layouts[0]! * 1.25 + budget(250));
  return { layouts, worst };
}

/**
 * R126: Rendered → Source → Rendered on an input whose open is one long layout (a ruled exception). The view that is
 * put away keeps its layout, so each switch must cost no more than the limit R126 sets for these inputs: one layout of
 * at most the open's (`layoutMs`) plus 25% plus 250 ms. (With `hidden`, coming back cost the whole layout again, and
 * for the CJK fence several times that.) The numbers are printed for the report.
 */
async function roundTrip(name: Name, layoutMs: number): Promise<void> {
  const limit = layoutMs * 1.25 + budget(250);
  const toSource = await showSource(name, 'Source', limit);
  const back = await showRendered(name, 'Rendered', limit);
  console.log(`ROUNDTRIP ${name}: open layout ${layoutMs} ms, Source ${toSource} ms, Rendered ${back} ms`);
  // far below one layout: the kept layout was reused
  expect(back).toBeLessThan(Math.max(budget(250), layoutMs / 2));
}

// R115: a block GitHub draws under the bar. With two layouts it took 2.2–2.9 s; one layout is GitHub's own cost.
test('R115: a 750-cell colspan table is previewed within the bar', async () => {
  expect(await open('a 750-cell colspan table')).toBe('document');
  await expect(page.locator('[data-role="html-preview"] td')).toHaveCount(750);
  await nothingBlocked();
});

// R108(c): one layout of these is GitHub's cost too (it draws the same table and the same <pre>), and for both that one
// layout is close to the limit by itself. Recorded; each must be one layout, with nothing added on top of it.
test('R115/R126: an 850-cell colspan table is laid out once (recorded, not held to the limit); Source and back cost no second layout', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', CHROMIUM_ONLY);
  const name = 'an 850-cell colspan table';
  const { layouts } = await openLaidOutOnce(name);
  await expect(page.locator('[data-role="html-preview"] td')).toHaveCount(850);
  await roundTrip(name, layouts[0]!);
  await nothingBlocked();
});

test('R115/R126: a 400 KB single-line CJK fence is laid out once (recorded, not held to the limit); Source and back cost no second layout', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', CHROMIUM_ONLY);
  const name = 'a 400 KB single-line CJK fence';
  const { layouts } = await openLaidOutOnce(name);
  await expect(page.locator('[data-role="doc-body"] pre code')).toHaveCount(1);
  await roundTrip(name, layouts[0]!);
  await nothingBlocked();
});

// R116: a reference definition's address or title is copied into every use, so these documents carry 131 MiB, 203 MiB
// and 1 GiB of attribute text: over the 4 MiB the Worker will send. Each is the notice, at once, with the source on
// offer. (Resolving the address once per use, on the page, took 3.5–8 s for the first two.)
for (const name of ['one 8 KB relative path used 16,000 times', 'two 8 KB relative paths used 24,800 times', 'a 64,000-character title used 16,000 times'] as const) {
  test(`R116: ${name}: too much attribute text, so the notice, at once`, async () => {
    expect(await open(name)).toBe('notice');
    await expect(page.locator('[data-role="doc-notice"]')).toContainText('too complicated');
    await expect(page.locator('[data-role="doc-notice"]').getByRole('button', { name: 'Show the source' })).toBeVisible();
    await nothingBlocked();
  });
}

// R116: under that cap, each distinct address is resolved once, so a document costs what its elements cost.
for (const [name, links, href] of [
  ['one 8 KB relative path used 500 times', 500, /^https:\/\/github\.com\/acme\/docs\/blob\/[0-9a-f]+\/a\/a\/.*\/z\.md$/],
  ['one short relative path used 16,000 times', 16_000, /^https:\/\/github\.com\/acme\/docs\/blob\/[0-9a-f]+\/guides\/getting-started\/installation\.md#requirements$/],
] as const) {
  test(`R116: ${name}: every use is a link to the same place, within the bar`, async () => {
    expect(await open(name)).toBe('document');
    const a = page.locator('[data-role="doc-body"] a');
    await expect(a).toHaveCount(links);
    expect(await a.first().getAttribute('href')).toMatch(href);
    expect(await a.evaluateAll((all) => new Set(all.map((x) => x.getAttribute('href'))).size)).toBe(1);
    await nothingBlocked();
  });
}

test('R117: no preview silently loses text: each block shows its text, or falls back to its source', async () => {
  const name = 'blocks whose text the sanitizer removes';
  expect(await open(name)).toBe('document');
  const chips = page.locator('[data-node="html_block"]');
  await expect(chips).toHaveCount(LOSSY_BLOCKS.length);
  const seenAs: string[] = [];
  await resetLongest(); // R129: one measurement around every "Show the HTML" opened below
  for (let i = 0; i < LOSSY_BLOCKS.length; i++) {
    const marker = LOSSY_BLOCKS[i]![1];
    const chip = chips.nth(i);
    const preview = chip.locator('[data-role="html-preview"]');
    if ((await preview.count()) > 0) {
      await expect(preview, marker).toContainText(marker);
      seenAs.push('drawn');
    } else {
      await expect(chip.locator('[data-role="html-too-complex"]'), marker).toBeVisible();
      await chip.locator('summary').click();
      await expect(chip.locator('details pre code'), marker).toContainText(marker);
      seenAs.push('source');
    }
  }
  expect(await record(name, 'Show the HTML (each block that fell back)')).toBeLessThan(LIMIT_MS);
  console.log(`LOSSY ${JSON.stringify(seenAs)}`);
  // the partial-hide blocks (a preview that looked complete with a sentence missing) are among those that fall back
  expect(seenAs[15]).toBe('source');
  expect(seenAs[16]).toBe('source');
  expect(seenAs[6]).toBe('source'); // template: never cleared
  await nothingBlocked();
});

// R118: a raw HTML block's source is not drawn until asked for, and then at most 20,000 characters of it.
for (const name of [
  'a 100k mixed-direction HTML comment', 'a heading, then a 100k mixed-direction HTML comment', 'a 100k mixed-direction title attribute',
  'a <select> and a 100k mixed-direction comment', 'a 780 KB CJK title attribute', 'a <select><div> with 120,000 CJK attributes (480 KB)',
] as const) {
  test(`R118: ${name}: nothing of the source is drawn on open; opened, the first 20,000 characters`, async () => {
    expect(await open(name)).toBe('document');
    const chip = page.locator('[data-node="html_block"]').first();
    await expect(chip).toContainText('Too complex to preview');
    await expect(chip.locator('[data-role="html-preview"]')).toHaveCount(0);
    await expect(chip.locator('pre')).toHaveCount(0);
    await resetLongest();
    await chip.locator('summary').click();
    await expect(chip.locator('details pre code')).toBeVisible();
    expect(await record(name, 'Show the HTML')).toBeLessThan(LIMIT_MS);
    expect(await chip.locator('details pre code').evaluate((c) => c.textContent!.length)).toBe(20_000);
    await expect(chip.locator('[data-role="html-source-cut"]')).toContainText('Source view');
    await nothingBlocked();
  });
}

// R119: what GitHub hides is not drawn (it stays in the Source view), and the file is not refused.
test('R119: 16,600 cells beyond a one-column header: a one-column table', async () => {
  expect(await open('16,600 cells beyond a one-column header')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] tr')).toHaveCount(2);
  await expect(page.locator('[data-role="doc-body"] td')).toHaveCount(1);
  await nothingBlocked();
});

test('R119: a 32,000-character mixed-direction excess cell is not drawn', async () => {
  expect(await open('a 32,000-character mixed-direction excess cell')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] td')).toHaveCount(1);
  expect(await page.locator('[data-role="doc-body"]').evaluate((b) => b.textContent!.includes('א'))).toBe(false);
  await showSource('a 32,000-character mixed-direction excess cell', 'Source');
  await nothingBlocked();
});

for (const name of ['an unreferenced mixed-direction footnote definition', 'four unreferenced mixed-direction footnote definitions'] as const) {
  test(`R119: ${name}: not drawn`, async () => {
    expect(await open(name)).toBe('document');
    await expect(page.locator('[data-role="doc-body"] dl')).toHaveCount(0);
    expect(await page.locator('[data-role="doc-body"]').evaluate((b) => b.textContent!.includes('א'))).toBe(false);
    await expect(page.locator('[data-role="doc-body"] p').first()).toHaveText('a');
    await nothingBlocked();
  });
}

test('R119/R120: 88 nested footnote definitions are drawn flat (this crashed the tab)', async () => {
  expect(await open('88 nested footnote definitions')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] dl')).toHaveCount(88);
  await expect(page.locator('[data-role="doc-body"] dl dl')).toHaveCount(0);
  expect(await drawnDepth()).toBeLessThan(10);
  await nothingBlocked();
});

// R120: the weight is what Chromium (and WebKit) draws. Each input is the largest of its shape the budget admits, so the DOM it
// draws must be within the budget and (the weights being exact for these shapes) exactly the weight; one more is the notice.
// Firefox draws one node fewer where a paragraph ends in an inline node other than text: prosemirror-view adds the separator
// image before the trailing break only for Safari and Chrome (addTextblockHacks), so the weight is the larger of the two.
for (const [name, weight, firefox, over] of [
  ['at budget: 16,666 soft line breaks', 49_998, 49_998, 'over budget: 16,667 soft line breaks'],
  ['at budget: 16,665 adjacent inline HTML tags', 49_999, 49_998, 'over budget: 16,666 adjacent inline HTML tags'],
  ['at budget: 9,999 marked inline HTML tags', 49_999, 49_998, 'over budget: 10,000 marked inline HTML tags'],
] as const) {
  test(`R120: ${name}: Chromium draws exactly the ${weight} nodes the Worker counted (Firefox ${firefox}); one more is the notice`, async ({ browserName }) => {
    await withoutThreads(async () => {
      expect(await open(name, budget(AT_BUDGET_LIMIT_MS))).toBe('document');
      const drawn = await drawnNodes();
      expect(drawn).toBeLessThanOrEqual(50_000);
      expect(drawn).toBe(browserName === 'firefox' ? firefox : weight);
      expect(await open(over)).toBe('notice');
      await nothingBlocked();
    });
  });
}

test('R120: an image document draws exactly the 50,000 nodes the Worker counted', async () => {
  await withoutThreads(async () => {
    expect(await open('at budget: an image and 24,997 empty headings', budget(AT_BUDGET_LIMIT_MS))).toBe('document');
    await expect(page.locator('[data-role="doc-body"] [data-node="image"]')).toHaveText('Image not shown: Image');
    expect(await drawnNodes()).toBe(50_000);
    const workerWeight = () => page.evaluate(() => (window as unknown as { __workerWeight: number | null }).__workerWeight);
    expect(await workerWeight()).toBe(50_000);
    expect(await open('over budget: an image and 24,998 empty headings')).toBe('notice');
    expect(await workerWeight()).toBe(50_002);
    await nothingBlocked();
  });
});

// R120: depth is counted in drawn DOM levels, capped at 80 (the e2e browser crashes near 190). At the cap it draws; past it, the notice.
for (const [at, over] of [
  ['at the depth cap: 39 nested lists', 'over the depth cap: 40 nested lists'],
  ['at the depth cap: 78 nested quotes', 'over the depth cap: 79 nested quotes'],
  ['at the depth cap: a footnote definition in 75 nested quotes', 'over the depth cap: a footnote definition in 77 nested quotes'],
] as const) {
  test(`R120: ${at} draws, no deeper than 80 levels; ${over} is the notice`, async () => {
    expect(await open(at)).toBe('document');
    const depth = await drawnDepth();
    expect(depth).toBeLessThanOrEqual(80);
    expect(depth).toBeGreaterThanOrEqual(78);
    expect(await open(over)).toBe('notice');
    await nothingBlocked();
  });
}

test('minor: aligned columns are aligned by the stylesheet (no inline style, nothing blocked)', async () => {
  expect(await open('an aligned table')).toBe('document');
  const align = await page.locator('[data-role="doc-body"] td').evaluateAll((cells) => cells.map((c) => getComputedStyle(c).textAlign));
  expect(align).toEqual(['left', 'center', 'right']);
  expect(await page.locator('[data-role="doc-body"] [style]').count()).toBe(0);
  await nothingBlocked();
});

test('minor (allowlist #4): a six-digit list marker is wholly inside the preview box', async () => {
  expect(await open('a six-digit list start in a preview')).toBe('document');
  const fits = await page.evaluate(() => {
    const box = document.querySelector('[data-role="html-preview"]')!.getBoundingClientRect();
    const li = document.querySelector('[data-role="html-preview"] li')!;
    const marker = li.getBoundingClientRect();
    // with the marker inside the item, the item's box holds the marker: it must start inside the preview, and its text must follow the number
    const range = document.createRange();
    range.selectNodeContents(li);
    const text = range.getBoundingClientRect();
    return { inside: marker.left >= box.left, textAfterMarker: text.left - marker.left, position: getComputedStyle(li).listStylePosition };
  });
  expect(fits.inside).toBe(true);
  expect(fits.position).toBe('inside');
  expect(fits.textAfterMarker).toBeGreaterThan(30); // the six digits take their room inside the item
  await nothingBlocked();
});

// R124: DOMPurify removes an element with an `is` attribute, and elements left in the SVG or MathML namespace, with all
// they hold; when that was only a space, a line break or indentation, the old check (which compared the texts with all
// white space taken out) saw nothing missing. It also removes a title or an image description whose value holds `-->` or
// `]>`. Each block is drawn exactly as written, or not previewed.
test('R124: a preview is drawn exactly as written (white space, titles and image descriptions included), or the block falls back to its source', async () => {
  const name = 'blocks that lose only white space or attribute text';
  expect(await open(name)).toBe('document');
  const chips = page.locator('[data-node="html_block"]');
  await expect(chips).toHaveCount(EXACT_BLOCKS.length);
  const seenAs: string[] = [];
  await resetLongest();
  for (let i = 0; i < EXACT_BLOCKS.length; i++) {
    const { marker, want } = EXACT_BLOCKS[i]!;
    const chip = chips.nth(i);
    const preview = chip.locator('[data-role="html-preview"]');
    if ((await preview.count()) > 0) {
      if ('text' in want) expect(await preview.evaluate((p) => p.textContent), marker).toBe(want.text);
      else expect(await preview.evaluate((p, attr) => p.querySelector(`[${attr}]`)?.getAttribute(attr) ?? null, want.attr), marker).toBe(want.value);
      seenAs.push('drawn');
    } else {
      await expect(chip.locator('[data-role="html-too-complex"]'), marker).toBeVisible();
      await chip.locator('summary').click();
      await expect(chip.locator('details pre code'), marker).toContainText(marker);
      seenAs.push('source');
    }
  }
  expect(await record(name, 'Show the HTML (each block that fell back)')).toBeLessThan(LIMIT_MS);
  console.log(`EXACT ${JSON.stringify(seenAs)}`);
  // the eight blocks DOMPurify would change, and the six clobbering ones (H1-H6), fall back; the two controls are previewed
  expect(seenAs).toEqual([...Array.from({ length: 14 }, () => 'source'), 'drawn', 'drawn']);
  await nothingBlocked();
});

// R125: GitHub (cmark-gfm) keeps one definition per label. Every duplicate used to be drawn: 3.0-3.2 s for these files.
for (const name of ['four duplicate mixed-direction footnote definitions (375 KB)', 'four duplicate definitions under a label in another case (375 KB)'] as const) {
  test(`R125: ${name}: the first definition is drawn, the duplicates are not`, async () => {
    expect(await open(name)).toBe('document');
    await expect(page.locator('[data-role="doc-body"] dl')).toHaveCount(1);
    await expect(page.locator('[data-role="doc-body"] dl')).toContainText('a');
    expect(await page.locator('[data-role="doc-body"]').evaluate((b) => b.textContent!.includes('א'))).toBe(false);
    await showSource(name, 'Source');
    await showRendered(name, 'Rendered');
    await nothingBlocked();
  });
}

// R125: a call in a cell GitHub drops is not a reference, so its definition is not drawn (1.8 s and 3.1 s before).
for (const name of ['a footnote call in an excess table cell (150 KB)', 'four footnote calls in excess table cells (384 KB)'] as const) {
  test(`R125: ${name}: the cell and the definition are not drawn`, async () => {
    expect(await open(name)).toBe('document');
    await expect(page.locator('[data-role="doc-body"] td')).toHaveCount(1);
    await expect(page.locator('[data-role="doc-body"] dl')).toHaveCount(0);
    expect(await page.locator('[data-role="doc-body"]').evaluate((b) => b.textContent!.includes('א'))).toBe(false);
    await showSource(name, 'Source');
    await showRendered(name, 'Rendered');
    await nothingBlocked();
  });
}

test('R125: footnote calls inside image descriptions keep their definitions drawn (inline, reference-style and a linked badge)', async () => {
  expect(await open('footnote calls inside image descriptions')).toBe('document');
  const body = page.locator('[data-role="doc-body"]');
  await expect(body.locator('dl')).toHaveCount(3);
  for (const marker of ['ZQ-IMG1 Source: internal finance data, Q3 2026.', 'ZQ-IMG2 the logo is a trademark.', 'ZQ-IMG3 build status.']) await expect(body, marker).toContainText(marker);
  await nothingBlocked();
});

test('R125: a duplicate definition nested in the first one is the one drawn, as on GitHub', async () => {
  expect(await open('a duplicate footnote definition nested in the first')).toBe('document');
  const body = page.locator('[data-role="doc-body"]');
  await expect(body.locator('dl')).toHaveCount(1);
  await expect(body).toContainText('ZQ-NESTED');
  expect(await body.evaluate((b) => b.textContent!.includes('ZQ-OUTER'))).toBe(false);
  await nothingBlocked();
});

// R127: 3,999 open list levels checked on each of 60,000 empty lines kept the Source check busy for 3.6-6 s, past the
// page's timer, and the file lost its highlighting in every open. A linear check now answers "plain" at once.
for (const [name, previews] of [['3,999 nested list items and 60,000 empty lines inside $$ (68 KB)', 3], ['the same inside front matter', 0]] as const) {
  test(`R127: ${name}: the file keeps its highlighting and its previews; Source opens as plain text`, async () => {
    expect(await open(name)).toBe('document');
    expect(await page.locator('[data-role="doc-body"] pre[data-lang="js"] span[class^="hljs-"]').count()).toBeGreaterThan(0);
    expect(await page.locator('[data-role="html-preview"]').count()).toBe(previews);
    await showSource(name, 'Source');
    await expect(page.locator('[data-role="source-view"]')).toHaveAttribute('data-syntax', 'plain');
    await showRendered(name, 'Rendered');
    await nothingBlocked();
  });
}

// R127: toml (ini) was estimated 3.6-7.2 times too low, so a block started near the deadline ran past the page's timer
// and the small fences after it were never highlighted. Estimated with the slow grammars, a block that does not fit is
// skipped, and what follows is highlighted.
test('R127: toml fences that are slow to highlight cost the fences after them nothing', async () => {
  const name = 'a README, four toml fences that are slow to highlight, then small fences (77 KB)';
  expect(await open(name)).toBe('document');
  const js = page.locator('[data-role="doc-body"] pre[data-lang="js"]');
  await expect(js).toHaveCount(2);
  expect(await js.nth(0).locator('span[class^="hljs-"]').count()).toBeGreaterThan(0);
  expect(await js.nth(1).locator('span[class^="hljs-"]').count()).toBeGreaterThan(0);
  expect(await page.locator('[data-role="doc-body"] pre[data-lang="python"] span[class^="hljs-"]').count()).toBeGreaterThan(0);
  const toml = await page.locator('[data-role="doc-body"] pre[data-lang="toml"]').evaluateAll((all) => all.map((p) => p.querySelectorAll('span[class^="hljs-"]').length > 0));
  console.log(`TOML highlighted ${JSON.stringify(toml)}`);
  expect(toml).toHaveLength(4);
  await expect(page.locator('[data-role="html-preview"]').first()).toBeVisible();
  await nothingBlocked();
});

// R128 (R120): 42 nested <ruby>, each with an annotation, crashed the e2e browser's tab (it renders 44 on a bare page).
// A ruby is counted as five levels of layout, so this block is not previewed; 14 are.
test('R128: 42 nested <ruby> are shown as their source (this crashed the tab); 14 are previewed', async () => {
  expect(await open('42 nested <ruby> with annotations (1 KB)')).toBe('document');
  const chip = page.locator('[data-node="html_block"]');
  await expect(chip).toContainText('Too complex to preview');
  await expect(page.locator('[data-role="doc-body"] ruby')).toHaveCount(0);
  await expect(page.locator('[data-role="doc-body"]')).toContainText('After.');
  expect(await open('14 nested <ruby> with annotations')).toBe('document');
  await expect(page.locator('[data-role="html-preview"] ruby')).toHaveCount(14);
  expect(await drawnDepth()).toBeLessThanOrEqual(80);
  await nothingBlocked();
});

// F-10 (R120): 28 <span><div> pairs, 698 bytes, crashed the e2e browser's tab (30 do on a bare page, where nested divs
// render 180 deep): a block inside an inline element costs Chromium six levels a pair. Such a block counts four more
// layout levels, so this one is not previewed; 12 pairs are.
test('F-10: 28 nested <span><div> pairs are shown as their source (this crashed the tab); 12 are previewed', async () => {
  expect(Buffer.byteLength(INPUTS['28 nested <span><div> pairs (698 bytes)'](), 'utf8')).toBe(698);
  expect(await open('28 nested <span><div> pairs (698 bytes)')).toBe('document');
  const chip = page.locator('[data-node="html_block"]');
  await expect(chip).toContainText('Too complex to preview');
  await expect(page.locator('[data-role="html-preview"]')).toHaveCount(0);
  await expect(page.locator('[data-role="doc-body"]')).toContainText('After.');
  expect(await open('12 nested <span><div> pairs')).toBe('document');
  await expect(page.locator('[data-role="html-preview"] span > div')).toHaveCount(12);
  expect(await drawnDepth()).toBeLessThanOrEqual(80);
  await nothingBlocked();
});

test('R128: 1,900 nested <noscript> at the start of a block are judged on the tree the page builds: source, no preview', async () => {
  const name = '1,900 nested <noscript> at the start of a block';
  expect(await open(name)).toBe('document');
  const chip = page.locator('[data-node="html_block"]').first();
  await expect(chip).toContainText('Too complex to preview');
  await expect(chip.locator('[data-role="html-preview"]')).toHaveCount(0);
  await resetLongest();
  await chip.locator('summary').click();
  await expect(chip.locator('details pre code')).toContainText('ZQ-NS');
  expect(await record(name, 'Show the HTML')).toBeLessThan(LIMIT_MS);
  await nothingBlocked();
});

// R128: fence info, the text on a `$$` line and link addresses merged their tokens with one splice per run, as
// paragraphs did before R122: 128 KiB of a stray `&` next to a reference took the Worker 3.7-4.5 s against a 2,256 ms
// timer, so these files showed the notice. They are documents now.
for (const name of ['a 128 KiB fence info of stray & and references', 'a 128 KiB $$ line of stray & and references', 'a 128 KiB link address of references'] as const) {
  test(`R128: ${name}: the document, not the notice`, async () => {
    expect(await open(name)).toBe('document');
    await nothingBlocked();
  });
}

// R129: inputs the earlier sweeps named that this spec had never opened.
// R292: Firefox builds a cell for every slot these span, rowspan included past the last row; laying them out took its tab
// past 15 GB and stopped CI. Their grid is past the document's table budget, so the block shows its source. One cell
// spanning the whole budget is still previewed, in every browser.
test('R129 (allowlist #1), R292: 624 cells spanning 1,000 columns and 65,534 rows are shown as their source, within the bar', async () => {
  expect(await open('624 cells spanning 1,000 columns and 65,534 rows')).toBe('document');
  await expect(page.locator('[data-node="html_block"]')).toContainText('Too complex to preview');
  await expect(page.locator('[data-role="doc-body"] td')).toHaveCount(0);
  await expect(page.locator('[data-role="doc-body"]')).toContainText('After.');
  await nothingBlocked();
});

test('R292: one cell spanning 1,000 columns and 1,200 rows, the whole table budget, is previewed within the bar', async () => {
  expect(await open('one cell spanning 1,000 columns and 1,200 rows')).toBe('document');
  await expect(page.locator('[data-role="html-preview"] td')).toHaveCount(1);
  await nothingBlocked();
});

// R108(c): one layout of each of these is GitHub's cost too. Recorded; each must be one layout, with nothing on top.
for (const [name, selector, count] of [
  ['a 1,175-cell colspan table', '[data-role="html-preview"] td', 1_175],
  ['a 780 KB single-line CJK fence', '[data-role="doc-body"] pre code', 1],
] as const) {
  test(`R129/R115: ${name} is laid out once (recorded, not held to the limit)`, async ({ browserName }) => {
    test.skip(browserName !== 'chromium', CHROMIUM_ONLY);
    test.setTimeout(240_000);
    await openLaidOutOnce(name);
    await expect(page.locator(selector)).toHaveCount(count);
    await nothingBlocked();
  });
}

test('R129 (weights #0): 14,000 cells beyond a one-column header: a one-column table, within the bar', async () => {
  expect(await open('14,000 cells beyond a one-column header')).toBe('document');
  await expect(page.locator('[data-role="doc-body"] td')).toHaveCount(1);
  await nothingBlocked();
});

for (const name of ['8,332 images, each its own paragraph', '12,000 adjacent footnote references', '3,500 list items, each followed by a paragraph'] as const) {
  test(`R129 (weights #4, #5): ${name}: the document within the budget, or the notice; within the bar either way`, async () => {
    const what = await open(name);
    expect(['document', 'notice']).toContain(what);
    if (what === 'document') expect(await drawnNodes()).toBeLessThanOrEqual(50_000);
    console.log(`SHOWN ${name}: ${what}`);
    await nothingBlocked();
  });
}

// @vitest-environment happy-dom
import { NodeType } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { GuardedText } from '../parse-guard';
import { guarded } from '../test-support/inprocess-worker';
import { createReviewEditor, type MermaidRenderer, type ReviewEditor } from './editor';

const stub: MermaidRenderer = { render: async () => 'error' };
const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

async function open(markdown: string, o: { mermaid?: MermaidRenderer; links?: { owner: string; repo: string; headOid: string; path: string }; html?: boolean[] | null } = {}) {
  const el = document.createElement('div');
  document.body.append(el);
  // What DocumentView does: the guard's answer (the Worker's work done here in-process), then the editor.
  const g = await guarded(markdown);
  const doc = o.html !== undefined ? ({ ...g.doc, html: o.html } as GuardedText) : g.doc;
  const ed = await createReviewEditor(el, { doc, theme: 'light', mermaid: o.mermaid ?? stub, links: o.links });
  opened.push(ed);
  return { el, ed };
}
const SPEC = ['---', 'title: t', '---', '', '# Heading', '', '| a | b |', '| - | - |', '| 1 | 2 |', '', '> [!NOTE]', '> careful', '', '```js', 'const x = 1;', '```', '', '<div onclick="alert(1)" class="x">raw <b>html</b></div>', '', '$$', 'x^2', '$$', '', 'text', ''].join('\n');

/**
 * Replaces URL.createObjectURL and URL.revokeObjectURL. The stand-in is still URL's constructor: happy-dom parses an
 * image's address with it, and an address it cannot parse fails the image, which then shows its placeholder (F-43).
 */
function stubObjectUrls(create: () => string, revoke: (url: string) => void = () => {}): void {
  vi.stubGlobal('URL', class extends URL {
    static override createObjectURL = create;
    static override revokeObjectURL = revoke;
  });
}

describe('createReviewEditor', () => {
  test('renders headings, tables, alert callout, chips and highlighted code; nothing editable, nothing scripted', async () => {
    const { el, ed } = await open(SPEC);
    expect(el.querySelector('h1')?.textContent).toBe('Heading');
    expect(el.querySelector('table th')?.textContent).toBe('a');
    expect(el.querySelector('[data-node="alert"][data-kind="note"]')?.textContent).toContain('careful');
    expect(el.querySelector('[data-node="front_matter"]')?.textContent).toContain('title: t');
    expect(el.querySelector('[data-node="html_block"] [data-role="html-preview"] b')?.textContent).toBe('html');
    expect(el.querySelector('[data-node="math_block"]')?.textContent).toContain('x^2');
    expect(el.querySelector('pre code .hljs-keyword')?.textContent).toBe('const');
    expect(el.querySelector('script')).toBeNull();
    expect(el.querySelector('[onclick],[onerror],[onload]')).toBeNull();
    expect(el.querySelector('[data-role="html-preview"] [class],[data-role="html-preview"] [style]')).toBeNull();
    expect(ed.view.editable).toBe(false);
    expect((el.querySelector('.ProseMirror') as HTMLElement).getAttribute('contenteditable')).toBe('false');
  });

  test('the read-only document is a document named by its file, not a text field (§7.17)', async () => {
    const { el } = await open('# a\n', { links: { owner: 'o', repo: 'r', headOid: 'a'.repeat(40), path: 'docs/spec.md' } });
    const dom = el.querySelector('.ProseMirror')!;
    expect(dom.getAttribute('role')).toBe('document');
    expect(dom.getAttribute('aria-label')).toBe('docs/spec.md');
    expect(dom.getAttribute('contenteditable')).toBe('false');
    const { el: plain } = await open('# b\n');
    expect(plain.querySelector('.ProseMirror')!.getAttribute('aria-label')).toBe('Document');
  });

  test('exposes the document, a source map and decoration/destroy hooks', async () => {
    const { ed } = await open('# a\n\ntext\n');
    expect(ed.doc.childCount).toBe(2);
    expect(ed.sourceMap.blocks.length).toBe(2);
    expect(typeof ed.setDecorations).toBe('function');
    expect(ed.view.state.doc).toBe(ed.doc);
  });

  test('a document that is a lone BOM-prefixed file parses from the text without the mark', async () => {
    const { ed } = await open('﻿# a\n');
    expect(ed.sourceMap.info.bom).toBe(true);
    expect(ed.doc.firstChild?.type.name).toBe('heading');
  });

  test('links: external links get target and rel; relative links open GitHub at the head commit; hostile ones are plain text', async () => {
    const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
    const { el } = await open('[ext](https://example.com/a) [rel](../x.md#h) [frag](#heading) [bad](javascript:alert(1)) <javascript:alert(2)>\n', { links });
    const a = Array.from(el.querySelectorAll('a'));
    expect(a.map((x) => x.textContent)).toEqual(['ext', 'rel', 'frag']);
    expect(a[0]!.getAttribute('href')).toBe('https://example.com/a');
    expect(a[0]!.getAttribute('target')).toBe('_blank');
    expect(a[0]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    expect(a[1]!.getAttribute('href')).toBe(`https://github.com/acme/docs/blob/${'b'.repeat(40)}/x.md#h`);
    expect(a[1]!.getAttribute('target')).toBe('_blank');
    expect(a[1]!.getAttribute('rel')).toBe('noopener noreferrer nofollow');
    // Review Minor 2 / R97: a fragment link has no href at all, so middle-click, Ctrl-click and "copy link" have nothing to open.
    expect(a[2]!.hasAttribute('href')).toBe(false);
    expect(a[2]!.getAttribute('data-fragment')).toBe('heading');
    expect(a[2]!.getAttribute('role')).toBe('link');
    expect(a[2]!.getAttribute('tabindex')).toBe('0');
    expect(a[2]!.hasAttribute('target')).toBe(false);
  });

  test('a route-shaped fragment link [x](#/other/repo/pull/9) carries no address anywhere in the page', async () => {
    const { el } = await open('[x](#/other/repo/pull/9)\n');
    const a = el.querySelector('[data-fragment]')!;
    expect(a.textContent).toBe('x');
    expect(a.hasAttribute('href')).toBe(false);
    expect(el.querySelector('[href*="#/"]')).toBeNull();
    const before = location.href;
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(location.href).toBe(before);
  });

  test('a fragment link scrolls on Enter and on Space too', async () => {
    const { el } = await open('[go](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('[data-fragment]') as HTMLElement;
    for (const key of ['Enter', ' ']) {
      const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      a.dispatchEvent(ev);
      expect(ev.defaultPrevented, key).toBe(true);
    }
    expect(scroll).toHaveBeenCalledTimes(2);
  });

  test('raw HTML previews: relative links go to GitHub at the head commit; route-shaped ones are dropped', async () => {
    const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
    const { el } = await open('<div><a href="other.md">o</a> <a href="/#/attacker/repo/pull/1?file=x.md">r</a></div>\n', { links });
    const a = Array.from(el.querySelectorAll('[data-role="html-preview"] a'));
    expect(a.map((x) => x.getAttribute('href'))).toEqual([`https://github.com/acme/docs/blob/${'b'.repeat(40)}/docs/other.md`, null]);
  });

  test('R103: only blocks the Worker cleared are previewed; the others show their source with a plain note', async () => {
    const many = '<div ' + Array.from({ length: 65 }, (_, i) => `a${i}`).join(' ') + '>hello</div>';
    const deep = '<div>'.repeat(70) + 'deep';
    const { el } = await open(`${many}

text

${deep}

<p><b>fine</b></p>
`);
    const chips = Array.from(el.querySelectorAll('[data-node="html_block"]'));
    expect(chips).toHaveLength(3);
    for (const c of chips.slice(0, 2)) {
      expect(c.querySelector('[data-role="html-preview"]')).toBeNull();
      expect(c.textContent).toContain('Too complex to preview');
      // R118: the source is behind a closed disclosure, not in the page
      expect(c.querySelector('details')!.open).toBe(false);
      expect(c.querySelector('pre')).toBeNull();
    }
    expect(chips[2]!.querySelector('[data-role="html-preview"] b')?.textContent).toBe('fine');
  });

  test("R103: no answer from the Worker, or one that does not match the document's blocks, previews nothing", async () => {
    const md = '<p>a</p>\n\n<p>b</p>\n';
    for (const html of [null, [true], [true, true, true]]) {
      const { el } = await open(md, { html });
      expect(el.querySelectorAll('[data-role="html-preview"]'), JSON.stringify(html)).toHaveLength(0);
      expect(el.querySelectorAll('[data-role="html-too-complex"]')).toHaveLength(2);
    }
    const { el } = await open(md, { html: [false, true] });
    expect(Array.from(el.querySelectorAll('[data-node="html_block"]')).map((c) => !!c.querySelector('[data-role="html-preview"]'))).toEqual([false, true]);
  });

  test('a fragment link scrolls to its heading instead of changing the address', async () => {
    const { el } = await open('[go](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('a') as HTMLElement;
    const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
    a.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(scroll).toHaveBeenCalledOnce();
  });

  // R115 (Firefox on CI): the mousedown leaves the caret in the link, and Firefox can scroll that caret into view at its
  // next frame, after the click has scrolled to the heading, which took the page back to the link. The caret moves to the
  // heading too, so a browser that brings the caret into view brings the heading.
  test('following a fragment link moves the caret to its heading', async () => {
    const { el, ed } = await open('[go](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('[data-fragment]') as HTMLElement;
    document.getSelection()!.collapse(a.firstChild!, 1); // where the mousedown left it
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledOnce();
    expect(ed.view.state.selection.empty).toBe(true);
    expect(ed.view.state.selection.$head.parent.textContent).toBe('Second part');
    expect(target.contains(document.getSelection()!.focusNode)).toBe(true);
  });

  test('a selection the reader made in the link is kept when they follow it, and Enter on the link leaves the caret alone', async () => {
    const { el, ed } = await open('[go there](#second-part)\n\n# First\n\n# Second part\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    const a = el.querySelector('[data-fragment]') as HTMLElement;
    ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.create(ed.view.state.doc, 2, 5)));
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledOnce();
    expect([ed.view.state.selection.from, ed.view.state.selection.to]).toEqual([2, 5]);
    ed.view.dispatch(ed.view.state.tr.setSelection(TextSelection.create(ed.view.state.doc, 3)));
    a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledTimes(2);
    expect(ed.view.state.selection.from).toBe(3);
  });

  test('without an image source, images load nothing and the document never carries their address', async () => {
    const { el } = await open('![alt text](img/a.png "t") ![bad](javascript:alert(1))\n\n<p align="center"><img src="logo.png" alt="Logo"></p>\n');
    expect(el.querySelectorAll('img:not(.ProseMirror-separator)[src]')).toHaveLength(0);
    const ph = el.querySelectorAll('[data-node="image"]');
    expect(ph).toHaveLength(1);
    expect(ph[0]!.textContent).toBe('Image: alt text');
    expect(el.innerHTML).not.toContain('img/a.png');
    expect(el.innerHTML).not.toContain('logo.png');
    expect(el.textContent).toContain('bad');
  });

  describe('Task 17: images load through the editor\'s own loader, lazily', () => {
    const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
    const links = { owner: 'acme', repo: 'docs', headOid: 'b'.repeat(40), path: 'docs/guide.md' };
    const pr = { owner: 'acme', repo: 'docs', number: 1 };
    let visible: ((target?: Element) => void) | null = null;
    let disconnected = 0;
    function fakeIO() {
      const watched = new Set<Element>();
      class IO {
        private readonly cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
          visible = (only) => this.cb(Array.from(watched).filter((target) => only === undefined || target === only)
            .map((target) => ({ target, isIntersecting: true }) as IntersectionObserverEntry), this as never);
        }
        observe(el: Element) { watched.add(el); }
        unobserve(el: Element) { watched.delete(el); }
        disconnect() { watched.clear(); disconnected++; }
      }
      vi.stubGlobal('IntersectionObserver', IO);
      return watched;
    }
    function gateway() {
      const ops: string[] = [];
      const gw = {
        call: vi.fn(async (req: { op: string; vars: Record<string, string> }) => {
          ops.push(`${req.op}:${req.vars.path ?? req.vars.sha ?? ''}`);
          if (req.op === 'resolvePath') return { ok: true, data: { kind: 'file', blobSha: '1'.repeat(40), size: 70 } };
          if (req.op === 'getImageBlob') return { ok: true, data: { base64: PNG, size: 70 } };
          return { ok: false, error: { code: 'invalid', message: 'x' } };
        }),
      };
      return { gw, ops };
    }
    afterEach(() => { vi.unstubAllGlobals(); visible = null; });

    test('nothing is fetched until the image nears the viewport; then a blob: address, and the preview logo too', async () => {
      fakeIO();
      const made: string[] = [];
      const revoked: string[] = [];
      stubObjectUrls(() => { const u = `blob:${location.origin}/${made.length + 1}`; made.push(u); return u; }, (u) => { revoked.push(u); });
      const { gw, ops } = gateway();
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded('![A chart](img/a.png)\n\n<p align="center"><img src="../logo.png" alt="Logo" width="80"></p>\n');
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      expect(ops).toEqual([]);
      visible!();
      await vi.waitFor(() => expect(el.querySelectorAll('img[src^="blob:"]')).toHaveLength(2));
      expect(ops).toEqual(['resolvePath:docs/img/a.png', 'resolvePath:logo.png', 'getImageBlob:' + '1'.repeat(40)]); // one blob SHA, fetched once
      expect(el.querySelector('[data-node="image"] img')?.getAttribute('alt')).toBe('A chart');
      expect(el.querySelector('[data-role="html-preview"] img')?.getAttribute('width')).toBe('80');
      ed.destroy();
      opened.splice(opened.indexOf(ed), 1);
      expect(revoked).toEqual(made);
      expect(disconnected).toBeGreaterThan(0);
    });

    test('the drawn weight is what the Worker counted, before and after images load', async () => {
      fakeIO();
      stubObjectUrls(() => `blob:${location.origin}/x`);
      const { gw, ops } = gateway();
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded('Text ![a](a.png) and ![b](https://example.com/b.png)\n\n![c](c.png)\n\n<div align="center"><picture><source media="(prefers-color-scheme: dark)" srcset="d.png 1x, d2.png 2x"><img src="fallback.png" srcset="l.png 1x, l2.png 2x" alt="L"></picture></div>\n');
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      const count = () => { let n = 1; const walk = (x: Node) => { for (const c of Array.from(x.childNodes)) { n++; walk(c); } }; walk(el.querySelector('.ProseMirror')!); return n; };
      const before = count();
      visible!();
      await vi.waitFor(() => expect(el.querySelectorAll('[data-node="image"] img')).toHaveLength(2));
      await vi.waitFor(() => expect(el.querySelector('[data-node="image"][href="https://example.com/b.png"]')).not.toBeNull());
      await vi.waitFor(() => expect(el.querySelector('[data-role="html-preview"] img')?.getAttribute('src')).toMatch(/^blob:/));
      expect(ops.filter((op) => op.startsWith('resolvePath:')).sort()).toEqual([
        'resolvePath:docs/a.png', 'resolvePath:docs/c.png', 'resolvePath:docs/d.png', 'resolvePath:docs/l.png',
      ]);
      expect(count()).toBe(before);
      expect(el.querySelector('source')?.getAttribute('srcset')).toMatch(/^blob:/);
    });

    test('redrawing image node views unobserves the replaced Markdown and picture targets', async () => {
      const watched = fakeIO();
      const { gw } = gateway();
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded('![Chart](a.png)\n\n<div><picture><source srcset="dark.png"><img src="light.png"></picture></div>\n');
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      const targets = () => Array.from(el.querySelectorAll('[data-node="image"], picture img'));
      const replaced = targets();
      expect(replaced).toHaveLength(2);
      expect(watched).toEqual(new Set(replaced));
      ed.view.setProps({ nodeViews: { ...ed.view.props.nodeViews, paragraph: () => {
        const dom = document.createElement('p');
        return { dom, contentDOM: dom };
      } } });
      const current = targets();
      expect(current).toHaveLength(2);
      for (const target of replaced) {
        expect(target.isConnected).toBe(false);
        expect(watched.has(target)).toBe(false);
        visible!(target);
      }
      expect(watched).toEqual(new Set(current));
      expect(gw.call).not.toHaveBeenCalled();
    });

    test('the first visible external image batches the offscreen Markdown and preview images', async () => {
      fakeIO();
      const { gw } = gateway();
      const urls = ['first', 'source', 'fallback', 'later'].map((name) => `https://example.com/${name}.png`);
      const camo = 'https://camo.githubusercontent.com/digest';
      const html = urls.map((url, i) => `<p><img src="${camo}/${i}" data-canonical-src="${url}"></p>`).join('');
      gw.call.mockResolvedValue({ ok: true, data: { html } } as never);
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded(`![First](${urls[0]})\n\n`
        + `<div><picture><source srcset="${urls[1]} 1x, https://example.com/ignored.png 2x"><img src="${urls[2]}" alt="Picture"></picture></div>\n\n`
        + `![Later](${urls[3]})\n`);
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      expect(gw.call).not.toHaveBeenCalled();
      const first = el.querySelector('[data-node="image"]')!;
      visible!(first);
      await vi.waitFor(() => expect(el.querySelector('img[alt="First"]')?.getAttribute('src')).toBe(`${camo}/0`));
      expect(el.querySelector('img[alt="Picture"]')?.hasAttribute('src')).toBe(false);
      expect(el.querySelector('img[alt="Later"]')).toBeNull();
      visible!();
      await vi.waitFor(() => {
        expect(el.querySelector('source')?.getAttribute('srcset')).toBe(`${camo}/1`);
        expect(el.querySelector('img[alt="Picture"]')?.getAttribute('src')).toBe(`${camo}/2`);
        expect(el.querySelector('img[alt="Later"]')?.getAttribute('src')).toBe(`${camo}/3`);
      });
      expect(gw.call.mock.calls).toEqual([[{ op: 'renderMarkdown', pr, vars: { text: urls.map((url) => `![](<${url}>)\n`).join('\n') } }]]);
    });

    test('Markdown, preview images and picture sources share the same 200 slots in document order', async () => {
      fakeIO();
      stubObjectUrls(() => `blob:${location.origin}/x`);
      const { gw, ops } = gateway();
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded('![a](a.png)\n\n'.repeat(198)
        + '<div><img src="logo.png"><picture><source srcset="dark.png"><img src="fallback.png" alt="Logo"></picture>'
        + '<img src="over-preview.png" alt="Over cap"></div>\n\n'
        + '![over](over.png)\n');
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      expect(ops).toEqual([]);
      visible!();
      const preview = el.querySelector('[data-role="html-preview"]')!;
      await vi.waitFor(() => {
        expect(el.querySelectorAll('[data-node="image"] img[src^="blob:"]')).toHaveLength(198);
        expect(preview.querySelector('img[src^="blob:"]')).not.toBeNull();
        expect(preview.querySelector('picture source')?.getAttribute('srcset')).toMatch(/^blob:/);
      });
      expect(preview.querySelector('picture img')?.hasAttribute('src')).toBe(false);
      expect(preview.querySelector('picture')?.closest('a')?.getAttribute('href')).toBe(
        `https://github.com/acme/docs/blob/${links.headOid}/docs/fallback.png`,
      );
      expect(preview.querySelector('img[alt="Over cap"]')?.closest('a')?.getAttribute('href')).toBe(
        `https://github.com/acme/docs/blob/${links.headOid}/docs/over-preview.png`,
      );
      expect(el.querySelector('[data-node="image"][href$="/over.png"]')).not.toBeNull();
      expect(ops.filter((op) => op.startsWith('resolvePath:'))).toEqual([
        'resolvePath:docs/a.png', 'resolvePath:docs/logo.png', 'resolvePath:docs/dark.png',
      ]);
    });

    test('preview placeholders link to their originals while preserving existing links and the drawn shape', async () => {
      fakeIO();
      const { gw } = gateway();
      gw.call.mockResolvedValue({ ok: false, error: { code: 'invalid', message: 'x' } });
      const el = document.createElement('div');
      document.body.append(el);
      const g = await guarded(
        '<div><img src="missing%20image.png" alt="Relative">'
        + '<img src="https://example.com/unmapped.png" alt="External">'
        + '<a href="destination.md"><b><img src="other.png" alt="Linked"></b></a>'
        + '<img src="../../escape.png" alt="Escape"><img src="#section" alt="Fragment">'
        + '<picture><source srcset="variant.png"><img src="fallback.png" alt="Picture"></picture>'
        + '<picture><source srcset="linkable.png"><img src="' + '图'.repeat(920) + '.png" alt="Linkable source"></picture></div>\n',
      );
      const ed = await createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub, links, images: { gateway: gw as never, pr } });
      opened.push(ed);
      const preview = el.querySelector('[data-role="html-preview"]')!;
      const shape = () => {
        const nodes = Array.from(preview.querySelectorAll('*'));
        let depth = 0;
        for (const node of nodes) {
          let level = 1;
          for (let parent = node.parentElement; parent !== preview; parent = parent!.parentElement) level++;
          depth = Math.max(depth, level);
        }
        return { nodes: nodes.length, depth };
      };
      const before = shape();
      expect(preview.querySelectorAll('span > img, span > picture')).toHaveLength(7);
      expect(preview.querySelectorAll('a[href]')).toHaveLength(1);
      visible!();
      await vi.waitFor(() => expect(preview.querySelectorAll('a[href]')).toHaveLength(5));
      const href = (alt: string) => preview.querySelector(`img[alt="${alt}"]`)?.closest('a')?.getAttribute('href');
      const base = `https://github.com/acme/docs/blob/${links.headOid}/docs/`;
      expect(href('Relative')).toBe(base + 'missing%20image.png');
      expect(href('External')).toBe('https://example.com/unmapped.png');
      expect(href('Linked')).toBe(base + 'destination.md');
      expect(href('Picture')).toBe(base + 'fallback.png');
      expect(href('Linkable source')).toBe(base + 'linkable.png');
      expect(href('Escape')).toBeUndefined();
      expect(href('Fragment')).toBeUndefined();
      expect(preview.querySelector('a a, [src], [srcset]')).toBeNull();
      for (const link of preview.querySelectorAll('a[href]')) {
        expect(link.getAttribute('target')).toBe('_blank');
        expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow');
      }
      expect(shape()).toEqual(before);
    });
  });

  test('inline raw HTML is shown as text', async () => {
    const { el } = await open('a <img src=x onerror=alert(1)> b\n');
    expect(el.querySelector('img:not(.ProseMirror-separator)')).toBeNull();
    expect(el.querySelector('p')?.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  describe('mermaid', () => {
    const src = ['```mermaid', 'graph TD', '  A --> B', '```', ''].join('\n');
    test('hands a host element, the source and the theme to the renderer', async () => {
      const render = vi.fn(async (host: HTMLElement, _source: string, _theme: 'light' | 'dark') => { host.setAttribute('data-drawn', '1'); return 'rendered' as const; });
      const { el } = await open(src, { mermaid: { render } });
      await vi.waitFor(() => expect(render).toHaveBeenCalledOnce());
      const [host, source, theme] = render.mock.calls[0]!;
      expect(source).toBe('graph TD\n  A --> B');
      expect(theme).toBe('light');
      expect(el.contains(host)).toBe(true);
      expect(el.querySelector('[data-node="mermaid"] [data-drawn]')).not.toBeNull();
      expect(el.querySelector('[data-role="mermaid-fallback"]')).toBeNull();
    });
    test.each([
      ['error', "couldn't be drawn"],
      ['over_limit', 'too many diagrams'],
      ['timeout', 'took too long'],
    ] as const)('%s shows the source as code with a plain note', async (result, note) => {
      const { el } = await open(src, { mermaid: { render: async () => result } });
      await vi.waitFor(() => expect(el.querySelector('[data-role="mermaid-fallback"]')).not.toBeNull());
      const fb = el.querySelector('[data-role="mermaid-fallback"]')!;
      expect(fb.querySelector('pre code')?.textContent).toBe('graph TD\n  A --> B');
      expect(fb.textContent).toContain(note);
      expect(fb.querySelector('button')?.textContent ?? null).toBe(result === 'over_limit' ? 'Draw this diagram' : null);
    });
    test('the draw button renders only that diagram with force', async () => {
      const render = vi.fn<MermaidRenderer['render']>()
        .mockResolvedValueOnce('over_limit')
        .mockResolvedValueOnce('over_limit')
        .mockImplementationOnce(async (host) => {
          host.setAttribute('data-drawn', '1');
          return 'rendered';
        });
      const { el } = await open(src + src, { mermaid: { render } });
      const buttons = el.querySelectorAll<HTMLButtonElement>('[data-role="mermaid-fallback"] button');
      expect(buttons).toHaveLength(2);
      buttons[1]!.click();
      await vi.waitFor(() => expect(el.querySelectorAll('[data-role="mermaid-fallback"]')).toHaveLength(1));
      expect(render).toHaveBeenCalledTimes(3);
      const [host] = render.mock.calls[2]!;
      expect(render).toHaveBeenLastCalledWith(host, 'graph TD\n  A --> B', 'light', expect.objectContaining({ force: true }));
      const diagrams = el.querySelectorAll('[data-node="mermaid"]');
      expect(diagrams[0]!.querySelector('[data-drawn]')).toBeNull();
      expect(diagrams[1]!.querySelector('[data-drawn]')).toBe(host);
    });
    test('a renderer that throws also falls back to the source', async () => {
      const { el } = await open(src, { mermaid: { render: async () => { throw new Error('boom'); } } });
      await vi.waitFor(() => expect(el.querySelector('[data-role="mermaid-fallback"]')).not.toBeNull());
    });
  });

  test('only the Task 15 decoration hook may restyle: setDecorations accepts a DecorationSet', async () => {
    const { ed } = await open('hello\n');
    const { Decoration, DecorationSet } = await import('@milkdown/kit/prose/view');
    ed.setDecorations(DecorationSet.create(ed.doc, [Decoration.inline(1, 3, { class: 'earmark' })]));
    await vi.waitFor(() => expect(ed.view.dom.querySelector('.earmark')?.textContent).toBe('he'));
    ed.setDecorations(DecorationSet.empty);
    await vi.waitFor(() => expect(ed.view.dom.querySelector('.earmark')).toBeNull());
  });
});

// R95: the editor cannot be built from text that has not been through the parse guard.
describe('createReviewEditor takes guarded text only (R95)', () => {
  test('a plain string is a type error (checked by npm run typecheck)', () => {
    const neverCalled = () => {
      const el = document.createElement('div');
      // @ts-expect-error a plain string is not GuardedText: only guardParse can make one
      void createReviewEditor(el, { markdown: '# not guarded', theme: 'light', mermaid: stub });
      // @ts-expect-error nor is a string widened from GuardedText's base type
      void createReviewEditor(el, { markdown: String('# x'), theme: 'light', mermaid: stub, highlight: null });
    };
    expect(typeof neverCalled).toBe('function');
  });
});

// R96 / sweep S4, S13, S15: heading ids are computed once, linearly, GitHub-style, and never equal an app id.
describe('heading ids', () => {
  test('every heading gets user-content-<slug>; repeats get -1, -2; nothing comes from the text unprefixed', async () => {
    const { el } = await open('# process\n\n## config\n\n# /acme/docs/pull/1\n\n# Hello World!\n\n# Hello World!\n\n### Hello World!\n\n# files-title\n');
    const ids = Array.from(el.querySelectorAll('h1,h2,h3')).map((h) => h.id);
    expect(ids).toEqual(['user-content-process', 'user-content-config', 'user-content-acmedocspull1', 'user-content-hello-world', 'user-content-hello-world-1', 'user-content-hello-world-2', 'user-content-files-title']);
    expect(el.querySelector('#files-title, #process, #config')).toBeNull();
  });

  test('a fragment link scrolls to the heading with that slug, repeats included', async () => {
    const { el } = await open('[go](#hello-world-1)\n\n# Hello World!\n\n# Hello World!\n');
    const target = el.querySelectorAll('h1')[1] as HTMLElement;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    (el.querySelector('[data-fragment]') as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(scroll).toHaveBeenCalledOnce();
  });

  test("Milkdown's editing-only plugins are not in the read-only editor, and heading attrs stay untouched", async () => {
    const { ed } = await open('# a\n\n1. x\n2. y\n\n| a |\n| - |\n| b |\n');
    const keys = ed.view.state.plugins.map((p) => String((p as unknown as { key: string }).key));
    const editingOnly = /MILKDOWN_(HEADING_ID|KEEP_LIST_ORDER|KEEP_TABLE_ALIGN_PLUGIN|INLINE_NODES_CURSOR|HARDBREAK_MARKS|HARDBREAK_FILTER)|selectingCells|tableColumnResizing/;
    expect(keys.filter((k) => editingOnly.test(k))).toEqual([]);
    expect(ed.doc.child(0).attrs.id).toBe('a'); // R101: set while the document is built, not by Milkdown's plugin
  });
});

// R98: the page refuses to draw a document the parser would silently drop content from.
describe('dropped content (R98)', () => {
  test('an alert holding an HTML block is drawn with its text and a chip', async () => {
    const { el } = await open('> [!IMPORTANT]\n> Send the release key.\n>\n> <!-- x -->\n');
    const alert = el.querySelector('[data-node="alert"][data-kind="important"]')!;
    expect(alert.textContent).toContain('Send the release key.');
    expect(alert.querySelector('[data-node="html_block"]')).not.toBeNull();
  });

  test("if a node of the Worker's document cannot be created on the page, createReviewEditor rejects and draws nothing", async () => {
    const g = await guarded('a\n\n> [!NOTE]\n> hidden\n');
    const real = NodeType.prototype.create;
    const el = document.createElement('div');
    document.body.append(el);
    const spy = vi.spyOn(NodeType.prototype, 'create').mockImplementation(function (this: NodeType, ...a: Parameters<NodeType['create']>) {
      if (this.name === 'alert') throw new RangeError('forced');
      return real.apply(this, a);
    });
    try {
      await expect(createReviewEditor(el, { doc: g.doc, theme: 'light', mermaid: stub })).rejects.toThrow(/forced/);
    } finally {
      spy.mockRestore();
    }
    expect(el.childElementCount).toBe(0);
  });
});

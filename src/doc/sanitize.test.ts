// @vitest-environment jsdom
import DOMPurify from 'dompurify';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { isAllowedUrl, sanitizeHtml, SANITIZE_CONFIG } from './sanitize';

describe('isAllowedUrl', () => {
  test.each([
    'https://example.com/a?b=c#d', 'http://example.com', 'HTTPS://EXAMPLE.COM', 'mailto:a@example.com', '#section', '#', 'docs/other.md', './a.md', '../a.md', '/docs/a.md', 'a.md#frag', 'my file.md',
  ])('link %j is allowed', (href) => expect(isAllowedUrl(href, 'link')).toBe(true));

  test.each([
    'javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'vbscript:msgbox(1)', 'data:text/html,<script>alert(1)</script>', 'file:///etc/passwd', 'ftp://example.com/x', 'tel:123',
    '//evil.example/x', '\\\\evil.example\\x', '/\\evil.example', '\\/evil.example', 'docs\\a.md',
    ' javascript:alert(1)', 'javascript:alert(1) ', '\tjavascript:alert(1)', 'java\tscript:alert(1)', 'java\nscript:alert(1)', 'java\rscript:alert(1)', 'jav\u0000ascript:alert(1)', '\u0001javascript:alert(1)', '​javascript:alert(1)', 'https://example.com/\u0000',
    'blob:https://app.example/1234', 'x:y', '', ' ',
  ])('link %j is refused', (href) => expect(isAllowedUrl(href, 'link')).toBe(false));

  test('images: http, https and relative pass; mailto, fragment, data, javascript and protocol-relative do not', () => {
    for (const ok of ['https://example.com/a.png', 'http://example.com/a.png', 'img/a.png', '../a.png', '/img/a.png']) expect(isAllowedUrl(ok, 'image')).toBe(true);
    for (const bad of ['mailto:a@example.com', '#frag', 'data:image/png;base64,AAAA', 'javascript:alert(1)', '//evil.example/a.png', ' https://example.com/a.png', 'java\tscript:alert(1)', '']) expect(isAllowedUrl(bad, 'image')).toBe(false);
  });

  test('blob: is for images made by this page only', () => {
    vi.stubGlobal('location', { origin: 'https://app.example' });
    try {
      expect(isAllowedUrl('blob:https://app.example/6f1b', 'image')).toBe(true);
      expect(isAllowedUrl('blob:https://evil.example/6f1b', 'image')).toBe(false);
      expect(isAllowedUrl('blob:https://app.example/6f1b', 'link')).toBe(false);
      expect(isAllowedUrl('blob:null/6f1b', 'image')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

// Walks every node of the fragment, reporting anything that must never come out of the sanitizer.
function problems(fragment: DocumentFragment): string[] {
  const bad: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 1) {
      const el = n as Element;
      const tag = el.tagName.toLowerCase();
      if (el.namespaceURI !== 'http://www.w3.org/1999/xhtml') bad.push(`foreign namespace <${tag}> ${el.namespaceURI}`);
      if (['script', 'style', 'form', 'input', 'button', 'textarea', 'select', 'iframe', 'object', 'embed', 'base', 'meta', 'link', 'svg', 'math', 'template', 'noscript'].includes(tag)) bad.push(`<${tag}>`);
      for (const a of Array.from(el.attributes)) {
        const name = a.name.toLowerCase();
        if (name.startsWith('on')) bad.push(`${tag}[${name}]`);
        if (['style', 'class', 'id'].includes(name)) bad.push(`${tag}[${name}]`);
        if (['href', 'src', 'xlink:href', 'action', 'formaction', 'srcdoc', 'srcset', 'poster', 'background'].includes(name) && /^(javascript|data|vbscript):/i.test(Array.from(a.value).filter((c) => c.charCodeAt(0) > 32).join(''))) bad.push(`${tag}[${name}=${a.value}]`);
      }
    }
    n.childNodes.forEach(walk);
  };
  fragment.childNodes.forEach(walk);
  return bad;
}
// Serialising and parsing again must not produce anything new (the mutation-XSS check).
function reparsed(fragment: DocumentFragment): DocumentFragment {
  const holder = document.createElement('div');
  holder.appendChild(fragment.cloneNode(true));
  const again = document.createElement('div');
  again.innerHTML = holder.innerHTML;
  const frag = document.createDocumentFragment();
  frag.append(...Array.from(again.childNodes));
  return frag;
}

describe('sanitizeHtml', () => {
  test('strips script, on* handlers, style/class/id and forms; keeps plain formatting', () => {
    const f = sanitizeHtml(
      '<div class="callout" id="x" style="color:red" onclick="alert(1)"><b>bold</b> <a href="https://example.com/a" onmouseover="x()">link</a><script>alert(1)</script>' +
        '<form action="/x"><input name="a"><button>go</button><textarea>t</textarea><select><option>o</option></select></form><style>*{display:none}</style></div>',
    );
    expect(problems(f)).toEqual([]);
    const root = f.firstElementChild as HTMLElement;
    expect(root.tagName).toBe('DIV');
    expect(root.querySelector('b')?.textContent).toBe('bold');
    expect(root.querySelector('a')?.getAttribute('href')).toBe('https://example.com/a');
    expect(f.textContent).not.toContain('alert');
  });

  test('is a DocumentFragment', () => {
    expect(sanitizeHtml('<p>hi</p>')).toBeInstanceOf(DocumentFragment);
  });

  test('links are safe: dangerous URLs lose their href, real ones are opened in a new tab with rel', () => {
    const f = sanitizeHtml('<a href="javascript:alert(1)">a</a><a href=" jav&#x09;ascript:alert(1)">b</a><a href="data:text/html,x">c</a><a href="//evil.example/x">d</a><a href="https://example.com/x">e</a><a href="mailto:a@example.com">f</a>');
    const hrefs = Array.from(f.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toEqual([null, null, null, null, 'https://example.com/x', 'mailto:a@example.com']);
    const ok = f.querySelectorAll('a')[4]!;
    expect(ok.getAttribute('target')).toBe('_blank');
    expect(ok.getAttribute('rel')).toBe('noopener noreferrer nofollow');
  });

  test('nothing in a preview loads anything: no src, srcset or poster survives', () => {
    const f = sanitizeHtml('<img src="https://example.com/a.png" srcset="a.png 1x" alt="alt"><img src="data:image/png;base64,AAAA"><img src="/api/session"><video poster="x.png" src="v.mp4"></video>');
    expect(f.querySelectorAll('[src],[srcset],[poster]')).toHaveLength(0);
    expect(problems(f)).toEqual([]);
  });

  test('named properties cannot clobber document or window members', () => {
    const f = sanitizeHtml('<img name="cookie"><a name="getElementById">x</a><div id="body">y</div>');
    expect(f.querySelector('[id]')).toBeNull();
    for (const el of Array.from(f.querySelectorAll('[name]'))) expect(el.getAttribute('name')!.startsWith('user-content-')).toBe(true);
  });

  // Vectors written from DOMPurify's own test fixtures (test/fixtures/expect.mjs) and the published mutation-XSS
  // write-ups (Bentkowski 2019-2020, Heyes/Kinugawa namespace-confusion posts). They are our own copies of the shapes,
  // not a verbatim import.
  const VECTORS: Record<string, string> = {
    'svg p style a id': '<svg></p><style><a id="</style><img src=1 onerror=alert(1)>">',
    'svg p style a id (nested)': '<svg><p><style><a id="</style><img src=1 onerror=alert(1)>">',
    'math mglyph style': '<math><mi><mglyph><style><img src=x onerror=alert(1)>',
    'form math mtext form mglyph': '<form><math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>',
    'math mtext table mglyph': '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;">',
    'noscript attribute': '<noscript><p title="</noscript><img src=x onerror=alert(1)>">',
    'style in style': '<style><style/><img src=x onerror=alert(1)>',
    'svg foreignObject': '<svg><foreignObject><iframe srcdoc="<script>alert(1)</script>"></foreignObject></svg>',
    'svg script href': '<svg><script href="data:text/javascript,alert(1)"/></svg>',
    'svg use': '<svg><use href="data:image/svg+xml,<svg id=x xmlns=http://www.w3.org/2000/svg><script>alert(1)</script></svg>#x"/></svg>',
    'math maction': '<math><maction actiontype="statusline#" xlink:href="javascript:alert(1)">x</maction></math>',
    'listing/xmp': '<xmp><p title="</xmp><img src=x onerror=alert(1)>"></xmp>',
    'title/textarea': '<textarea><p title="</textarea><img src=x onerror=alert(1)>"></textarea>',
    'comment end': '<!--><img src=x onerror=alert(1)>-->',
    'comment bang': '<!--!><img src=x onerror=alert(1)>-->',
    'cdata': '<![CDATA[><img src=x onerror=alert(1)>]]>',
    'entity href': '<a href="jav&#x61;script:alert(1)">x</a>',
    'tab href': '<a href="java&#x09;script:alert(1)">x</a>',
    'newline href': '<a href="java&#x0A;script:alert(1)">x</a>',
    'control char href': '<a href="&#x1;javascript:alert(1)">x</a>',
    'meta refresh': '<meta http-equiv="refresh" content="0;url=javascript:alert(1)">',
    'base': '<base href="https://evil.example/"><a href="x">x</a>',
    'link stylesheet': '<link rel="stylesheet" href="https://evil.example/x.css">',
    'object/embed': '<object data="javascript:alert(1)"></object><embed src="javascript:alert(1)">',
    'iframe': '<iframe src="javascript:alert(1)"></iframe>',
    'form action': '<form action="javascript:alert(1)"><button formaction="javascript:alert(1)">x</button></form>',
    'on handler uppercase': '<img src=x ONERROR=alert(1)><div OnClick="alert(1)">x</div>',
    'slash handler': '<img/src=x/onerror=alert(1)>',
    'details ontoggle': '<details open ontoggle=alert(1)>x</details>',
    'style attr url': '<div style="background:url(javascript:alert(1))">x</div>',
    'template': '<template><script>alert(1)</script></template>',
    'dom clobbering form': '<form name="getElementById"><input id="attributes"></form>',
    'nested table mutation': '<table><tbody><form><input name="x"></form></tbody></table><img src=x onerror=alert(1)>',
  };
  test.each(Object.entries(VECTORS))('vector: %s', (_name, html) => {
    const f = sanitizeHtml(html);
    expect(problems(f)).toEqual([]);
    // the serialised result must be stable: parsing it again yields nothing dangerous either
    expect(problems(reparsed(f))).toEqual([]);
  });

  describe('the configuration cannot be changed at runtime', () => {
    afterEach(() => vi.restoreAllMocks());

    test('sanitizeHtml takes exactly one argument', () => {
      expect(sanitizeHtml.length).toBe(1);
    });

    test('the exported configuration is deep-frozen and matches the agreed values', () => {
      expect(SANITIZE_CONFIG).toEqual({
        USE_PROFILES: { html: true },
        FORBID_ATTR: ['style', 'class', 'id'],
        FORBID_TAGS: ['style', 'form', 'input', 'button', 'textarea', 'select'],
        RETURN_DOM_FRAGMENT: true,
        SANITIZE_NAMED_PROPS: true,
      });
      expect(Object.isFrozen(SANITIZE_CONFIG)).toBe(true);
      expect(Object.isFrozen(SANITIZE_CONFIG.USE_PROFILES)).toBe(true);
      expect(Object.isFrozen(SANITIZE_CONFIG.FORBID_ATTR)).toBe(true);
      expect(Object.isFrozen(SANITIZE_CONFIG.FORBID_TAGS)).toBe(true);
      expect(() => { (SANITIZE_CONFIG.FORBID_TAGS as unknown as string[]).length = 0; }).toThrow();
    });

    test('changing the shared DOMPurify (config, hooks, allowed tags) does not touch sanitizeHtml, which keeps its own instance', () => {
      const before = problems(sanitizeHtml('<script>alert(1)</script><img src=x onerror=alert(1)><div onclick="x()">k</div>'));
      expect(before).toEqual([]);
      DOMPurify.setConfig({ ALLOWED_TAGS: ['script', 'img', 'div'], ALLOWED_ATTR: ['onerror', 'onclick', 'src'], FORBID_TAGS: [], FORBID_ATTR: [], ADD_TAGS: ['script'], ADD_ATTR: ['onerror'] });
      DOMPurify.addHook('uponSanitizeElement', () => { throw new Error('a hook added later ran'); });
      DOMPurify.addHook('afterSanitizeAttributes', (node) => { node.setAttribute('onclick', 'alert(1)'); });
      try {
        const f = sanitizeHtml('<script>alert(1)</script><img src=x onerror=alert(1)><div onclick="x()" class="c">k</div>');
        expect(problems(f)).toEqual([]);
        expect(f.textContent).toBe('k');
      } finally {
        DOMPurify.clearConfig();
        DOMPurify.removeAllHooks();
      }
    });

    test('the module exposes no way to reach its DOMPurify instance', async () => {
      const mod = await import('./sanitize');
      expect(Object.keys(mod).sort()).toEqual(['SANITIZE_CONFIG', 'isAllowedUrl', 'sanitizeHtml']);
    });
  });
});

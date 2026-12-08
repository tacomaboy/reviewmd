// @vitest-environment jsdom
// Carried from Task 16: the preview text check could be redirected by DOM clobbering. In a browser a form's named
// controls (and images) shadow the form's own properties: `<form><input name="nodeType">` makes `form.nodeType` the
// input. jsdom does not do this, so every document parsed here gets the browser's behaviour added (an own property on
// each form for each named control or image in it), the sanitizer's parse and DOMPurify's alike. Each input must be
// drawn with its text exactly, or fall back to its source: never a preview that says something else.
import { beforeAll, describe, expect, test } from 'vitest';

const CLOBBERING = 'input,button,select,textarea,output,object,fieldset,img';
function clobber(doc: Document): Document {
  for (const form of Array.from(doc.querySelectorAll('form'))) {
    for (const el of Array.from(form.querySelectorAll(CLOBBERING))) {
      for (const key of [el.getAttribute('name'), el.getAttribute('id')]) {
        if (key) Object.defineProperty(form, key, { get: () => el, configurable: true });
      }
    }
  }
  return doc;
}

let sanitizeHtml: typeof import('./sanitize').sanitizeHtml;
beforeAll(async () => {
  const parse = DOMParser.prototype.parseFromString;
  DOMParser.prototype.parseFromString = function (this: DOMParser, s: string, t: DOMParserSupportedType) {
    return clobber(parse.call(this, s, t));
  } as typeof parse;
  ({ sanitizeHtml } = await import('./sanitize'));
});

function exactOrSource(html: string, text: string): 'drawn' | 'source' {
  const f = sanitizeHtml(html);
  if (f === null) return 'source';
  expect(f.textContent).toBe(text);
  return 'drawn';
}

describe('the preview text check reads the tree through getters that cannot be clobbered', () => {
  test('the emulation is real: a named control shadows the form property', () => {
    const d = new DOMParser().parseFromString('<form><input name="nodeType"></form>', 'text/html');
    expect((d.querySelector('form') as unknown as { nodeType: unknown }).nodeType).not.toBe(1);
  });
  test('H1: <input name="nodeType"> inside a form does not drop "not " from the sentence', () => {
    exactOrSource('<div>Do <form><input name="nodeType">not </form>merge until the migration has run.</div>', 'Do not merge until the migration has run.');
  });
  test('H2: <img name="nodeType"> inside a form does not drop " --dry-run first"', () => {
    exactOrSource('<div>Run <code>./deploy.sh</code><form><img name="nodeType"> --dry-run first</form> and check the output.</div>', 'Run ./deploy.sh --dry-run first and check the output.');
  });
  test('H3: a paragraph inside a form with a hidden nodeType input', () => {
    exactOrSource('<form><input type="hidden" name="nodeType"><p>Never run the migration twice.</p></form>', 'Never run the migration twice.');
  });
  test('H4: <input name="previousSibling"> does not hide the warning before the form', () => {
    exactOrSource('<div><span is="x">WARNING: this deletes the bucket. </span><form><input name="previousSibling"></form>Run the cleanup script.</div>', 'WARNING: this deletes the bucket. Run the cleanup script.');
  });
  test('H5: <input name="lastChild"> does not hide "do not "', () => {
    exactOrSource('<div>Steps: <form><input name="lastChild"><span is="x">do not </span></form>run this in production.</div>', 'Steps: do not run this in production.');
  });
  test('H6: <input name="previousSibling"> does not hide an image description DOMPurify drops', () => {
    const html = '<div><img src="docs/flow.png" alt="Release flow: build --> test --> deploy" width="600"><form><input name="previousSibling"></form></div>';
    const f = sanitizeHtml(html);
    if (f !== null) expect(f.querySelector('img')?.getAttribute('alt') ?? null).toBe('Release flow: build --> test --> deploy');
  });
  test('names of the other properties the walk reads (nodeName, firstChild, nextSibling, namespaceURI, getAttribute, localName, nodeValue)', () => {
    for (const name of ['nodeName', 'firstChild', 'nextSibling', 'namespaceURI', 'getAttribute', 'localName', 'nodeValue', 'childNodes', 'parentNode']) {
      exactOrSource(`<div>Keep <form><input name="${name}">this </form>sentence whole.</div>`, 'Keep this sentence whole.');
    }
  });
});

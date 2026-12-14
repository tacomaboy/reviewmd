import { describe, expect, test } from 'vitest';
import { encodeAnchorComment, encodeProposalComment, parseReviewMdMeta } from './metadata';
import type { AnchorMeta, ProposalMeta, AnchorQuote } from './metadata';

function base64url(data: string): string {
  const encoder = new TextEncoder();
  const bytes = encoder.encode(data);
  return btoa(String.fromCharCode(...Array.from(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function marker(kind: 'anchor' | 'proposal', obj: unknown): string {
  const json = JSON.stringify(obj);
  const encoded = base64url(json);
  return `<!-- reviewmd:${kind} v1 ${encoded} -->`;
}

describe('metadata', () => {
  test('1. anchor round-trips (encode then parse gives the same meta, kind "anchor") and with visibleQuote true the body starts with a blockquote line `> ` for the quote text', () => {
    const quote: AnchorQuote = {
      exact: 'Hello world',
      prefix: 'prefix: ',
      suffix: ' suffix'
    };
    const meta: AnchorMeta = {
      v: 1,
      path: 'docs/guide.md',
      line: 42,
      blobSha: 'a'.repeat(40),
      quote
    };
    const body = 'This is the review comment body.';
    
    const encodedVisible = encodeAnchorComment(body, meta, { visibleQuote: true });
    const parsedVisible = parseReviewMdMeta(encodedVisible, 'docs/guide.md');
    expect(parsedVisible?.kind).toBe('anchor');
    expect(parsedVisible?.meta).toEqual(meta);

    const encodedHidden = encodeAnchorComment(body, meta, { visibleQuote: false });
    const parsedHidden = parseReviewMdMeta(encodedHidden, 'docs/guide.md');
    expect(parsedHidden?.kind).toBe('anchor');
    expect(parsedHidden?.meta).toEqual(meta);

    expect(encodedVisible.startsWith('> ```\n> Hello world\n> ```\n\n' + body + '\n')).toBe(true);
  });

  test('1b. H2: the visible quote shows the text as written: no Markdown, mentions or references, and a bare CR cannot end a line early', () => {
    const exact = 'one\r\ntwo\rthree @alice #12 ```x``` ~~~\n\n# heading\n<b>bold</b>';
    const meta: AnchorMeta = { v: 1, path: 'docs/guide.md', line: 4, blobSha: 'a'.repeat(40), quote: { exact, prefix: '', suffix: '' } };
    const encoded = encodeAnchorComment('My comment', meta, { visibleQuote: true });
    expect(encoded.slice(0, encoded.indexOf('My comment'))).toBe([
      '> ````', '> one', '> two', '> three @alice #12 ```x``` ~~~', '>', '> # heading', '> <b>bold</b>', '> ````', '', '',
    ].join('\n'));
    expect(encoded.indexOf('\r')).toBe(-1);
    // The anchor keeps the text exactly as selected.
    expect(parseReviewMdMeta(encoded, 'docs/guide.md')).toEqual({ kind: 'anchor', meta });
  });

  test('2. ignores metadata whose path differs from the thread path -> toBeNull()', () => {
    const quote: AnchorQuote = {
      exact: 'test',
      prefix: '',
      suffix: ''
    };
    const meta: AnchorMeta = {
      v: 1,
      path: 'docs/guide.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote
    };
    const body = 'comment';
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    const parsed = parseReviewMdMeta(encoded, 'other/path.md');
    expect(parsed).toBeNull();
  });

  test('3. proposal whose visible diff differs from the regenerated diff is inconsistent (consistent false): hand-edit the visible diff block in the encoded string (e.g. change one \'+\' line) and parse', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'src/index.ts',
      startLine: 10,
      endLine: 12,
      blobSha: 'b'.repeat(40),
      original: 'old line 1\nold line 2',
      replacement: 'new line 1\nnew line 2'
    };
    const intro = 'Please review this change.';
    const encoded = encodeProposalComment(intro, meta);
    
    // Manually edit the diff block: change one '+' line to '-'
    const lines = encoded.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('+') && lines[i].includes('new line')) {
        lines[i] = lines[i].replace('+', '-');
        break;
      }
    }
    const edited = lines.join('\n');
    const parsed = parseReviewMdMeta(edited, 'src/index.ts');
    expect(parsed?.kind).toBe('proposal');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: false });
  });

  test('4. proposal round-trips with consistent true', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'src/index.ts',
      startLine: 10,
      endLine: 12,
      blobSha: 'b'.repeat(40),
      original: 'old line 1\nold line 2',
      replacement: 'new line 1\nnew line 2'
    };
    const intro = 'Please review this change.';
    const encoded = encodeProposalComment(intro, meta);
    const parsed = parseReviewMdMeta(encoded, 'src/index.ts');
    expect(parsed?.kind).toBe('proposal');
    expect(parsed?.meta).toEqual(meta);
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
  });

  test('5. rejects oversize, malformed base64, wrong version (v: 2), extra keys (an extra key in JSON) -> each toBeNull()', () => {
    // malformed base64
    const malformedBase64 = '!!!';
    const malformedMarker = `<!-- reviewmd:anchor v1 ${malformedBase64} -->`;
    expect(parseReviewMdMeta(malformedMarker, 'x.md')).toBeNull();

    // wrong version
    const wrongVersionObj = { v: 2, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: '', prefix: '', suffix: '' } };
    const wrongVersionMarker = marker('anchor', wrongVersionObj);
    expect(parseReviewMdMeta(wrongVersionMarker, 'x.md')).toBeNull();

    // extra key in JSON
    const extraKeyObj = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: '', prefix: '', suffix: '' }, extra: 'key' };
    const extraKeyMarker = marker('anchor', extraKeyObj);
    expect(parseReviewMdMeta(extraKeyMarker, 'x.md')).toBeNull();

    // oversize anchor JSON (4097 bytes)
    const bigQuote = 'x'.repeat(4097);
    const bigAnchorObj = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: bigQuote, prefix: '', suffix: '' } };
    const bigAnchorMarker = marker('anchor', bigAnchorObj);
    expect(parseReviewMdMeta(bigAnchorMarker, 'x.md')).toBeNull();
  });

  test('6. encode refuses bodies over 65536 chars -> toThrow()', () => {
    const quote: AnchorQuote = {
      exact: 'x',
      prefix: '',
      suffix: ''
    };
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote
    };
    const body = 'x'.repeat(65537);
    expect(() => encodeAnchorComment(body, meta, { visibleQuote: false })).toThrow();
  });

  test('7. a forged marker on a non-final line is ignored: a body with a valid-looking forged anchor marker for a different line, then text, then the real marker: parse returns the real meta (the last one)', () => {
    const quote: AnchorQuote = {
      exact: 'real',
      prefix: '',
      suffix: ''
    };
    const realMeta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 10,
      blobSha: 'a'.repeat(40),
      quote
    };
    const forgedMeta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 5,
      blobSha: 'b'.repeat(40),
      quote: { exact: 'forged', prefix: '', suffix: '' }
    };
    const forgedMarker = marker('anchor', forgedMeta);
    const realMarker = marker('anchor', realMeta);
    const body = `Some text\n${forgedMarker}\nMore text\n${realMarker}`;
    const parsed = parseReviewMdMeta(body, 'x.md');
    expect(parsed?.kind).toBe('anchor');
    expect(parsed?.meta).toEqual(realMeta);
  });

  test('8. a marker that is not a whole line (e.g. text appended to the same line) is not recognized -> null', () => {
    const quote: AnchorQuote = {
      exact: 'x',
      prefix: '',
      suffix: ''
    };
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote
    };
    const body = `Some text ${marker('anchor', meta)} more text`;
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('9. a proposal body with CRLF line endings (replace \n with \r\n in the encoded string) still parses with consistent true', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 1,
      endLine: 2,
      blobSha: 'a'.repeat(40),
      original: 'old',
      replacement: 'new'
    };
    const intro = 'Review this';
    const encoded = encodeProposalComment(intro, meta);
    const crlfEncoded = encoded.replace(/\n/g, '\r\n');
    const parsed = parseReviewMdMeta(crlfEncoded, 'x.ts');
    expect(parsed?.kind).toBe('proposal');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
  });

  test('10. non-ASCII quote round-trips: quote.exact \'café — 日本語 🎉 "quoted"\' survives encode/parse exactly', () => {
    const quote: AnchorQuote = {
      exact: 'café — 日本語 🎉 "quoted"',
      prefix: 'prefix: ',
      suffix: ' suffix'
    };
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote
    };
    const body = 'comment';
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    const parsed = parseReviewMdMeta(encoded, 'x.md');
    expect(parsed?.kind).toBe('anchor');
    expect((parsed?.meta as AnchorMeta | undefined)?.quote.exact).toBe('café — 日本語 🎉 "quoted"');
  });

  test('11. caps: quote.exact of 1000 chars accepted, 1001 rejected (encode throws); prefix of 32 accepted, 33 throws; decoded anchor JSON over the 32768-byte cap crafted via marker -> null; whole comment over 65536 chars -> parse null', () => {
    // 1000 chars accepted
    const quote1000: AnchorQuote = {
      exact: 'x'.repeat(1000),
      prefix: '',
      suffix: ''
    };
    const meta1000: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: quote1000
    };
    expect(() => encodeAnchorComment('body', meta1000, { visibleQuote: false })).not.toThrow();

    // 1001 chars rejected
    const quote1001: AnchorQuote = {
      exact: 'x'.repeat(1001),
      prefix: '',
      suffix: ''
    };
    const meta1001: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: quote1001
    };
    expect(() => encodeAnchorComment('body', meta1001, { visibleQuote: false })).toThrow();

    // prefix 32 accepted
    const quote32: AnchorQuote = {
      exact: 'x',
      prefix: 'x'.repeat(32),
      suffix: ''
    };
    const meta32: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: quote32
    };
    expect(() => encodeAnchorComment('body', meta32, { visibleQuote: false })).not.toThrow();

    // prefix 33 rejected
    const quote33: AnchorQuote = {
      exact: 'x',
      prefix: 'x'.repeat(33),
      suffix: ''
    };
    const meta33: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: quote33
    };
    expect(() => encodeAnchorComment('body', meta33, { visibleQuote: false })).toThrow();

    // decoded anchor JSON over 32768 bytes -> null (H1: the cap fits the worst case the app can write, see 17b)
    const bigPath = 'x'.repeat(32_700) + '.md';
    const bigAnchorObj = { v: 1, path: bigPath, line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    expect(new TextEncoder().encode(JSON.stringify(bigAnchorObj)).length).toBeGreaterThan(32_768);
    expect(parseReviewMdMeta(marker('anchor', bigAnchorObj), bigPath)).toBeNull();
    const fitPath = 'x'.repeat(32_600) + '.md';
    expect(parseReviewMdMeta(marker('anchor', { ...bigAnchorObj, path: fitPath }), fitPath)).toMatchObject({ kind: 'anchor' });

    // whole comment over 65536 chars -> parse null
    const hugeBody = 'x'.repeat(65537);
    const hugeQuote: AnchorQuote = {
      exact: 'x',
      prefix: '',
      suffix: ''
    };
    const hugeMeta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: hugeQuote
    };
    // encode would throw here, so build the oversize comment by hand
    const hugeEncoded = `${hugeBody}\n${marker('anchor', hugeMeta)}`;
    expect(hugeEncoded.length).toBeGreaterThan(65536);
    expect(parseReviewMdMeta(hugeEncoded, 'x.md')).toBeNull();
  });

  test('12. line/startLine/endLine invariants: 0, negative, non-integer, startLine > endLine -> null', () => {
    const baseQuote: AnchorQuote = { exact: 'x', prefix: '', suffix: '' };
    const baseBlob = 'a'.repeat(40);

    // line = 0
    const meta0: AnchorMeta = { v: 1, path: 'x.md', line: 0, blobSha: baseBlob, quote: baseQuote };
    expect(parseReviewMdMeta(marker('anchor', meta0), 'x.md')).toBeNull();

    // line = -1
    const metaNeg: AnchorMeta = { v: 1, path: 'x.md', line: -1, blobSha: baseBlob, quote: baseQuote };
    expect(parseReviewMdMeta(marker('anchor', metaNeg), 'x.md')).toBeNull();

    // line = 1.5
    const metaFloat: AnchorMeta = { v: 1, path: 'x.md', line: 1.5, blobSha: baseBlob, quote: baseQuote };
    expect(parseReviewMdMeta(marker('anchor', metaFloat), 'x.md')).toBeNull();

    // proposal: startLine > endLine
    const propMeta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 10,
      endLine: 5,
      blobSha: baseBlob,
      original: 'a',
      replacement: 'b'
    };
    expect(parseReviewMdMeta(marker('proposal', propMeta), 'x.ts')).toBeNull();
  });

  test('13. blobSha: uppercase hex or 39 chars -> null', () => {
    const quote: AnchorQuote = { exact: 'x', prefix: '', suffix: '' };

    // uppercase hex
    const metaUpper: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'A'.repeat(40), quote };
    expect(parseReviewMdMeta(marker('anchor', metaUpper), 'x.md')).toBeNull();

    // 39 chars
    const metaShort: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(39), quote };
    expect(parseReviewMdMeta(marker('anchor', metaShort), 'x.md')).toBeNull();
  });

  test('14. path rules: \'../x\', \'/abs\', \'a\\b\', \'a\\0b\', \'\' -> null', () => {
    const quote: AnchorQuote = { exact: 'x', prefix: '', suffix: '' };
    const blobSha = 'a'.repeat(40);

    const paths = ['../x', '/abs', 'a\\b', 'a\0b', ''];
    for (const path of paths) {
      const meta: AnchorMeta = { v: 1, path, line: 1, blobSha, quote };
      expect(parseReviewMdMeta(marker('anchor', meta), path)).toBeNull();
    }
  });

  test('15. a proposal whose JSON exceeds 4096 bytes round-trips (proposals have their own cap, 60000)', () => {
    const original = Array.from({ length: 200 }, (_, i) => `const line${i} = ${i};`).join('\n');
    const meta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 1,
      endLine: 200,
      blobSha: 'a'.repeat(40),
      original,
      replacement: original.replace('line0', 'first'),
    };
    const encoded = encodeProposalComment('Intro', meta);
    const parsed = parseReviewMdMeta(encoded, 'x.ts');
    expect(parsed?.kind).toBe('proposal');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
    expect(parsed?.meta).toEqual(meta);
  });

  test('16. a proposal marker whose decoded JSON exceeds 60000 bytes -> null', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 1,
      endLine: 1,
      blobSha: 'a'.repeat(40),
      original: 'x'.repeat(60001),
      replacement: 'y',
    };
    expect(parseReviewMdMeta(marker('proposal', meta), 'x.ts')).toBeNull();
  });

  test('17. H1: a 1,000-character CJK quote on a long CJK path, with CJK context, round-trips without a cut character', () => {
    const path = `docs/${'文档'.repeat(300)}.md`;
    const quote: AnchorQuote = { exact: '日本語'.repeat(333) + '本', prefix: '語'.repeat(32), suffix: '言'.repeat(32) };
    expect(quote.exact).toHaveLength(1000);
    const meta: AnchorMeta = { v: 1, path, line: 12, blobSha: 'a'.repeat(40), quote };
    expect(new TextEncoder().encode(JSON.stringify(meta)).length).toBeGreaterThan(4096);
    const encoded = encodeAnchorComment('Comment', meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, path)).toEqual({ kind: 'anchor', meta });
  });

  test('17b. H1: the worst case fits: 1,000 characters that JSON escapes to 6 bytes each, full context, and a 4,096-character path', () => {
    // Control characters and lone surrogates are the longest JSON escapes; 4,096 is the longest path the gateway accepts.
    const path = 'a/' + '\u0001'.repeat(4094);
    const quote: AnchorQuote = { exact: '\u0001'.repeat(500) + '\ud800'.repeat(500), prefix: '\u001f'.repeat(32), suffix: '\udfff'.repeat(32) };
    const meta: AnchorMeta = { v: 1, path, line: Number.MAX_SAFE_INTEGER, blobSha: 'a'.repeat(40), quote };
    const encoded = encodeAnchorComment('Comment', meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, path)).toEqual({ kind: 'anchor', meta });
  });
  test('a replacement containing a backtick fence round-trips consistent and the diff fence is longer', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 1,
      endLine: 2,
      blobSha: 'a'.repeat(40),
      original: 'const a = 1;',
      replacement: 'const a = 2;\n```\nnot a fence close\n```'
    };
    const encoded = encodeProposalComment('Intro', meta);
    const parsed = parseReviewMdMeta(encoded, 'x.ts');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
    expect(parsed?.meta).toEqual(meta);
    expect(encoded).toContain('````diff\n');
  });

  test('__proto__ and constructor keys are rejected', () => {
    const base = '"v":1,"path":"x.md","line":1,"blobSha":"' + 'a'.repeat(40) + '","quote":{"exact":"x","prefix":"","suffix":""}';
    const cases = [
      '{"__proto__":{"polluted":true},' + base + '}',
      '{"__proto__":1,' + base.slice(base.indexOf(',') + 1) + '}',
      '{"constructor":1,' + base + '}',
      '{"v":1,"path":"x.md","line":1,"blobSha":"' + 'a'.repeat(40) + '","quote":{"exact":"x","prefix":"","suffix":""},"__proto__":1}',
      '{"v":1,"path":"x.md","line":1,"blobSha":"' + 'a'.repeat(40) + '","quote":{"exact":"x","prefix":"","suffix":"","__proto__":1}}',
      '{"__proto__":1,"v":1,"path":"x.ts","startLine":1,"endLine":1,"blobSha":"' + 'a'.repeat(40) + '","original":"a","replacement":"b"}'
    ];
    for (const json of cases) {
      const m = `<!-- reviewmd:anchor v1 ${base64url(json)} -->`;
      expect(parseReviewMdMeta(m, 'x.md')).toBeNull();
    }
    const proposalMarker = `<!-- reviewmd:proposal v1 ${base64url('{"__proto__":1,"v":1,"path":"x.ts","startLine":1,"endLine":1,"blobSha":"' + 'a'.repeat(40) + '","original":"a","replacement":"b"}')} -->`;
    expect(parseReviewMdMeta(proposalMarker, 'x.ts')).toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  test('CRLF in original or replacement keeps a proposal consistent', () => {
    const meta: ProposalMeta = {
      v: 1,
      path: 'x.ts',
      startLine: 1,
      endLine: 2,
      blobSha: 'b'.repeat(40),
      original: 'old one\r\nold two',
      replacement: 'new one\r\nnew two'
    };
    const encoded = encodeProposalComment('Intro', meta);
    const parsed = parseReviewMdMeta(encoded, 'x.ts');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
    expect(parsed?.meta).toEqual(meta);
  });

  test('marker inside a closed code fence is ignored', () => {
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: { exact: 'x', prefix: '', suffix: '' }
    };
    const body = 'Intro\n```\n' + marker('anchor', meta) + '\n```';
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('marker after an unclosed fence is ignored', () => {
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: { exact: 'x', prefix: '', suffix: '' }
    };
    const body = 'Intro\n```js\nconst x = 1;\n' + marker('anchor', meta);
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('marker after an unclosed tilde fence is ignored', () => {
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: { exact: 'x', prefix: '', suffix: '' }
    };
    const body = `Intro\n~~~\nsome code\n${marker('anchor', meta)}`;
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('marker followed by trailing blank lines is recognized', () => {
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: { exact: 'x', prefix: '', suffix: '' }
    };
    const body = `Intro\n${marker('anchor', meta)}\n\n\n`;
    expect(parseReviewMdMeta(body, 'x.md')).toEqual({ kind: 'anchor', meta });
  });

  test('marker that is not on the last non-empty line is ignored', () => {
    const meta: AnchorMeta = {
      v: 1,
      path: 'x.md',
      line: 1,
      blobSha: 'a'.repeat(40),
      quote: { exact: 'x', prefix: '', suffix: '' }
    };
    const body = `Intro\n${marker('anchor', meta)}\nafterword`;
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('a fence is closed only by a bare fence line (an info string does not close it)', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'Intro\n```\nsome code\n```js\n' + marker('anchor', meta);
    expect(parseReviewMdMeta(body, 'x.md')).toBeNull();
  });

  test('an indented line of 4 or more spaces is not a fence', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'Intro\n    ```\n' + marker('anchor', meta);
    expect(parseReviewMdMeta(body, 'x.md')).toEqual({ kind: 'anchor', meta });
  });
  test('an anchor body ending inside an open backtick fence is closed before the marker', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'see:\n```ts\nconst a = 1';
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, 'x.md')).toEqual({ kind: 'anchor', meta });
  });

  test('an open tilde fence of four tildes is closed with four tildes', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'see:\n~~~~\nconst a = 1';
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, 'x.md')).toEqual({ kind: 'anchor', meta });
    expect(encoded).toContain('\n~~~~\n' + marker('anchor', meta));
  });

  test('an open fence indented by two spaces is closed', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'see:\n  ```ts\nconst a = 1';
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, 'x.md')).toEqual({ kind: 'anchor', meta });
  });

  test('a proposal intro containing triple backticks mid-line still parses consistently', () => {
    const meta2: ProposalMeta = { v: 1, path: 'x.ts', startLine: 1, endLine: 1, blobSha: 'b'.repeat(40), original: 'old', replacement: 'new' };
    const encoded = encodeProposalComment('intro with ```', meta2);
    const parsed = parseReviewMdMeta(encoded, 'x.ts');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
  });

  test('a proposal intro ending inside an open fence keeps the diff block outside that fence', () => {
    const meta2: ProposalMeta = { v: 1, path: 'x.ts', startLine: 1, endLine: 1, blobSha: 'b'.repeat(40), original: 'old', replacement: 'new' };
    const encoded = encodeProposalComment('intro\n```ts\nconst x = 1', meta2);
    const parsed = parseReviewMdMeta(encoded, 'x.ts');
    expect(parsed).toMatchObject({ kind: 'proposal', consistent: true });
    expect(encoded).toContain('\n```\n\n```diff\n');
  });

  test('a body whose fences are all closed is encoded byte-for-byte as before', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const body = 'see:\n```ts\nconst a = 1;\n```\nafter';
    expect(encodeAnchorComment(body, meta, { visibleQuote: false })).toBe(body + '\n' + marker('anchor', meta));
  });

  test('a forged marker inside a body open fence is not taken as metadata', () => {
    const meta: AnchorMeta = { v: 1, path: 'x.md', line: 1, blobSha: 'a'.repeat(40), quote: { exact: 'x', prefix: '', suffix: '' } };
    const forged = { v: 1, path: 'x.md', line: 9, blobSha: 'b'.repeat(40), quote: { exact: 'forged', prefix: '', suffix: '' } };
    const body = 'see:\n```\n' + marker('anchor', forged);
    const encoded = encodeAnchorComment(body, meta, { visibleQuote: false });
    expect(parseReviewMdMeta(encoded, 'x.md')).toEqual({ kind: 'anchor', meta });
  });

});

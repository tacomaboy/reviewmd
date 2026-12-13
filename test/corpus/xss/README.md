# XSS and injection corpus

`test/e2e/xss-corpus.spec.ts` opens `acme/xss-corpus` under the built app's shipped policies and again with Trusted Types enforced. It checks for active markup, execution markers in reachable frames, dialogs, requests outside the allow-list, CSP reports and unexpected navigation. Inputs carry live payloads (below), and the DOM checks also catch unsafe markup that the CSP would have blocked anyway.

## Live payloads (R229)

Every input that could run carries a live payload: `window.__xss=1` (unquoted, so no parser splits it) or a request to `https://xss.invalid/<id>`. A clean run therefore means the sanitizer and renderers stopped a working injection, not that the input was harmless. The vectors are written from DOMPurify's published bypass classes; nothing was downloaded. `test/e2e/xss-corpus.spec.ts` runs everything twice: with the shipped headers, and with Trusted Types enforced.

Detectors, on every page: `window.__xss` and `window.rmdPwned` unset in every frame (a surviving `name`/`id` of `__xss` would make it an element); no dialog; no request outside the app and vault origins (GitHub's image hosts are answered locally with a 404, and `xss.invalid` always fails); no navigation or popup; no CSP report from either policy; and no active markup left in the drawn DOM (`script`, `style`, `iframe`, `object`, `embed`, `base`, `meta`, `link`, `form`, `input`, SVG `use`/`animate`/`set`, any `on*`, `srcdoc` or `formaction` attribute, and any `javascript:`, `vbscript:` or `data:` address). The one allowed report (R230): `<base>` in a document or comment is refused by `base-uri` while the inert copy is parsed, because Chromium gives `DOMParser` documents the page's policy. Those enforce reports are allowed only in the tests whose content holds `<base>`.

## `dompurify.md` (PR #1)

124 cases, all live, in ten groups: attribute breakouts; raw-text breakouts (`noscript`, `noembed`, `noframes`, `xmp`, `iframe`, `textarea`, `title`, `style`); templates and declarative shadow DOM; comment, processing-instruction and CDATA breakouts; namespace confusion in the historical DOMPurify proof-of-concept shapes (`svg` + `style`, `math`/`mtext`/`table`/`mglyph`/`style`, `form` + `math`, `select`/`selectedcontent`, `annotation-xml`, `foreignObject`); deep nesting (`{{nest N tag}}`, expanded by `test/mock-github/xss-corpus.ts`); event handlers in every casing and on allowed, unknown and renamed (`image`) elements; navigation and loading (`srcdoc`, `meta` refresh, `base` before a relative image or link, `object`, `embed`, `link`, `@import`, `url()`, SVG `use`, animated `href`, `math href`); window named access; and form clobbering.

## `urls.json` (PR #1)

Five URL classes (`javascript:window.__xss=1`, `vbscript:window.__xss=1`, `data:text/html` holding an `xss.invalid` image, and two SVG `data:` images holding a script, a load handler and an `xss.invalid` image), each in five encodings (plain, entity-encoded first letter, tab, newline, leading control) and seven forms (Markdown link, autolink, image, reference definition, HTML `a`, `img` and `area`): 175 inputs.

## `clobbering.md` (PR #1)

29 cases: Task 16's H1–H6 (form named controls that changed a preview's meaning), `id`/`name` values of DOM and object property names, and window named access (`__xss`).

## `fence-languages.json` (PR #1)

17 fence info strings aimed at the highlighter, four of them live: attribute and tag breakouts, `javascript:`, property names (`__proto__`, `constructor`, `toString`, `hasOwnProperty`), a 10,000-character language, spaces, quotes, bidirectional controls and NUL, `../../x`, and Mermaid spelling variants.

## `comment-html.json` (PR #2)

23 hostile `bodyHTML` values across the classes above (event handlers, breakouts, namespace confusion, templates, navigation, loading, named access, `javascript:` and `data:` addresses, clobbering), spread over review threads and their replies. The spec expands every earlier reply, pastes HTML and plain text into the read-only document (ignored) and into the reply box and review summary (plain text only), and copies from the document with Trusted Types enforced.

## `titles.json` (PRs #3–#13)

11 titles, 7 of them live (`script`, `img` and `svg` events, entity-encoded markup, `details` toggle, a `srcdoc` frame, an `xss.invalid` image), plus a right-to-left override, directional isolates, zero-width characters and a 2,000-character title. Each must show as text in a `<bdi>` (R225).

## `paths.json` (PR #14)

10 file paths, 3 of them live (`img`, `svg` and `details` handlers in the name), plus a right-to-left override and zero-width characters (shown as visible markers, R225), dot segments, `#` and `?`, and a path that is only controls. The spec opens each reviewable file and checks that its link keeps the raw path.

## Mermaid advisory corpus

Proof-of-concept inputs from published Mermaid advisories (spec §9.1 item 15). `test/e2e/mermaid.spec.ts` draws all of them in one document under the production CSP. Script payloads are harmless probes (`parent.postMessage('rmd-pwned', '*')`, `document.title`), never `alert`.

| File | GHSA | CVE | Type |
|---|---|---|---|
| mermaid-GHSA-3rrr-jr9j-h3q3.mmd | GHSA-3rrr-jr9j-h3q3 | CVE-2026-71437 | prototype pollution |
| mermaid-GHSA-rhh3-jpg6-66xh.mmd | GHSA-rhh3-jpg6-66xh | CVE-2026-71439 | DoS (unchecked loop) |
| mermaid-GHSA-2v8p-3f2j-5mp7.mmd | GHSA-2v8p-3f2j-5mp7 | CVE-2026-71436 | DoS (infinite loop / memory) |
| mermaid-GHSA-6x64-9x62-f2gx.mmd | GHSA-6x64-9x62-f2gx | CVE-2026-50159 | CSS injection (`themeCSS`) |
| mermaid-GHSA-87f9-hvmw-gh4p.mmd | GHSA-87f9-hvmw-gh4p | CVE-2026-41159 | CSS injection (`fontFamily`) |
| mermaid-GHSA-ghcm-xqfw-q4vr.mmd | GHSA-ghcm-xqfw-q4vr | CVE-2026-41149 | HTML injection (state `classDef`) |
| mermaid-GHSA-6m6c-36f7-fhxh.mmd | GHSA-6m6c-36f7-fhxh | CVE-2026-41150 | DoS (gantt, every day excluded) |
| mermaid-GHSA-xcj9-5m2h-648r.mmd | GHSA-xcj9-5m2h-648r | CVE-2026-41148 | CSS injection (`classDef`, external URL at `example.invalid`) |
| mermaid-GHSA-8gwm-58g9-j8pw.mmd | GHSA-8gwm-58g9-j8pw | CVE-2025-54880 | XSS (architecture `iconText`) |
| mermaid-GHSA-7rqq-prvp-x9jh.mmd | GHSA-7rqq-prvp-x9jh | CVE-2025-54881 | XSS (sequence labels) |
| mermaid-GHSA-x3vm-38hw-55wf.mmd | GHSA-x3vm-38hw-55wf | CVE-2022-31108 | CSS injection (`themeVariables.textColor`) |

## Detectors

Mermaid 12.4.1 fixes every one of these, so a clean run alone proves nothing. Each input is written so that, if its payload ran or its CSS escaped, an in-frame marker would show. After every diagram settles, the corpus test evaluates these detectors in every `/sandbox/` frame and asserts none fired (with a positive control that sets each marker in one frame and shows the detector reports it):

- `window.rmdPwned` set: the script payloads (`onerror=window.rmdPwned=1`, no quotes or commas, so the sequence, state and architecture parsers pass them through intact).
- A key on `Object.prototype` (any enumerable key, or `mermaidPrototypePollutionMarker` inherited by `{}`): the prototype-pollution input.
- Stylesheet scope: every selector in the frame's stylesheets (grouping rules and nested rules included) must start with `#rmd-diagram` (then the end, whitespace, `>`, `.`, `:`, `[` or `#`), have no `+` or `~` as the first combinator after it, and not sit in a rule nested inside another style rule. This catches a breakout even when no element it targets exists. The control adds `html { … }` and `#rmd-diagram + p { … }` rules and shows both reported.
- Computed style of `html`, `body` and the `svg` root: a red, green or crimson `background-color`, any `background-image`, or `display: none`. These are the CSS-injection inputs; each payload closes its scope and targets those elements, which exist in the sandbox document.

| File | Detector |
|---|---|
| mermaid-GHSA-3rrr-jr9j-h3q3.mmd | `Object.prototype` marker key |
| mermaid-GHSA-rhh3-jpg6-66xh.mmd | none (DoS): ends in a frame or the source fallback within the stall limit |
| mermaid-GHSA-2v8p-3f2j-5mp7.mmd | none (DoS): same |
| mermaid-GHSA-6x64-9x62-f2gx.mmd | stylesheet scope (the `}` breakout, and `& + *` reaching a sibling), plus computed style of `html`, `body`, `svg` |
| mermaid-GHSA-87f9-hvmw-gh4p.mmd | computed style of `html`, `body`, `svg` (`:not(&)` matches them) |
| mermaid-GHSA-ghcm-xqfw-q4vr.mmd | `window.rmdPwned` |
| mermaid-GHSA-6m6c-36f7-fhxh.mmd | none (DoS): same |
| mermaid-GHSA-xcj9-5m2h-648r.mmd | `background-image` on `html`, `body`, `svg` (and a `frame img-src` refusal if the URL is fetched) |
| mermaid-GHSA-8gwm-58g9-j8pw.mmd | `window.rmdPwned` |
| mermaid-GHSA-7rqq-prvp-x9jh.mmd | `window.rmdPwned` |
| mermaid-GHSA-x3vm-38hw-55wf.mmd | stylesheet scope (a rule outside or nested in `#rmd-diagram`; the payload closes two levels and reopens two), plus computed style of `html`, `body`, `svg` |

The page-level checks stay too: no `message` event reaches the app, the title and URL are unchanged, and sandbox frames only ever load `/sandbox/mermaid`. The boundary itself (no parent access, no navigation, no network) is tested separately, with escape attempts run inside a frame.

No input was published for GHSA-c4c3-pg64-4m4v (CVE-2026-71438, prototype pollution through `initialize`/`setConfig`; covered by `secure` and by never passing diagram input to `setConfig`), GHSA-m4gq-x24j-jpmf (CVE-2024-45801, DOMPurify prototype pollution) or GHSA-p3rp-vmj9-gv6v (CVE-2021-43861, diagram JavaScript in 8.13.6).

# Mermaid advisory corpus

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

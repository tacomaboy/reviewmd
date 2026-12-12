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

No input was published for GHSA-c4c3-pg64-4m4v (CVE-2026-71438, prototype pollution through `initialize`/`setConfig`; covered by `secure` and by never passing diagram input to `setConfig`), GHSA-m4gq-x24j-jpmf (CVE-2024-45801, DOMPurify prototype pollution) or GHSA-p3rp-vmj9-gv6v (CVE-2021-43861, diagram JavaScript in 8.13.6).

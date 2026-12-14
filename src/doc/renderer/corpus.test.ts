// @vitest-environment happy-dom
// R113: realistic README, CHANGELOG, CONTRIBUTING and documentation files (written fresh for this corpus in the style of
// popular projects; no copied text) are never refused, never lose text, and render; together they use every GFM feature.
import { afterEach, describe, expect, test } from 'vitest';
import { parseChecked } from '../guard-work';
import { parseMdast } from '../source';
import { guardInProcess } from '../test-support/inprocess-worker';
import { createReviewEditor, type ReviewEditor } from './editor';
import { createDocParser } from './schema';

const found = import.meta.glob('/test/corpus/markdown/*.md', { query: '?raw', import: 'default', eager: true }) as Record<string, string>;
const REALISTIC = Object.keys(found).filter((f) => /\/(2[5-9]|3[0-9])-[\w-]+\.md$/.test(f)).sort();

const opened: ReviewEditor[] = [];
afterEach(() => { opened.splice(0).forEach((e) => e.destroy()); document.body.replaceChildren(); });

describe('R113: the realistic corpus', () => {
  test('has at least 10 README, CHANGELOG, CONTRIBUTING and documentation files', () => {
    expect(REALISTIC.length).toBeGreaterThanOrEqual(10);
    const kinds = REALISTIC.join(' ');
    for (const k of ['readme', 'changelog', 'contributing']) expect(kinds).toContain(k);
  });

  test.each(REALISTIC)('%s is not refused, loses no text, and renders', async (file) => {
    const text = found[file]!;
    expect(parseChecked(await createDocParser(), text).ok).toBe(true); // includes the text-coverage check (R106)
    const r = await guardInProcess(text);
    expect(r.status).toBe('ok');
    if (r.status !== 'ok') return;
    const el = document.createElement('div');
    document.body.append(el);
    const ed = await createReviewEditor(el, { doc: r.doc, theme: 'light', mermaid: { render: async () => 'error' } });
    opened.push(ed);
    expect(el.querySelector('.ProseMirror')!.textContent!.length).toBeGreaterThan(200);
  });

  test('together they use every GFM feature', () => {
    const types = new Set<string>();
    const html: string[] = [];
    let alerts = 0;
    let tabs = 0;
    for (const f of REALISTIC) {
      const text = found[f]!;
      const walk = (n: { type: string; value?: string; children?: unknown[] }) => {
        types.add(n.type);
        if (n.type === 'html' && n.value) html.push(n.value);
        for (const c of n.children ?? []) walk(c as typeof n);
      };
      walk(parseMdast(text) as never);
      alerts += (text.match(/^>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gm) ?? []).length;
      tabs += (text.match(/^\t+</gm) ?? []).length;
    }
    for (const t of ['heading', 'paragraph', 'emphasis', 'strong', 'delete', 'inlineCode', 'code', 'link', 'linkReference', 'definition', 'image', 'list', 'listItem',
      'table', 'tableRow', 'tableCell', 'blockquote', 'thematicBreak', 'break', 'footnoteReference', 'footnoteDefinition', 'html', 'yaml', 'math']) {
      expect(types.has(t), t).toBe(true);
    }
    expect(alerts).toBeGreaterThanOrEqual(5);
    expect(tabs).toBeGreaterThan(0); // tab-indented HTML in list items (type-fest style)
    expect(html.some((h) => h.startsWith('<details'))).toBe(true);
    expect(REALISTIC.some((f) => /```mermaid/.test(found[f]!))).toBe(true);
    expect(REALISTIC.some((f) => /- \[x\]/.test(found[f]!))).toBe(true);
    expect(REALISTIC.some((f) => /\| <br> \|/.test(found[f]!))).toBe(true);
  });
});

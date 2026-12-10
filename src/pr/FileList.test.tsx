// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { PrFile, PrRef } from '../../shared/gateway/types';
import { FileList } from './FileList';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PR: PrRef = { owner: 'acme', repo: 'docs', number: 7 };
const file = (path: string, status: PrFile['status'] = 'modified', previousPath: string | null = null): PrFile => ({ path, previousPath, status, patch: '', blobSha: 'c'.repeat(40), binary: false });

let host: HTMLElement;
let root: Root;
beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

function show(files: PrFile[], o: { counts?: Record<string, number> | null; incomplete?: boolean } = {}) {
  act(() => { root.render(<FileList pr={PR} files={files} counts={o.counts === undefined ? {} : o.counts} incomplete={o.incomplete ?? false} />); });
}
const text = () => host.textContent ?? '';
const links = () => [...host.querySelectorAll('a')];

describe('FileList', () => {
  test('empty state when PR has no openable Markdown: says so and lists the other files', () => {
    show([file('src/app.ts'), file('package.json')]);
    expect(text()).toContain('This PR has no Markdown files to review');
    expect(text()).toContain('src/app.ts');
    expect(text()).toContain('package.json');
    expect(links()).toHaveLength(0);
  });

  test('empty state also covers a PR that only removed Markdown', () => {
    show([file('docs/old.md', 'removed')]);
    expect(text()).toContain('This PR has no Markdown files to review');
    expect(text()).toContain('docs/old.md');
    expect(links()).toHaveLength(0);
  });

  test('a PR with no files at all still shows the empty state', () => {
    show([]);
    expect(text()).toContain('This PR has no Markdown files to review');
  });

  test('openable files are links to the file route; counts are shown per path', () => {
    show([file('docs/guide.md'), file('docs/spec.md'), file('docs/none.md')], { counts: { 'docs/guide.md': 1, 'docs/spec.md': 12 } });
    expect(links().map((a) => a.getAttribute('href'))).toEqual([
      '#/acme/docs/pull/7?file=docs%2Fguide.md', '#/acme/docs/pull/7?file=docs%2Fspec.md', '#/acme/docs/pull/7?file=docs%2Fnone.md',
    ]);
    const items = [...host.querySelectorAll('li')].map((li) => li.textContent ?? '');
    expect(items[0]).toContain('1 comment');
    expect(items[0]).not.toContain('1 comments');
    expect(items[1]).toContain('12 comments');
    expect(items[2]).toContain('No comments');
    expect(text()).not.toContain('This PR has no Markdown files');
  });

  test('removed .md is listed but not openable; renamed shows the new path, with the old one as secondary text', () => {
    show([file('docs/old.md', 'removed'), file('docs/new.md', 'renamed', 'docs/before.md')]);
    expect(links().map((a) => a.textContent)).toEqual(['docs/new.md']);
    expect(text()).toContain('docs/old.md');
    expect(text()).toContain('removed');
    expect(text()).toContain('renamed from docs/before.md');
    const removed = [...host.querySelectorAll('li')].find((li) => (li.textContent ?? '').includes('docs/old.md'))!;
    expect(removed.querySelector('a')).toBeNull();
  });

  test('other files are listed as "not shown in Review-MD"', () => {
    show([file('docs/guide.md'), file('src/app.ts')]);
    const other = [...host.querySelectorAll('li')].find((li) => (li.textContent ?? '').includes('src/app.ts'))!;
    expect(other.textContent).toContain('not shown in Review-MD');
    expect(other.querySelector('a')).toBeNull();
  });

  test('extensions are matched in any case', () => {
    show([file('A.MD'), file('b.Markdown')]);
    expect(links()).toHaveLength(2);
  });

  test('a failed thread load still shows the list, without counts, plus a plain note', () => {
    show([file('docs/guide.md')], { counts: null });
    expect(links()).toHaveLength(1);
    expect(text()).toContain("Comment counts couldn't be loaded");
    expect(text()).not.toMatch(/\d+ comments?/);
    expect(text()).not.toContain('No comments');
  });

  test('when the list may be cut short, it says so', () => {
    show([file('docs/guide.md')], { incomplete: true });
    expect(text()).toContain('This list may be incomplete');
  });

  test('paths are plain text, never markup', () => {
    const evil = '<img src=x onerror=alert(1)>.md';
    show([file(evil), file('<b>other</b>.ts')]);
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('b')).toBeNull();
    expect(text()).toContain(evil);
    expect(links()[0]!.getAttribute('href')).toBe(`#/acme/docs/pull/7?file=${encodeURIComponent(evil)}`);
  });

  test('a path the route would refuse is shown but not linked', () => {
    show([file('../outside.md'), file('docs/ok.md')]);
    expect(links().map((a) => a.textContent)).toEqual(['docs/ok.md']);
    expect(text()).toContain('../outside.md');
  });
});

// @vitest-environment jsdom
// Final review, source map: GitHub line comments drawn on the Rendered view, through the parse Worker's real work and
// the review editor, land on their own lines and draw a highlight over them.
import { expect, test } from 'vitest';
import type { Comment, Thread } from '../../shared/gateway/types';
import { renderedReview } from '../review/earmarks';
import type { Placement } from '../review/threads';
import { splitsPair } from './guard-protocol';
import { createReviewEditor, type ReviewEditor } from './renderer/editor';
import { guarded } from './test-support/inprocess-worker';

const comment = (id: string): Comment => ({
  id, state: 'SUBMITTED', author: null, association: 'NONE', body: '', bodyHtml: '', createdAt: '', updatedAt: '', editor: null,
});
const thread = (id: string): Thread => ({
  id, path: 'a.md', subjectType: 'LINE', line: 1, startLine: null, originalLine: 1, diffSide: 'RIGHT', startDiffSide: null,
  isResolved: false, isOutdated: false, viewerCanResolve: false, viewerCanUnresolve: false, viewerCanReply: false,
  comments: [comment(`${id}c`)],
});
const onLines = (id: string, startLine: number, endLine = startLine): Placement => ({ kind: 'line', thread: thread(id), startLine, endLine });

async function withEditor<T>(text: string, run: (editor: ReviewEditor) => T): Promise<T> {
  const { doc } = await guarded(text);
  const editor = await createReviewEditor(document.createElement('div'), { doc, theme: 'light', mermaid: { render: async () => 'error' } });
  try {
    return run(editor);
  } finally {
    editor.destroy();
  }
}

/** Each thread's highlighted text, by thread id. */
function highlighted(editor: ReviewEditor, placements: Placement[]): Record<string, string> {
  const review = renderedReview(placements, { doc: editor.doc, map: editor.sourceMap, showResolved: false });
  expect(review.anchors.size).toBe(placements.length);
  return Object.fromEntries(review.highlights.map((h) => [h.thread, editor.doc.textBetween(h.from, h.to, '\n')]));
}

test('F-19: line comments on a Keep a Changelog file, whose version links the editor drops, sit on their own lines', async () => {
  const text = '# Changelog\n\n## [1.1.0] - 2026-11-02\n\n- Faster sync.\n\n## [1.0.0] - 2026-10-01\n\n- First release.\n\n' +
    '[1.1.0]: https://github.com/example/app/compare/v1.0.0...v1.1.0\n[1.0.0]: https://github.com/example/app/releases/tag/v1.0.0\n';
  await withEditor(text, (editor) => {
    expect(editor.sourceMap.coarse).toBe(false);
    expect(highlighted(editor, [onLines('t1', 3), onLines('t2', 9)])).toEqual({ t1: '1.1.0 - 2026-11-02', t2: 'First release.' });
  });
});

test('F-45: a comment on the line before a blank line inside a loose list highlights that line', async () => {
  await withEditor('1. first\n\n   more about the first\n\n2. second\n', (editor) => {
    expect(highlighted(editor, [onLines('t1', 3)])).toEqual({ t1: 'more about the first' });
  });
});

test('F-47: a comment on a line of a wrapped paragraph of emoji never cuts an emoji in half', async () => {
  const rocket = '\u{1F680}';
  await withEditor(`ab\n${rocket.repeat(10)}\n`, (editor) => {
    const review = renderedReview([onLines('t1', 1), onLines('t2', 2)], { doc: editor.doc, map: editor.sourceMap, showResolved: false });
    const text = editor.doc.child(0).textContent;
    for (const h of review.highlights) {
      expect(splitsPair(text, h.from - 1), `${h.thread} from`).toBe(false);
      expect(splitsPair(text, h.to - 1), `${h.thread} to`).toBe(false);
    }
    for (const at of review.anchors.values()) expect(splitsPair(text, at - 1)).toBe(false);
  });
});

test('F-48: in a file that starts with two byte-order marks, a comment on a one-line paragraph highlights that paragraph', async () => {
  await withEditor('﻿﻿first\n\nsecond\n\nthird\n', (editor) => {
    expect(highlighted(editor, [onLines('t1', 3), onLines('t2', 5)])).toEqual({ t1: 'second', t2: 'third' });
  });
});

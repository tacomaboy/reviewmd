import { describe, expect, test } from 'vitest';
import { parsePatch, buildLineIndex } from './hunks';

describe('hunks', () => {
  describe('parsePatch', () => {
    test('context and + lines get RIGHT numbers; - lines do not advance', () => {
      const patch = '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c';
      const hunks = parsePatch(patch);
      expect(hunks).toHaveLength(1);
      const hunk = hunks[0];
      expect(hunk).toEqual({
        index: 0,
        newStart: 1,
        newCount: 3,
        rightLines: [1, 2, 3],
        addedLines: [2],
      });
    });

    test('"\\ No newline at end of file" is ignored', () => {
      const patch = '@@ -1,2 +1,2 @@\n a\n+B\n\\ No newline at end of file';
      const hunks = parsePatch(patch);
      expect(hunks).toHaveLength(1);
      const hunk = hunks[0];
      expect(hunk.rightLines).toEqual([1, 2]);
      expect(hunk.addedLines).toEqual([2]);
    });

    test('sameHunk false across hunks, true within', () => {
      const patch = '@@ -1,1 +1,1 @@\n a\n@@ -2,1 +2,1 @@\n b';
      const hunks = parsePatch(patch);
      const index = buildLineIndex(hunks);
      expect(index.sameHunk(1, 1)).toBe(true);
      expect(index.sameHunk(2, 2)).toBe(true);
      expect(index.sameHunk(1, 2)).toBe(false);
      expect(index.sameHunk(2, 1)).toBe(false);
    });

    test('null patch -> nothing commentable', () => {
      const index = buildLineIndex(null);
      expect(index.hunkOf(1)).toBeUndefined();
      expect(index.isAdded(1)).toBe(false);
    });

    test('two hunks, one with a missing count, and one for +c,0', () => {
      const patch = '@@ -1 +1 @@\n a\n@@ -10,2 +20,0 @@';
      const hunks = parsePatch(patch);
      expect(hunks).toHaveLength(2);
      expect(hunks[0]).toEqual({
        index: 0,
        newStart: 1,
        newCount: 1,
        rightLines: [1],
        addedLines: [],
      });
      expect(hunks[1]).toEqual({
        index: 1,
        newStart: 20,
        newCount: 0,
        rightLines: [],
        addedLines: [],
      });
    });

    test('empty patch returns []', () => {
      expect(parsePatch('')).toEqual([]);
    });

    test('malformed header is skipped, not thrown', () => {
      const patch = '@@ -1 +1 @@\n a\n@@ malformed\n b';
      expect(() => parsePatch(patch)).not.toThrow();
      const hunks = parsePatch(patch);
      expect(hunks).toHaveLength(1);
      expect(hunks[0].rightLines).toEqual([1]);
    });

    test('a valid header after a malformed one still starts a hunk', () => {
      const patch = '@@ -1 +1 @@\n a\n@@ malformed\n b\n@@ -5,1 +7,1 @@\n+c';
      const hunks = parsePatch(patch);
      expect(hunks).toHaveLength(2);
      expect(hunks[1]).toEqual({
        index: 1,
        newStart: 7,
        newCount: 1,
        rightLines: [7],
        addedLines: [7],
      });
    });
  });
});

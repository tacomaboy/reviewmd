// @vitest-environment happy-dom
import { beforeEach, describe, expect, test } from 'vitest';
import { RecentPrs } from './recent-prs';

const pr = (n: number, repo = 'b') => ({ owner: 'a', repo, number: n });
beforeEach(() => localStorage.clear());

describe('RecentPrs', () => {
  test('most recent first, de-duplicated, max 20', () => {
    for (let i = 1; i <= 25; i++) RecentPrs.add('gh:1', pr(i));
    const l = RecentPrs.list('gh:1');
    expect(l).toHaveLength(20);
    expect(l[0]).toEqual(pr(25));
    expect(l.at(-1)).toEqual(pr(6));
    RecentPrs.add('gh:1', pr(10));
    expect(RecentPrs.list('gh:1')[0]).toEqual(pr(10));
    expect(RecentPrs.list('gh:1').filter((p) => p.number === 10)).toHaveLength(1);
    expect(RecentPrs.list('gh:1')).toHaveLength(20);
  });

  test('per user, and clear only clears that user', () => {
    RecentPrs.add('gh:1', pr(1)); RecentPrs.add('vault', pr(2));
    expect(RecentPrs.list('gh:2')).toEqual([]);
    RecentPrs.clear('gh:1');
    expect(RecentPrs.list('gh:1')).toEqual([]);
    expect(RecentPrs.list('vault')).toEqual([pr(2)]);
    expect(localStorage.getItem('rmd:recent:gh:1')).toBeNull();
  });

  test('every stored entry is re-validated; bad ones are dropped, good ones kept', () => {
    localStorage.setItem('rmd:recent:gh:1', JSON.stringify([pr(3), { owner: '-x', repo: 'b', number: 1 }, { owner: 'a', repo: 'b', number: 0 }, 'str', null, { owner: 'a', repo: 'b', number: 4, extra: 1 }, pr(5)]));
    expect(RecentPrs.list('gh:1')).toEqual([pr(3), pr(5)]);
  });

  test('corrupt or wrong-shaped storage resets the key and never throws', () => {
    for (const bad of ['{nope', '{}', '"x"', 'null']) {
      localStorage.setItem('rmd:recent:gh:1', bad);
      expect(RecentPrs.list('gh:1')).toEqual([]);
      expect(localStorage.getItem('rmd:recent:gh:1')).toBeNull();
    }
  });

  test('an invalid PR is not stored, and an invalid user key writes nothing', () => {
    RecentPrs.add('gh:1', { owner: '..', repo: 'b', number: 1 });
    RecentPrs.add('nope', pr(1));
    expect(localStorage.length).toBe(0);
  });

  test('stores only the PR reference', () => {
    RecentPrs.add('gh:1', pr(1));
    expect(localStorage.getItem('rmd:recent:gh:1')).toBe('[{"owner":"a","repo":"b","number":1}]');
  });
});

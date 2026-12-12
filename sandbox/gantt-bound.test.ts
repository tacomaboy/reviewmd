import { expect, test } from 'vitest';
import { ganttWithinBound } from './gantt-bound';

const chart = (...lines: string[]) => ['gantt', ...lines.map((l) => `  ${l}`)].join('\n');

test('refuses the measured input: a non-matching excludes and a 2,000,000 day task', () => {
  const src = chart('dateFormat YYYY-MM-DD', 'excludes 1999-01-01', 'section s', 't :a1, 2020-01-01, 2000000d');
  expect(ganttWithinBound(src)).toBe(false);
});

test.each(['100000w', '5000000h', '20000M', '2000y', '99999999999999999999999d'])('refuses a large %s task', (d) => {
  expect(ganttWithinBound(chart('excludes weekends', `t :a1, 2020-01-01, ${d}`))).toBe(false);
});

test('refuses a long after chain and many tasks whose total is large', () => {
  const lines = ['excludes 1999-01-01', 't0 :a0, 2020-01-01, 1d'];
  for (let i = 1; i <= 40; i++) lines.push(`t${i} :a${i}, after a${i - 1}, 1000d`);
  expect(ganttWithinBound(chart(...lines))).toBe(false);
});

test('refuses ends it cannot size: until, and a date in another format', () => {
  expect(ganttWithinBound(chart('excludes weekends', 'a :a1, 2020-01-01, 1d', 'b :b1, 1900-01-01, until a1'))).toBe(false);
  expect(ganttWithinBound(chart('dateFormat YYYY', 'excludes 1999-01-01', 't :a1, 1000, 9000'))).toBe(false);
});

test('accepts any size without excludes', () => {
  expect(ganttWithinBound(chart('t :a1, 2020-01-01, 2000000d'))).toBe(true);
  expect(ganttWithinBound(chart('includes 2020-01-01', 't :a1, 2020-01-01, 2000000d'))).toBe(true);
});

test('accepts explicit end dates with excludes, however far apart', () => {
  expect(ganttWithinBound(chart('excludes weekends', 't :a1, 1900-01-01, 2900-01-01'))).toBe(true);
});

test('accepts an ordinary two-year chart with excludes weekends', () => {
  const lines = ['dateFormat YYYY-MM-DD', 'excludes weekends', 'section Build'];
  for (let i = 0; i < 24; i++) lines.push(`Month ${i} :m${i}, ${i === 0 ? '2024-01-01' : `after m${i - 1}`}, 30d`);
  lines.push('Long :crit, l1, 2024-01-01, 365d', 'Short :done, 2024-02-01, 3d', 'Next :2w');
  expect(ganttWithinBound(chart(...lines))).toBe(true);
});

test('ignores other diagram types, front matter, comments and keyword lines', () => {
  expect(ganttWithinBound('flowchart TD\n  excludes x\n  A --> B')).toBe(true);
  expect(ganttWithinBound('---\ntitle: x\n---\n' + chart('title: x: y', '%% excludes 1999-01-01', 't :a1, 2020-01-01, 2000000d'))).toBe(true);
  expect(ganttWithinBound('---\ntitle: x\n---\n' + chart('excludes 1999-01-01', 't :a1, 2020-01-01, 2000000d'))).toBe(false);
});

test('statements separated by a semicolon count', () => {
  expect(ganttWithinBound('gantt\n  excludes 1999-01-01; t :a1, 2020-01-01, 2000000d')).toBe(false);
});

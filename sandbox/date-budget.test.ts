import dayjs from 'dayjs';
import advancedFormat from 'dayjs/plugin/advancedFormat.js';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
import duration from 'dayjs/plugin/duration.js';
import isoWeek from 'dayjs/plugin/isoWeek.js';
import { afterEach, expect, test } from 'vitest';
import { installDateBudget } from './date-budget';

type Fn = (...args: unknown[]) => unknown;
const dayjsProto = dayjs.prototype as unknown as Record<'add' | 'format' | 'parse', Fn>;
const dateProto = Date.prototype as unknown as Record<string, Fn>;
const DATE_NAMES = Object.getOwnPropertyNames(Date.prototype).filter((name) => /^set/.test(name));

// A first install brings the plugins in and passes every call through (it is never armed). Its state is the baseline that
// each test restores, so every test installs on top of it with a fresh budget and nothing stays tripped for the next one.
installDateBudget(1, () => 0);
const baseline = {
  dayjs: { add: dayjsProto.add, format: dayjsProto.format, parse: dayjsProto.parse },
  date: Object.fromEntries(DATE_NAMES.map((name) => [name, dateProto[name]!])),
};
afterEach(() => {
  Object.assign(dayjsProto, baseline.dayjs);
  Object.assign(dateProto, baseline.date);
});

let time = 0;
let step = 0;
/** A clock the test sets by hand; with a step, every read also moves it on, which simulates time spent inside a call. */
const now = () => {
  const read = time;
  time += step;
  return read;
};
function fresh(budgetMs: number) {
  time = 0;
  step = 0;
  return installDateBudget(budgetMs, now);
}

test('the install brings in the plugins Mermaid uses', () => {
  expect(dayjs('2020-01-05').format('Do')).toBe('5th'); // advancedFormat
});

test('before arm, nothing throws or is charged, a 1,000 character format included', () => {
  const budget = fresh(10);
  step = 1000;
  expect(() => dayjs('2020-01-01').add(1, 'day').format('Y'.repeat(1000))).not.toThrow();
  expect(() => new Date(0).setTime(1)).not.toThrow();
  expect(budget.tripped).toBe(false);
});

test('time from arm to the first call is not charged', () => {
  const budget = fresh(10);
  budget.arm();
  time = 10_000;
  expect(() => new Date(0).setTime(1)).not.toThrow();
  expect(budget.tripped).toBe(false);
});

test('a gap of 5 ms or more is never charged', () => {
  const budget = fresh(20);
  budget.arm();
  for (let i = 0; i < 100; i++) {
    time += 5;
    expect(() => new Date(0).setTime(1)).not.toThrow();
  }
  expect(budget.tripped).toBe(false);
});

test('short gaps add up, and the call after the total passes the budget throws and trips', () => {
  const budget = fresh(20);
  budget.arm();
  new Date(0).setTime(1); // spent 0
  for (let i = 0; i < 5; i++) {
    time += 4; // each short gap adds 4: 4, 8, 12, 16, 20
    expect(() => new Date(0).setTime(1)).not.toThrow();
  }
  expect(budget.tripped).toBe(false);
  time += 4; // 24 is over 20
  expect(() => new Date(0).setTime(1)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('time inside calls adds up and trips', () => {
  const budget = fresh(25);
  budget.arm();
  step = 10; // every read of the clock moves it on: each call takes 10 ms, and the gaps between calls are long
  const d = new Date(0);
  for (let i = 0; i < 3; i++) expect(() => d.setTime(1)).not.toThrow(); // spent 10, 20, 30
  expect(() => d.setTime(1)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('once tripped it stays tripped, even if the clock goes back', () => {
  const budget = fresh(0);
  budget.arm();
  step = 10;
  new Date(0).setTime(1); // spent 10
  expect(() => new Date(0).setTime(1)).toThrow();
  time = 0;
  step = 0;
  expect(() => dayjs('2020-01-01').format('YYYY')).toThrow('date work over the budget');
  expect(() => dayjs('2020-01-01').add(1, 'day')).toThrow('date work over the budget');
  expect(() => new Date(0).setHours(1)).toThrow('date work over the budget');
});

test('a Date setter is a checkpoint that charges and trips', () => {
  const budget = fresh(25);
  budget.arm();
  step = 10;
  const d = new Date(0);
  for (const name of ['setMilliseconds', 'setUTCDate', 'setFullYear']) expect(() => dateProto[name]!.call(d, 5)).not.toThrow();
  expect(() => d.setMonth(1)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('dayjs add, which calls Date#setDate inside, is charged once and not twice', () => {
  const budget = fresh(25);
  const d = dayjs('2020-01-01');
  budget.arm();
  step = 10;
  for (let i = 0; i < 3; i++) expect(() => d.add(1, 'day')).not.toThrow(); // 10 each when charged once
  expect(() => d.add(1, 'day')).toThrow('date work over the budget');
});

test('a format over 200 characters trips in format; 200 passes', () => {
  const budget = fresh(1e9);
  budget.arm();
  const d = dayjs('2020-01-01');
  expect(() => d.format('Y'.repeat(200))).not.toThrow();
  expect(budget.tripped).toBe(false);
  expect(() => d.format('Y'.repeat(201))).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('a format over 200 characters trips in parse; 200 passes', () => {
  const budget = fresh(1e9);
  budget.arm();
  expect(() => dayjs('2020', 'x'.repeat(200), true)).not.toThrow();
  expect(budget.tripped).toBe(false);
  expect(() => dayjs('2020', 'x'.repeat(201), true)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('a list of formats with one over 200 characters trips in parse', () => {
  const budget = fresh(1e9);
  budget.arm();
  expect(() => dayjs('2020', ['YYYY', 'x'.repeat(201)], true)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('extending dayjs with the four plugins again changes nothing, so Mermaid\'s own extend calls do nothing', () => {
  fresh(100);
  const before = { add: dayjsProto.add, format: dayjsProto.format, parse: dayjsProto.parse };
  for (const plugin of [isoWeek, customParseFormat, advancedFormat, duration]) dayjs.extend(plugin);
  expect(dayjsProto.add).toBe(before.add);
  expect(dayjsProto.format).toBe(before.format);
  expect(dayjsProto.parse).toBe(before.parse);
});

test('the wrappers return what the originals return', () => {
  const budget = fresh(1e9);
  budget.arm();
  expect(dayjs('2020-01-01').add(2, 'day').format('YYYY-MM-DD')).toBe('2020-01-03');
  expect(dayjs('03-02-2021', 'DD-MM-YYYY').format('YYYY-MM-DD')).toBe('2021-02-03');
  expect(new Date(0).setTime(5)).toBe(5);
  expect(budget.tripped).toBe(false);
});

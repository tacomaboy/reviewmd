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
const DATE_NAMES = Object.getOwnPropertyNames(Date.prototype).filter((name) => /^(set|get)/.test(name) || name === 'valueOf');
const READS = [
  'valueOf', 'getTime',
  'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds',
  'getUTCFullYear', 'getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCHours', 'getUTCMinutes', 'getUTCSeconds', 'getUTCMilliseconds',
  'getTimezoneOffset',
];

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
/**
 * A clock the test sets by hand; with a step, every read also moves it on, which simulates time spent inside a call.
 * A checked call reads the clock twice (on entry and on return), so with a step of 10 each call takes 10 ms inside, and
 * the next call starts one step later. Tests that want a long gap between calls move `time` on themselves.
 */
const now = () => {
  const read = time;
  time += step;
  return read;
};
function fresh(budgetMs: number, clock: () => number = now) {
  time = 0;
  step = 0;
  return installDateBudget(budgetMs, clock);
}

test('the install brings in the plugins Mermaid uses', () => {
  expect(dayjs('2020-01-05').format('Do')).toBe('5th'); // advancedFormat
});

test('before arm, nothing throws or is charged, a 1,000 character format and date value included', () => {
  const budget = fresh(10);
  step = 1000;
  expect(() => dayjs('2020-01-01').add(1, 'day').format('Y'.repeat(1000))).not.toThrow();
  expect(() => dayjs('2'.repeat(1000))).not.toThrow();
  expect(() => new Date(0).setTime(1)).not.toThrow();
  expect(() => new Date(0).getTime() + new Date(0).getUTCHours()).not.toThrow();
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
  // Each call takes 0.125 ms inside, which also shows the clock is fine; 4.875 more makes every gap exactly 5 ms.
  step = 0.125;
  for (let i = 0; i < 100; i++) {
    time += 4.875;
    expect(() => new Date(0).setTime(1)).not.toThrow();
  }
  expect(budget.tripped).toBe(false); // 100 calls of 0.125 ms inside: 12.5 ms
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
  step = 10; // each call takes 10 ms inside; the 100 ms between calls is a wait
  const d = new Date(0);
  for (let i = 0; i < 2; i++) {
    expect(() => d.setTime(1)).not.toThrow(); // spent 10, 20
    time += 100;
  }
  expect(budget.tripped).toBe(false);
  expect(() => d.setTime(1)).not.toThrow(); // spent 30: over while it ran, so it trips on return without throwing
  expect(budget.tripped).toBe(true);
  time += 100;
  expect(() => d.setTime(1)).toThrow('date work over the budget');
});

test('a single call that passes the budget while it runs trips on return, and returns its result without throwing', () => {
  const budget = fresh(5);
  budget.arm();
  step = 10;
  let result: unknown;
  expect(() => { result = new Date(0).setTime(7); }).not.toThrow();
  expect(result).toBe(7);
  expect(budget.tripped).toBe(true);
  expect(() => new Date(0).getTime()).toThrow('date work over the budget');
});

test('once tripped it stays tripped, even if the clock goes back', () => {
  const budget = fresh(0);
  budget.arm();
  step = 10;
  new Date(0).setTime(1); // spent 10: trips on return
  expect(budget.tripped).toBe(true);
  expect(() => new Date(0).setTime(1)).toThrow();
  time = 0;
  step = 0;
  expect(() => dayjs('2020-01-01').format('YYYY')).toThrow('date work over the budget');
  expect(() => dayjs('2020-01-01').add(1, 'day')).toThrow('date work over the budget');
  expect(() => new Date(0).setHours(1)).toThrow('date work over the budget');
  expect(() => new Date(0).valueOf()).toThrow('date work over the budget');
});

test('a Date setter is a checkpoint that charges and trips', () => {
  const budget = fresh(25);
  budget.arm();
  step = 10;
  const d = new Date(0);
  for (const name of ['setMilliseconds', 'setUTCDate', 'setFullYear']) {
    expect(() => dateProto[name]!.call(d, 5)).not.toThrow(); // spent 10, 20, 30 (the third trips on return)
    time += 100;
  }
  expect(budget.tripped).toBe(true);
  expect(() => d.setMonth(1)).toThrow('date work over the budget');
});

test.each(READS)('the Date read %s is a checkpoint that charges and trips', (name) => {
  const budget = fresh(5);
  budget.arm();
  step = 10;
  const d = new Date(0);
  expect(() => dateProto[name]!.call(d)).not.toThrow(); // 10 inside, over 5: trips on return
  expect(budget.tripped).toBe(true);
  expect(() => dateProto[name]!.call(d)).toThrow('date work over the budget');
});

test('comparing two Dates and calling getters are checkpoints that charge and trip', () => {
  const budget = fresh(45);
  budget.arm();
  step = 10;
  const a = new Date(2020, 5, 15);
  const b = new Date(2021, 5, 15);
  // `<` calls valueOf on each: 10 inside, a gap of one clock step (10, charged), 10 inside.
  expect(a < b).toBe(true); // spent 30
  expect(budget.tripped).toBe(false);
  time += 100;
  expect(a.getFullYear()).toBe(2020); // spent 40
  expect(budget.tripped).toBe(false);
  time += 100;
  expect(() => a.getTimezoneOffset()).not.toThrow(); // spent 50: trips on return
  expect(budget.tripped).toBe(true);
  expect(() => a < b).toThrow('date work over the budget');
  expect(() => a.getUTCHours()).toThrow('date work over the budget');
});

test('getters called inside a checked dayjs call are not charged again', () => {
  const budget = fresh(15);
  budget.arm();
  step = 10;
  // dayjs parse reads eight getters while it builds the object; they run inside the parse call, so only parse is charged.
  expect(() => dayjs('2020-01-01')).not.toThrow(); // spent 10
  expect(budget.tripped).toBe(false);
  time += 100;
  expect(() => dayjs('2020-01-01')).not.toThrow(); // spent 20: trips on return
  expect(budget.tripped).toBe(true);
});

test('dayjs add, which calls Date#setDate inside, is charged once and not twice', () => {
  const budget = fresh(25);
  const d = dayjs('2020-01-01');
  budget.arm();
  step = 10;
  for (let i = 0; i < 3; i++) {
    expect(() => d.add(1, 'day')).not.toThrow(); // 10 each when charged once; the third trips on return
    time += 100;
  }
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

test('a date value over 200 characters trips in parse; 200 passes', () => {
  const budget = fresh(1e9);
  budget.arm();
  expect(() => dayjs('2020-01-01'.padEnd(200, ' '))).not.toThrow();
  expect(() => dayjs('J'.repeat(200), 'MMM', true)).not.toThrow();
  expect(budget.tripped).toBe(false);
  expect(() => dayjs('J'.repeat(201), 'MMM', true)).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

test('a date value over 200 characters trips in parse with no format too', () => {
  const budget = fresh(1e9);
  budget.arm();
  expect(() => dayjs('2020-01-01'.padEnd(201, ' '))).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
});

// Real time moves 1 ms inside each call and 3 ms more before the next; the clock the budget sees rounds down to 16 ms.
const coarse = () => Math.floor(now() / 16) * 16;

test('under a 16 ms clock, a run of calls with short gaps is charged and trips', () => {
  const budget = fresh(100, coarse);
  budget.arm();
  step = 1;
  // Every gap reads as 0 or 16, never under 5 and above 0. Without the clock-step rule only the calls that straddle a
  // clock tick would count (48 ms over these 40 calls); with it the whole run of about 200 ms is charged.
  for (let i = 0; i < 40; i++) {
    try { new Date(0).setTime(1); } catch { /* tripped */ }
    time += 3;
  }
  expect(budget.tripped).toBe(true);
});

test('under a 16 ms clock, a wait longer than one clock step is still not charged', () => {
  const budget = fresh(200, coarse);
  budget.arm();
  step = 1;
  for (let i = 0; i < 4; i++) { new Date(0).setTime(1); time += 3; } // the fourth call straddles a tick: step 16, spent 16
  for (let i = 0; i < 5; i++) {
    time += 200;
    expect(() => new Date(0).setTime(1)).not.toThrow(); // each gap reads about 200, so only up to 16 inside is charged
  }
  expect(budget.tripped).toBe(false);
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
  expect(new Date(5).valueOf()).toBe(5);
  expect(new Date(5).getTime()).toBe(5);
  expect(new Date(Date.UTC(2020, 1, 3)).getUTCDate()).toBe(3);
  expect(new Date(2020, 1, 3).getMonth()).toBe(1);
  expect(budget.tripped).toBe(false);
});

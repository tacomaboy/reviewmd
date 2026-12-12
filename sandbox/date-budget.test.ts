import dayjs from 'dayjs';
import { expect, test } from 'vitest';
import { installDateBudget } from './date-budget';

let time = 0;
const budget = installDateBudget(100, () => time);

// One install per file: the wrappers sit on dayjs's prototype for every test below, which run in order.
test('before arm, nothing throws whatever the clock says', () => {
  time = 1e9;
  expect(() => dayjs('2020-01-01').add(1, 'day').format('YYYY')).not.toThrow();
  expect(budget.tripped).toBe(false);
});

test('after arm, calls within the budget pass and return what dayjs returns', () => {
  time = 1000;
  budget.arm();
  time = 1100; // exactly at the deadline
  const added = dayjs('2020-01-01').add(2, 'day');
  expect(added.format('YYYY-MM-DD')).toBe('2020-01-03');
  expect(budget.tripped).toBe(false);
});

test('past the deadline add throws and trips; format then throws too', () => {
  time = 1101;
  expect(() => dayjs('2020-01-01').add(1, 'day')).toThrow('date work over the budget');
  expect(budget.tripped).toBe(true);
  time = 0; // even a clock that goes back stays latched
  expect(() => dayjs('2020-01-01').format('YYYY')).toThrow('date work over the budget');
});

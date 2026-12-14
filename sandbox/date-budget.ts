import dayjs from 'dayjs';
// The plugins Mermaid 12.4.1 installs, imported with the same specifiers Mermaid uses so the bundle holds one copy.
// They are installed here, before anything is wrapped: dayjs installs a plugin only once, so Mermaid's own later `extend`
// calls do nothing and the wrappers below stay outermost. Otherwise a plugin's `format`, `parse` and `add` would sit
// outside the budget and its own regex work would run unmetered.
import isoWeek from 'dayjs/plugin/isoWeek.js';
import customParseFormat from 'dayjs/plugin/customParseFormat.js';
import advancedFormat from 'dayjs/plugin/advancedFormat.js';
import duration from 'dayjs/plugin/duration.js';

dayjs.extend(isoWeek);
dayjs.extend(customParseFormat);
dayjs.extend(advancedFormat);
dayjs.extend(duration);

/** Two date calls closer together than this count as one stretch of date work; a longer gap is a wait and is not charged. */
const GAP_MS = 5;
/** Real date formats are under 40 characters. One `format` or `parse` call takes time quadratic in the format's length. */
const MAX_FORMAT_CHARS = 200;
/** Real date values are under 40 characters. One `parse` call on a long value cannot be interrupted. */
const MAX_DATE_CHARS = 200;

const SETTERS = [
  'setTime', 'setMilliseconds', 'setSeconds', 'setMinutes', 'setHours', 'setDate', 'setMonth', 'setFullYear',
  'setUTCMilliseconds', 'setUTCSeconds', 'setUTCMinutes', 'setUTCHours', 'setUTCDate', 'setUTCMonth', 'setUTCFullYear',
] as const;
/** Date reads: D3 converts each tick with `valueOf`, its `timeFormat` calls getters, and comparing two Dates calls `valueOf`. */
const READS = [
  'valueOf', 'getTime',
  'getFullYear', 'getMonth', 'getDate', 'getDay', 'getHours', 'getMinutes', 'getSeconds', 'getMilliseconds',
  'getUTCFullYear', 'getUTCMonth', 'getUTCDate', 'getUTCDay', 'getUTCHours', 'getUTCMinutes', 'getUTCSeconds', 'getUTCMilliseconds',
  'getTimezoneOffset',
] as const;

type Fn = (...args: unknown[]) => unknown;

const tooLong = (value: unknown, max: number): boolean => typeof value === 'string' && value.length > max;
const formatTooLong = (value: unknown): boolean =>
  tooLong(value, MAX_FORMAT_CHARS) || (Array.isArray(value) && value.some((item) => tooLong(item, MAX_FORMAT_CHARS)));

/**
 * A runtime budget on Mermaid's date work. Its Gantt exclusion loops step one day at a time through dayjs `add` and
 * `format`, D3's tick loops step through `Date` setters, and drawing and labelling each tick reads dates, with work that
 * text size does not bound (a 2,000,000 day task, a long `excludes` year, `tickInterval 100000hour` over a thousand
 * years, a long `axisFormat`, a long `dateFormat`). A pre-check on the source would have to copy Mermaid's lexer and rules
 * exactly, so it could not be made sound. This caps the work itself.
 *
 * Where it checks: dayjs `add`, `format` and `parse`, every `Date` setter, and the `Date` reads listed in `READS`
 * (`valueOf`, `getTime`, each getter and its UTC form, `getTimezoneOffset`), all in this frame only. A call made inside
 * another checked call (dayjs `add` calling `Date#setDate`, dayjs `parse` calling getters) is not measured again.
 *
 * What is charged: the time inside those calls, plus the gaps under 5 ms between them. For a Gantt chart that is nearly
 * all of its synchronous work, because its loops touch a date on almost every step. What is never charged: waits, layout
 * passes and other synchronous stretches of 5 ms or more that touch no date, and other frames' tasks on the same thread.
 * So a stretch of non-date work of 5 ms or more is not bounded here. In Mermaid that work is linear in the source, and the
 * frame manager's 10 second watchdog is the backstop. An ordinary chart on a very slow device can still go over the
 * budget; it then shows its source.
 *
 * A coarse clock (a browser that rounds `performance.now()` to 16-100 ms against fingerprinting) reads almost every gap
 * as 0 or as one whole clock step, so the 5 ms rule alone would charge almost nothing. The smallest positive difference
 * seen between two readings taken inside one call is the clock's step, and a gap of at most one step is charged too.
 *
 * Format strings and date values longer than 200 characters are refused outright, because one `format` or `parse` call
 * on them takes time that grows faster than their length, and a single call cannot be interrupted.
 *
 * Once over the budget it stays over (latched): every later date call throws, so a swallowed error still ends the loop.
 * A call that goes over the budget while it runs sets the latch when it returns, without throwing, so a check of
 * `tripped` after the render also catches an overrun in the last call. Before `arm()` nothing is charged or refused.
 */
export function installDateBudget(
  budgetMs: number,
  now: () => number = () => performance.now(),
): { arm(): void; readonly tripped: boolean } {
  let armed = false;
  let spent = 0;
  let lastEnd: number | undefined;
  let depth = 0;
  let tripped = false;
  // The clock's step: the smallest positive difference between the two readings of one call. Infinity until one is seen.
  // It is learned only inside calls, where real time is tiny, so a long gap is never mistaken for one clock step.
  let step = Infinity;

  const trip = (): never => {
    tripped = true;
    throw new Error('date work over the budget');
  };

  const guard = (original: Fn, refuse?: (args: unknown[]) => boolean): Fn => function (this: unknown, ...args: unknown[]) {
    if (tripped) return trip();
    if (!armed || depth > 0) return original.apply(this, args);
    if (refuse?.(args)) return trip();
    const start = now();
    if (lastEnd !== undefined) {
      const gap = start - lastEnd;
      // Under a coarse clock a short gap reads as 0 or one whole step, so a gap of at most one step is charged as well.
      // Until a step is seen (Infinity) only the 5 ms rule applies, so an unknown clock never charges a long wait.
      if (gap < GAP_MS || (step !== Infinity && gap <= step)) spent += gap;
    }
    if (spent > budgetMs) return trip();
    depth++;
    try {
      return original.apply(this, args);
    } finally {
      depth--;
      const end = now();
      const inside = end - start;
      if (inside > 0 && inside < step) step = inside;
      spent += inside;
      lastEnd = end;
      // Trip on return, without throwing from here: the call's own result stands, and later calls and the sandbox's check
      // of `tripped` after the render both see the overrun.
      if (spent > budgetMs) tripped = true;
    }
  };

  const dayjsProto = dayjs.prototype as unknown as Record<'add' | 'format' | 'parse', Fn>;
  dayjsProto.add = guard(dayjsProto.add);
  dayjsProto.format = guard(dayjsProto.format, (args) => formatTooLong(args[0]));
  dayjsProto.parse = guard(dayjsProto.parse, (args) => {
    const cfg = args[0] as { date?: unknown; args?: unknown[] } | undefined;
    return tooLong(cfg?.date, MAX_DATE_CHARS) || formatTooLong(cfg?.args?.[1]);
  });

  const dateProto = Date.prototype as unknown as Record<string, Fn>;
  for (const name of [...SETTERS, ...READS]) dateProto[name] = guard(dateProto[name]!);

  return {
    arm() {
      armed = true;
      spent = 0;
      lastEnd = undefined;
    },
    get tripped() { return tripped; },
  };
}

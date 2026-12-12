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

/** Two date calls closer together than this count as one stretch of date work; a longer gap is a wait and is never charged. */
const GAP_MS = 5;
/** Real date formats are under 40 characters. One `format` or `parse` call takes time quadratic in the format's length. */
const MAX_FORMAT_CHARS = 200;

const SETTERS = [
  'setTime', 'setMilliseconds', 'setSeconds', 'setMinutes', 'setHours', 'setDate', 'setMonth', 'setFullYear',
  'setUTCMilliseconds', 'setUTCSeconds', 'setUTCMinutes', 'setUTCHours', 'setUTCDate', 'setUTCMonth', 'setUTCFullYear',
] as const;

type Fn = (...args: unknown[]) => unknown;

const formatTooLong = (value: unknown): boolean => typeof value === 'string' && value.length > MAX_FORMAT_CHARS;

/**
 * A runtime budget on Mermaid's date work. Its Gantt exclusion loops step one day at a time through dayjs `add` and
 * `format`, and D3's tick loops step through `Date` setters, with work that text size does not bound (a 2,000,000 day
 * task, a long `excludes` year, `tickInterval 100000hour` over a thousand years, a long `dateFormat`). A pre-check on the
 * source would have to copy Mermaid's lexer and rules exactly, so it could not be made sound. This caps the work itself.
 *
 * What is charged: the time spent inside date calls, plus the short gaps (under 5 ms) between them. Waits, layout and
 * other frames' work on the same thread fall into longer gaps and are never charged, so an ordinary chart is not refused
 * for being drawn on a slow machine or beside heavy diagrams.
 *
 * Where it checks: dayjs `add`, `format` and `parse`, and every `Date` setter in this frame. Each loop in Mermaid and D3
 * passes through one of them on every step, so the loops are bounded. A call made inside another checked call (dayjs `add`
 * calling `Date#setDate`) is not measured again.
 *
 * Format strings longer than 200 characters are refused outright, because one `format` or `parse` call takes time
 * quadratic in the format's length, and a single call cannot be interrupted.
 *
 * Once over the budget it stays over (latched): every later date call throws, so a swallowed error still ends the loop.
 * Before `arm()` nothing is charged or refused.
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

  const trip = (): never => {
    tripped = true;
    throw new Error('date work over the budget');
  };

  const guard = (original: Fn, formatOf?: (args: unknown[]) => unknown): Fn => function (this: unknown, ...args: unknown[]) {
    if (tripped) return trip();
    if (!armed || depth > 0) return original.apply(this, args);
    if (formatOf) {
      const format = formatOf(args);
      if (formatTooLong(format) || (Array.isArray(format) && format.some(formatTooLong))) return trip();
    }
    const start = now();
    if (lastEnd !== undefined && start - lastEnd < GAP_MS) spent += start - lastEnd;
    if (spent > budgetMs) return trip();
    depth++;
    try {
      return original.apply(this, args);
    } finally {
      depth--;
      const end = now();
      spent += end - start;
      lastEnd = end;
    }
  };

  const dayjsProto = dayjs.prototype as unknown as Record<'add' | 'format' | 'parse', Fn>;
  dayjsProto.add = guard(dayjsProto.add);
  dayjsProto.format = guard(dayjsProto.format, (args) => args[0]);
  dayjsProto.parse = guard(dayjsProto.parse, (args) => (args[0] as { args?: unknown[] } | undefined)?.args?.[1]);

  const dateProto = Date.prototype as unknown as Record<string, Fn>;
  for (const name of SETTERS) dateProto[name] = guard(dateProto[name]!);

  return {
    arm() {
      armed = true;
      spent = 0;
      lastEnd = undefined;
    },
    get tripped() { return tripped; },
  };
}

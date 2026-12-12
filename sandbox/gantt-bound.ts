/**
 * F4: Mermaid 12.4.1's gantt database (ganttDiagram chunk, `checkTaskDates` / `fixTaskDates`) walks every task whose end
 * is not a literal YYYY-MM-DD date one day at a time, from start+1d up to the end, while the end moves out by one day
 * per excluded day (at most 10,000 more, then it throws). `maxTextSize` does not bound that. So when any `excludes`
 * statement exists, the steps are bounded by the summed day-length of the duration-based tasks (times 8, which covers
 * six excluded days in seven, and never more than 10,000 over the duration). The drawing pass (`drawExcludeDays`) is
 * capped by Mermaid itself at five years. Without `excludes` Mermaid does not walk at all. This is a conservative
 * estimate, not a parser: it refuses what it cannot size.
 */
const MAX_STEPS = 100_000; // about 0.6 s in Chromium at the measured ~6 µs a step
const EXTRA_CAP = 10_000;
const TAGS = new Set(['active', 'done', 'crit', 'milestone', 'vert']);
const KEYWORD = /^(gantt|dateformat|axisformat|tickinterval|includes|excludes|todaymarker|title|acctitle|accdescr|weekday|weekend|inclusiveenddates|topaxis|section|click)\b/i;
const DAYS: Record<string, number> = { ms: 1 / 86_400_000, s: 1 / 86_400, m: 1 / 1_440, h: 1 / 24, d: 1, w: 7, M: 31, y: 366 };

function isIsoDate(text: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === mo - 1 && date.getUTCDate() === d;
}

/** True when drawing this source cannot spend more than the bound on Mermaid's exclusion scan. */
export function ganttWithinBound(source: string): boolean {
  const body = source
    .replace(/^\s*---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '')
    .replace(/%%\{[\s\S]*?\}%%/g, '');
  const statements = body.split(/[\n;]/).map((s) => s.trim()).filter((s) => s !== '' && !s.startsWith('%%'));
  if (!/^gantt\b/i.test(statements[0] ?? '')) return true;
  if (!statements.some((s) => /^excludes\s+\S/i.test(s))) return true;

  let steps = 0;
  for (const statement of statements) {
    if (KEYWORD.test(statement) || !statement.includes(':')) continue;
    const data = statement.slice(statement.indexOf(':') + 1).replace(/^:/, '').split('#')[0]!
      .split(',').map((s) => s.trim()).filter((s) => !TAGS.has(s.toLowerCase()));
    if (data.length < 1 || data.length > 3) continue; // Mermaid gives such a task no end
    const end = data[data.length - 1]!;
    if (isIsoDate(end)) continue; // `manualEndTime`: Mermaid skips the scan
    const duration = /^(\d+(?:\.\d+)?)(ms|[Mdhmswy])$/.exec(end);
    if (duration === null) return false;
    const days = Number.parseFloat(duration[1]!) * DAYS[duration[2]!]!;
    steps += Math.min(8 * Math.ceil(Math.max(days, 1)), Math.ceil(days) + EXTRA_CAP);
    if (!(steps <= MAX_STEPS)) return false;
  }
  return true;
}

/**
 * Wall-clock limits in the browser tests: one policy for every spec.
 *
 * The design's limits (R123: no stall over 1,500 ms; R126: the token-cap Source draw under 500 ms; R111: an at-budget
 * document drawn under 1,000 ms; R140/R153: the margin under 1,500 ms) hold exactly on the local gate, where
 * RMD_E2E_TIME_FACTOR is unset and the factor is 1. CI is slower for the same phase (a shared 4-vCPU GitHub runner, two
 * Playwright workers and three dev servers): the R126 token-cap Source draw took 624 and 742 ms there against 406–521 ms
 * here, and R153's soft-line-break Rendered stall up to 1,553 ms against at most 1,068 ms here (1.2–1.8 times).
 * .github/workflows/ci.yml sets the factor to 2: runner noise does not fail a phase that has not changed, and CI still
 * fails any phase that takes more than twice the design's limit.
 *
 * budget() is for the tests' own limits only. The app's own timers (the Worker's 150 ms Source syntax check, the parse
 * timer) are product behaviour and are never scaled: a test whose outcome depends on one uses an input well inside it.
 * Checks of the measurement itself (R129's 2,000 ms block) and ratios between two measurements of one run are not limits.
 */
const raw = process.env.RMD_E2E_TIME_FACTOR;
const factor = raw === undefined || raw === '' ? 1 : Number(raw);
if (!(factor >= 1 && factor <= 3)) throw new Error(`RMD_E2E_TIME_FACTOR must be a number from 1 to 3, not "${raw}"`);

/** A wall-clock limit from the design as this run holds it: `ms` locally, `ms` times RMD_E2E_TIME_FACTOR on CI. */
export const budget = (ms: number): number => ms * factor;

/**
 * The first-retry trace for specs that time the page's main thread. A trace's DOM snapshots run in the page itself
 * (Playwright serializes the whole DOM around each action), so on a large document they are long tasks of their own,
 * counted as the app's: CI's traced retry of R111 "7,142 math chips" measured 23,384 ms (226–271 ms untraced) and
 * Firefox's "24,999 headings" 1,573 ms (244–354 ms untraced). Without DOM snapshots the trace still holds every action,
 * the console, the network and the screenshots.
 */
export const TIMING_TRACE = { mode: 'on-first-retry', snapshots: false } as const;

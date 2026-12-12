import dayjs from 'dayjs';

/**
 * A runtime time budget on Mermaid's date work. Its Gantt exclusion loops step one day at a time through dayjs
 * `add` and `format`, with work that text size does not bound (a 2,000,000 day task, a long `excludes` year, a long
 * `dateFormat`). A pre-check on the source would have to copy Mermaid's lexer, front-matter rules and exclusion
 * semantics exactly, so it could not be made sound. This caps the work itself: once the deadline set by `arm()` has
 * passed, every date call throws, and it keeps throwing (latched) so a swallowed error still ends the loop quickly.
 * Before `arm()` nothing throws.
 */
export function installDateBudget(
  budgetMs: number,
  now: () => number = () => performance.now(),
): { arm(): void; readonly tripped: boolean } {
  let deadline = Infinity;
  let tripped = false;
  const proto = dayjs.prototype as unknown as Record<'add' | 'format', (...args: unknown[]) => unknown>;
  for (const name of ['add', 'format'] as const) {
    const original = proto[name];
    proto[name] = function (this: unknown, ...args: unknown[]) {
      if (tripped || now() > deadline) {
        tripped = true;
        throw new Error('date work over the budget');
      }
      return original.apply(this, args);
    };
  }
  return {
    arm() { deadline = now() + budgetMs; },
    get tripped() { return tripped; },
  };
}

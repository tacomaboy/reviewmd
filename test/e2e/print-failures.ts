import type { Reporter, TestCase, TestResult } from '@playwright/test/reporter';

/**
 * CI only (playwright.config.ts): prints every attempt that fails as soon as it ends, retries included. The list
 * reporter keeps failure details for its closing summary, which a run stopped from outside never reaches: both CI
 * runs on 8d02018 were ended with SIGTERM part way through and lost every failure message.
 */
export default class PrintFailures implements Reporter {
  onTestEnd(test: TestCase, result: TestResult): void {
    if (result.status === 'passed' || result.status === 'skipped') return;
    const detail = (result.error?.message ?? '').split('\n').slice(0, 15).join('\n');
    process.stdout.write(`FAILED ATTEMPT (try ${result.retry + 1}, ${result.status}) ${test.titlePath().slice(1).join(' › ')}\n${detail}\n\n`);
  }
}

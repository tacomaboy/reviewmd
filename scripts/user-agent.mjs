import { readFileSync } from 'node:fs';

const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** Same value as worker/version.ts: Review-MD/<package.json version>. */
export const USER_AGENT = `Review-MD/${version}`;

// TEST-ONLY. Production files must never import this module (vault/vitest.setup.ts and tests do).
import { passphraseTuning } from './crypto';

/** Lowers (or, with null, restores) the PBKDF2 iteration count and its floor for the running test file. */
export function setPassphraseIterationsForTests(n: number | null): void {
  passphraseTuning.iterations = n ?? 600_000;
  passphraseTuning.min = n ?? 600_000;
}

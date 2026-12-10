// What the contract suite is allowed to use. Every value comes from the environment; a test whose
// tokens are missing is skipped (never failed), so the suite runs with whatever subset is set up.
import { readFileSync } from 'node:fs';

const env = process.env;
const get = (k: string): string | null => (env[k] && env[k]!.trim() ? env[k]!.trim() : null);

export const ORG = get('RMD_TEST_ORG');

export const TOKENS = {
  ownerFg: get('RMD_TEST_OWNER_FG_TOKEN'),
  ownerClassic: get('RMD_TEST_OWNER_CLASSIC_TOKEN'),
  machineFg: get('RMD_TEST_MACHINE_FG_TOKEN'),
  machineClassic: get('RMD_TEST_MACHINE_CLASSIC_TOKEN'),
  appOwner: get('RMD_TEST_APP_USER_TOKEN_OWNER'),
  appMachine: get('RMD_TEST_APP_USER_TOKEN_MACHINE'),
} as const;
export type TokenKey = keyof typeof TOKENS;

/** Optional: the owner's personal login (otherwise read from the owner token). */
export const OWNER_USER = get('RMD_TEST_OWNER_USER');

export const REQUIRED_VARS = [
  'RMD_TEST_ORG', 'RMD_TEST_OWNER_FG_TOKEN', 'RMD_TEST_OWNER_CLASSIC_TOKEN', 'RMD_TEST_MACHINE_FG_TOKEN',
  'RMD_TEST_MACHINE_CLASSIC_TOKEN', 'RMD_TEST_APP_USER_TOKEN_OWNER', 'RMD_TEST_APP_USER_TOKEN_MACHINE',
] as const;

/** The token used to set things up and tear them down (needs write on the test repos). */
export const OWNER_ANY: string | null = TOKENS.ownerClassic ?? TOKENS.ownerFg;
export const MACHINE_ANY: string | null = TOKENS.machineClassic ?? TOKENS.machineFg;

export const HAS_ORG = ORG !== null && OWNER_ANY !== null;

export function skipReason(...keys: TokenKey[]): string | null {
  if (!ORG) return 'RMD_TEST_ORG is not set';
  const missing = keys.filter((k) => !TOKENS[k]);
  return missing.length ? `missing token: ${missing.join(', ')}` : null;
}

export const USER_AGENT = `Review-MD/${(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version}`;

// Message protocol between the app and the vault's gateway frame. Dependency-free (also bundled into the vault).
import type { GatewayError, OpRequest, OpResult } from './gateway/types';

/**
 * 2 (R289): an op may name the account its write runs as, and the vault refuses a write that names none. An app and a
 * vault built apart (one deployed before the other) then fail at the handshake, which the app shows as the vault being
 * unavailable, instead of every write going unanswered or being refused.
 */
export const PORT_MESSAGE_VERSION = 2;
export const MAX_MESSAGE_BYTES = 512 * 1024;

export type VaultOwner = { owner: string; login: string; kind: 'fine-grained' | 'classic' };
export type VaultStatus = { locked: boolean; configured: boolean; owners: VaultOwner[] };
export type VaultEventName = 'locked' | 'unlocked' | 'keysChanged';

/**
 * `lock`: forget the working key and every memory-only key in every vault page (own-key Sign out, F-5). It takes
 * nothing and is answered with the status afterwards. A page that should not have the port gains nothing from it but
 * making the person unlock again.
 */
/** `account` (R289): the GitHub account a write must run as; the vault refuses a write without one. */
export type VaultRequest = { id: number; kind: 'op'; req: OpRequest; account?: string } | { id: number; kind: 'status' } | { id: number; kind: 'lock' };
export type VaultResponse = { id: number; result: OpResult | VaultStatus };
export type VaultEvent = { kind: 'event'; event: VaultEventName };

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isId = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0;
const KINDS = ['fine-grained', 'classic'];
/** GitHub's rule: 1-39 characters, letters, digits and single hyphens, never starting or ending with a hyphen. */
export function isValidOwner(x: unknown): x is string {
  return typeof x === 'string' && /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(x) && x.length <= 39;
}

/**
 * R289: a login as the vault stores it (what GitHub's viewer query returned when the key was added): 1 to 100
 * characters. Not today's sign-up rule: older and company-managed accounts have logins outside it.
 */
function isAccount(x: unknown): x is string {
  return typeof x === 'string' && x.length >= 1 && x.length <= 100;
}

export const EVENT_NAMES: readonly string[] = ['locked', 'unlocked', 'keysChanged'];

/** UTF-8 byte length of the JSON form; false when it cannot be serialized or is over the cap. */
function withinSize(x: unknown): boolean {
  try {
    const s = JSON.stringify(x);
    return typeof s === 'string' && new TextEncoder().encode(s).length <= MAX_MESSAGE_BYTES;
  } catch {
    return false;
  }
}

export function isVaultEvent(x: unknown): x is VaultEvent {
  return isRecord(x) && Object.keys(x).length === 2 && x['kind'] === 'event' && typeof x['event'] === 'string' && EVENT_NAMES.includes(x['event']);
}

/** Shape only: the executor's `validateRequest` checks `req` itself inside the frame. */
export function isVaultRequest(x: unknown): x is VaultRequest {
  if (!isRecord(x) || !isId(x['id'])) return false;
  const keys = Object.keys(x);
  if (x['kind'] === 'status' || x['kind'] === 'lock') return keys.length === 2 && withinSize(x);
  if (x['kind'] === 'op') {
    const withAccount = keys.length === 4 && keys.includes('account') && isAccount(x['account']);
    return (keys.length === 3 || withAccount) && keys.includes('req') && isRecord(x['req']) && withinSize(x);
  }
  return false;
}

function isGatewayError(x: unknown): x is GatewayError {
  return isRecord(x) && typeof x['code'] === 'string' && typeof x['message'] === 'string';
}

export function isVaultStatus(x: unknown): x is VaultStatus {
  if (!isRecord(x) || Object.keys(x).length !== 3) return false;
  if (typeof x['locked'] !== 'boolean' || typeof x['configured'] !== 'boolean' || !Array.isArray(x['owners'])) return false;
  return x['owners'].every(
    (o) => isRecord(o) && Object.keys(o).length === 3 && typeof o['owner'] === 'string' && typeof o['login'] === 'string' && typeof o['kind'] === 'string' && KINDS.includes(o['kind']),
  );
}

export function isOpResult(x: unknown): x is OpResult {
  if (!isRecord(x)) return false;
  if (x['ok'] === true) return 'data' in x;
  return x['ok'] === false && isGatewayError(x['error']);
}

export function isVaultResponse(x: unknown): x is VaultResponse {
  if (!isRecord(x) || Object.keys(x).length !== 2 || !isId(x['id']) || !('result' in x)) return false;
  // No size cap here: a response can legitimately carry a file up to the document limit.
  return isOpResult(x['result']) || isVaultStatus(x['result']);
}

import type { GatewayError, GatewayErrorCode } from './types';

/** Plain, generic client-facing copy. Upstream text is never echoed except for `conflict`. */
export const MESSAGES: Record<GatewayErrorCode, string> = {
  invalid: 'That request was not valid.',
  unauthorized: 'Your GitHub sign-in or key stopped working.',
  token_expired: 'Your GitHub sign-in has expired.',
  forbidden: 'GitHub says you do not have permission to do that.',
  not_installed: 'The Review-MD GitHub App is not installed on this account yet.',
  not_found: 'GitHub could not find that. It may be private or deleted.',
  rate_limited: 'GitHub asked Review-MD to slow down.',
  write_cap: 'Too many changes in a minute. Try again shortly.',
  conflict: 'GitHub could not apply that change.',
  head_moved: 'The branch changed since you opened this PR. Reload to see the latest.',
  upstream: 'GitHub had a problem. Try again.',
  locked: 'This conversation is locked.',
  signed_out: "You're signed out of GitHub.",
  cancelled: 'Cancelled before it was sent.',
};

/**
 * A write refused just before it was sent, because the key for its owner was locked, removed or replaced while it waited
 * its turn, or now belongs to another account than the one the write was asked for as (R285, R289).
 */
export const KEY_CHANGED = 'Your keys were locked or changed while this was waiting, so it was not sent. Try again.';

export function gwError(code: GatewayErrorCode, extra: Partial<Omit<GatewayError, 'code'>> = {}): GatewayError {
  return { code, message: MESSAGES[code], ...extra };
}

/** Thrown inside the gateway; `call` turns it into `{ ok: false, error }`. Also what the limiter rejects with. */
export class GatewayFailure extends Error implements GatewayError {
  readonly code: GatewayErrorCode;
  readonly retryAfterSec?: number;
  readonly owner?: string;
  constructor(error: GatewayError) {
    super(error.message);
    this.name = 'GatewayFailure';
    this.code = error.code;
    if (error.retryAfterSec !== undefined) this.retryAfterSec = error.retryAfterSec;
    if (error.owner !== undefined) this.owner = error.owner;
  }
  toError(): GatewayError {
    const e: GatewayError = { code: this.code, message: this.message };
    if (this.retryAfterSec !== undefined) e.retryAfterSec = this.retryAfterSec;
    if (this.owner !== undefined) e.owner = this.owner;
    return e;
  }
}

export function fail(code: GatewayErrorCode, extra: Partial<Omit<GatewayError, 'code'>> = {}): never {
  throw new GatewayFailure(gwError(code, extra));
}

/** GitHub's own message, flattened to short plain text for `conflict`. */
export function plainGithubMessage(x: unknown): string | null {
  if (typeof x !== 'string') return null;
  const t = x.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  return t.length > 300 ? t.slice(0, 299) + '…' : t;
}

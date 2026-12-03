import { validatePr } from '../../shared/gateway/catalog';
import type { PrRef } from '../../shared/gateway/types';
import { isUserKey, readJson, removeKey, writeJson, type UserKey } from './prefs';

export const MAX_RECENT = 20;
const keyFor = (u: UserKey) => `rmd:recent:${u}`;

function list(userKey: UserKey, storage?: Storage): PrRef[] {
  if (!isUserKey(userKey)) return [];
  const v = readJson(keyFor(userKey), storage);
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    removeKey(keyFor(userKey), storage);
    return [];
  }
  const out: PrRef[] = [];
  for (const item of v) {
    const pr = validatePr(item);
    if (pr) out.push(pr);
  }
  return out.slice(0, MAX_RECENT);
}

/** The last PRs opened, most recent first, per user. Only the PR reference is stored. */
export const RecentPrs = {
  list,
  add(userKey: UserKey, pr: PrRef, storage?: Storage): void {
    const valid = validatePr(pr);
    if (!valid || !isUserKey(userKey)) return;
    const same = (p: PrRef) => p.owner.toLowerCase() === valid.owner.toLowerCase() && p.repo.toLowerCase() === valid.repo.toLowerCase() && p.number === valid.number;
    const next = [valid, ...list(userKey, storage).filter((p) => !same(p))].slice(0, MAX_RECENT);
    writeJson(keyFor(userKey), next, storage);
  },
  clear(userKey: UserKey, storage?: Storage): void {
    if (isUserKey(userKey)) removeKey(keyFor(userKey), storage);
  },
};

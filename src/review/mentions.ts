const DEFAULT_LIMIT = 8;

/**
 * People to offer after an `@`. Participants come first, then assignable users (spec 7.10); within each group, prefix
 * matches on the login come before contains matches. Case-insensitive, de-duplicated (first spelling wins), linear,
 * never sorts.
 */
export function mentionCandidates(o: { participants: string[]; assignable: string[]; query: string; limit?: number }): string[] {
  const limit = Math.max(0, o.limit ?? DEFAULT_LIMIT);
  const q = o.query.trim().replace(/^@/, '').toLowerCase();
  const out: string[] = [];
  const seen = new Set<string>();

  const take = (list: string[], match: (lower: string) => boolean): void => {
    for (const login of list) {
      if (out.length >= limit) return;
      const lower = login.toLowerCase();
      if (seen.has(lower) || !match(lower)) continue;
      seen.add(lower);
      out.push(login);
    }
  };

  if (q === '') {
    take(o.participants, () => true);
    take(o.assignable, () => true);
    return out;
  }
  take(o.participants, (l) => l.startsWith(q));
  take(o.participants, (l) => l.includes(q));
  take(o.assignable, (l) => l.startsWith(q));
  take(o.assignable, (l) => l.includes(q));
  return out;
}

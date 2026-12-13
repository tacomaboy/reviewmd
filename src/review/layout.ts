export function layoutCards(items: { id: string; desiredTop: number; height: number }[], gap = 8): { id: string; top: number }[] {
  let bottom = -Infinity;
  return items.map(({ id, desiredTop, height }) => {
    const top = Math.max(desiredTop, bottom + gap);
    bottom = top + height;
    return { id, top };
  });
}

/** Stable order for nonnegative editor offsets and line numbers, using a fixed number of byte passes. */
export function orderByPosition<T>(items: T[], position: (item: T) => number): T[] {
  let max = 0;
  for (const item of items) max = Math.max(max, position(item));
  if (items.length < 2 || max === 0) return items;
  let ordered = items.slice();
  let next = new Array<T>(items.length);
  const bins = new Uint32Array(256);
  for (let shift = 0; (max >>> shift) !== 0 && shift < 32; shift += 8) {
    bins.fill(0);
    for (const item of ordered) bins[(position(item) >>> shift) & 255]++;
    let index = 0;
    for (let i = 0; i < bins.length; i++) {
      const size = bins[i];
      bins[i] = index;
      index += size;
    }
    for (const item of ordered) next[bins[(position(item) >>> shift) & 255]++] = item;
    [ordered, next] = [next, ordered];
  }
  return ordered;
}

import { expect, test } from 'vitest';
import { layoutCards } from './layout';

test('layoutCards preserves order and separates cards for arbitrary heights and anchors', () => {
  let seed = 20;
  const random = (cap: number) => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % cap;
  for (let trial = 0; trial < 100; trial++) {
    const gap = random(30);
    const items = Array.from({ length: random(100) }, (_, i) => ({ id: String(i), height: random(200), desiredTop: random(2000) }));
    const cards = layoutCards(items, gap);
    expect(cards.map(({ id }) => id)).toEqual(items.map(({ id }) => id));
    let bottom = -Infinity;
    for (const [i, card] of cards.entries()) {
      expect(card.top).toBe(Math.max(items[i].desiredTop, bottom + gap));
      bottom = card.top + items[i].height;
    }
  }
});

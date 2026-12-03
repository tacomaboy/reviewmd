import { describe, expect, test } from 'vitest';
import { createDocParser } from './schema';

describe('createDocParser (R86)', () => {
  test('never writes to globalThis; the test setup supplies the event target Milkdown needs', async () => {
    const before = new Set(Reflect.ownKeys(globalThis));
    const parse = await createDocParser();
    const added = Reflect.ownKeys(globalThis).filter((k) => !before.has(k));
    expect(added).toEqual([]);
    expect(parse('hi\n').childCount).toBe(1);
  });
});

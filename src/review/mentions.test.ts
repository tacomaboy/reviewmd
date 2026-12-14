import { describe, expect, test } from 'vitest';
import { mentionCandidates } from './mentions';

describe('mentionCandidates', () => {
  test('orders participants before assignable, case-insensitive, max 8', () => {
    const participants = ['Alice', 'bob', 'ALAN'];
    const assignable = ['alice', 'albert', 'carol', 'al-x', 'Alma', 'alf', 'ally', 'alvin', 'alex', 'alba'];
    expect(mentionCandidates({ participants, assignable, query: 'al' })).toEqual([
      'Alice', 'ALAN', 'albert', 'al-x', 'Alma', 'alf', 'ally', 'alvin',
    ]);
  });

  test('participants come first; within each group prefix matches come before contains matches', () => {
    const out = mentionCandidates({ participants: ['xxbo', 'bob'], assignable: ['boris', 'zbo'], query: 'BO' });
    expect(out).toEqual(['bob', 'xxbo', 'boris', 'zbo']);
  });

  test('empty query returns the first 8 participants, then assignable users', () => {
    const participants = Array.from({ length: 10 }, (_, i) => `p${i}`);
    expect(mentionCandidates({ participants, assignable: ['a1'], query: '' })).toEqual(participants.slice(0, 8));
    expect(mentionCandidates({ participants: ['p0', 'P1'], assignable: ['p1', 'a1'], query: '' })).toEqual(['p0', 'P1', 'a1']);
  });

  test('respects limit and a leading @', () => {
    expect(mentionCandidates({ participants: ['ann', 'amy', 'abe'], assignable: [], query: '@a', limit: 2 })).toEqual(['ann', 'amy']);
    expect(mentionCandidates({ participants: ['ann'], assignable: [], query: 'zzz' })).toEqual([]);
  });
});

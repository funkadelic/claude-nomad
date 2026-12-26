import { expect, it } from 'vitest';

import { looseKey } from './remap.head.ts';

it.each([
  ['Notes/Cafe.md', 'notes/CAFE.md'],
  // Greek sigma has a form of its own at the end of a word.
  ['ΟΔΟΣ.md', 'οδος.md'],
  ['οδοσ.md', 'οδος.md'],
  ['\u017fee.md', 'See.md'],
  ['CAF\u00c9.md', 'cafe\u0301.md'],
])('gives %s and %s one key', (one, other) => {
  expect(looseKey(one)).toBe(looseKey(other));
});

it.each([
  ['a.md', 'b.md'],
  // No disk takes these for one name, although upper case makes them equal.
  ['stra\u00dfe.md', 'strasse.md'],
  // The dotless i has the upper case of a plain i.
  ['s\u0131n\u0131f.md', 'sinif.md'],
])('gives %s and %s keys of their own', (one, other) => {
  expect(looseKey(one)).not.toBe(looseKey(other));
});

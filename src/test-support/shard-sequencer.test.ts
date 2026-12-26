import { existsSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { assignShards, longestFirst, MINUTES } from './shard-sequencer.ts';

const SLOW = Object.keys(MINUTES);
const FILES = [...SLOW, ...Array.from({ length: 40 }, (_, i) => `src/other-${i}.test.ts`)];

describe('assignShards', () => {
  it.each([1, 2, 4, 5])('puts every file in exactly one of %i shards', (count) => {
    const shards = assignShards(FILES, count);
    expect(shards).toHaveLength(count);
    expect(shards.flat().sort()).toEqual([...FILES].sort());
  });

  it('gives the same shards whatever order the files come in', () => {
    expect(assignShards([...FILES].reverse(), 4)).toEqual(assignShards(FILES, 4));
  });

  it('spreads the slow files so the shards take about the same time', () => {
    const shards = assignShards(FILES, 4);
    const loads = shards.map((s) => s.reduce((sum, path) => sum + (MINUTES[path] ?? 0.072), 0));
    expect(Math.max(...loads) - Math.min(...loads)).toBeLessThan(1);
    expect(shards.map((s) => s[0]).sort()).toEqual(SLOW.slice(0, 4).sort());
  });

  it('starts the slow files first, and keeps the projects apart', () => {
    const quick = ['src/a.test.ts', 'src/b.test.ts'];
    const files = [...quick, ...[...SLOW].reverse()].map((path) => ({ path, project: 'second' }));
    const first = { path: 'src/c.test.ts', project: 'first' };
    const order = longestFirst(
      [first, ...files],
      ({ path }) => path,
      ({ project }) => project,
    ).map(({ path }) => path);
    expect(order[0]).toBe(first.path);
    expect(order[1]).toBe(SLOW[0]);
    expect(order.slice(-2)).toEqual(quick);
    const times = order.slice(1, -2).map((path) => MINUTES[path]);
    expect(times).toEqual([...times].sort((x, y) => y - x));
  });

  it('names only files that exist, so the table cannot go stale unnoticed', () => {
    expect(SLOW.filter((path) => !existsSync(path))).toEqual([]);
  });
});

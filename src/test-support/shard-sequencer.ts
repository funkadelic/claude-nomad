import { relative } from 'node:path';

import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** Estimated minutes per file on the Windows CI runners; only the slow ones. */
export const MINUTES: Record<string, number> = {
  'src/integration/push-keeps-private-after-foreign-rule.test.ts': 18,
  'src/integration/push-keeps-new-private-files.test.ts': 11,
  'src/integration/push-allow-entries.test.ts': 9.9,
  'src/sync/remap.theirs.test.ts': 8.6,
  'src/integration/push-keeps-other-files.skills.test.ts': 7.5,
  'src/integration/push-before-pull.test.ts': 6.7,
  'src/integration/push-keeps-other-files.test.ts': 6.7,
  'src/integration/push-redact-stops.test.ts': 6.6,
  'src/integration/keeps-staged-versions.test.ts': 5.3,
  'src/sync/synced-files.test.ts': 5,
  'src/sync/home-claude.test.ts': 4.3,
  'src/commands/pull/recovery.edits.test.ts': 4.2,
  'src/sync/synced-record.test.ts': 4.2,
  'src/sync/synced-files.skills.test.ts': 3.6,
  'src/commands/local-copies.test.ts': 3.3,
  'src/integration/push-names-replaced-extras.test.ts': 3.8,
  'src/integration/push-keeps-lost-files.test.ts': 2.8,
  'src/sync/links.mirror.stale.test.ts': 2.2,
  'src/sync/synced-private.test.ts': 2,
  'src/sync/extras/linked.test.ts': 1.9,
  'src/integration/flows.test.ts': 1.8,
  'src/integration/push-drop-session.test.ts': 1.5,
  'src/integration/home-claude.test.ts': 1.4,
  'src/commands/save-replaced.test.ts': 1.3,
  'src/commands/pull/pull.test.ts': 1.2,
  'src/commands/held-files.test.ts': 1.1,
  'src/integration/push-saves-hand-edits.test.ts': 1.1,
  'src/commands/push/gitleaks-beta-header.test.ts': 1,
  'src/sync/extras/replaced.test.ts': 1,
  'src/integration/first-push.test.ts': 1,
};
/** Average of all other files. */
const OTHER = 0.074;

/**
 * Split `paths` into `count` shards: longest file first, each onto the shard with
 * the fewest minutes so far. The same input in any order gives the same shards.
 */
export function assignShards(paths: readonly string[], count: number): string[][] {
  const minutes = (path: string): number => MINUTES[path] ?? OTHER;
  const shards = Array.from({ length: count }, () => ({ load: 0, paths: [] as string[] }));
  // Stable sort, so files of equal time stay in path order.
  for (const path of [...paths]
    .sort((a, b) => a.localeCompare(b, 'en'))
    .sort((a, b) => minutes(b) - minutes(a))) {
    const least = shards.reduce((min, shard) => (shard.load < min.load ? shard : min), shards[0]);
    least.load += minutes(path);
    least.paths.push(path);
  }
  return shards.map((shard) => shard.paths);
}

/** Balances `--shard` runs by time instead of by file count. */
export default class ShardSequencer extends BaseSequencer {
  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { root, shard } = this.ctx.config;
    const { index, count } = shard!;
    const pathOf = (spec: TestSpecification): string =>
      relative(root, spec.moduleId).replaceAll('\\', '/');
    const mine = new Set(assignShards(files.map(pathOf), count)[index - 1]);
    return Promise.resolve(files.filter((spec) => mine.has(pathOf(spec))));
  }
}

import { relative } from 'node:path';

import { BaseSequencer, type TestSpecification } from 'vitest/node';

/** Estimated minutes per file on the Windows CI runners; only the slow ones. */
export const MINUTES: Record<string, number> = {
  'src/sync/synced-unfinished.test.ts': 12.4,
  'src/sync/remap.theirs.test.ts': 12.1,
  'src/sync/extras/untouched.test.ts': 9.2,
  'src/commands/local-copies.test.ts': 7.8,
  'src/sync/synced-keep.test.ts': 7.5,
  'src/integration/push-sends-unsent-commits.test.ts': 7.3,
  'src/integration/sync-pushes-first.test.ts': 6.9,
  'src/commands/pull/recovery.edits.test.ts': 6,
  'src/integration/push-stops-at-replaced-folder.test.ts': 5.4,
  'src/sync/synced-lost.test.ts': 5.3,
  'src/sync/synced-files.test.ts': 5.2,
  'src/sync/home-claude.test.ts': 5.1,
  'src/sync/synced-record.test.ts': 5.1,
  'src/sync/synced-private.test.ts': 4.7,
  'src/sync/synced-files.skills.test.ts': 4.2,
  'src/integration/push-keeps-other-files.skills.test.ts': 3.4,
  'src/integration/push-allow-entries.test.ts': 3.3,
  'src/integration/push-keeps-other-files.test.ts': 3.1,
  'src/sync/synced-commits.test.ts': 3.1,
  'src/sync/synced-keep.deleted.test.ts': 3,
  'src/integration/push-before-pull.test.ts': 3,
  'src/integration/push-scans-unsent-commits.test.ts': 3,
  'src/sync/extras/take.test.ts': 3,
  'src/integration/keeps-edited-private-memory.test.ts': 2.7,
  'src/sync/extras/replaced.test.ts': 2.6,
  'src/integration/push-keeps-lost-files.test.ts': 2.5,
  'src/integration/push-keeps-private-after-foreign-rule.test.ts': 2.5,
  'src/integration/push-redact-stops.test.ts': 2.5,
  'src/integration/keeps-staged-versions.test.ts': 2.4,
  'src/integration/push-drops-deleted-private-files.test.ts': 2.4,
  'src/integration/push-drops-staged-private-files.test.ts': 2.4,
  'src/sync/links.mirror.stale.test.ts': 2.4,
  'src/sync/extras/linked.test.ts': 2.3,
  'src/integration/push-keeps-new-private-files.test.ts': 2.2,
  'src/integration/push-names-replaced-extras.test.ts': 2.2,
  'src/sync/synced-keep.preview.test.ts': 2.2,
  'src/sync/synced-unsent.test.ts': 2.2,
  'src/integration/push-drop-session.test.ts': 2.1,
  'src/integration/sync-stops-for-kept-folder.test.ts': 2,
  'src/sync/remap.links.test.ts': 2,
  'src/integration/home-claude.test.ts': 1.9,
  'src/integration/push-preview-scans-changes.test.ts': 1.9,
  'src/integration/extras-take-newer.test.ts': 1.8,
  'src/commands/private-staged.test.ts': 1.7,
  'src/integration/keeps-private-without-rule.test.ts': 1.7,
  'src/integration/pull-keeps-skill-edits.test.ts': 1.7,
  'src/commands/push/push-target.test.ts': 1.5,
  'src/commands/taken-back.test.ts': 1.5,
  'src/integration/push-leaves-out-temp-files.test.ts': 1.5,
  'src/integration/flows.test.ts': 1.5,
  'src/commands/pull/pull.test.ts': 1.3,
  'src/commands/push/recovery/extras.test.ts': 1.3,
  'src/commands/save-replaced.test.ts': 1.3,
  'src/integration/untracked-remote.test.ts': 1.3,
  'src/commands/held-files.test.ts': 1.2,
  'src/integration/pull-take-synced.test.ts': 1.2,
  'src/commands/pull/win32-deletions.e2e.test.ts': 1.2,
  'src/integration/pull-names-unedited-claude-files.test.ts': 1.2,
  'src/commands/push/gitleaks-beta-header.test.ts': 1.1,
  'src/integration/first-push.test.ts': 1.1,
  'src/integration/names-that-differ-in-case.test.ts': 1.1,
  'src/sync/synced-state.test.ts': 1.1,
  'src/commands/push/e2e.test.ts': 1,
  'src/integration/push-keeps-locally-ignored-files.test.ts': 1,
  'src/sync/synced-clean.test.ts': 1,
  'src/integration/push-saves-hand-edits.test.ts': 0.9,
  'src/commands/redact/hidden.test.ts': 0.8,
};
/** Average of all other files. */
const OTHER = 0.07;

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

/**
 * Order `files` longest first within each project, so that no worker is left with a long file at the
 * end. Vitest knows no times on CI and goes by file size. Projects keep their order.
 */
export function longestFirst<T>(
  files: readonly T[],
  pathOf: (file: T) => string,
  projectOf: (file: T) => string,
): T[] {
  const projects = [...new Set(files.map(projectOf))];
  const minutes = (file: T): number => MINUTES[pathOf(file)] ?? 0;
  return projects.flatMap((project) =>
    files.filter((file) => projectOf(file) === project).sort((a, b) => minutes(b) - minutes(a)),
  );
}

/** Balances `--shard` runs by time instead of by file count, and starts the slow files first. */
export default class ShardSequencer extends BaseSequencer {
  /** Path of a test file from the repo root, with `/`. */
  private pathOf(spec: TestSpecification): string {
    return relative(this.ctx.config.root, spec.moduleId).replaceAll('\\', '/');
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    const sorted = await super.sort(files);
    return longestFirst(
      sorted,
      (spec) => this.pathOf(spec),
      (spec) => spec.project.name,
    );
  }

  override shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { index, count } = this.ctx.config.shard!;
    const paths = files.map((spec) => this.pathOf(spec));
    const mine = new Set(assignShards(paths, count)[index - 1]);
    return Promise.resolve(files.filter((spec) => mine.has(this.pathOf(spec))));
  }
}

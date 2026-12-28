/** Tells whether the next push would replace what the sync repo has in place of a folder kept here. */

import { join } from 'node:path';

import { repoHome } from '../core/config.ts';
import { attempt } from './extras/replaced.ts';
import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { listFiles } from './remap.size.ts';
import { planFiles } from './synced-files.ts';
import { recordKey, repoPathOf, skillOf, type SyncedRoot } from './synced-roots.ts';
import { readSynced, type SyncedState } from './synced-state.ts';

/** Whether `rel` is `dir` or below it, on a disk that ignores case too. */
const isAtOrBelow = (rel: string, dir: string): boolean =>
  [looseKey(rel), ...parentsOf(looseKey(rel))].includes(looseKey(dir));

/**
 * Whether a push would now replace or delete the link or file the sync repo has at `dir` in `root`.
 * Also `true` when that cannot be told.
 */
export function isAtRisk(root: SyncedRoot, dir: string): boolean {
  return attempt(() => {
    const plan = planFiles(root, readSynced(repoHome()));
    return [...plan.copy, ...plan.remove, ...plan.unchecked].some((rel) => isAtOrBelow(rel, dir));
  }, true);
}

/**
 * `isAtRisk` for the push after a pull that is only previewed. It never misses one: any file that is
 * left in the skill to send counts, and so does a link or file that was synced here and is gone.
 *
 * @param mayBeSent - Whether the pull leaves a file here that a push could send.
 */
export function mayBeAtRisk(
  root: SyncedRoot,
  state: SyncedState,
  dir: string,
  mayBeSent: (rel: string) => boolean,
): boolean {
  const place = recordKey({ repoPath: repoPathOf(root, dir), abs: join(root.local, dir) });
  if (Object.keys(state.record ?? {}).some((key) => looseKey(key) === looseKey(place))) return true;
  // Push decides a skill as a whole.
  const whole = skillOf(root, dir, false) ?? dir;
  const files = attempt(() => listFiles(root.local, root.isExcluded), undefined);
  return files?.some((rel) => isAtOrBelow(rel, whole) && mayBeSent(rel)) ?? true;
}

/** Tells whether the next push would replace what the sync repo has in place of a folder kept here. */

import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { backupBase, repoHome } from '../core/config.ts';
import { attempt } from './extras/replaced.ts';
import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { planFiles, type SyncedPlan } from './synced-files.ts';
import { folderKey, isIn, type SyncedRoot } from './synced-roots.ts';
import { ABSENT } from './synced-decide.ts';
import { readSynced, type SyncedState } from './synced-state.ts';

/** `state` for `after`, a copy of `root` that a pull has just finished: its record names the copy. */
function stateAfter(root: SyncedRoot, after: SyncedRoot, state: SyncedState): SyncedState {
  const entries = Object.entries(state.record ?? {}).filter(([key]) => isIn(root, key));
  const record = Object.fromEntries(
    entries.map(([key, entry]) => {
      const [repoPath, abs] = key.split('\0');
      return [`${repoPath}\0${after.local}${abs.slice(root.local.length)}`, entry];
    }),
  );
  record[folderKey(after)] = { size: 0, mtime: 0, hash: ABSENT };
  return { ...state, record, unfinished: new Map(), isUnsaved: false };
}

/** What push would do with `root` after a pull whose copy step is `copy`, tried on a copy of it. */
function planAfter(root: SyncedRoot, state: SyncedState, copy: (dst: string) => void): SyncedPlan {
  const tmp = mkdtempSync(join(dirname(backupBase()), 'pull-preview-'));
  try {
    const after = { ...root, local: join(tmp, 'after') };
    cpSync(root.local, after.local, {
      recursive: true,
      verbatimSymlinks: true,
      filter: (src) => src === root.local || !root.isExcluded(relative(root.local, src)),
    });
    copy(after.local);
    return planFiles(after, stateAfter(root, after, state));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Whether a push would now replace or delete the link or file the sync repo has at `rel` in `root`.
 * Also `true` when that cannot be told.
 *
 * @param copy - For a preview: the copy step of the pull that comes first, for another local folder.
 */
export function isAtRisk(root: SyncedRoot, rel: string, copy?: (dst: string) => void): boolean {
  return attempt(() => {
    const state = readSynced(repoHome());
    const plan = copy === undefined ? planFiles(root, state) : planAfter(root, state, copy);
    return [...plan.copy, ...plan.remove, ...plan.unchecked].some((path) =>
      [looseKey(path), ...parentsOf(looseKey(path))].includes(looseKey(rel)),
    );
  }, true);
}

/** Names the changes made here and never sent that a pull removes or replaces in one synced folder. */

import { join } from 'node:path';

import { attempt, wereSynced } from './extras/replaced.ts';
import { isCache, isChangedHere, type SyncedRow } from './synced-decide.ts';
import { planFiles } from './synced-files.ts';
import { reportRemovals, reportReplaced } from './synced-report.ts';
import { hasRealFolder, type SyncedRoot } from './synced-roots.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';

/** Changes never sent: the changed files of each skill the pull removes, and all other files. */
type Unsent = { skills: string[][]; files: SyncedRow[] };

/** Find what a pull may change. Only for a message, so a folder that cannot be read has nothing. */
export function findUnsent(root: SyncedRoot, state: SyncedState): Unsent {
  const none = { skills: [], files: [] };
  if (state.isFailed) return none;
  return attempt(() => {
    if (!hasRealFolder(root)) return none;
    const { rows, resent, added, dropped, ignored, linked } = planFiles(root, state, true);
    const skills = [...resent, ...added, ...dropped];
    const skip = new Set([...skills.flat(), ...ignored, ...linked]);
    const changed = rows.filter(
      (r) =>
        r.ids.length > 0 &&
        isChangedHere(r) &&
        !isCache(r.rel) &&
        !skip.has(r.rel) &&
        !state.announced.has(r.abs),
    );
    const old = wereSynced(state, changed, root.repo);
    return {
      skills: skills.map((files) => files.map((rel) => join(root.local, rel))),
      files: changed.filter((r) => !old.has(r.abs)),
    };
  }, none);
}

/**
 * Run the pull step `copy` for one folder, which has a backup by now. Then name the changes it
 * removed or replaced, also when it failed: no later pull can. What it throws goes on to the caller.
 */
export function namingUnsent(
  root: SyncedRoot,
  state: SyncedState,
  ts: string,
  copy: () => void,
): void {
  const { skills, files } = findUnsent(root, state);
  try {
    copy();
  } finally {
    // Nothing here may throw. A path that now leads nowhere has lost its file too.
    const idOf = (r: SyncedRow): string | undefined =>
      attempt(() => idsOnDisk(state, [{ ...r, wanted: [] }])[0][0], undefined);
    reportRemovals(skills, ts);
    reportReplaced(
      files.filter((r) => idOf(r) !== r.ids[0]).map((r) => r.abs),
      ts,
    );
  }
}

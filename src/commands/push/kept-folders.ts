/** Stops a push that runs before a pull where that pull would keep a folder with private files. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../core/config.ts';
import { die } from '../../core/utils.ts';
import { keepPrivate } from '../../sync/synced-private.ts';
import { recordedRoots } from '../../sync/synced-record.ts';
import { nameList } from '../../sync/synced-report.ts';
import { hasRealFolder, pullRoot } from '../../sync/synced-roots.ts';
import { readSynced } from '../../sync/synced-state.ts';

/**
 * Stop when this push would replace a link or file of the sync repo with a folder that has private
 * files here. `nomad push` does that when asked to; a sync does not, whichever half runs first.
 *
 * @param isBeforePull - Whether a sync runs this push before its pull. Otherwise, nothing is checked.
 */
export function assertNoneAtRisk(repo: string, map: PathMap | null, isBeforePull = false): void {
  if (!isBeforePull) return;
  // Read again, as the plan below leaves notes for a pull in it.
  const state = readSynced(repo);
  for (const { root } of recordedRoots(map)) {
    if (existsSync(join(repo, root.repo)) && hasRealFolder(root))
      keepPrivate(pullRoot(root), state);
  }
  const found = [...state.keptFolders].filter(([, kept]) => kept.isAtRisk());
  if (found.length === 0) return;
  const files = found.flatMap(([, kept]) => kept.files);
  die(
    `this push could replace what the sync repo has in place of ${nameList(found.map(([folder]) => folder))} with what is here, and these files there are or may be private: ${nameList(files)}. To take the synced version, move the whole folder away. To send the other files of the folder instead, run \`nomad push\`. Then run \`nomad sync\` again`,
  );
}

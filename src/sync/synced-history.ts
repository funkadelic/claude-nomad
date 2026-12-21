/** Which content the sync repo has ever had, by its place in a skill. */

import { gitCaptureRaw } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import type { SyncedRow } from './synced-decide.ts';
import { idsOnDisk, orStop, type SyncedState } from './synced-state.ts';

/** `<skill>/<file>` of a repo path in any skills folder, so a renamed project keeps its history. */
const placeOf = (repoPath: string): string =>
  looseKey(repoPath).replace(/^shared\/(?:extras\/[^/]+\/\.claude\/)?skills\/?/, '');

/** Every blob the upstream branch ever had in a skills folder, by `placeOf`. */
function readHistory(repo: string): Map<string, Set<string>> {
  const log = ['log', '--raw', '-z', '-m', '--full-history', '--no-renames', '--no-abbrev'];
  const project = ':(glob)shared/extras/*/.claude/skills';
  const paths = ['shared/skills', project, `${project}/**`];
  const out = orStop(repo, () =>
    gitCaptureRaw([...log, '--format=', '@{u}', '--', ...paths], repo),
  );
  const history = new Map<string, Set<string>>();
  // Two fields per change: `:<old mode> <new mode> <old blob> <new blob> <status>`, then the path.
  const fields = out.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const place = placeOf(fields[i + 1]);
    history.set(place, (history.get(place) ?? new Set()).add(fields[i].split(' ')[3]));
  }
  return history;
}

/**
 * A lookup for `decideSkill`, reading the history on first use only. Leaves out the file mode, and
 * upper and lower case. With line endings git would convert, either form counts.
 */
export function historyOf(state: SyncedState): (row: SyncedRow) => boolean {
  return (row) => {
    state.history ??= readHistory(state.repo);
    const blobs = state.history.get(placeOf(row.repoPath));
    if (blobs === undefined) return false;
    const wanted = [...blobs].flatMap((blob) => [`100644 ${blob}`, `100755 ${blob}`]);
    return idsOnDisk(state, [{ ...row, wanted }])[0].some((id) => blobs.has(id.split(' ')[1]));
  };
}

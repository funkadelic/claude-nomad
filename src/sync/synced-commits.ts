/** The commits that the mark of a stopped pull names, and what the history says of older ones. */

import { gitProbe } from '../core/git-probe.ts';
import { looseKey } from './remap.head.ts';
import { contentOf, type SyncedRow } from './synced-decide.ts';
import { pastBlobs } from './synced-history.ts';
import type { SyncedRoot } from './synced-roots.ts';
import { idsOnDisk, type Mark, type SyncedState } from './synced-state.ts';

/** Most commits a mark names. */
const MAX_COMMITS = 10;

/** Stands for commits left out that are all in the history of the next one. No name git can have. */
const OLDER = '..';

/** Whether git is sure that `commit` is in the history of `later`, or is the same. */
const isInHistory = (repo: string, commit: string, later: string): boolean =>
  gitProbe(['merge-base', '--is-ancestor', commit, later], repo) !== null;

/** `commits` and the one a pull brings now. An empty name stands for those that are not known. */
export function withCommit(repo: string, commits: string[], commit: string): string[] {
  const all = [...commits.filter((c) => c !== commit), commit];
  if (all.length <= MAX_COMMITS) return all;
  const kept = all.slice(-MAX_COMMITS);
  // After a force push the history can lack what an earlier pull brought.
  const oldest = commits[0] === OLDER ? commits[1] : commits[0];
  return [isInHistory(repo, oldest, kept[0]) ? OLDER : '', ...kept];
}

/** Whether the upstream history has every commit `mark` left out, and git found the `found` others. */
export function hasOlder(state: SyncedState, { commits }: Mark, found: number): boolean {
  return (
    commits[0] === OLDER &&
    found === commits.length - 1 &&
    isInHistory(state.repo, commits[1], state.commit) &&
    gitProbe(['rev-parse', '--is-shallow-repository'], state.repo)?.trim() === 'false'
  );
}

/**
 * Those of `rows` with content the sync repo never had in this folder. Leaves out names it has had in
 * other upper or lower case: on a disk that ignores case, the file can be from the other name.
 */
export function neverShared(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): SyncedRow[] {
  const past = pastBlobs(state, root.repo);
  const blobs = new Set([...past.values()].flatMap((own) => [...own]));
  const spellings = new Map<string, string>();
  for (const path of past.keys()) {
    const key = looseKey(path);
    spellings.set(key, spellings.has(key) ? '' : path);
  }
  const wanted = [...blobs].flatMap((blob) => [`100644 ${blob}`, `100755 ${blob}`]);
  const ids = idsOnDisk(
    state,
    rows.map((row) => ({ ...row, wanted })),
  );
  return rows.filter(
    ({ repoPath }, i) =>
      (spellings.get(looseKey(repoPath)) ?? repoPath) === repoPath &&
      !ids[i].some((id) => blobs.has(contentOf(id)!)),
  );
}

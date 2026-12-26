/** The commits that the mark of a stopped pull names, and what the history says of older ones. */

import { join } from 'node:path';

import { gitProbe } from '../core/git-probe.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { contentOf, type SyncedRow } from './synced-decide.ts';
import { pastBlobs } from './synced-history.ts';
import { relOf, type SyncedRoot } from './synced-roots.ts';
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

/** A lookup for those of `known` that the disk has as the same file or folder, however spelled. */
export function spellingsIn(root: SyncedRoot, known: Iterable<string>): (rel: string) => string[] {
  const byKey = new Map<string, string[]>();
  for (const rel of new Set(known)) {
    byKey.set(looseKey(rel), [...(byKey.get(looseKey(rel)) ?? []), rel]);
  }
  return (rel) =>
    (byKey.get(looseKey(rel)) ?? []).filter(
      (other) => other === rel || isOneFile(join(root.local, other), join(root.local, rel)),
    );
}

/**
 * Those of `rows` with content the sync repo never had in this folder. Leaves out files it has had
 * under another spelling, as they can be from that name.
 */
export function neverShared(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): SyncedRow[] {
  const past = pastBlobs(state, root.repo);
  const blobs = new Set([...past.values()].flatMap((own) => [...own]));
  const spellingsOf = spellingsIn(
    root,
    [...past.keys()].map((path) => relOf(root, path)),
  );
  const wanted = [...blobs].flatMap((blob) => [`100644 ${blob}`, `100755 ${blob}`]);
  const ids = idsOnDisk(
    state,
    rows.map((row) => ({ ...row, wanted })),
  );
  return rows.filter(
    ({ rel }, i) =>
      spellingsOf(rel).every((other) => other === rel) &&
      !ids[i].some((id) => blobs.has(contentOf(id)!)),
  );
}

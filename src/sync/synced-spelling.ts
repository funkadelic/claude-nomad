/** Matches names that the disk and the sync repo spell in different upper and lower case. */

import { join } from 'node:path';

import { isOneFile, looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import type { SyncedRow } from './synced-decide.ts';
import { isIn, recordKey, skillOf, type SyncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';

/**
 * A lookup for the record entries of one folder. The sync repo and the disk can spell a name
 * differently, and the sync repo's spelling is gone once another machine deletes the file. So an
 * entry with another case counts too, if one side is the same or the disk has one file for both.
 */
export function entriesOf(
  root: SyncedRoot,
  state: SyncedState,
): (at: Pick<SyncedRow, 'repoPath' | 'abs'>) => {
  hash?: unknown;
  mine?: unknown;
  linked?: unknown;
  settled?: unknown;
} {
  const record = state.record ?? {};
  const known = new Map<string, { key: string; repoPath: string; abs: string }[]>();
  // Only this folder's: a project with another name, if only by case, is another project.
  for (const key of Object.keys(record).filter((k) => isIn(root, k))) {
    const [repoPath, abs] = key.split('\0');
    known.set(looseKey(key), [...(known.get(looseKey(key)) ?? []), { key, repoPath, abs }]);
  }
  // When another machine shared a folder, the files here can still be old ones an extra brought. If
  // the extra has the same content upstream, or none, the file here is not known to be old.
  // Found by the path below both folders, as the project's path can spell the home folder differently.
  const fromExtra = new Map<string, { key: string; abs: string }[]>();
  for (const [key, entry] of Object.entries(record)) {
    const [repoPath, abs] = key.split('\0');
    const rel = /^shared\/extras\/[^/]+\/\.claude\/(.+)/.exec(repoPath)?.[1];
    if (rel === undefined || root.skills !== undefined) continue;
    const now = state.theirs.get(repoPath);
    if (now === undefined || now === entry?.hash) continue;
    const path = looseKey(`shared/${rel}`);
    fromExtra.set(path, [...(fromExtra.get(path) ?? []), { key, abs }]);
  }
  return (at) => {
    const own = record[recordKey(at)];
    if (own) return own;
    const isSame = (abs: string): boolean => abs === at.abs || isOneFile(abs, at.abs);
    const other =
      known
        .get(looseKey(recordKey(at)))
        ?.find((k) => k.repoPath === at.repoPath || isSame(k.abs)) ??
      (state.theirs.has(at.repoPath)
        ? fromExtra.get(looseKey(at.repoPath))?.find((k) => isSame(k.abs))
        : undefined);
    return record[other?.key ?? ''] ?? {};
  };
}

/**
 * Folders, and skills of any kind, that are spelled differently upstream while the disk treats both
 * as one, by their upstream path. Without this, a new file in one would look like part of another.
 */
export function respelledFolders(
  root: SyncedRoot,
  local: Iterable<string>,
  theirs: string[],
): Map<string, string> {
  const pathsIn = (rels: Iterable<string>): Set<string> =>
    new Set([...rels].flatMap((rel) => [...parentsOf(rel), skillOf(root, rel, false) ?? '']));
  const upstream = pathsIn(theirs);
  const known = new Map([...upstream].map((path) => [looseKey(path), path]));
  const respelled = new Map<string, string>();
  for (const here of pathsIn(local)) {
    const there = known.get(looseKey(here));
    if (there === undefined || upstream.has(here)) continue;
    if (isOneFile(join(root.local, there), join(root.local, here))) respelled.set(there, here);
  }
  return respelled;
}

/** `rel` with the longest path in `by` that it starts with replaced. */
export function rename(rel: string, by: ReadonlyMap<string, string>): string {
  const from = [rel, ...parentsOf(rel).reverse()].find((path) => by.has(path));
  return from === undefined ? rel : by.get(from)! + rel.slice(from.length);
}

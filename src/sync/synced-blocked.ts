/** Local folders a pull has to keep where the sync repo folder has a link or a file. */

import { join, relative, sep } from 'node:path';

import { looseKey } from './remap.head.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { isAtRisk, mayBeAtRisk } from './synced-risk.ts';
import { treeFiles, type SyncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';

/**
 * Finds the link or file that the sync repo folder has in place of a folder above `rel`, and whether
 * it is upstream too. If not, a stopped push left it.
 */
export type BlockAt = (rel: string) => { dir: string; isIncoming: boolean } | undefined;

/** The `BlockAt` of one synced folder. */
export function blockedBy(root: SyncedRoot, state: SyncedState): BlockAt {
  const base = join(state.repo, root.repo);
  const theirs = new Set(treeFiles(root, state).map(looseKey));
  return (rel) => {
    const path = join(base, rel);
    const there = obstruction(base, path);
    if (there === undefined || there === path) return undefined;
    const dir = relative(base, there);
    return { dir, isIncoming: theirs.has(looseKey(dir)) };
  };
}

/**
 * Files a pull leaves here besides the hidden ones: those that never sync, such as `.env`, and those
 * of a skill it removes nothing from where only a leftover is in the way.
 */
export function unsentFiles(
  root: SyncedRoot,
  blockAt: BlockAt,
  isRemoved: (rel: string) => boolean,
): string[] {
  const isAtRoot = (rel: string): boolean => !rel.includes(sep) && root.isExcluded(rel);
  return listFiles(root.local, isAtRoot).filter(
    (rel) => root.isExcluded(rel) || (!isRemoved(rel) && blockAt(rel)?.isIncoming === false),
  );
}

/**
 * Remember for `reportPull` the folders here that stay because of `files`, where the sync repo has a
 * link or a file. Not those with a kept `.gitignore`, as its message says what to do.
 *
 * @param mayBeSent - For a preview, see `mayBeAtRisk`.
 */
export function noteBlocked(
  root: SyncedRoot,
  state: SyncedState,
  blockAt: BlockAt,
  files: ReadonlySet<string>,
  mayBeSent: (rel: string) => boolean,
): void {
  const blocked = new Map<string, string[]>();
  for (const rel of files) {
    const block = blockAt(rel);
    if (block?.isIncoming !== true) continue;
    blocked.set(block.dir, [...(blocked.get(block.dir) ?? []), join(root.local, rel)]);
  }
  for (const [dir, own] of blocked) {
    if (own.some((path) => state.keptIgnores.has(path))) continue;
    state.keptFolders.set(join(root.local, dir), {
      files: own,
      isAtRisk: () => isAtRisk(root, dir),
      mayBeAtRisk: () => mayBeAtRisk(root, state, dir, mayBeSent),
    });
  }
}

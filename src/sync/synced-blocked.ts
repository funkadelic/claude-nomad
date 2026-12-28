/** Local folders a pull has to keep where the sync repo folder has a link or a file. */

import { join, relative, sep } from 'node:path';

import { looseKey } from './remap.head.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { treeFiles, type SyncedRoot } from './synced-roots.ts';
import type { SyncedState } from './synced-state.ts';

/**
 * Finds the link or file that the sync repo folder has in place of a folder above `rel`, and whether
 * it is upstream too. If not, a stopped push left it.
 */
function blockedBy(
  root: SyncedRoot,
  state: SyncedState,
): (rel: string) => { dir: string; isIncoming: boolean } | undefined {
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
 * Files in a skill the pull removes nothing from that keep it from giving way to a link or a file:
 * those that never sync, such as `.env`, and all of them where that is only a leftover.
 */
export function heldFiles(
  root: SyncedRoot,
  state: SyncedState,
  isRemoved: (rel: string) => boolean,
): string[] {
  const isAtRoot = (rel: string): boolean => !rel.includes(sep) && root.isExcluded(rel);
  const blockAt = blockedBy(root, state);
  return listFiles(root.local, isAtRoot).filter((rel) => {
    const block = isRemoved(rel) ? undefined : blockAt(rel);
    return block !== undefined && (root.isExcluded(rel) || !block.isIncoming);
  });
}

/**
 * Remember for `reportPull` the folders here that stay because of `files`, where the sync repo has a
 * link or a file. Not those with a kept `.gitignore`, as its message says what to do.
 */
export function noteBlocked(
  root: SyncedRoot,
  state: SyncedState,
  files: ReadonlySet<string>,
): void {
  const blockAt = blockedBy(root, state);
  const blocked = new Map<string, string[]>();
  for (const rel of files) {
    const block = blockAt(rel);
    if (block?.isIncoming !== true) continue;
    const dir = join(root.local, block.dir);
    blocked.set(dir, [...(blocked.get(dir) ?? []), join(root.local, rel)]);
  }
  for (const [dir, own] of blocked) {
    if (!own.some((path) => state.keptIgnores.has(path))) state.keptFolders.set(dir, own);
  }
}

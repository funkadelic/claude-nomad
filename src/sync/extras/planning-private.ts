/** Finds the private files of a project's `.planning`, which push does not copy and pull does not remove. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { planningRoots } from './core.ts';
import { lexists } from '../../core/fs-presence.ts';
import { gitCaptureRaw } from '../../core/utils.ts';
import { inGitForm, isOneFile, looseKey } from '../remap.head.ts';
import { parentsOf } from '../remap.mirror.ts';
import { listFiles } from '../remap.size.ts';
import { ignoredIn, rulesFrom, rulesOnDisk } from '../synced-ignore.ts';
import { relOf, repoPathOf, treeFiles, type SyncedRoot } from '../synced-roots.ts';
import { orStop, type SyncedState } from '../synced-state.ts';

/**
 * The private files in `root`, and the folders with nothing else in them, as relative paths. Goes by
 * the `.gitignore` files here and those only the sync repo has. Without what git tracks, and without a
 * `.gitignore` that hides itself: by its copy, push and pull see a clash with another machine's.
 */
export function privatePlanning(root: SyncedRoot, repo: string): Set<string> {
  if (!existsSync(join(repo, '.git'))) return new Set();
  const list = ['--literal-pathspecs', 'ls-files', '-z', '--', root.repo];
  const tracked = orStop(repo, () => gitCaptureRaw(list, repo))
    .split('\0')
    .filter(Boolean);
  const isTracked = finderOf(new Set(tracked.map((path) => join(root.local, relOf(root, path)))));
  const files = listFiles(root.local, root.isExcluded);
  const pathOf = (rel: string): string => repoPathOf(root, inGitForm(rel));
  const unsent = files.filter((rel) => !isTracked(join(root.local, rel))).map(pathOf);
  const hiding = rulesFrom(repo, unsent, (path) => {
    const here = path.startsWith(`${root.repo}/`) ? join(root.local, relOf(root, path)) : '';
    return rulesOnDisk(lexists(here) ? here : join(repo, path));
  });
  const isHidden = (rel: string): boolean => {
    const rule = hiding.get(pathOf(rel));
    // Git names the file that hides it, which for a `.gitignore` can be the file itself.
    return rule !== undefined && rule !== pathOf(rel);
  };
  const hidden = files.filter(isHidden);
  const open = new Set(files.filter((rel) => !isHidden(rel)).flatMap(parentsOf));
  return new Set([...hidden, ...hidden.flatMap(parentsOf).filter((dir) => !open.has(dir))]);
}

/**
 * The files in `root` that a `.gitignore` here hides and the upstream commit does not have, as relative
 * paths. When another machine deletes a file, it is no longer shared, so a rule here makes it private.
 * All files that commit does not have when git cannot say.
 */
export function unsharedPlanning(root: SyncedRoot, state: SyncedState): Set<string> {
  if (!existsSync(root.local)) return new Set();
  const isTheirs = finderOf(new Set(treeFiles(root, state).map((rel) => join(root.local, rel))));
  const own = listFiles(root.local, root.isExcluded).filter(
    (rel) => !isTheirs(join(root.local, rel)),
  );
  if (own.length === 0) return new Set();
  const hidden = ignoredIn(state.repo, root.local, own.map(inGitForm), true);
  return new Set(own.filter((rel) => hidden?.has(inGitForm(rel)) !== false));
}

/** Whether the disk has one file for both spellings, or cannot say. */
export function mayBeOneFile(a: string, b: string): boolean {
  try {
    return isOneFile(a, b);
  } catch {
    return true;
  }
}

/** Tells whether a path is one of `files`, also in another spelling that the disk takes for it. */
export function finderOf(files: ReadonlySet<string>): (path: string) => boolean {
  const near = Map.groupBy(files, looseKey);
  return (path) =>
    files.has(path) ||
    (lexists(path) && (near.get(looseKey(path)) ?? []).some((file) => mayBeOneFile(file, path)));
}

/** Local paths of `unsharedPlanning` in all of this machine's projects, which a pull keeps. */
export const keptPlanning = (state: SyncedState): string[] =>
  planningRoots().flatMap((root) =>
    [...unsharedPlanning(root, state)].map((rel) => join(root.local, rel)),
  );

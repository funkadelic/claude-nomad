/** Finds the private files of a project's `.planning`, which push does not copy and pull does not remove. */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { planningRoots } from './core.ts';
import { lexists } from '../../core/fs-presence.ts';
import { gitCaptureRaw } from '../../core/utils.ts';
import { looseKey } from '../remap.head.ts';
import { parentsOf } from '../remap.mirror.ts';
import { listFiles } from '../remap.size.ts';
import { ignoredIn, rulesFrom, rulesOnDisk } from '../synced-ignore.ts';
import { relOf, repoPathOf, treeFiles, type SyncedRoot } from '../synced-roots.ts';
import type { SyncedState } from '../synced-state.ts';

/**
 * The private files in `root`, and the folders with nothing else in them, as relative paths. Not
 * copied, they cannot go out later, when the file here and its rule are both gone.
 *
 * Goes by the `.gitignore` files as push leaves them in the sync repo: those here, and the ones only
 * the sync repo has. A hidden file that git already tracks is shared, so it is not among them. Nor is
 * a `.gitignore` that hides itself: by its copy, push and pull see a clash with another machine's.
 */
export function privatePlanning(root: SyncedRoot, repo: string): Set<string> {
  if (!existsSync(join(repo, '.git'))) return new Set();
  const list = ['--literal-pathspecs', 'ls-files', '-z', '--', root.repo];
  const tracked = new Set(gitCaptureRaw(list, repo).split('\0').map(looseKey));
  const files = listFiles(root.local, root.isExcluded);
  const unsent = files
    .map((rel) => repoPathOf(root, rel))
    .filter((path) => !tracked.has(looseKey(path)));
  const hiding = rulesFrom(repo, unsent, (path) => {
    const here = path.startsWith(`${root.repo}/`) ? join(root.local, relOf(root, path)) : '';
    return rulesOnDisk(lexists(here) ? here : join(repo, path));
  });
  const isHidden = (rel: string): boolean => {
    const rule = hiding.get(repoPathOf(root, rel));
    // Git names the file that hides it, which for a `.gitignore` can be the file itself.
    return rule !== undefined && rule !== repoPathOf(root, rel);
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
  const theirs = new Set(treeFiles(root, state).map(looseKey));
  const own = listFiles(root.local, root.isExcluded).filter((rel) => !theirs.has(looseKey(rel)));
  return own.length === 0
    ? new Set()
    : (ignoredIn(state.repo, root.local, own, true) ?? new Set(own));
}

/** Local paths of `unsharedPlanning` in all of this machine's projects, which a pull keeps. */
export const keptPlanning = (state: SyncedState): string[] =>
  planningRoots().flatMap((root) =>
    [...unsharedPlanning(root, state)].map((rel) => join(root.local, rel)),
  );

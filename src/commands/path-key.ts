/** What a sync repo on a disk that ignores case cannot tell apart, or keep both of. */

import { join } from 'node:path';

import { foldCase, isOneFile } from '../sync/remap.head.ts';
import { inGitForm, trackedFiles } from './local-copies.ts';

/** Whether the disk of the sync repo ignores case: it then also finds `.git` as `.GIT`. */
export const ignoresCase = (repo: string): boolean =>
  isOneFile(join(repo, '.git'), join(repo, '.GIT'));

/** A function that gives two spellings of a repo path one key if the disk has one file for both. */
export const pathKey = (repo: string): ((path: string) => string) =>
  ignoresCase(repo) ? (path) => foldCase(inGitForm(path)) : inGitForm;

/** Files in git whose names differ only in case, where the disk has one file for all of them. */
export function twinsIn(repo: string): string[] {
  if (!ignoresCase(repo)) return [];
  const key = pathKey(repo);
  const byKey = new Map<string, string[]>();
  for (const path of trackedFiles(repo)) {
    byKey.set(key(path), [...(byKey.get(key(path)) ?? []), path]);
  }
  return [...byKey.values()].filter((paths) => paths.length > 1).flat();
}

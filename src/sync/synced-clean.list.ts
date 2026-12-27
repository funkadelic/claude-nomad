/** Asks git what is in the sync repo folder without being in a commit, for `synced-clean.ts`. */

import { join, sep } from 'node:path';

import { die, gitCaptureRaw } from '../core/utils.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { ignoredIn } from './synced-ignore.ts';
import { BATCH } from './synced-state.ts';

/** A repo path as a path in its folder. */
export const toRel = (folder: string, path: string): string =>
  path.slice(folder.length + 1).replaceAll('/', sep);

/** A path in a repo folder as a repo path. */
export const toRepoPath = (folder: string, rel: string): string =>
  `${folder}/${rel.split(sep).join('/')}`;

/** `ignoredIn` for the folder's own `.gitignore` files, stopping when git cannot say. */
export const hiddenIn = (repo: string, dir: string, rels: string[]): Set<string> =>
  rels.length === 0
    ? new Set()
    : (ignoredIn(repo, dir, rels, true) ?? die(`git could not check ${escapeUnsafe(dir)}`));

/** What each of `folders` has that a `.gitignore` in that folder hides. */
export function listHidden(repo: string, folders: string[]): { folder: string; found: string[] }[] {
  if (folders.length === 0) return [];
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-per-directory=.gitignore'];
  const hidden = gitCaptureRaw(['--literal-pathspecs', ...list, '--', ...folders], repo);
  // A folder that is a git repo of its own is one entry, with a slash at the end.
  const paths = hidden.split('\0').map((path) => path.replace(/\/$/, ''));
  return folders
    .map((folder) => {
      const rels = paths
        .filter((path) => path.startsWith(`${folder}/`))
        .map((path) => toRel(folder, path));
      // Git also counts a .gitignore above the folder.
      const own = hiddenIn(repo, join(repo, folder), rels);
      return { folder, found: rels.filter((rel) => own.has(rel)) };
    })
    .filter(({ found }) => found.length > 0);
}

/** Repo paths of the new `.planning` files in Git's index, as a push that stopped leaves them. */
export const stagedNew = (repo: string): string[] =>
  gitCaptureRaw(
    [
      ...['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=A', '-z', '--'],
      ':(glob)shared/extras/*/.planning/**',
    ],
    repo,
  )
    .split('\0')
    .filter(Boolean);

/** Those of `paths` that are in the sync repo folder and that git does not track, ignored or not. */
export function untracked(repo: string, paths: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const args = ['--literal-pathspecs', 'ls-files', '-z', '--others', '--', ...batch];
    found.push(...gitCaptureRaw(args, repo).split('\0').filter(Boolean));
  }
  return found;
}

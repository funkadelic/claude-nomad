/**
 * Private files that only a `.gitignore` in `.planning` or a session folder on this machine hides.
 * They are on the list in `held-files.ts` while a push or pull runs.
 */

import { join } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import { readList, writeList } from './held-files.ts';
import {
  foldersOf,
  hiddenByOwnRule,
  hiddenPaths,
  localFiles,
  type LocalFile,
  trackedFiles,
} from './local-copies.ts';

/** Those of `files` that a rule here hides, and that git has nothing for or in the place of. */
export function ownPrivate(
  repo: string,
  files: LocalFile[],
  tracked: ReadonlySet<string>,
): LocalFile[] {
  const folders = new Set([...tracked].flatMap(foldersOf));
  return hiddenByOwnRule(repo, files).filter(
    ({ path }) => ![path, ...foldersOf(path)].some((at) => tracked.has(at)) && !folders.has(path),
  );
}

/** Put them on the list, for this run. */
export const holdOwn = (repo: string, own: LocalFile[]): void => {
  if (own.length > 0) writeList(repo, [...readList(repo), ...own.map(({ path }) => path)]);
};

/** Take them off the list at the end of a run, but for those that a later push could then send. */
export function releaseOwn(repo: string, own: LocalFile[]): void {
  if (own.length === 0) return;
  try {
    const tracked = trackedFiles(repo);
    const hidden = ownPrivate(repo, localFiles(repo, tracked).files, tracked);
    // By where they are here, as the project can have another name in the sync repo now.
    const places = new Set(hidden.map(({ abs }) => abs));
    const paths = own.filter(({ abs }) => places.has(abs)).map(({ path }) => path);
    // A push that failed can leave copies there without the rule beside them.
    const copies = paths.filter((path) => lexists(join(repo, path)));
    const covered = hiddenPaths(repo, copies);
    const open = new Set(copies.filter((path) => !covered.has(path)));
    const free = new Set(paths.filter((path) => !open.has(path)));
    writeList(
      repo,
      readList(repo).filter((entry) => !free.has(entry)),
    );
  } catch {
    // What stays on the list is only kept private longer.
  }
}

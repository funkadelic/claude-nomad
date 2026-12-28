/**
 * Private files that only a `.gitignore` in `.planning` or a session folder on this machine hides.
 * They are on the list in `held-files.ts` while a push or pull runs.
 */

import { join } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import { gitCaptureBuffer, gitStatusPorcelainZ } from '../core/utils.ts';
import { rulesAsGit } from '../sync/synced-ignore.ts';
import { readList, writeList } from './held-files.ts';
import {
  COPIED_WHOLE,
  foldersOf,
  hiddenByOwnRule,
  hiddenPaths,
  isRule,
  localFiles,
  type LocalFile,
  trackedFiles,
} from './local-copies.ts';
import { replacedPrivate } from './replaced-private.ts';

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

/**
 * Those of `paths` that `.gitignore` files in the sync repo folder hide for good. One that push
 * copied there but did not commit can be gone before the files it hides, so it does not count.
 */
export function hiddenForGood(repo: string, paths: string[]): Set<string> {
  const hidden = [...hiddenPaths(repo, paths).keys()];
  if (!hidden.some((path) => COPIED_WHOLE.test(path))) return new Set(hidden);
  const records = gitStatusPorcelainZ(repo, { untrackedAll: true, noRenames: true }).split('\0');
  const changed = new Map(
    records
      // ` A` is from `git add -N`.
      .map((record) => [record.slice(3), /^(\?\?|A| A)/.test(record)] as const)
      .filter(([path]) => COPIED_WHOLE.test(path) && isRule(path)),
  );
  if (changed.size === 0) return new Set(hidden);
  const textOf = (path: string): Buffer | undefined => {
    const isNew = changed.get(path);
    if (isNew === undefined) return rulesAsGit(repo, path);
    return isNew ? undefined : gitCaptureBuffer(['cat-file', 'blob', `HEAD:${path}`], repo);
  };
  return new Set(hiddenPaths(repo, hidden, textOf).keys());
}

/** Take them off the list at the end of a run, but for those that a later push could then send. */
export function releaseOwn(repo: string, own: LocalFile[]): void {
  if (own.length === 0) return;
  try {
    const tracked = trackedFiles(repo);
    const { files } = localFiles(repo, tracked);
    const hidden = ownPrivate(repo, files, tracked);
    // By where they are here, as the project can have another name in the sync repo now.
    const places = new Set(hidden.map(({ abs }) => abs));
    // A pull that stops at a replaced folder leaves HEAD as it was. If the rule is lost before the
    // next run, only the list still knows these files.
    for (const { file } of replacedPrivate(repo, files, '@{u}')) places.delete(file.abs);
    const paths = own.filter(({ abs }) => places.has(abs)).map(({ path }) => path);
    // A push that failed can leave copies there without the rule beside them.
    const copies = paths.filter((path) => lexists(join(repo, path)));
    const covered = hiddenForGood(repo, copies);
    const open = new Set(copies.filter((path) => !covered.has(path)));
    const list = readList(repo);
    // The user is told to move such a `.gitignore` away, which must not share what it hides.
    const clashing = list.filter(isRule).map((path) => path.slice(0, -'.gitignore'.length));
    const isFree = (path: string): boolean =>
      !open.has(path) && !clashing.some((folder) => path.startsWith(folder));
    const free = new Set(paths.filter(isFree));
    writeList(
      repo,
      list.filter((entry) => !free.has(entry)),
    );
  } catch {
    // What stays on the list is only kept private longer.
  }
}

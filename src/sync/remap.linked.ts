/** Links in a session folder to their own synced copy. Both are the same files, so push copies none. */

import { lstatSync } from 'node:fs';
import { join, sep } from 'node:path';

import { leadsTo } from './extras/root-file.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import type { Theirs } from './remap.theirs.ts';

/**
 * Links in the project folder `localDir`, or that folder itself (`''`), that lead to their own copy
 * in the repo folder `repoDst`. Relative to it.
 */
export const ownLinks = (localDir: string, repoDst: string): string[] =>
  listFiles(localDir).filter((rel) => {
    const path = join(localDir, rel);
    return lstatSync(path).isSymbolicLink() && leadsTo(path, join(repoDst, rel));
  });

/** Whether `path` is one of `links` or in a linked folder, also where the disk takes two spellings for one. */
export const isBehind = (path: string, links: readonly string[]): boolean =>
  links.some((link) => {
    const top = path.split(sep).slice(0, link.split(sep).length).join(sep);
    return looseKey(top) === looseKey(link) && isOneFile(top, link);
  });

/**
 * Repo paths of what differs from the upstream commit behind `links`, deleted files too. It is
 * already in the sync repo, so push sends it without a copy.
 *
 * @param root - Repo path of the project folder.
 */
export function changedBehind(
  { repo, sessions, matchesUpstream }: Theirs,
  root: string,
  links: readonly string[],
): string[] {
  const inRepo = (rel: string): string => join(root, rel).split(sep).join('/');
  const files = links.flatMap((link) => {
    const top = inRepo(link);
    const here = listFiles(join(repo, top)).map((rel) => inRepo(join(link, rel)));
    return [...here, ...[...sessions.keys()].filter((p) => p.startsWith(`${top}/`))];
  });
  const same = matchesUpstream(repo, files);
  return [...new Set(files)].filter((path) => !same.has(path));
}

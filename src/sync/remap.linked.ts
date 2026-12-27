/** Links in a memory folder to their own synced copy. Both are the same files, so push copies none. */

import { lstatSync, readdirSync } from 'node:fs';
import { join, sep } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import { gitCaptureRaw } from '../core/utils.ts';
import { leadsTo } from './extras/root-file.ts';
import { isBehind, isOneFile, looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import type { Theirs } from './remap.theirs.ts';
import { orStop } from './synced-state.ts';

/**
 * The memory folder of the project folder `localDir`, and entries in it, that are links to their own
 * copy in the repo folder `repoDst`. Relative to `localDir`, as the disk spells them.
 */
export function ownLinks(localDir: string, repoDst: string): string[] {
  const memory = join(localDir, 'memory');
  if (!lexists(memory)) return [];
  const isMemory = (name: string): boolean =>
    looseKey(name) === 'memory' && isOneFile(join(localDir, name), memory);
  return readdirSync(localDir)
    .filter(isMemory)
    .flatMap((top) => listFiles(join(localDir, top)).map((rel) => join(top, rel)))
    .filter((rel) => {
      const path = join(localDir, rel);
      return lstatSync(path).isSymbolicLink() && leadsTo(path, join(repoDst, rel));
    });
}

/**
 * Repo paths of what differs from the upstream commit behind `links`, deleted files too, but not
 * what git ignores. It is already in the sync repo, so push sends it without a copy.
 *
 * @param root - Repo path of the project folder.
 */
export function changedBehind(
  { repo, sessions, matchesUpstream }: Theirs,
  root: string,
  links: readonly string[],
): string[] {
  if (links.length === 0) return [];
  const inRepo = links.map((rel) => join(repo, root, rel));
  const here = listFiles(join(repo, root)).map((rel) => `${root}/${rel.split(sep).join('/')}`);
  const files = [...new Set([...here, ...sessions.keys()])].filter((path) =>
    isBehind(join(repo, path), inRepo),
  );
  // Without `--cached`, a file that was staged before a rule hid it is not listed: git still sends it.
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', root];
  const ignored = orStop(repo, () => gitCaptureRaw(['--literal-pathspecs', ...list], repo));
  const left = new Set([...matchesUpstream(repo, files), ...ignored.split('\0')]);
  return files.filter((path) => !left.has(path));
}

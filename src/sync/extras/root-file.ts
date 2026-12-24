/** Copies a project's root file, such as `CLAUDE.md`, which can be a link to its own synced copy. */

import { lstatSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, sep } from 'node:path';

import { backupBase, repoHome, SUPPORTED_EXTRAS, type PathMap } from '../../core/config.ts';
import { lexists } from '../../core/fs-presence.ts';
import { gitProbe } from '../../core/git-probe.ts';
import { renameAtomicRetry } from '../../core/utils.fs.ts';
import { die } from '../../core/utils.ts';
import { looseKey } from '../remap.head.ts';
import { TMP_SUFFIX } from '../remap.mirror.ts';
import { quoteForWindows } from '../resume.ts';
import { escapeUnsafe } from '../settings-classify.ts';

/** Most links followed one after another, so that a loop ends. */
const MAX_LINKS = 40;

/**
 * What the link `path` leads to, or `undefined` when `path` is not a link. A `..` stays in, as after
 * a linked folder it means the folder above the real one.
 */
function nextOf(path: string): string | undefined {
  try {
    const to = readlinkSync(path);
    return isAbsolute(to) ? to : `${dirname(path)}${sep}${to}`;
  } catch {
    return undefined;
  }
}

/**
 * Real path of a folder that may be missing, as git removes one with its last file.
 *
 * @param left - Steps left, so that a link to itself ends.
 */
function realFolder(dir: string, left = MAX_LINKS): string {
  try {
    return realpathSync.native(dir);
  } catch {
    if (left === 0) return dir;
    const here = join(realFolder(dirname(dir), left - 1), basename(dir));
    const next = nextOf(here);
    return next === undefined ? here : realFolder(next, left - 1);
  }
}

/** Where the entry `path` itself is: links in the folders above it are followed, `path` is not. */
const placeOf = (path: string): string => join(realFolder(dirname(path)), basename(path));

/**
 * Whether the disk says that `path` leads to `own`. Unlike the names, this also sees a bind mount and
 * another case of the name. Some Windows drives have no file numbers and report 0.
 */
function isSameOnDisk(path: string, own: string): boolean {
  try {
    const [a, b] = [statSync(path, { bigint: true }), lstatSync(own, { bigint: true })];
    return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
  } catch {
    return false;
  }
}

/**
 * Whether `path` is `own`, or a link that leads to it over any number of links. `own` may be missing.
 *
 * @param keyOf - What to compare of each path. While `own` exists it must be the path itself.
 */
export function leadsTo(path: string, own: string, keyOf = (p: string): string => p): boolean {
  if (isSameOnDisk(path, own)) return true;
  const target = keyOf(placeOf(own));
  let here: string | undefined = path;
  for (let i = 0; here !== undefined && i < MAX_LINKS; i++) {
    here = placeOf(here);
    if (keyOf(here) === target) return true;
    here = nextOf(here);
  }
  return false;
}

/**
 * Put what `copy` writes in place of `dst`. For a file `dst` always holds the old or the new one,
 * whatever stops the copy; a folder on either side has to be removed first.
 *
 * @param copy - Writes the new file or folder to the path it is given, replacing what is there.
 */
export function replaceWhole(dst: string, copy: (tmp: string) => void): void {
  const tmp = `${dst}${TMP_SUFFIX}`;
  try {
    copy(tmp);
    const isFolder = [tmp, dst].some((p) => lstatSync(p, { throwIfNoEntry: false })?.isDirectory());
    if (isFolder) rmSync(dst, { recursive: true, force: true });
    renameAtomicRetry(tmp, dst);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Repo paths of the temporary copies that a stopped push may have left in `shared/extras`. */
export const strayRootCopies = (map: PathMap): string[] =>
  Object.keys(map.extras ?? {}).flatMap((logical) =>
    SUPPORTED_EXTRAS.map((name) => `shared/extras/${logical}/${name}${TMP_SUFFIX}`),
  );

/**
 * Stop when the project's file is its own synced copy and that is missing on disk, but not in the
 * last commit. nomad 0.70.4 and older could delete it, and push would then delete it everywhere.
 *
 * @param local - The project's file.
 * @param repoPath - Path of its synced copy in the sync repo, with `/`.
 */
export function assertNotLost(local: string, repoPath: string): void {
  const repo = repoHome();
  const own = join(repo, repoPath);
  // A link can spell the name in another case, which the disk cannot tell once the file is gone.
  if (lexists(own) || !leadsTo(local, own, looseKey)) return;
  // Without an answer there is no commit yet, or git is broken and stops the push later.
  if (!gitProbe(['ls-tree', '--name-only', 'HEAD', '--', repoPath], repo)) return;
  const git = `git -C ${quoteForWindows(repo.replaceAll(sep, '/'))}`;
  const path = quoteForWindows(repoPath);
  const remove =
    placeOf(local) === placeOf(own)
      ? `run \`${git} commit -m "remove ${basename(own)}" -- ${path}\`, then \`${git} push\``
      : 'remove the link, then push again';
  die(
    `${escapeUnsafe(repoPath)} is missing from the sync repo, and ${escapeUnsafe(local)} leads to it. A push would delete it for your other machines too, so nothing was sent.\n` +
      `  To get the last committed version back, run \`${git} restore --source=HEAD -- ${path}\`, then push again. Changes that were never pushed may be in ${escapeUnsafe(backupBase())}.\n` +
      `  To delete it on purpose, ${remove}.`,
  );
}

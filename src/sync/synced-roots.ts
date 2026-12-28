/** One synced folder: where it is on both sides, and which files are in it. */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { isDeniedName } from '../core/config.ts';
import { die } from '../core/utils.ts';
import { isTemporary } from './extras/collision.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import type { SyncedRow } from './synced-decide.ts';
import type { SyncedState } from './synced-state.ts';

/** One synced folder, or one synced file, whose only relative path is then `''`. */
export type SyncedRoot = {
  /** Absolute local path. */
  local: string;
  /** Path in the sync repo, with `/`. */
  repo: string;
  /** Whether a relative path never syncs. */
  isExcluded: (rel: string) => boolean;
  /**
   * Whether nomad also syncs a relative path by itself, as in a project that is the home folder.
   * A pull leaves it alone, and push makes the copy here follow nomad's own (`updateHomeCopies`).
   */
  isOwned: (rel: string) => boolean;
  /** Folder in it with one skill per subfolder: `''` when that is the synced folder itself. */
  skills?: '' | 'skills';
};

/**
 * Describe one synced folder.
 *
 * @param deny - Names that never sync, at any depth.
 * @param isRootDenied - Names that never sync at the top level only.
 */
export function syncedRoot(
  local: string,
  repo: string,
  deny: Set<string>,
  isRootDenied: (name: string) => boolean = () => false,
): SyncedRoot {
  const isExcluded = (rel: string): boolean => {
    const names = rel.split(sep);
    // A stopped pull can leave a temporary link.
    const isLeft = isTemporary(rel);
    return isLeft || isRootDenied(names[0]) || names.some((name) => isDeniedName(deny, name));
  };
  return { local, repo, isExcluded, isOwned: () => false };
}

/** `root` as a pull sees it, without what nomad also syncs by itself. */
export const pullRoot = (root: SyncedRoot): SyncedRoot => ({
  ...root,
  isExcluded: (rel) => root.isOwned(rel) || root.isExcluded(rel),
});

/** Whether the local side is a real folder: not missing, not a link, not a file. */
export const hasRealFolder = (root: SyncedRoot): boolean =>
  lstatSync(root.local, { throwIfNoEntry: false })?.isDirectory() === true;

/** Repo path of `rel` in `root`. */
export const repoPathOf = (root: SyncedRoot, rel: string): string =>
  rel === '' ? root.repo : `${root.repo}/${rel.split(sep).join('/')}`;

/** Path in `root` of a repo path, with the platform's separator. */
export const relOf = (root: SyncedRoot, repoPath: string): string =>
  repoPath.slice(root.repo.length + 1).replaceAll('/', sep);

/** Record key. Both sides are in it, so a moved or renamed project has no record. */
export const recordKey = (row: Pick<SyncedRow, 'repoPath' | 'abs'>): string =>
  `${row.repoPath}\0${row.abs}`;

/** Key of the entry that says a folder was recorded, so that a file without one is new. */
export const folderKey = (root: SyncedRoot): string =>
  // With a `/`, as a link in place of the folder is a file with the plain path.
  recordKey({ repoPath: `${root.repo}/`, abs: root.local });

/** Whether a record key is about `root` or a file in it. */
export function isIn(root: SyncedRoot, key: string): boolean {
  const [repoPath, abs = ''] = key.split('\0');
  const isUnder = (path: string, dir: string, by: string): boolean =>
    path === dir || path.startsWith(dir + by);
  return isUnder(repoPath, root.repo, '/') && isUnder(abs, root.local, sep);
}

/** Refuse when a folder above the target in the sync repo is a link or a file. */
function assertPlainParents(root: SyncedRoot, repo: string): void {
  const target = join(repo, root.repo);
  const blocker = obstruction(join(repo, 'shared'), target);
  if (blocker === undefined || blocker === target) return;
  die(
    `${escapeUnsafe(blocker)} is a link or a file, not a real folder. Put the real folder there, then try again.`,
  );
}

/** Whether `abs` is a link to `own`, its own copy in the sync repo, also when that copy is gone. */
export function isOwnLink(abs: string, own: string): boolean {
  if (!lstatSync(abs, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const target = resolve(dirname(abs), readlinkSync(abs));
  if (target === resolve(own)) return true;
  try {
    return isOneFile(realpathSync(abs), own);
  } catch {
    // The copy is gone, so the disk can no longer say whether both spellings are one.
    return looseKey(target) === looseKey(resolve(own));
  }
}

/** Whether `rel` is one of `paths`, or below one. */
export const isWithin = (rel: string, paths: ReadonlySet<string>): boolean =>
  [rel, ...parentsOf(rel)].some((path) => paths.has(path));

/** Local files of `root`, each under the sync repo's spelling when the disk treats both as one file. */
export function localFiles(root: SyncedRoot, state: SyncedState, theirs: string[]): Set<string> {
  const local = new Set(listFiles(root.local, root.isExcluded));
  const spelled = new Map([...local].map((rel) => [looseKey(rel), rel]));
  for (const rel of theirs) {
    const here = spelled.get(looseKey(rel));
    if (here === undefined || local.has(rel) || state.theirs.has(repoPathOf(root, here))) continue;
    if (!isOneFile(join(root.local, rel), join(root.local, here))) continue;
    local.delete(here);
    local.add(rel);
  }
  return local;
}

/** Path of a file in the local folder, which may spell a skill's name differently than `rel`. */
export const relOnDisk = (root: SyncedRoot, row: Pick<SyncedRow, 'abs'>): string =>
  relative(root.local, row.abs);

/**
 * The skill `rel` belongs to, if any: its name in the skills folder, a link or a single file too.
 *
 * @param isOne - Whether the skills folder itself is a link or a file on one side.
 */
export function skillOf(root: SyncedRoot, rel: string, isOne: boolean): string | undefined {
  if (root.skills === undefined) return undefined;
  const names = rel.split(sep);
  if (root.skills === '') return names[0];
  if (names[0] !== root.skills) return undefined;
  return names.slice(0, isOne ? 1 : 2).join(sep);
}

/** Paths in the upstream commit's copy of `root`, relative to it. */
export function treeFiles(root: SyncedRoot, state: Pick<SyncedState, 'theirs'>): string[] {
  return [...state.theirs.keys()]
    .filter((path) => path === root.repo || path.startsWith(`${root.repo}/`))
    .map((path) => relOf(root, path));
}

/** `treeFiles`, after refusing a link or a file above the repo folder. */
export function upstreamFiles(root: SyncedRoot, state: SyncedState): string[] {
  assertPlainParents(root, state.repo);
  return treeFiles(root, state);
}

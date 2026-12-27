import {
  cpSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

import { die } from '../core/utils.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { type ManifestDiff } from './manifest.ts';
import { isIgnoreFile } from './remap.head.ts';
import { isOversize, skipOversize } from './remap.size.ts';

/**
 * Refuse (`NomadFatal`) when `<repo>/shared` or `<repo>/shared/projects` exists
 * as anything but a real directory, since both copy paths write beneath them.
 *
 * @param repo - Sync repo root.
 */
export function assertPlainProjectsRoot(repo: string): void {
  for (const dir of [join(repo, 'shared'), join(repo, 'shared', 'projects')]) {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st !== undefined && !st.isDirectory()) {
      die(`${escapeUnsafe(dir)} is not a real directory; move it aside before pushing sessions`);
    }
  }
}

/**
 * Map a local source path under `localDir` to its repo-side counterpart, or
 * `undefined` when it is not under `localDir` or resolves outside it (a `..`
 * key from a corrupt manifest), so nothing is written or removed outside `repoDst`.
 */
export function repoPath(localDir: string, repoDst: string, src: string): string | undefined {
  const rel = relative(localDir, src);
  return src.startsWith(`${localDir}${sep}`) && rel.split(sep)[0] !== '..'
    ? join(repoDst, rel)
    : undefined;
}

/**
 * The path a per-file copy to `dst` cannot go through: a symlink or file at or
 * below `repoDst` on the way to `dst`, or a directory at `dst` itself.
 * `undefined` when the way is clear; missing components are fine.
 */
export function obstruction(repoDst: string, dst: string): string | undefined {
  let dir = repoDst;
  for (const part of relative(repoDst, dst).split(sep)) {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    if (st === undefined) return undefined;
    if (!st.isDirectory()) return dir;
    dir = join(dir, part);
  }
  return lstatSync(dst, { throwIfNoEntry: false })?.isDirectory() === true ? dst : undefined;
}

/**
 * `true` when any delta entry for `localDir` is obstructed (see `obstruction`),
 * so the project must go through the full re-copy instead, which replaces
 * symlinks and file/directory flips in its way. A symlinked local subtree
 * therefore re-copies on every push that touches it, trading the incremental
 * copy for a correct tree.
 *
 * @param sel - Manifest diff from `diffManifest`.
 * @param localDir - Absolute path of `~/.claude/projects/<encoded>/`.
 * @param repoDst - Absolute path of `shared/projects/<logical>/`.
 */
export function selectionNeedsMirror(
  sel: ManifestDiff,
  localDir: string,
  repoDst: string,
): boolean {
  return [...sel.changed, ...sel.deleted].some((src) => {
    const dst = repoPath(localDir, repoDst, src);
    return dst !== undefined && obstruction(repoDst, dst) !== undefined;
  });
}

/** Remove `dst` (a dangling symlink included); returns 1 when something was removed, else 0. */
function removeIfPresent(dst: string): number {
  if (lstatSync(dst, { throwIfNoEntry: false }) === undefined) return 0;
  rmSync(dst);
  return 1;
}

/** Remove the folders between `repoDst` and `dst` that are empty now: a pull would bring them here. */
function pruneAbove(dst: string, repoDst: string): void {
  try {
    for (let dir = dirname(dst); dir !== repoDst; dir = dirname(dir)) rmdirSync(dir);
  } catch {
    // The first one that is not empty.
  }
}

/**
 * Give a fresh copy the current time. On Windows it keeps the old one, and git skips a file whose
 * size and time, in whole seconds, are those it remembers.
 */
export function refreshTime(path: string): void {
  const now = new Date();
  lutimesSync(path, now, now);
}

/**
 * Where the copy push makes of the link `src` leads: the same text, so that it works on every
 * machine. A relative link out of the project folder `root` becomes a full path, as elsewhere it
 * could lead to files that are not synced. So does one below a linked folder, as push sends that as
 * a real folder, where the same text leads somewhere else.
 */
export function linkToSend(src: string, root: string): string {
  const target = readlinkSync(src);
  const dir = dirname(src);
  const real = realpathSync(dir);
  if (real !== join(realpathSync(root), relative(root, dir))) return resolve(real, target);
  const full = resolve(dir, target);
  return `${full}${sep}`.startsWith(`${root}${sep}`) ? target : full;
}

/** Copy the link `src` of the project folder `root` to `dst`, where nothing is. */
export const copyLink = (src: string, dst: string, root: string): void =>
  symlinkSync(linkToSend(src, root), dst);

/**
 * Per-file atomic copy. Creates the destination parent directory, copies `src`
 * to a sibling temp file (`<dst>.tmp.<pid>`), then renames over `dst`. The
 * rename is atomic on the same filesystem (no EXDEV), so an interrupt leaves
 * either the old file or the new file intact, never a partial write. Unchanged
 * siblings are untouched, keeping their inode and mtime for git's stat-cache.
 * Callers rule out a symlinked ancestor first (`selectionNeedsMirror`).
 *
 * @param src - Absolute source file path.
 * @param dst - Absolute destination file path.
 * @param root - The local project folder, for `linkToSend`.
 */
export function copyFileAtomic(src: string, dst: string, root: string): void {
  mkdirSync(dirname(dst), { recursive: true });
  const tmp = `${dst}.tmp.${process.pid}`;
  rmSync(tmp, { force: true });
  if (lstatSync(src).isSymbolicLink()) copyLink(src, tmp, root);
  else cpSync(src, tmp, { preserveTimestamps: true });
  refreshTime(tmp);
  renameAtomicRetry(tmp, dst);
}

/**
 * Return `true` when `sel` contains any changed or deleted files whose
 * absolute source path starts with `localDir + sep`. Used to skip a project
 * dir that has no delta entries, avoiding a spurious `backupRepoWrite` call
 * for fully unchanged projects.
 */
function hasDeltaForDir(sel: ManifestDiff, localDir: string): boolean {
  const prefix = `${localDir}${sep}`;
  const underDir = (p: string): boolean => p.startsWith(prefix);
  return [...sel.changed].some(underDir) || sel.deleted.some(underDir);
}

/**
 * Return `true` when a selective push has a `selection` that contains no
 * changed or deleted files for `localDir`, meaning the dir can be skipped.
 * Extracted to keep `remapPush` under the cognitive-complexity gate.
 */
export function skipForSelection(sel: ManifestDiff | undefined, localDir: string): boolean {
  return sel !== undefined && !hasDeltaForDir(sel, localDir);
}

/**
 * Apply a manifest delta to a single project dir pair. Copies each changed
 * file into `repoDst` via `copyFileAtomic`; removes repo-side copies of
 * deleted source files and of over-cap files (as a full re-copy would). Skips
 * files outside `localDir` and keys that resolve outside it. Callers route an
 * obstructed project (`selectionNeedsMirror`) to the full re-copy first.
 * Unchanged files are never opened, so their destination inode and mtime are
 * preserved.
 *
 * @param sel - Manifest diff from `diffManifest`.
 * @param localDir - Absolute path of `~/.claude/projects/<encoded>/`.
 * @param repoDst - Absolute path of `shared/projects/<logical>/`.
 * @param cap - Per-file byte limit; larger changed files are skipped with a warning.
 * @returns How many repo-side files were written or removed.
 */
export function applySelective(
  sel: ManifestDiff,
  localDir: string,
  repoDst: string,
  cap?: number,
): number {
  const target = (src: string): string | undefined => repoPath(localDir, repoDst, src);
  let changed = 0;
  const remove = (src: string): void => {
    const dst = target(src);
    if (dst === undefined) return;
    changed += removeIfPresent(dst);
    pruneAbove(dst, repoDst);
  };
  // A push can stop after any step. So what a `.gitignore` hides goes before that file changes or goes.
  for (const src of sel.deleted.filter((path) => !isIgnoreFile(path))) remove(src);
  for (const src of sel.changed) {
    const dst = target(src);
    if (dst === undefined) continue;
    if (skipOversize(src, cap)) {
      changed += removeIfPresent(dst);
      continue;
    }
    copyFileAtomic(src, dst, localDir);
    changed++;
  }
  for (const src of sel.deleted.filter(isIgnoreFile)) remove(src);
  return changed;
}

/**
 * Dry-run twin of `applySelective`: `true` when it would write or remove at
 * least one repo-side file, without copying or warning.
 *
 * @param sel - Manifest diff from `diffManifest`.
 * @param localDir - Absolute path of `~/.claude/projects/<encoded>/`.
 * @param repoDst - Absolute path of `shared/projects/<logical>/`.
 * @param cap - Per-file byte limit.
 */
export function selectiveWouldChange(
  sel: ManifestDiff,
  localDir: string,
  repoDst: string,
  cap?: number,
): boolean {
  const present = (dst: string): boolean => lstatSync(dst, { throwIfNoEntry: false }) !== undefined;
  const changes = [...sel.changed].some((src) => {
    const dst = repoPath(localDir, repoDst, src);
    return dst !== undefined && (!isOversize(src, cap) || present(dst));
  });
  return (
    changes ||
    sel.deleted.some((src) => {
      const dst = repoPath(localDir, repoDst, src);
      return dst !== undefined && present(dst);
    })
  );
}

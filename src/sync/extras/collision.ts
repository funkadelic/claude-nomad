import { randomUUID } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { errorText } from '../../core/error-text.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { statIfReachable } from '../../core/fs-presence.ts';
import { renameAtomicRetry } from '../../core/utils.fs.ts';
import { NomadFatal, warn } from '../../core/utils.ts';

/** Start of the name a link or a file has before it takes the place of a file. */
const TMP_START = '.nomad-link.';

/** A path next to `path` that nobody can guess, for what will take its place. */
export const temporaryFor = (path: string): string =>
  join(dirname(path), `${TMP_START}${randomUUID()}`);

/** Whether a path is from `temporaryFor`. It stays there if nomad is killed. */
export const isTemporary = (path: string): boolean =>
  /^\.nomad-link\.[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/.test(basename(path));

/**
 * Wrap a path in double quotes for a user-facing message, WITHOUT
 * JSON-escaping. `JSON.stringify` doubles every backslash, so on win32 the
 * quoted path no longer contains the real path as a substring, breaking any
 * caller (or test) that greps the message for the raw path.
 */
function quoted(p: string): string {
  return `"${p}"`;
}

/** A direct child of src that the root-only predicate rejects; deeper entries never match. */
export function isRootExcludedEntry(
  src: string,
  entry: string,
  isRootExcluded?: (name: string) => boolean,
): boolean {
  return dirname(entry) === src && isRootExcluded?.(basename(entry)) === true;
}

/**
 * Pull-side hardening shared by every overlay/preserving copy. Recursively
 * removes any dst entry that is a symlink and collides with a non-excluded
 * `src` entry, so the follow-up `cpSync({ force: true, verbatimSymlinks: true })`
 * creates a fresh node instead of writing THROUGH the pre-existing link to a
 * target outside the project tree. Without it a poisoned repo can (1) ship a
 * benignly-named symlink that `verbatimSymlinks` copies verbatim into dst, then
 * (2) on a later pull replace that name with a regular file or directory whose
 * content is written through the surviving dst link to an arbitrary path
 * (`~/.ssh/authorized_keys`, `~/.bashrc`, a denylisted per-host file). Only
 * symlinks are removed, so real dst-only files survive (overlay semantics);
 * real dst directories are recursed into to catch nested links. `isExcluded`
 * mirrors the caller's `cpSync` filter so the walk matches what will actually
 * be written. A non-existent dst (fresh pull) is a no-op.
 *
 * Exported so `remap.ts` can reuse it for the pull-side session overlay
 * (`overlaySessionDir`): the session retain-merge needs the same
 * symlink-poisoning guard before its `cpSync`, and this is the single source of
 * truth for that guard (never lifted or duplicated).
 *
 * @param src - Source directory (repo side on pull).
 * @param dst - Destination directory (host side on pull).
 * @param isExcluded - Returns `true` for a basename (or its `src` path) the copy filter skips.
 * @param isRootExcluded - Optional root-depth-only predicate; a matching
 *   name is skipped at this call depth only (not forwarded to recursion).
 */
export function stripCollidingDstSymlinks(
  src: string,
  dst: string,
  isExcluded: (name: string, srcPath: string) => boolean,
  isRootExcluded?: (name: string) => boolean,
): void {
  if (!existsSync(dst)) return;
  for (const name of readdirSync(src)) {
    if (isExcluded(name, join(src, name)) || isRootExcluded?.(name) === true) continue;
    const dstPath = join(dst, name);
    const dstStat = lstatSync(dstPath, { throwIfNoEntry: false });
    if (dstStat === undefined) continue;
    if (dstStat.isSymbolicLink()) {
      rmSync(dstPath, { recursive: true, force: true });
    } else if (dstStat.isDirectory() && lstatSync(join(src, name)).isDirectory()) {
      stripCollidingDstSymlinks(join(src, name), dstPath, isExcluded);
    }
  }
}

/**
 * Entries of `src` that `dst` has as another kind (file, folder or link), relative to `src`. A link
 * in `dst` is not one, as `stripCollidingDstSymlinks` removes it.
 *
 * @param isExcluded - As in `stripCollidingDstSymlinks`.
 */
function kindClashes(
  src: string,
  dst: string,
  isExcluded: (name: string, srcPath: string) => boolean = () => false,
): string[] {
  return readdirSync(src).flatMap((name) => {
    const [from, to] = [join(src, name), join(dst, name)];
    const here = lstatSync(to, { throwIfNoEntry: false });
    if (here === undefined || here.isSymbolicLink() || isExcluded(name, from)) return [];
    const there = lstatSync(from);
    if (there.isDirectory() && here.isDirectory()) {
      return kindClashes(from, to, isExcluded).map((rel) => join(name, rel));
    }
    return there.isSymbolicLink() || there.isDirectory() !== here.isDirectory() ? [name] : [];
  });
}

/**
 * Links in `src` that a copy into the sync repo folder `dst` leaves out, relative to `src`, as `dst`
 * has a file or folder there that may be another machine's. Names each.
 *
 * @param isLeft - Whether the copy skips an entry anyway, by its name and path in `src`.
 * @param isPull - Whether a pull on native Windows makes the copy, to take over changes first.
 */
export function blockedLinks(
  src: string,
  dst: string,
  isLeft: (name: string, srcPath: string) => boolean,
  isPull = false,
): Set<string> {
  if (!lstatSync(src).isDirectory() || !lstatSync(dst, { throwIfNoEntry: false })?.isDirectory()) {
    return new Set();
  }
  const links = kindClashes(src, dst, isLeft).filter((rel) =>
    lstatSync(join(src, rel)).isSymbolicLink(),
  );
  for (const rel of links) {
    const [here, there] = [escapeUnsafe(join(src, rel)), join(dst, rel)];
    if (isPull) {
      warn(
        `the link ${here} does not go to the sync repo, which has a file or folder in its place. This pull puts that version here, after a backup. To send the link instead, make it again after the pull, then push`,
      );
      continue;
    }
    // For a folder the next pull of every other machine would stop.
    const advice = lstatSync(there).isDirectory()
      ? ''
      : `. To send the link instead, delete ${escapeUnsafe(there)}, then push again`;
    warn(
      `push does not send the link ${here}: the sync repo has a file or folder in its place, and keeps it. The next pull puts that version here, after a backup${advice}`,
    );
  }
  return new Set(links);
}

/** Local files and folders a pull leaves alone, as the sync repo has another kind there. Names each. */
export function keptClashes(src: string, dst: string): Set<string> {
  if (!statIfReachable(dst)?.isDirectory()) return new Set();
  const clashes = kindClashes(src, dst);
  const kindOf = (path: string): string => {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return 'link';
    return st.isDirectory() ? 'folder' : 'file';
  };
  for (const rel of clashes) {
    const [here, there] = [join(dst, rel), join(src, rel)];
    warn(
      `pull leaves ${escapeUnsafe(here)} as it is: it is a ${kindOf(here)} here and a ${kindOf(there)} in the sync repo. To take the synced version, move yours aside and run \`nomad pull\` again. If yours has changes, the next push replaces the synced version with it`,
    );
  }
  return new Set(clashes);
}

/** Whether the link `path` leads to a folder. One that leads nowhere, or to itself, does not. */
function leadsToFolder(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Make the link `src` again at `dst`, where nothing is yet. */
export function copyLink(src: string, dst: string): void {
  // Native Windows needs the kind, and could only guess it before the folder is copied here.
  symlinkSync(readlinkSync(src), dst, leadsToFolder(src) ? 'dir' : undefined);
}

/** Put the link `src` in place of the file `dst`. If that fails, the file stays, with a warning. */
function replaceWithLink(src: string, dst: string): void {
  const tmp = temporaryFor(dst);
  try {
    copyLink(src, tmp);
    try {
      renameAtomicRetry(tmp, dst);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
  } catch (err) {
    warn(
      `kept the file ${escapeUnsafe(dst)}: the synced version is a link, and it could not be put there (${escapeUnsafe(errorText(err))}). Check the folder's permissions; native Windows needs Developer Mode or admin rights for links`,
    );
  }
}

/** Whether to keep the local file `dst` where the sync repo has the link or folder `src`. */
export type IsKept = (src: string, dst: string) => boolean;

/**
 * `cpSync` cannot replace a file with a link or a folder. Called from its filter, so just before it
 * copies `src`: puts a link in place of the file `dst` itself, or removes the file for a folder.
 *
 * @returns Whether `cpSync` still has to copy `src`.
 */
function replaceFile(src: string, dst: string, isKept: IsKept): boolean {
  const srcStat = lstatSync(src);
  if (srcStat.isFile() || !lstatSync(dst, { throwIfNoEntry: false })?.isFile()) return true;
  if (isKept(src, dst)) return false;
  if (srcStat.isDirectory()) {
    rmSync(dst);
    return true;
  }
  replaceWithLink(src, dst);
  return false;
}

/**
 * Recursive overlay `cpSync` (`recursive`, `force`, `verbatimSymlinks`) with a
 * shared file/directory type-collision guard. When a path changes type upstream
 * (a directory `foo/` becomes a file `foo`, or a `.jsonl` becomes a directory),
 * `cpSync` throws `EINVAL` / `ENOTEMPTY` or one of the documented `ERR_FS_CP_*`
 * codes; this converts any of them into a `NomadFatal` that names the colliding
 * path, so callers surface an actionable message instead of a raw stack trace.
 * With `isKept`, for the `.planning` pull, a file in the way of a link or a directory is
 * replaced (`replaceFile`), and a directory in the way of a link is a collision
 * too: it may hold files only this machine has. Any other I/O error
 * propagates unchanged. The single source of truth for that guard, shared by the
 * `.planning` extras overlays and the pull-side session overlay so they cannot
 * drift.
 *
 * @param src - Source directory to copy from.
 * @param dst - Destination path.
 * @param filter - `cpSync` entry filter.
 * @param label - Function name to prefix the collision message with.
 * @param isKept - Leave out for a copy into the sync repo: there the file in the way is another machine's.
 */
export function cpSyncGuarded(
  src: string,
  dst: string,
  filter: (srcEntry: string) => boolean,
  label: string,
  isKept?: IsKept,
): void {
  try {
    cpSync(src, dst, {
      recursive: true,
      force: true,
      verbatimSymlinks: true,
      filter: (srcEntry, dstEntry) =>
        filter(srcEntry) && (isKept === undefined || replaceFile(srcEntry, dstEntry, isKept)),
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { dest?: string };
    // cpSync tried to overwrite a non-empty directory with a file (or vice
    // versa) -- a file/dir type change upstream. The code varies by platform
    // and Node version: EINVAL/ENOTEMPTY on current runtimes, the ERR_FS_CP_*
    // family in Node's documented error set. On win32, cpSync's internal
    // unlink/rmdir fallback for this same collision can surface the raw
    // Windows ERROR_DIR_NOT_EMPTY system code (145) in `errno` with `code`
    // left empty (`''`), instead of the normalized `ENOTEMPTY`; match that
    // shape too. Convert any of them to NomadFatal.
    /* c8 ignore start -- collision codes are platform/Node-version-specific */
    if (
      e.code === 'EINVAL' ||
      e.code === 'ENOTEMPTY' ||
      (isKept !== undefined && e.code === 'EEXIST') ||
      e.code === 'ERR_FS_CP_NON_DIR_TO_DIR' ||
      e.code === 'ERR_FS_CP_DIR_TO_NON_DIR' ||
      (process.platform === 'win32' && e.errno === 145)
    ) {
      throw new NomadFatal(
        `${label}: type collision copying ${quoted(src)} -> ` +
          `${quoted(dst)} (${escapeUnsafe(e.dest ?? e.path ?? 'unknown path')}): a file/directory type ` +
          `changed upstream; ` +
          (isKept === undefined
            ? 'run nomad pull --force-remote to recover'
            : 'move the local one aside, then run nomad pull again'),
      );
    }
    throw err; // other I/O error; propagate as-is
    /* c8 ignore stop */
  }
}

/** Paths a copy never removes or writes, relative to the copied folder. */
export type KeptPaths = {
  files: ReadonlySet<string>;
  /** Every folder above a kept file. */
  dirs: ReadonlySet<string>;
};

const NOTHING_KEPT: KeptPaths = { files: new Set(), dirs: new Set() };

/** Remove `path`, which is `rel` in the copied folder, but not the kept files in it. */
function removeExceptKept(path: string, rel: string, keep: KeptPaths): void {
  if (keep.files.has(rel)) return;
  if (!keep.dirs.has(rel)) {
    rmSync(path, { recursive: true, force: true });
    return;
  }
  for (const name of readdirSync(path)) removeExceptKept(join(path, name), join(rel, name), keep);
}

/**
 * Predicate-driven recursive prune: the preserve/exclude decision is an
 * `isPreserved(name)` predicate rather than a fixed `Set`. This is required for the skills pull path: a local `gsd-*`
 * skill present in dst but ABSENT from src must be preserved, but a src-derived
 * blockSet would not contain it (the name was never in src) and would therefore
 * delete it (a Phase-49-class mirror-delete). The predicate tests the `gsd-`
 * prefix directly so presence in src is irrelevant.
 *
 * @param src - Source directory (repo side on pull).
 * @param dst - Destination directory (host side on pull); assumed to exist.
 * @param isPreserved - Returns `true` for a basename that must not be removed
 *   from dst even when absent from src.
 * @param isRootPreserved - Which top-level entries keep all that src lacks,
 *   such as a never-pushed skill directory. Another kind of entry in src still
 *   takes its place, as `cpSync` would stop on it, unless a kept file is in it.
 * @param isRootExcluded - Which top-level entries are never touched.
 * @param keep - Paths never removed, relative to the folder at `rel` `''`.
 * @param rel - Path of `dst` in that folder.
 */
function prunePreservingBy(
  src: string,
  dst: string,
  isPreserved: (name: string) => boolean,
  isRootPreserved: (name: string) => boolean = () => false,
  isRootExcluded: (name: string) => boolean = () => false,
  keep: KeptPaths = NOTHING_KEPT,
  rel = '',
): void {
  for (const name of readdirSync(dst)) {
    if (isPreserved(name) || isRootExcluded(name)) continue;
    const dstPath = join(dst, name);
    const at = join(rel, name);
    const srcStat = lstatSync(join(src, name), { throwIfNoEntry: false });
    const isOwn = isRootPreserved(name);
    if (srcStat === undefined) {
      if (!isOwn) removeExceptKept(dstPath, at, keep);
      continue;
    }
    const dstStat = lstatSync(dstPath);
    if (srcStat.isDirectory() && dstStat.isDirectory()) {
      prunePreservingBy(join(src, name), dstPath, isPreserved, () => isOwn, undefined, keep, at);
    } else if (srcStat.isDirectory() !== dstStat.isDirectory() && !(isOwn && keep.dirs.has(at))) {
      removeExceptKept(dstPath, at, keep);
    }
  }
}

/**
 * Predicate-driven preserving overlay copy. Like `copyExtrasFilteredPreserving`
 * but the preserve/exclude decision is an `isPreserved(name)` predicate rather
 * than a fixed `Set`, so entries that should be preserved can be identified
 * without scanning src (critical for the skills pull path, where a local
 * gsd-* skill absent from src must survive regardless). The root prune uses
 * `prunePreservingBy`; the `cpSync` filter excludes any non-root entry for
 * which `isPreserved(basename(entry))` is true (defense-in-depth: repo-side
 * preserved-category entries are not overlaid). A not-yet-existing dst is
 * handled cleanly. A dst that exists but is not a real directory is removed
 * wholesale before the copy, except a file that a link then replaces. Passes
 * `verbatimSymlinks: true` (see nodejs/node issue 41693).
 *
 * If `dst` already exists as a directory but `src` is a FILE (a repo-side
 * dir/file type flip), `prunePreservingBy` would `readdirSync(dst)` then
 * `lstatSync(join(src, name))`, and joining a filename onto a file path
 * raises a raw `ENOTDIR` instead of the intended "absent from src" no-entry
 * case. That is guarded here up front: a file-src / directory-dst mismatch is
 * converted into an actionable `NomadFatal` naming both paths and pointing at
 * `nomad pull --force-remote`, mirroring the `cpSyncGuarded` type-collision
 * convention, instead of letting the raw fs error abort `cmdPull`
 * mid-mutation. The reverse mismatch (directory `src`, file `dst`) is not
 * affected by that `ENOTDIR` failure mode; it already falls through to the
 * existing `rmSync(dst, ...)` branch below, which safely clears the file so
 * `cpSync` can recreate it as a directory.
 *
 * @param src - Source directory to copy from (repo side on pull).
 * @param dst - Destination path (host-side dir on pull).
 * @param isPreserved - Returns `true` for a basename that must be preserved in
 *   dst and excluded from the src copy.
 * @param isRootPreserved - Optional root-depth-only preserve predicate,
 *   forwarded to `prunePreservingBy`. Lets the skills pull retain what only
 *   this machine has in a never-pushed top-level skill directory while still
 *   honouring a genuine upstream deletion of a tracked one.
 * @param isRootExcluded - Optional root-depth-only predicate; a matching
 *   top-level entry is left fully untouched in dst (never pruned, symlink
 *   stripped, or copied from src).
 * @param keep - Files in dst to neither remove nor write, at any depth.
 */
export function copyExtrasFilteredPreservingBy(
  src: string,
  dst: string,
  isPreserved: (name: string) => boolean,
  isRootPreserved?: (name: string) => boolean,
  isRootExcluded?: (name: string) => boolean,
  keep: KeptPaths = NOTHING_KEPT,
): void {
  const dstStat = lstatSync(dst, { throwIfNoEntry: false });
  if (dstStat !== undefined) {
    const srcStat = lstatSync(src, { throwIfNoEntry: false });
    if (dstStat.isDirectory()) {
      if (srcStat !== undefined && !srcStat.isDirectory()) {
        throw new NomadFatal(
          `copyExtrasFilteredPreservingBy: type mismatch copying ${quoted(src)} -> ` +
            `${quoted(dst)}: the repo entry is not a directory but the local entry is; ` +
            `move the local directory aside, then pull again`,
        );
      }
      prunePreservingBy(src, dst, isPreserved, isRootPreserved, isRootExcluded, keep);
    } else if (!dstStat.isFile() || srcStat?.isSymbolicLink() !== true) {
      rmSync(dst, { recursive: true, force: true });
    }
  }
  /** Whether a src entry stays uncopied: preserved, kept, or a file where a kept one has its folder. */
  const isLeft = (name: string, srcPath: string): boolean => {
    const rel = relative(src, srcPath);
    if (isPreserved(name) || keep.files.has(rel)) return true;
    return keep.dirs.has(rel) && !lstatSync(srcPath).isDirectory();
  };
  if (dstStat?.isDirectory()) stripCollidingDstSymlinks(src, dst, isLeft, isRootExcluded);
  cpSync(src, dst, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (srcEntry, dstEntry) =>
      (srcEntry === src ||
        (!isLeft(basename(srcEntry), srcEntry) &&
          !isRootExcludedEntry(src, srcEntry, isRootExcluded))) &&
      replaceFile(srcEntry, dstEntry, () => false),
  });
}

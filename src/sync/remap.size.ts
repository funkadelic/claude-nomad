import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { statIfReachable } from '../core/fs-presence.ts';
import { warn } from '../core/utils.ts';
import { escapeUnsafe } from './settings-classify.ts';

/** Bytes to whole MiB, rounded up so an over-cap size never prints equal to the limit. */
export const mib = (n: number): number => Math.ceil(n / (1024 * 1024));

/**
 * `true` when `srcPath` is a regular file over `cap` bytes; `skipOversize`
 * without the warning, for dry-run listings.
 */
export function isOversize(srcPath: string, cap = MAX_SESSION_FILE_BYTES): boolean {
  const st = lstatSync(srcPath);
  return st.isFile() && st.size > cap;
}

/**
 * Warn and return `true` when `srcPath` is a regular file over `cap` bytes, so
 * the caller leaves it out of the sync repo. Symlinks and directories are never
 * skipped. `cap` is overridable for tests.
 *
 * @param srcPath - Absolute path of the local file, shown in the warning.
 * @param cap - Per-file byte limit.
 */
export function skipOversize(srcPath: string, cap = MAX_SESSION_FILE_BYTES): boolean {
  if (!isOversize(srcPath, cap)) return false;
  const st = lstatSync(srcPath);
  warn(
    `not syncing ${escapeUnsafe(srcPath)} (${mib(st.size)} MiB): GitHub rejects files over ${mib(cap)} MiB, so it stays on this machine`,
  );
  return true;
}

/** Whether the real path `dir` is `below` or a folder above it. */
export const isAtOrAbove = (dir: string, below: string): boolean =>
  below === dir || below.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

/**
 * Whether `path` is a link that push cannot follow: it leads nowhere, to itself, or to a folder
 * that it is in. Push does not send those, and leaves alone what the sync repo has there.
 */
export function isDeadLink(path: string): boolean {
  if (!lstatSync(path).isSymbolicLink()) return false;
  const st = statIfReachable(path);
  if (st === undefined) return true;
  return st.isDirectory() && isAtOrAbove(realpathSync(path), realpathSync(dirname(path)));
}

/**
 * Every non-directory entry under `root`, relative to it. Never enters a symlink, matching
 * `cpSync`. An absent root gives none; a root that is not a real directory gives `''`.
 *
 * @param skip - Entries to leave out, by relative path; a folder it matches is never opened.
 */
export function listFiles(root: string, skip: (rel: string) => boolean = () => false): string[] {
  const st = lstatSync(root, { throwIfNoEntry: false });
  if (st === undefined) return [];
  if (!st.isDirectory()) return [''];
  const walk = (rel: string): string[] =>
    readdirSync(join(root, rel), { withFileTypes: true }).flatMap((e) => {
      const p = join(rel, e.name);
      if (skip(p)) return [];
      return e.isDirectory() ? walk(p) : [p];
    });
  return walk('');
}

/**
 * `true` when `dir` holds at least one non-directory entry at any depth, or is
 * itself something other than a directory. `false` when it is absent.
 *
 * @param dir - Directory to inspect.
 */
export function hasAnyFile(dir: string): boolean {
  return listFiles(dir).length > 0;
}

/**
 * The files `copyDirJsonlOnly(src, ...)` would copy, relative to `src`, with its filter applied
 * in the same order: no dead link, under the cap, then anything below the root, a root entry that stats as a
 * directory (a symlinked dir is copied as a link), or a root `*.jsonl`. Keep the two in step.
 *
 * @param src - Local project dir.
 * @param cap - Per-file byte limit.
 */
export function stageableFiles(src: string, cap = MAX_SESSION_FILE_BYTES): string[] {
  return listFiles(src).filter((rel) => {
    const p = join(src, rel);
    if (isDeadLink(p) || isOversize(p, cap)) return false;
    return rel.includes(sep) || statSync(p).isDirectory() || p.endsWith('.jsonl');
  });
}

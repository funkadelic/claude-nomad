/**
 * Session files in the sync repo folder that no commit has: copies push made from this machine, most
 * of them private. The file here always counts more than such a copy.
 */

import { cpSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { headReader, isIgnoreFile, type CompareWithHead } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { blobsHere } from './remap.theirs.ts';
import { isSameFile } from './synced-clean.ts';

/**
 * The copies in one project's folder of the sync repo, relative to it. `undefined` when git cannot tell.
 * Without the `.gitignore` files: one here can hide less than its copy, as in another checkout that the
 * project now leads to, and would open private files.
 */
export function ownCopies(repoDst: string, compareWithHead: CompareWithHead): string[] | undefined {
  const { leftover, isUnknown } = compareWithHead(repoDst, listFiles(repoDst));
  return isUnknown ? undefined : leftover.filter((rel) => !isIgnoreFile(rel));
}

/**
 * The copies among `rels` that a pull does not take, as their file is here: where that really is, by
 * the full path of the copy.
 */
export function keptHere(src: string, dst: string, rels: string[]): Map<string, string> {
  const isHere = (rel: string): boolean => {
    const abs = join(dst, rel);
    // A link to the copy itself is no other version.
    return classifyPresence(abs) === 'resolves' && !isSameFile(join(src, rel), abs);
  };
  const real = (abs: string): string => join(realpathSync(dirname(abs)), basename(abs));
  return new Map(rels.filter(isHere).map((rel) => [join(src, rel), real(join(dst, rel))]));
}

/** Put the files of `kept` back that were only here through a linked folder, which the pull replaced. */
export function putBackKept(kept: Map<string, string>, src: string, dst: string): void {
  for (const [copy, file] of kept) {
    const place = join(dst, relative(src, copy));
    if (!lexists(place)) cpSync(file, place, { recursive: true, verbatimSymlinks: true });
  }
}

/**
 * The local files whose copy is another version. Push must copy these again, whatever it recorded: a
 * push that sends nothing records nothing, and a pull no longer takes the copy.
 *
 * @param projects - The sync repo's `shared/projects`.
 * @param dirs - Logical project names by local session folder.
 * @param isRecorded - Whether push has a record of a local file.
 */
export function staleCopies(
  repo: string,
  projects: string,
  dirs: ReadonlyMap<string, string>,
  isRecorded: (abs: string) => boolean,
): string[] {
  const compareWithHead = headReader(repo);
  return [...dirs].flatMap(([localDir, logical]) => {
    const rels = ownCopies(join(projects, logical), compareWithHead) ?? [];
    const own = rels.filter((rel) => isRecorded(join(localDir, rel)));
    const files = own.map((rel) => join(localDir, rel));
    const copies = own.map((rel) => join(projects, logical, rel));
    const [here, there] = [blobsHere(repo, files, localDir), blobsHere(repo, copies)];
    return files.filter((abs, i) => here.get(abs) !== there.get(copies[i]));
  });
}

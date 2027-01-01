/**
 * Session files in the sync repo folder that no commit has: copies push made from this machine, most
 * of them private. The file here always counts more than such a copy.
 */

import { closeSync, cpSync, lstatSync, openSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { attempt } from './extras/replaced.ts';
import { die } from '../core/utils.ts';
import { hashFile, type Manifest, type ManifestEntry } from './manifest.ts';
import { headReader, isIgnoreFile, type CompareWithHead } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { blobsHere } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { hiddenIn } from './synced-clean.list.ts';
import { isSameContent, isSameFile } from './synced-clean.ts';
import { unsentCommits } from './synced-history.ts';
import { upstreamOrStop } from './synced-state.ts';

/**
 * The copies in one project's folder of the sync repo, relative to it. Stops when git cannot tell them
 * from files in the last commit. Without the `.gitignore` files: one here can hide less than its copy, as in
 * another checkout that the project now leads to, and would open private files.
 */
export function ownCopies(repoDst: string, compareWithHead: CompareWithHead): string[] {
  const { leftover, isUnknown } = compareWithHead(repoDst, listFiles(repoDst));
  if (isUnknown) {
    die(
      `git could not say which files in ${escapeUnsafe(repoDst)} are in a commit, so nomad cannot tell older copies of your files there. No sessions were copied. Check that git works in that folder, then try again.`,
    );
  }
  return leftover.filter((rel) => !isIgnoreFile(rel));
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

/** Those files of `kept` that differ from their copy, or cannot be compared. */
export const changedHere = (kept: Map<string, string>): string[] =>
  [...kept].flatMap(([copy, file]) =>
    attempt(() => isSameContent(copy, file), false) ? [] : [file],
  );

/** Put the files of `kept` back that were only here through a linked folder, which the pull replaced. */
export function putBackKept(kept: Map<string, string>, src: string, dst: string): void {
  for (const [copy, file] of kept) {
    const place = join(dst, relative(src, copy));
    if (!lexists(place)) cpSync(file, place, { recursive: true, verbatimSymlinks: true });
  }
}

/** Whether a file cannot be opened. Of a link, only its text is compared. */
function isUnreadable(abs: string): boolean {
  try {
    closeSync(openSync(abs, 'r'));
    return false;
  } catch {
    return !lstatSync(abs).isSymbolicLink();
  }
}

/** Whether a file looks as recorded, but its copy does not have the recorded content. */
function isCopyOlder(abs: string, copy: string, { size, mtime, hash }: ManifestEntry): boolean {
  const st = statSync(abs);
  // Push reads a file that looks changed, and stops there.
  if (st.size !== size || st.mtimeMs !== mtime) return false;
  return !lstatSync(copy).isFile() || hashFile(copy) !== hash;
}

/** Whether a `.gitignore` here hides a session file. One directly in the session folder has no effect. */
function isHidden(repo: string, localDir: string, rel: string): boolean {
  const [top, ...rest] = rel.split(sep);
  return rest.length > 0 && hiddenIn(repo, join(localDir, top), [join(...rest)]).size > 0;
}

/** The files in the commits that pushes from here could not send. None if someone else made one. */
function ownUnsent(repo: string): string[] {
  if (upstreamOrStop(repo) === undefined) return [];
  const { paths, isOwn } = unsentCommits(repo);
  return isOwn ? [...paths] : [];
}

/**
 * The local files whose copy is another version. Push must copy these again, whatever it recorded: a
 * push that sends nothing records nothing, and a pull no longer takes the copy. The commit of a refused
 * push can have such a copy too, or have deleted it. An unchanged file that cannot be read only stops
 * the push if it would send another version of it.
 *
 * @param projects - The sync repo's `shared/projects`.
 * @param dirs - Logical project names by local session folder.
 * @param known - What push recorded of local files.
 * @param nameOf - The path push has for a local file, `''` for one it does not look at.
 */
export function staleCopies(
  repo: string,
  projects: string,
  dirs: ReadonlyMap<string, string>,
  known: Manifest['files'],
  nameOf: (abs: string) => string,
): string[] {
  const compareWithHead = headReader(repo);
  let unsent: string[] | undefined;
  return [...dirs].flatMap(([localDir, logical]) => {
    const leftover = ownCopies(join(projects, logical), compareWithHead);
    unsent ??= ownUnsent(repo);
    const above = `shared/projects/${logical}/`;
    const inCommit = unsent
      .filter((path) => path.startsWith(above))
      .map((path) => path.slice(above.length).split('/').join(sep))
      .filter((rel) => !isIgnoreFile(rel));
    const copies = new Set([...leftover, ...inCommit]);
    const own = [...copies].flatMap((rel) => {
      const abs = nameOf(join(localDir, rel));
      const entry = known[abs];
      return entry === undefined ? [] : [{ rel, abs, copy: join(projects, logical, rel), entry }];
    });
    // Deleted by that commit, and here again.
    const missing = own.filter(({ copy }) => !lexists(copy));
    const [locked, open] = [true, false].map((is) =>
      own.filter((f) => !missing.includes(f) && isUnreadable(f.abs) === is),
    );
    for (const { rel, abs, copy, entry } of locked) {
      if (!isCopyOlder(abs, copy, entry) || isHidden(repo, localDir, rel)) continue;
      die(
        `could not read ${escapeUnsafe(abs)}, and the sync repo folder has another version of it, which push would send instead. Make the file readable, then push again.`,
      );
    }
    const here = blobsHere(
      repo,
      open.map(({ abs }) => abs),
      localDir,
    );
    const there = blobsHere(
      repo,
      open.map(({ copy }) => copy),
    );
    const stale = open.filter((f) => here.get(f.abs) !== there.get(f.copy));
    return [...missing, ...stale].map(({ abs }) => abs);
  });
}

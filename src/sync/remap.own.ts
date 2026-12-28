/**
 * Session files in the sync repo folder that no commit has: copies push made from this machine, most
 * of them private. The file here always counts more than such a copy.
 */

import {
  closeSync,
  cpSync,
  existsSync,
  lstatSync,
  openSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { attempt } from './extras/replaced.ts';
import { die, gitCaptureRaw } from '../core/utils.ts';
import { hashFile, type Manifest, type ManifestEntry } from './manifest.ts';
import { headReader, isIgnoreFile, type CompareWithHead } from './remap.head.ts';
import { isOversize, listFiles } from './remap.size.ts';
import { blobsHere } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { hiddenIn, toRel, toRepoPath } from './synced-clean.list.ts';
import { isSameContent, isSameFile } from './synced-clean.ts';
import { blobsEver } from './synced-history.ts';
import { rulesFrom, rulesOnDisk } from './synced-ignore.ts';
import { orStop } from './synced-state.ts';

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

/**
 * The local files whose copy is another version. Push must copy these again, whatever it recorded: a
 * push that sends nothing records nothing, and a pull no longer takes the copy. An unchanged file that
 * cannot be read only stops the push if it would send another version of it.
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
  return [...dirs].flatMap(([localDir, logical]) => {
    const own = ownCopies(join(projects, logical), compareWithHead).flatMap((rel) => {
      const abs = nameOf(join(localDir, rel));
      const entry = known[abs];
      return entry === undefined ? [] : [{ rel, abs, copy: join(projects, logical, rel), entry }];
    });
    const [locked, open] = [true, false].map((is) =>
      own.filter(({ abs }) => isUnreadable(abs) === is),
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
    return open.filter((f) => here.get(f.abs) !== there.get(f.copy)).map(({ abs }) => abs);
  });
}

/** A local file and its repo path. */
type Unsent = { abs: string; path: string };

/**
 * The recorded files of one project whose copy is gone, and whose content is not what was last in sync.
 * An unchanged file that cannot be read does not stop the push.
 */
function withoutCopy(
  repo: string,
  localDir: string,
  folder: string,
  files: string[],
  known: Manifest['files'],
): (Unsent & { blob: string })[] {
  const gone = files
    // Size -1 is looked at anyway.
    .filter((abs) => abs.startsWith(`${localDir}${sep}`) && known[abs]?.size >= 0)
    .map((abs) => ({ abs, path: toRepoPath(folder, relative(localDir, abs)) }))
    .filter(({ path }) => !lexists(join(repo, path)))
    .filter(({ abs }) => !isOversize(abs) && !isUnreadable(abs));
  const blobs = blobsHere(
    repo,
    gone.map(({ abs }) => abs),
    localDir,
  );
  return gone
    .map((file) => ({ ...file, blob: blobs.get(file.abs)! }))
    .filter(({ abs, blob }) => blob !== known[abs].blob);
}

/**
 * The files here that push recorded but no commit ever had, and whose copy in the sync repo folder is
 * gone, as after a new clone. Without the copy, sharing them would send nothing.
 *
 * @returns `hidden`: a rule here or in the sync repo hides them, so a new copy is safe. `open`: none
 *   does, and nobody can tell why they were private.
 */
export function neverSent(
  repo: string,
  dirs: ReadonlyMap<string, string>,
  files: string[],
  known: Manifest['files'],
): { hidden: Unsent[]; open: Unsent[] } {
  const found: ReturnType<typeof neverSent> = { hidden: [], open: [] };
  if (!existsSync(join(repo, '.git'))) return found;
  for (const [localDir, logical] of dirs) {
    const folder = `shared/projects/${logical}`;
    const bare = withoutCopy(repo, localDir, folder, files, known);
    if (bare.length === 0) continue;
    const isShallow =
      orStop(repo, () => gitCaptureRaw(['rev-parse', '--is-shallow-repository'], repo)).trim() !==
      'false';
    // In a shallow clone, one that another machine deleted looks the same.
    if (isShallow) return found;
    const paths = bare.map(({ path }) => path);
    const past = blobsEver(repo, ['--branches', '--remotes'], paths, folder);
    const sent = new Set(past.map((pair) => pair.join(' ')));
    const unsent = bare.filter(({ path, blob }) => !sent.has(`${path} ${blob}`));
    const inRepo = (path: string): Buffer | undefined => rulesOnDisk(join(repo, path));
    const here = (path: string): Buffer | undefined => {
      const rel = path.startsWith(`${folder}/`) ? toRel(folder, path) : '';
      // Push copies no `.gitignore` directly in a session folder.
      return rel.includes(sep) ? rulesOnDisk(join(localDir, rel)) : inRepo(path);
    };
    const rules = [inRepo, here].map((textOf) => rulesFrom(repo, paths, textOf));
    for (const { abs, path } of unsent) {
      const isHidden = rules.some((hiding) => hiding.has(path));
      (isHidden ? found.hidden : found.open).push({ abs, path });
    }
  }
  return found;
}

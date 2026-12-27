/**
 * Session files in the sync repo folder that no commit has: copies push made from this machine, most
 * of them private. The file here always counts more than such a copy.
 */

import { cpSync, existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, relative, sep } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { die, gitCaptureRaw } from '../core/utils.ts';
import type { Manifest } from './manifest.ts';
import { headReader, isIgnoreFile, type CompareWithHead } from './remap.head.ts';
import { obstruction } from './remap.selective.ts';
import { isOversize, listFiles } from './remap.size.ts';
import { blobsHere } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { toRepoPath } from './synced-clean.list.ts';
import { blobsEver } from './synced-history.ts';
import { rulesFrom, rulesOnDisk } from './synced-ignore.ts';
import { orStop } from './synced-state.ts';

/** A copy in the sync repo folder: its repo path, its full path, and the path of its file here. */
export type OwnCopy = { path: string; copy: string; abs: string };

/** The copies in one project's folder of the sync repo. `undefined` when git cannot tell. */
export function ownCopies(
  repo: string,
  logical: string,
  localDir: string,
  compareWithHead: CompareWithHead,
): OwnCopy[] | undefined {
  const folder = `shared/projects/${logical}`;
  const base = join(repo, folder);
  const { leftover, isUnknown } = compareWithHead(base, listFiles(base));
  if (isUnknown) return undefined;
  return leftover.map((rel) => ({
    path: toRepoPath(folder, rel),
    copy: join(base, rel),
    abs: join(localDir, rel),
  }));
}

/** Whether this machine has no file for a copy: nothing there, a broken link or a folder. */
function isAway({ abs }: Pick<OwnCopy, 'abs'>): boolean {
  const presence = classifyPresence(abs);
  if (presence === 'absent') return true;
  try {
    const st = lstatSync(abs);
    return st.isDirectory() || (st.isSymbolicLink() && presence !== 'resolves');
  } catch (err) {
    return die(
      `could not read ${escapeUnsafe(abs)} (${escapeUnsafe(errorText(err))}), so nomad cannot tell whether the file is still here. Make it readable, then try again.`,
    );
  }
}

/**
 * Whether a file that is away was deleted, and not lost with its folder: the folder is the one it was
 * in when push made the copy. One made later proves nothing, nor does one behind a link, whose disk
 * can be away. A file system that does not know when a folder was made says 0.
 */
function isDeleted(localDir: string, { abs, copy }: OwnCopy): boolean {
  const folder = dirname(abs);
  // A broken link or a folder in its place is no deletion either.
  if (lexists(abs) || obstruction(localDir, folder) !== folder) return false;
  const born = lstatSync(folder).birthtimeMs;
  return born > 0 && born <= lstatSync(copy).mtimeMs;
}

/**
 * The `.gitignore` files among `away` that the user deleted to share files: some it is beside are here.
 * Not one beside a file that may only be lost, which would no longer be private without it.
 */
function deletedRules(localDir: string, copies: OwnCopy[], away: Set<OwnCopy>): OwnCopy[] {
  const files = copies.filter(({ path }) => !isIgnoreFile(path));
  return [...away].filter((rule) => {
    if (!isIgnoreFile(rule.path) || !isDeleted(localDir, rule)) return false;
    const beside = files.filter(({ path }) => path.startsWith(`${posix.dirname(rule.path)}/`));
    return (
      beside.some((c) => !away.has(c)) &&
      beside.every((c) => !away.has(c) || isDeleted(localDir, c))
    );
  });
}

/** Those of `copies` that no rule hides, going by the `.gitignore` texts of `textOf`, by repo path. */
function openIn(
  repo: string,
  copies: OwnCopy[],
  textOf: (path: string) => Buffer | undefined,
): OwnCopy[] {
  const paths = copies.map(({ path }) => path);
  const hidden = rulesFrom(repo, paths, textOf);
  return copies.filter(({ path }) => !hidden.has(path));
}

/** What holds for the copies of one project once a pull or push has copied the rules. */
type Judged = {
  /** Those without a file here. */
  away: Set<OwnCopy>;
  /** Each `.gitignore` that was deleted here. */
  rules: OwnCopy[];
  /** The others that no rule hides then. */
  open: OwnCopy[];
  /** Those of `open` without a file here that a rule hides now. */
  orphans: OwnCopy[];
};

/**
 * Judge the copies of one project.
 *
 * @param isPulled - Whether a pull comes first: where a commit has a `.gitignore`, that one counts.
 * @param gone - The local files that push deletes in the sync repo anyway.
 */
function judge(
  repo: string,
  localDir: string,
  copies: OwnCopy[],
  isPulled: boolean,
  gone: ReadonlySet<string> = new Set(),
): Judged {
  const away = new Set(copies.filter((c) => !gone.has(c.abs) && isAway(c)));
  const rules = deletedRules(
    localDir,
    copies.filter(({ abs }) => !gone.has(abs)),
    away,
  );
  const deleted = new Set([...gone, ...rules.map(({ abs }) => abs)]);
  const own = new Set(copies.map(({ path }) => path));
  const textOf = (path: string): Buffer | undefined => {
    // Without `shared/projects/<logical>/`. Push copies no `.gitignore` directly in a session folder.
    const rel = path.split('/').slice(3);
    const [abs, there] = [join(localDir, ...rel), join(repo, path)];
    if (deleted.has(abs)) return undefined;
    const isTheirs = isPulled && !own.has(path) && lexists(there);
    return rulesOnDisk(rel.length > 1 && !isTheirs && !isAway({ abs }) ? abs : there);
  };
  const open = openIn(repo, copies, textOf).filter(({ abs }) => !deleted.has(abs));
  // One that is not hidden now either can be the user's only one, as after a link to it is gone.
  const lost = open.filter((c) => away.has(c));
  const visible = openIn(repo, lost, (path) => rulesOnDisk(join(repo, path)));
  return { away, rules, open, orphans: lost.filter((c) => !visible.includes(c)) };
}

/**
 * The copies a pull does not take back, by their full path: of a file that is here, with where that
 * file really is, and with `undefined` of a `.gitignore` that was deleted here, and of a file that was
 * deleted here and that no rule would hide any more.
 */
export function keptHere(
  repo: string,
  localDir: string,
  copies: OwnCopy[],
): Map<string, string | undefined> {
  const { away, rules, orphans } = judge(repo, localDir, copies, true);
  const here = copies.filter((c) => !away.has(c));
  return new Map([
    ...[...rules, ...orphans].map(({ copy }) => [copy, undefined] as const),
    ...here.map(
      ({ copy, abs }) => [copy, join(realpathSync(dirname(abs)), basename(abs))] as const,
    ),
  ]);
}

/** Put the files of `kept` back that were only here through a link, which the pull replaced. */
export function putBackKept(kept: Map<string, string | undefined>, src: string, dst: string): void {
  for (const [copy, file] of kept) {
    const place = join(dst, relative(src, copy));
    if (file === undefined || lexists(place)) continue;
    cpSync(file, place, { recursive: true, verbatimSymlinks: true });
  }
}

/** What a push does with copies besides its own list. */
export type CopyVerdict = {
  /** Local paths of files here that no rule hides once push has copied the rules from here. */
  shared: string[];
  /** Local paths of copies to remove: `orphans`, and each `.gitignore` that was deleted here. */
  removed: string[];
  /** Repo paths of copies without a file here that no rule would hide any more. */
  orphans: string[];
};

/** The verdict without any copies. */
export const noVerdict = (): CopyVerdict => ({ shared: [], removed: [], orphans: [] });

/**
 * Judge the copies of every project whose session folder is here. None where git cannot tell.
 *
 * @param dirs - Logical project names by local session folder.
 * @param isSent - Whether push looks at a local file.
 * @param gone - The local files that push deletes in the sync repo anyway.
 * @param isPulledFirst - A dry run for a sync, whose pull would bring those files back.
 */
export function judgeCopies(
  repo: string,
  dirs: ReadonlyMap<string, string>,
  isSent: (abs: string) => boolean,
  gone: ReadonlySet<string>,
  isPulledFirst: boolean,
): CopyVerdict {
  const compareWithHead = headReader(repo);
  const all = noVerdict();
  for (const [localDir, logical] of dirs) {
    const copies = ownCopies(repo, logical, localDir, compareWithHead) ?? [];
    if (copies.length === 0) continue;
    const { rules, open, orphans } = judge(
      repo,
      localDir,
      copies,
      isPulledFirst,
      isPulledFirst ? undefined : gone,
    );
    all.shared.push(...open.map(({ abs }) => abs).filter(isSent));
    all.removed.push(...[...orphans, ...rules].map(({ abs }) => abs));
    all.orphans.push(...orphans.map(({ path }) => path));
  }
  return all;
}

/**
 * Those of `files` that push looked at before, but that have no copy, and whose content no commit ever
 * had there: they were private, and the copy is gone. What a commit had was deleted by another machine
 * and stays deleted. In a shallow clone git does not know every commit, so none is named.
 *
 * @param dirs - Logical project names by local session folder.
 * @param files - Local files push looks at.
 * @param known - What the manifest has of them.
 */
export function neverSent(
  repo: string,
  dirs: ReadonlyMap<string, string>,
  files: string[],
  known: Manifest['files'],
): string[] {
  if (!existsSync(join(repo, '.git'))) return [];
  // Size -1 is looked at anyway.
  const recorded = files.filter((abs) => known[abs]?.size >= 0);
  const bare = new Map<string, { abs: string; path: string }>(
    [...dirs].flatMap(([dir, logical]) => {
      const own = recorded
        .filter((abs) => abs.startsWith(`${dir}${sep}`))
        .map((abs) => ({ abs, path: toRepoPath(`shared/projects/${logical}`, relative(dir, abs)) }))
        .filter(({ abs, path }) => !lexists(join(repo, path)) && !isOversize(abs));
      const paths = own.map(({ abs }) => abs);
      const blobs = blobsHere(repo, paths, dir);
      return own
        .filter(({ abs }) => blobs.get(abs) !== known[abs].blob)
        .map(({ abs, path }) => [`${path} ${blobs.get(abs)}`, { abs, path }] as const);
    }),
  );
  if (bare.size === 0) return [];
  const isShallow = ['rev-parse', '--is-shallow-repository'];
  if (orStop(repo, () => gitCaptureRaw(isShallow, repo)).trim() !== 'false') return [];
  const paths = [...bare.values()].map(({ path }) => path);
  const past = blobsEver(repo, ['--branches', '--remotes'], paths, 'shared/projects');
  for (const pair of past) bare.delete(pair.join(' '));
  return [...bare.values()].map(({ abs }) => abs);
}

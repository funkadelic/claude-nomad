import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

import { gitCaptureRaw, gitOrFatal } from '../core/utils.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';

/** A kept file to put back to its synced content: its path in the project folder, and in git HEAD. */
export type Restore = { rel: string; headPath: string };

/** What git HEAD says about a project's files that only the repo has. */
type HeadVerdict = {
  /** Not in HEAD, so a stopped push of this machine left them. */
  leftover: string[];
  /** In HEAD, but the copy on disk may differ from it. */
  restore: Restore[];
  /** Whether git could not answer, so that both lists are empty. */
  isUnknown?: boolean;
};

/** Judges `rels`, files under the repo folder `repoDst`. Empty lists when git cannot answer. */
export type CompareWithHead = (repoDst: string, rels: string[]) => HeadVerdict;

/** The session files HEAD has. */
type Head = {
  /** HEAD's path, by that path and by its `looseKey`. */
  paths: Map<string, string>;
  /** Paths whose disk or index copy differs from HEAD; `undefined` when git cannot say. */
  changed: Set<string> | undefined;
};

/** Most paths given to one git command, since Windows limits a command line to 32K characters. */
const BATCH = 50;

/**
 * `path` without case. One character at a time, as a disk does: some have two lower case forms. The
 * dotless i stays, as its upper case is that of a plain i.
 */
export const foldCase = (path: string): string =>
  // eslint-disable-next-line no-control-regex
  /^[\x00-\x7f]*$/.test(path)
    ? path.toLowerCase()
    : Array.from(path, (char) => {
        const upper = char === '\u0131' ? char : char.toUpperCase();
        return (upper.length === char.length ? upper : char).toLowerCase();
      }).join('');

/**
 * A repo path in the form git has, with its default settings on macOS. That takes both forms of an
 * accent for one name, and can store the one git does not use. Elsewhere they are two files.
 */
export const inGitForm = (path: string): string =>
  process.platform === 'darwin' ? path.normalize('NFC') : path;

/** Key that ignores case and accent form, so a name git spells differently is never a leftover. */
export const looseKey = (path: string): string => foldCase(path.normalize('NFC'));

/** Whether a path is a `.gitignore`, in any case, as a disk that ignores case has only one. */
export const isIgnoreFile = (path: string): boolean => looseKey(basename(path)) === '.gitignore';

/** Run a git listing of `shared/projects` in `ref`; `undefined` when git fails. */
function listSessions(repo: string, args: string[], ref = 'HEAD'): string[] | undefined {
  try {
    const out = gitCaptureRaw([...args, '-z', ref, '--', 'shared/projects'], repo);
    return out.split('\0').filter((path) => path !== '');
  } catch {
    return undefined;
  }
}

/** Whether git answers that no ref has a commit, other than the notes about one that did not go out. */
function hasNoCommits(repo: string): boolean {
  try {
    const skip = ['here', 'taken-back'].map((name) => `--exclude=refs/nomad/${name}`);
    return gitCaptureRaw(['rev-list', '-n', '1', ...skip, '--all'], repo) === '';
  } catch {
    return false;
  }
}

/** Read HEAD's session files: none in a repo with no commits, `undefined` when git cannot answer. */
function readHead(repo: string): Head | undefined {
  // Without its own .git, git would answer for a repo further up, which has none of these files.
  if (!existsSync(join(repo, '.git'))) return undefined;
  const paths = listSessions(repo, ['ls-tree', '-r', '--name-only']);
  if (paths === undefined) {
    return hasNoCommits(repo) ? { paths: new Map(), changed: new Set() } : undefined;
  }
  const changed = listSessions(repo, ['diff-index', '--name-only', '--no-renames']);
  return {
    // Exact paths last, so one wins over another path's loose key.
    paths: new Map([
      ...paths.map((p) => [looseKey(p), p] as const),
      ...paths.map((p) => [p, p] as const),
    ]),
    changed: changed && new Set(changed),
  };
}

/** Whether both spellings name one file, as on a disk that ignores case. */
export function isOneFile(a: string, b: string): boolean {
  const [one, other] = [a, b].map((p) => lstatSync(p, { bigint: true, throwIfNoEntry: false }));
  return one !== undefined && one.ino === other?.ino;
}

/** Whether `path` is one of `links` or in a linked folder, also where the disk takes two spellings for one. */
export const isBehind = (path: string, links: readonly string[]): boolean =>
  links.some((link) => {
    const top = path.split(sep).slice(0, link.split(sep).length).join(sep);
    return top === link || (looseKey(top) === looseKey(link) && isOneFile(top, link));
  });

/** Whether both paths are on disk as separate files, not one file under two spellings. */
const areTwoFiles = (a: string, b: string): boolean =>
  existsSync(a) && lstatSync(a, { bigint: true }).ino !== lstatSync(b, { bigint: true }).ino;

/** Whether HEAD has files under `path`, as when a link stands where HEAD has a folder. */
const hasFilesUnder = (head: Head, path: string): boolean =>
  [...head.paths.keys()].some((p) => p.startsWith(`${path}/`));

/** Compare repo files with git HEAD, which is read at most once and only when there are any. */
export function headReader(repo: string): CompareWithHead {
  let read: { head: Head | undefined } | undefined;
  return (repoDst, rels) => {
    const verdict: HeadVerdict = { leftover: [], restore: [] };
    if (rels.length === 0) return verdict;
    read ??= { head: readHead(repo) };
    const { head } = read;
    if (head === undefined) return { ...verdict, isUnknown: existsSync(join(repo, '.git')) };
    for (const rel of rels) {
      const file = join(repoDst, rel);
      const path = relative(repo, file).split(sep).join('/');
      const headPath = head.paths.get(path) ?? head.paths.get(looseKey(path));
      const respelled = headPath !== path;
      if (headPath === undefined && hasFilesUnder(head, path)) continue;
      if (headPath === undefined || (respelled && areTwoFiles(join(repo, headPath), file))) {
        verdict.leftover.push(rel);
      } else if (respelled || head.changed?.has(path) !== false) {
        verdict.restore.push({ rel, headPath });
      }
    }
    return verdict;
  };
}

/** Which of `rels`, files under the repo folder `repoDst`, are the same in the upstream commit. */
export type MatchesUpstream = (repoDst: string, rels: string[]) => Set<string>;

/**
 * Compare repo files with the upstream commit, which is read at most once and only when there are
 * any. A file git cannot confirm does not match.
 */
export function upstreamReader(repo: string): MatchesUpstream {
  let same: Set<string> | undefined;
  const read = (): Set<string> => {
    // Without its own .git, git would answer for a repo further up.
    if (!existsSync(join(repo, '.git'))) return new Set();
    const paths = listSessions(repo, ['ls-tree', '-r', '--name-only'], '@{u}');
    // Unlike `diff-index`, `diff` does not list a file of which only the time changed.
    const diff = ['-c', 'diff.autoRefreshIndex=true', 'diff', '--name-only', '--no-renames'];
    const changed = listSessions(repo, diff, '@{u}');
    if (paths === undefined || changed === undefined) return new Set();
    const isChanged = new Set(changed);
    return new Set(paths.filter((path) => !isChanged.has(path)));
  };
  return (repoDst, rels) => {
    if (rels.length === 0) return new Set();
    same ??= read();
    const known = same;
    const pathOf = (rel: string): string => relative(repo, join(repoDst, rel)).split(sep).join('/');
    return new Set(rels.filter((rel) => known.has(pathOf(rel))));
  };
}

/** Write the version `ref` has of each repo path into the folder `tmp`. */
export function checkoutTo(repo: string, ref: string, paths: string[], tmp: string): void {
  // `--work-tree` sends the files to `tmp` and leaves the index alone. Absolute, as git runs in `repo`.
  // The temp path is longer than the final one, so let git go past the 260-character limit on Windows.
  const config = ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false'];
  const git = [...config, '--literal-pathspecs', `--work-tree=${resolve(tmp)}`];
  const args = [...git, 'restore', `--source=${ref}`, '--worktree', '--'];
  for (let i = 0; i < paths.length; i += BATCH) {
    gitOrFatal([...args, ...paths.slice(i, i + BATCH)], 'git restore', repo);
  }
}

/** Put files back to HEAD's content through the temp folder `tmp`, one rename each. */
export function restoreKept(restore: Restore[], repo: string, repoDst: string, tmp: string): void {
  let left = restore;
  while (left.length > 0) {
    mkdirSync(tmp, { recursive: true });
    // One file per HEAD path each round: two repo files can share one, and each move uses it up.
    const round = new Map(left.map((r) => [r.headPath, r.rel]));
    checkoutTo(repo, 'HEAD', [...round.keys()], tmp);
    for (const [headPath, rel] of round) renameAtomicRetry(join(tmp, headPath), join(repoDst, rel));
    left = left.filter((r) => round.get(r.headPath) !== r.rel);
  }
}

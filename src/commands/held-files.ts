/**
 * Keeps private files out of every push after another machine removes the `.gitignore` rule that
 * hid them. Shared folders are links into the sync repo, so the file there is the only copy: it is
 * never moved or deleted, only left out. A list in the repo's git folder remembers which files.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import {
  die,
  gitCaptureRaw,
  gitOrFatal,
  gitStatusPorcelainZ,
  NomadFatal,
  warn,
} from '../core/utils.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { nameList } from '../sync/synced-report.ts';
import { classifyWedge } from './pull/wedge.ts';

/** Run a git command that stages files, with `input` on its stdin. */
type RunGit = (args: string[], input?: string) => void;

/** What a push sees of the sync repo. */
export type PushStatus = {
  /** `git status --porcelain=v1 -z` without the held files. */
  status: string;
  /** Repo paths of the held files that `git add -A` would send. */
  paths: string[];
  /** Entries of the list those files are held by. */
  entries: string[];
};

/** Where the list is. Git's own folder is never pushed. */
const listPath = (repo: string): string => {
  const git = join(repo, '.git');
  // Only in a linked work tree is `.git` a file.
  if (statSync(git, { throwIfNoEntry: false })?.isFile() !== true) {
    return join(git, 'info', 'nomad-private');
  }
  const path = gitCaptureRaw(['rev-parse', '--git-path', 'info/nomad-private'], repo);
  return resolve(repo, path.replace(/\n$/, ''));
};

/** Any failure stops the command before it can send a private file. */
function orStop<T>(repo: string, step: () => T): T {
  try {
    return step();
  } catch (err) {
    if (err instanceof NomadFatal) throw err;
    return die(
      `could not check which files in the sync repo are private (${escapeUnsafe(errorText(err))}). Nothing was sent. Check that git works in ${escapeUnsafe(repo)}, then try again.`,
    );
  }
}

/** One list line per path. A name that an editor could change, or that spans lines, is JSON. */
const toLine = (path: string): string =>
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1f]|^["\s]|\s$/.test(path) ? JSON.stringify(path) : path;

/** The list: repo paths, a whole folder with a slash at the end. */
function readList(repo: string): string[] {
  const path = listPath(repo);
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return [];
  const lines = readFileSync(path, 'utf8').split(/\r?\n/).filter(Boolean);
  try {
    return lines.map((line) => (line.startsWith('"') ? String(JSON.parse(line)) : line));
  } catch {
    return die(
      `could not read ${escapeUnsafe(path)}, the list of files nomad keeps private. Nothing was sent. Repair the line that starts with a quote, or delete it to share that file, then try again.`,
    );
  }
}

/** Replace the list in one step, so a stopped run leaves the old or the new one. */
function writeList(repo: string, entries: string[]): void {
  const path = listPath(repo);
  if (entries.length === 0) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  writeFileSync(tmp, entries.map((entry) => `${toLine(entry)}\n`).join(''));
  renameAtomicRetry(tmp, path);
}

/** Whether a repo path is one of `entries` or inside one. */
function coveredBy(entries: string[]): (path: string) => boolean {
  const bare = new Set(entries.map((entry) => entry.replace(/\/$/, '')));
  return (path) => {
    const parts = path.replace(/\/$/, '').split('/');
    return parts.some((_, i) => bare.has(parts.slice(0, i + 1).join('/')));
  };
}

/** What git ignores, a folder as one path with a slash at the end if a rule hides all of it. */
const hiddenIn = (repo: string): string[] =>
  gitStatusPorcelainZ(repo, { untrackedAll: true, noRenames: true, ignored: true })
    .split('\0')
    .filter((record) => record.startsWith('!!'))
    .map((record) => record.slice(3));

/** The hidden files in one hidden folder, one by one. */
const filesIn = (repo: string, folder: string): string[] => {
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];
  const files = gitCaptureRaw(['--literal-pathspecs', ...list, '--', folder], repo);
  return files.split('\0').filter(Boolean);
};

/**
 * Add everything git ignores now to the list. Call it before anything that can bring another
 * machine's `.gitignore`: a run stopped after that must not lose what was private.
 *
 * @param shared - Hidden copies whose rule the user removed on this machine, so not private.
 */
export function noteHidden(repo: string, shared: string[] = []): void {
  orStop(repo, () => {
    const hasShared = (folder: string): boolean =>
      folder.endsWith('/') && shared.some((path) => path.startsWith(folder));
    const hidden = hiddenIn(repo).flatMap((path) => (hasShared(path) ? filesIn(repo, path) : path));
    const all = new Set([...readList(repo), ...hidden]);
    for (const path of shared) all.delete(path);
    writeList(repo, [...all]);
  });
}

/**
 * Run `rebase` and remember the files it exposes: those git ignored before it and not after.
 *
 * @param shared - See {@link noteHidden}.
 */
export function rebaseHolding(repo: string, shared: string[], rebase: () => void): void {
  if (!existsSync(join(repo, '.git'))) return rebase();
  noteHidden(repo, shared);
  try {
    rebase();
  } finally {
    // Stopped halfway, the rules are not final: keep the whole list for the next run.
    if (classifyWedge(repo) === null) {
      orStop(repo, () => {
        const isHidden = coveredBy(hiddenIn(repo));
        writeList(
          repo,
          readList(repo).filter((entry) => !isHidden(entry)),
        );
      });
    }
  }
}

/** Read the sync repo's status, with the held files set apart. A file in a commit is not held. */
export function readPushStatus(repo: string): PushStatus {
  return orStop(repo, () => {
    const list = readList(repo);
    if (list.length === 0) {
      return { status: gitStatusPorcelainZ(repo, { untrackedAll: true }), paths: [], entries: [] };
    }
    const status = gitStatusPorcelainZ(repo, { untrackedAll: true, noRenames: true });
    const isHeld = coveredBy(list);
    const isOut = (record: string): boolean => /^(\?\?|A)/.test(record) && isHeld(record.slice(3));
    const records = status.split('\0');
    const paths = records.filter(isOut).map((record) => record.slice(3));
    return {
      status: records.filter((record) => !isOut(record)).join('\0'),
      paths,
      entries: list.filter((entry) => paths.some(coveredBy([entry]))),
    };
  });
}

/** `git add -A` without the held files, also when an earlier run or the user staged them. */
export function stageAll(
  repo: string,
  run: RunGit = (args, input) => gitOrFatal(args, 'git add', repo, input),
): void {
  // Most repos have no list, and then need no extra status.
  const isEmpty = orStop(repo, () => readList(repo)).length === 0;
  const paths = isEmpty ? [] : readPushStatus(repo).paths;
  if (paths.length === 0) return run(['add', '-A']);
  // A name that is not UTF-8 reads back changed, so git would not find the file to leave it out.
  const garbled = paths.filter((path) => path.includes('\ufffd'));
  if (garbled.length > 0) {
    die(
      `cannot keep ${nameList(garbled)} private, because the name is not valid UTF-8. Nothing was sent. Rename or move it in ${escapeUnsafe(repo)}, then push again.`,
    );
  }
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  // `--ignore-unmatch`: most of them are not staged.
  const unstage = ['rm', '--cached', '-q', '-f', '--ignore-unmatch', ...fromStdin];
  run(['--literal-pathspecs', ...unstage], paths.map((path) => path.replace(/\/$/, '')).join('\0'));
  const others = paths.map((path) => `:(top,exclude,literal)${path.replace(/\/$/, '')}`);
  run(['add', '-A', ...fromStdin], ['.', ...others].join('\0'));
}

/** Name the held files and say how to share them. */
export function reportHeld(repo: string, { entries }: PushStatus, dryRun: boolean): void {
  if (entries.length === 0) return;
  const what =
    entries.length === 1
      ? '1 private file or folder'
      : `${entries.length} private files or folders`;
  warn(
    `${dryRun ? 'would not send' : 'did not send'} ${what} that a .gitignore no longer hides: ${nameList(entries)}. ` +
      `Another machine changed the rule, so nomad keeps them out of every push. To share one, delete its line in ${escapeUnsafe(listPath(repo))}, then push again`,
  );
}

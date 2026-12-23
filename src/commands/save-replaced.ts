/**
 * Saves files that are not in git before git replaces them. Git overwrites an ignored file without
 * a word when another machine's commit has something at that path, and clears any file out of the way
 * when it sets uncommitted changes aside. A shared folder is a link into the sync repo, so that file
 * can be the only copy.
 */

import { isUtf8 } from 'node:buffer';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { gitProbe } from '../core/git-probe.ts';
import { discardEmptyBackupDir } from '../core/utils.fs.ts';
import { die, gitCaptureBuffer, gitCaptureRaw, warn } from '../core/utils.ts';
import { looseKey } from '../sync/remap.head.ts';
import { pruneEmptyDirs } from '../sync/remap.mirror.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { backUp, isSameContent } from '../sync/synced-clean.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';

/**
 * Commits that `ref` stands for, none if it does not exist. `FETCH_HEAD` stands for each commit the
 * last fetch marked for merging.
 */
function commitsOf(repo: string, ref: string): string[] {
  if (ref !== 'FETCH_HEAD') {
    const id = gitProbe(['rev-parse', '--verify', '-q', `${ref}^{commit}`], repo);
    return id === null ? [] : [id.trim()];
  }
  const path = gitCaptureRaw(['rev-parse', '--git-path', ref], repo).replace(/\n$/, '');
  try {
    const lines = readFileSync(resolve(repo, path), 'utf8').split('\n').filter(Boolean);
    return lines.map((line) => line.split('\t')).flatMap(([id, not]) => (not === '' ? id : []));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
}

/** NUL-separated output of git, one character per byte, so that no two names read the same. */
const listBytes = (repo: string, args: string[]): string[] =>
  gitCaptureBuffer(args, repo).toString('latin1').split('\0').filter(Boolean);

/** The bytes of a name from {@link listBytes}. */
const bytes = (name: string): Buffer => Buffer.from(name, 'latin1');

/**
 * The files in a folder of the sync repo, one by one, also as one character per byte. A link counts
 * as a file.
 */
const filesIn = (repo: string, folder: string): string[] =>
  readdirSync(Buffer.concat([Buffer.from(`${repo}/`), bytes(folder)]), {
    withFileTypes: true,
    encoding: 'latin1',
  }).flatMap((entry) => {
    const path = `${folder}/${entry.name}`;
    return entry.isDirectory() ? filesIn(repo, path) : [path];
  });

/**
 * Key to compare names by. It ignores case, as some disks do: a file saved for nothing is dropped
 * again later. A part that is not UTF-8 counts byte for byte.
 */
const keyOf = (path: string): string =>
  path
    .split('/')
    .map((part) => (isUtf8(bytes(part)) ? looseKey(bytes(part).toString()) : `\0${part}`))
    .join('/');

/** A function that tells whether git needs the place of a file or folder for one of `paths`. */
function finder(paths: string[]): (path: string) => boolean {
  const files = new Set(paths.map(keyOf));
  const folders = new Set<string>();
  for (const file of files) {
    let end = file.lastIndexOf('/');
    while (end > 0 && !folders.has(file.slice(0, end))) {
      folders.add(file.slice(0, end));
      end = file.lastIndexOf('/', end - 1);
    }
  }
  return (path) => {
    const key = keyOf(path);
    const parts = key.split('/');
    return folders.has(key) || parts.some((_, i) => files.has(parts.slice(0, i + 1).join('/')));
  };
}

/** A name as text. Stops at one that is not UTF-8, which as text could be the name of another file. */
function textOf(path: string): string {
  const text = bytes(path).toString();
  return isUtf8(bytes(path)) ? text : die(`the name of ${text} is not valid UTF-8`);
}

/** Files not in git, hidden or not, that are in the way of what git may write. */
function inTheWay(repo: string, refs: string[]): string[] {
  const flags = ['--untracked-files=all', '--no-renames', '--ignored=matching'];
  const own = listBytes(repo, ['status', '--porcelain=v1', '-z', ...flags])
    .filter((record) => /^(!!|\?\?)/.test(record))
    .map((record) => record.slice(3));
  if (own.length === 0) return [];
  const commits = refs.flatMap((ref) => commitsOf(repo, ref));
  const lists = commits.map((id) => ['ls-tree', '-r', '-z', '--name-only', id]);
  // A rebase also writes files that one local commit added and a later one removed.
  const [head, ...others] = commits;
  if (others.length > 0) {
    const log = ['log', '-z', '--name-only', '--no-renames', '--format='];
    lists.push([...log, head, '--not', ...others]);
  }
  const isInTheWay = finder(lists.flatMap((args) => listBytes(repo, args)));
  return own
    .map((path) => ({ path: path.replace(/\/$/, ''), isFolder: path.endsWith('/') }))
    .filter(({ path }) => isInTheWay(path))
    .flatMap(({ path, isFolder }) => (isFolder ? filesIn(repo, path).filter(isInTheWay) : path))
    .map(textOf);
}

/** Save what is in the way. Any failure stops the command before git replaces something. */
function save(repo: string, ts: string, refs: string[]): string[] {
  try {
    const paths = inTheWay(repo, refs);
    for (const path of paths) backUp(join(repo, path), ts, repo);
    return paths;
  } catch (err) {
    // Of a failed command, only the last line says why.
    const why = errorText(err).trim().replace(/^.*\n/s, '');
    return die(
      `could not save a copy of the files that git may replace (${escapeUnsafe(why)}). Nothing was replaced or sent. ` +
        `Check that git works in ${escapeUnsafe(repo)}, that nomad can read the files there, that their names are valid UTF-8, and that it can write to ${escapeUnsafe(backupBase())}. Then try again.`,
    );
  }
}

/** Whether a saved file is gone or different now. */
function isReplaced(path: string, copy: string): boolean {
  try {
    return !isSameContent(path, copy);
  } catch {
    // Gone, or no longer readable as it was a moment ago.
    return true;
  }
}

/** Remove a copy nobody needs. One that cannot be removed does no harm. */
function drop(copy: string): false {
  try {
    rmSync(copy);
  } catch {
    // Left for `nomad clean --backups`.
  }
  return false;
}

/**
 * Run a git command that writes files in the sync repo. First save each file it may replace that is
 * not in git, and afterwards, also when it fails, name those it did replace.
 *
 * @param ts - Backup timestamp of this run.
 * @param refs - Commits whose files git may write, first the one whose own commits a rebase applies
 *   again. One that does not exist is left out.
 * @throws {NomadFatal} When a copy cannot be saved. `step` has not run then.
 */
export function savingReplaced(repo: string, ts: string, refs: string[], step: () => void): void {
  if (!existsSync(join(repo, '.git'))) return step();
  const saved = save(repo, ts, refs);
  try {
    step();
  } finally {
    if (saved.length > 0) report(repo, ts, saved);
  }
}

/** Drop the copies nobody needs, and name the files git replaced. */
function report(repo: string, ts: string, saved: string[]): void {
  const root = join(backupBase(), ts);
  const copies = join(root, 'repo');
  const replaced = saved.filter((path) => {
    const copy = join(copies, path);
    return isReplaced(join(repo, path), copy) || drop(copy);
  });
  if (replaced.length < saved.length) {
    pruneEmptyDirs(copies);
    discardEmptyBackupDir(root);
  }
  if (replaced.length === 0) return;
  warn(
    `git replaced or removed ${fileCount(replaced.length)} that only this machine had, because the sync repo has something else with the same name: ${nameList(replaced)}. ` +
      `Your version is in ${escapeUnsafe(copies)}. To use it again, copy it back under another name, as the old name is now shared with your other machines. To keep it private, first add the new name to a .gitignore`,
  );
}

/**
 * Fetch, save the files that are not in git and that a pull may replace, then run that pull. The
 * fetch only decides what to save: the pull fetches again and does everything else by itself.
 *
 * @param ts - Backup timestamp of this run.
 * @param pull - Arguments of the `git pull`.
 * @param run - Runs git in the sync repo and throws when it fails.
 */
export function pullSaving(
  repo: string,
  ts: string,
  pull: string[],
  run: (args: string[]) => void,
): void {
  // The pull looks up in the reflog where a rewritten remote branch was before.
  run(['-c', 'core.logAllRefUpdates=true', 'fetch']);
  // Not covered is what changes between here and the pull, seconds at most: a file with the name of
  // one here that another machine pushes, and an edit here to a file that was just saved.
  savingReplaced(repo, ts, ['HEAD', 'FETCH_HEAD', '@{u}'], () => run(pull));
}

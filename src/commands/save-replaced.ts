/**
 * Saves files that are not in git before git replaces them. Git overwrites an ignored file without
 * a word when another machine's commit has something at that path, and clears any file out of the way
 * when it sets uncommitted changes aside. A shared folder is a link into the sync repo, so that file
 * can be the only copy. It also saves staged versions that are not on disk, and for
 * `nomad pull --force-remote` uncommitted changes to files in git.
 */

import { isUtf8 } from 'node:buffer';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { gitProbe } from '../core/git-probe.ts';
import { backUp, discardEmptyBackupDir, freshBackupTs } from '../core/utils.fs.ts';
import { die, warn } from '../core/utils.ts';
import { looseKey } from '../sync/remap.head.ts';
import { pruneEmptyDirs } from '../sync/remap.mirror.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { isSameContent } from '../sync/synced-clean.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { detectWedge, unmergedIndexPresent } from './pull/wedge.ts';
import { finder as heldFinder, readList } from './held-files.ts';
import { localFiles, trackedFiles } from './local-copies.ts';
import { bytes, commitsOf, listBytes, textOf } from './repo-names.ts';
import {
  attempt,
  notingStaged,
  saveStaged,
  STAGED_FOLDERS,
  stillStaged,
  type Recovery,
  type SavedFiles,
} from './save-staged.ts';

/** Where a name from {@link listBytes} is on disk. */
const diskPath = (repo: string, name: string): Buffer =>
  Buffer.concat([Buffer.from(`${repo}/`), bytes(name)]);

/**
 * The files in a folder of the sync repo, one by one, also as one character per byte. A link counts
 * as a file.
 */
const filesIn = (repo: string, folder: string): string[] =>
  readdirSync(diskPath(repo, folder), {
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

/** Files not in git, hidden or not, that are in the way of what git may write. */
function inTheWay(repo: string, refs: string[]): string[] {
  if (refs.length === 0) return [];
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

/** When git last wrote a file in its own folder, NaN if it is not there. */
const writtenAt = (repo: string, name: string): number =>
  statSync(join(repo, '.git', name), { throwIfNoEntry: false })?.mtimeMs ?? NaN;

/** Commits and trees with content that git has or made, so that a file equal to one needs no copy. */
function knownTrees(repo: string): string[] {
  // Without a rebase or merge in progress, there is no MERGE_HEAD, and only HEAD is left.
  const incoming = detectWedge(repo) === 'rebase' ? 'REBASE_HEAD' : 'MERGE_HEAD';
  // At a conflict, git notes in AUTO_MERGE what it wrote, conflict markers included, and then writes
  // `incoming`. A newer note is of a later command, such as `git stash pop`, and one without a
  // conflict can be of an earlier command. Both can have the user's changes in them.
  const isOfThisStop =
    unmergedIndexPresent(repo) && writtenAt(repo, 'AUTO_MERGE') <= writtenAt(repo, incoming);
  return ['HEAD', incoming, ...(isOfThisStop ? ['AUTO_MERGE'] : [])].filter(
    (ref) => gitProbe(['rev-parse', '--verify', '-q', `${ref}^{tree}`], repo) !== null,
  );
}

/** Files in git, or staged, that differ on disk from each of `trees`. */
function editsIn(repo: string, trees: string[]): string[] {
  const flags = ['--name-only', '-z', '--no-renames', '--diff-filter=d'];
  const [changed, ...others] = trees.map((ref) => listBytes(repo, ['diff', ...flags, ref, '--']));
  const rest = others.map((paths) => new Set(paths));
  return changed
    .filter((path) => {
      if (!rest.every((paths) => paths.has(path))) return false;
      const found = lstatSync(diskPath(repo, path), { throwIfNoEntry: false });
      return found?.isFile() === true || found?.isSymbolicLink() === true;
    })
    .map(textOf);
}

/**
 * What was saved: files not in git, uncommitted changes to files in git, their backup folder, and
 * the staged versions, which have folders of their own.
 */
type Saved = {
  root: string;
  copies: string;
  own: string[];
  edits: string[];
  staged: SavedFiles[];
  withEdits: boolean;
};

/**
 * Save what git would replace. Any failure stops the command before git replaces something.
 *
 * @param recovery - What the command recovers from. For a stuck repo, this also saves uncommitted
 *   changes to files in git.
 * @param stopped - What a failure to save means.
 */
export function saveFirst(
  repo: string,
  ts: string,
  refs: string[],
  recovery?: Recovery,
  stopped = 'nomad stopped before that, so git changed none of them',
): Saved {
  const withEdits = recovery === 'stuck';
  // A backup never overwrites an earlier one, so a later version gets a folder of its own.
  const isUsed = ['repo', ...STAGED_FOLDERS].some((name) =>
    existsSync(join(backupBase(), ts, name)),
  );
  const stamp = isUsed ? freshBackupTs(backupBase()) : ts;
  const root = join(backupBase(), stamp);
  try {
    const own = inTheWay(repo, refs);
    const trees = knownTrees(repo);
    const edits = withEdits ? editsIn(repo, trees) : [];
    for (const path of [...own, ...edits]) backUp(join(repo, path), stamp, repo);
    const staged = saveStaged(repo, root, trees, recovery);
    return { root, copies: join(root, 'repo'), own, edits, staged, withEdits };
  } catch (err) {
    // Of a failed command, only the last line says why.
    const why = errorText(err).trim().replace(/^.*\n/s, '');
    return die(
      `could not save a copy of the files that git may replace (${escapeUnsafe(why)}). ${stopped}. ` +
        `Check that git works in ${escapeUnsafe(repo)}, that nomad can read the files there, that their names are valid UTF-8, and that it can write to ${escapeUnsafe(backupBase())}. Then try again.` +
        (withEdits
          ? ' If that does not help, recover by hand (see FAQ: "Every pull fails with unmerged files").'
          : ''),
    );
  }
}

/** Whether only one of two files is a program. Native Windows has no such bit. */
const isOtherMode = (path: string, copy: string): boolean =>
  process.platform !== 'win32' && ((lstatSync(path).mode ^ lstatSync(copy).mode) & 0o100) !== 0;

/** Whether a saved file is gone or different now. */
function isReplaced(path: string, copy: string): boolean {
  try {
    return !isSameContent(path, copy) || isOtherMode(path, copy);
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
 * Run a git command that writes files in the sync repo or clears its index. First save each file it
 * may replace that is not in git, and each staged version that is not on disk. Afterwards, also when
 * it fails, name those it did replace or drop.
 *
 * @param ts - Backup timestamp of this run.
 * @param refs - Commits whose files git may write, first the one whose own commits a rebase applies
 *   again. One that does not exist is left out.
 * @param recovery - See {@link saveFirst}.
 * @param isInWay - Which of the saved files not in git to remove first, as git would stop at them.
 * @throws {NomadFatal} When a copy cannot be saved. `step` has not run then.
 */
export function savingReplaced(
  repo: string,
  ts: string,
  refs: string[],
  step: () => void,
  recovery?: Recovery,
  isInWay: (path: string) => boolean = () => false,
): void {
  if (!existsSync(join(repo, '.git'))) return step();
  const saved = saveFirst(repo, ts, refs, recovery);
  const removed = saved.own.filter(isInWay);
  let isDone = false;
  try {
    for (const path of removed) rmSync(join(repo, path));
    notingStaged(repo, step);
    isDone = true;
  } finally {
    // Git stopped before it wrote its own.
    for (const path of removed.filter((one) => !lexists(join(repo, one)))) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      cpSync(join(saved.copies, path), join(repo, path), { verbatimSymlinks: true });
    }
    report(repo, saved, isDone);
  }
}

/**
 * Save the staged versions that are not on disk, for a command that later stages other versions.
 *
 * @param ts - Backup timestamp of this run.
 * @param dryRun - When `true`, do nothing, as nothing is staged later.
 * @returns Call it at the end, also after a failure: it names the versions that git dropped.
 * @throws {NomadFatal} When a copy cannot be saved.
 */
export function savingStaged(repo: string, ts: string, dryRun: boolean): () => void {
  if (dryRun || !existsSync(join(repo, '.git'))) return () => undefined;
  const stopped = 'nomad sent nothing, and git still has the staged versions';
  const saved = saveFirst(repo, ts, [], undefined, stopped);
  return () => report(repo, saved, true);
}

/** What to do with a saved version of a file in git. */
const PUT_BACK =
  'When this command is done, compare it with the file that is there and put back what you still need. ' +
  'For a file in shared/extras or shared/projects, change the original in your project or in ~/.claude, as a push copies it from there';

/** Those of the replaced `paths` that are not just a copy of a file elsewhere on this machine. */
function withoutOriginal(repo: string, copies: string, paths: string[]): string[] {
  if (paths.length === 0) return paths;
  const { files } = localFiles(repo, trackedFiles(repo));
  const originals = new Map(files.map(({ path, abs }) => [path, abs]));
  return paths.filter((path) => {
    const original = originals.get(path);
    return original === undefined || isReplaced(original, join(copies, path));
  });
}

/**
 * Drop the copies nobody needs, and name the files git replaced.
 *
 * @param isDone - Whether the git command finished. If not, git can still have the staged versions.
 */
function report(repo: string, saved: Saved, isDone: boolean): void {
  const { root, copies, own, edits, staged, withEdits } = saved;
  const goneOf = (copies: string, paths: string[], still?: Set<string>): string[] => {
    const gone = paths.filter((path) => {
      const copy = join(copies, path);
      const isGone = still?.has(path) !== true && isReplaced(join(repo, path), copy);
      return isGone || drop(copy);
    });
    if (gone.length < paths.length) {
      // A folder that stays does no harm.
      attempt(() => pruneEmptyDirs(copies));
      discardEmptyBackupDir(root);
    }
    return gone;
  };
  const [gone, undone] = [own, edits].map((paths) => goneOf(copies, paths));
  const replaced = withoutOriginal(repo, copies, gone);
  for (const files of staged) {
    const { copies, paths } = files;
    // When git refuses to abort, the user has to drop a version by hand, so its copy stays.
    const still = isDone || !withEdits ? stillStaged(repo, files) : undefined;
    const gone = goneOf(copies, paths, still);
    if (gone.length === 0) continue;
    const which = `${fileCount(gone.length)}: ${nameList(gone)}`;
    const place = escapeUnsafe(copies);
    const dropped =
      files.aside === undefined
        ? `git dropped what was staged for ${which}. That was not the version on disk. It was staged with \`git add\` or by an earlier run of nomad.`
        : `git put changes that it had set aside earlier back on disk or in its stash. That leaves out what was staged for ${which}, also after a \`git stash pop\`.`;
    warn(
      isDone
        ? `${dropped} The staged version is in ${place}. ${PUT_BACK}`
        : `git stopped before it finished, and may still have what was staged for ${which}. That is not the version on disk. nomad saved a copy of the staged version in ${place}`,
    );
  }
  if (undone.length > 0) {
    warn(
      `git undid uncommitted changes to ${fileCount(undone.length)}: ${nameList(undone)}. ` +
        `Your version is in ${escapeUnsafe(copies)}. ${PUT_BACK}`,
    );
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
  // Git replaces a hidden file, but stops at a private one that no rule hides any more.
  const find = heldFinder(readList(repo));
  const isHeld = (path: string): boolean => find(path) !== undefined;
  const refs = ['HEAD', 'FETCH_HEAD', '@{u}'];
  savingReplaced(repo, ts, refs, () => run(pull), undefined, isHeld);
}

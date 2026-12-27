/**
 * Removes the copies of private files that older versions left in the sync repo folder on every
 * push, and that the native Windows mirror makes before a pull.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { backUp } from '../core/utils.fs.ts';
import { die, gitOrFatal, log, NomadFatal } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { escapeUnsafe } from './settings-classify.ts';
import {
  hiddenIn,
  listHidden,
  stagedNew,
  toRel,
  toRepoPath,
  untracked,
} from './synced-clean.list.ts';
import {
  copyFolders,
  isFolder,
  isPlanning,
  localPlaces,
  type Place,
} from './synced-clean.places.ts';
import { fileCount, nameList } from './synced-report.ts';

/** What did not happen yet when the clean-up fails, before the rebase or after it. */
const NOT_DONE = { before: 'pulled', after: 'copied to this machine' };
type When = keyof typeof NOT_DONE;

/** `localPlaces`, stopping with what to do when path-map.json cannot be used. */
function placesOrStop(repo: string, when: When): ReturnType<typeof localPlaces> {
  try {
    return localPlaces(repo);
  } catch (err) {
    const path = join(repo, 'path-map.json');
    // A repair by hand conflicts with one another machine already pushed, so offer that one first.
    return die(
      `${escapeUnsafe(errorText(err))}. Nothing was ${NOT_DONE[when]} or sent. The sync repo folder has copies of private files, and nomad needs the map to tell which are old. ` +
        `If another machine already pushed a repaired path-map.json, go to ${escapeUnsafe(repo)} and run \`git fetch\` and then \`git checkout "@{u}" -- path-map.json\`. That replaces your path-map.json, so first save any edits you have not pushed. ` +
        `If not, repair ${escapeUnsafe(path)} by hand. Then try again.`,
    );
  }
}

/** Whether `local` leads to `copy` itself: through a link, a mount or another spelling. */
function isSameFile(copy: string, local: string): boolean {
  const x = lstatSync(copy, { bigint: true });
  // `local` as it is, then where it leads if it is a link. A link whose target is gone has none.
  const places = [lstatSync(local, { bigint: true })];
  if (classifyPresence(local) === 'resolves') places.push(statSync(local, { bigint: true }));
  return places.some((y) => x.ino === y.ino && x.dev === y.dev);
}

/** Whether two files of one size have the same bytes. In parts, as Node reads no file over 2 GiB. */
function isSameBytes(a: string, b: string): boolean {
  const fds: number[] = [];
  try {
    // One by one, so that the first is closed when the second does not open.
    fds.push(openSync(a, 'r'));
    fds.push(openSync(b, 'r'));
    const [x, y] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (;;) {
      const [n, m] = [readSync(fds[0], x), readSync(fds[1], y)];
      if (!x.subarray(0, n).equals(y.subarray(0, m))) return false;
      if (n === 0) return true;
    }
  } finally {
    fds.forEach(closeSync);
  }
}

/** Whether both are files, or links, with the same content. */
export function isSameContent(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => lstatSync(path));
  if (x.isSymbolicLink() && y.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
  return x.isFile() && y.isFile() && x.size === y.size && isSameBytes(a, b);
}

/** Whether a path is a `.gitignore`, in any case, as a disk that ignores case has only one. */
const isIgnoreFile = (path: string): boolean => looseKey(basename(path)) === '.gitignore';

/** Whether `rel` is in the folder of the `.gitignore` at `rule`. */
const isBeside = (rule: string, rel: string): boolean =>
  dirname(rule) === '.' || rel.startsWith(dirname(rule) + sep);

/**
 * Remove the copies in one folder. Returns the `saved` ones, with no such file here or another
 * version, and those `left`, as this machine has the file and it is not private here. After the
 * message, call `prune` for a folder that `isCleaned`.
 *
 * @param isPreview - Remove and save nothing.
 */
function cleanFolder(
  repo: string,
  folder: string,
  found: string[],
  { local, isSynced }: Place,
  ts: string,
  isPreview: boolean,
): { saved: string[]; left: string[]; isCleaned: boolean } {
  const base = join(repo, folder);
  const isSame = (rel: string): boolean => isSameFile(join(base, rel), join(local, rel));
  const isHere = (rel: string): boolean =>
    local !== '' &&
    classifyPresence(join(local, rel)) !== 'absent' &&
    // Without its copy in the sync repo, a link here would lead nowhere.
    (isSynced || isSame(rel));
  // Elsewhere, a pull needs the copy of a file that no rule here hides, to keep that file.
  const askable = isPlanning(folder)
    ? []
    : found.filter((rel) => isHere(rel) && obstruction(local, join(local, rel)) === undefined);
  const privateHere = hiddenIn(repo, local, askable);
  const open = new Set(askable.filter((rel) => !privateHere.has(rel)));
  // Push and pull need this copy, see `privatePlanning`.
  const isRule = (rel: string): boolean => isPlanning(folder) && basename(rel) === '.gitignore';
  const isKept = (rel: string): boolean =>
    isHere(rel) && (open.has(rel) || isRule(rel) || isSame(rel));
  const old = new Set(found.filter((rel) => !isKept(rel)));
  // A rule must not go before what it hides, which the next push would send. So it goes last, the
  // deepest first, and not at all while it hides more than this removes.
  const hidden = [...old].some(isIgnoreFile)
    ? listHidden(repo, [folder]).flatMap((one) => one.found)
    : [];
  const staying = hidden.filter(
    (rel) => !old.has(rel) && !open.has(rel) && !(isRule(rel) && isHere(rel)),
  );
  const copies = [...old].filter(
    (rel) => !isIgnoreFile(rel) || !staying.some((other) => isBeside(rel, other)),
  );
  const saved = copies.filter(
    (rel) => !isHere(rel) || !isSameContent(join(base, rel), join(local, rel)),
  );
  const paths = saved.map((rel) => toRepoPath(folder, rel));
  if (isPreview) return { saved: paths, left: [], isCleaned: false };
  for (const rel of saved) backUp(join(base, rel), ts, repo);
  const rules = copies.filter(isIgnoreFile).sort((x, y) => y.length - x.length);
  for (const rel of [...copies.filter((path) => !isIgnoreFile(path)), ...rules]) {
    rmSync(join(base, rel), { recursive: true, force: true });
  }
  return {
    saved: paths,
    left: [...open].map((rel) => toRepoPath(folder, rel)),
    isCleaned: copies.length > 0,
  };
}

/** Run a step of the clean-up. Any failure stops the command. */
function orStop<T>(repo: string, step: () => T, when: When = 'before'): T {
  try {
    return step();
  } catch (err) {
    const why = err instanceof NomadFatal ? err.message : errorText(err);
    return die(
      `could not remove old copies of private files from the sync repo (${escapeUnsafe(why)}). Nothing was ${NOT_DONE[when]} or sent. Check that git works in ${escapeUnsafe(repo)}, that you may change the files and folders in it, and that no other program has them open. Then try again.`,
    );
  }
}

/** Those of `staged` in one folder that a rule here hides by now, as relative paths. */
function privateStaged(repo: string, folder: string, place: Place, staged: string[]): string[] {
  if (!place.isSynced || !isFolder(place.local)) return [];
  const rels = staged
    .filter((path) => path.startsWith(`${folder}/`))
    .map((path) => toRel(folder, path))
    .filter((rel) => obstruction(place.local, join(place.local, rel)) === undefined);
  return [...hiddenIn(repo, place.local, rels)];
}

/** Take those of `paths` that are gone from the disk out of Git's index. */
function unstageGone(repo: string, paths: string[]): void {
  const gone = paths.filter((path) => !lexists(join(repo, path)));
  if (gone.length === 0) return;
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const args = ['--literal-pathspecs', 'rm', '--cached', '-q', '-f', ...fromStdin];
  gitOrFatal(args, 'git rm', repo, gone.join('\0'));
}

/**
 * Remove the copies of private files from the sync repo folder: those a `.gitignore` there hides, and
 * what a stopped push left staged. Call it right before a rebase, also on a dry run: with another
 * `.gitignore`, a copy looks like any new file. A dry run only names those in `.planning`.
 *
 * @param ts - Backup timestamp, for copies without an identical file on this machine.
 * @param opts.isPulledFirst - The push half of a sync dry run, whose pull half named them already.
 * @returns Repo paths of the copies left there, for `rebaseHolding` and `dropLeftCopies`.
 */
export function dropHiddenCopies(
  repo: string,
  ts: string,
  opts: { dryRun?: boolean; isPulledFirst?: boolean } = {},
): string[] {
  if (!existsSync(join(repo, '.git'))) return [];
  const [hidden, staged] = orStop(repo, () => [
    listHidden(repo, copyFolders(repo)),
    stagedNew(repo),
  ]);
  // With nothing to decide, a damaged path-map.json is no stop: the rebase may repair it.
  if (hidden.length === 0 && staged.length === 0) return [];
  let placeOf: ReturnType<typeof placesOrStop>;
  try {
    placeOf = placesOrStop(repo, 'before');
  } catch (err) {
    // Those in `.planning` can wait for `dropLeftCopies`, as the rebase may repair the map.
    if (!hidden.every(({ folder }) => isPlanning(folder))) throw err;
    if (opts.dryRun === true) return [];
    return hidden.flatMap(({ folder, found }) => found.map((rel) => toRepoPath(folder, rel)));
  }
  const isPreview = (folder: string): boolean => opts.dryRun === true && isPlanning(folder);
  const [unstaged, unknown]: string[][] = [[], []];
  const cleaned = orStop(repo, () =>
    copyFolders(repo).flatMap((folder) => {
      const place = placeOf(folder);
      const own = hidden.find((one) => one.folder === folder)?.found ?? [];
      if (place === undefined) {
        // The rebase can bring a path for this project.
        unknown.push(...own.map((rel) => toRepoPath(folder, rel)));
        return [];
      }
      const late = privateStaged(repo, folder, place, staged);
      unstaged.push(...late.map((rel) => toRepoPath(folder, rel)));
      const found = [...own, ...late.filter((rel) => lexists(join(repo, folder, rel)))];
      if (found.length === 0) return [];
      const done = cleanFolder(repo, folder, found, place, ts, isPreview(folder));
      return { folder, ...done, isPreview: isPreview(folder) };
    }),
  );
  const [saved, named] = [false, true].map((is) =>
    cleaned.filter((c) => c.isPreview === is).flatMap((c) => c.saved),
  );
  if (saved.length > 0) {
    log(
      `removed ${fileCount(saved.length)} that a .gitignore hides from the sync repo folder: ${nameList(saved)}. ` +
        `This machine has no such file, or a different one. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
    );
  }
  if (named.length > 0 && opts.isPulledFirst !== true) {
    log(
      `would remove ${fileCount(named.length)} that a .gitignore hides from the sync repo folder, and save copies first: ${nameList(named)}. ` +
        'This machine has no such file, or a different one',
    );
  }
  // After the messages, which a failure here would otherwise hide.
  orStop(repo, () => unstageGone(repo, unstaged));
  prune(repo, cleaned);
  return [...cleaned.flatMap((c) => c.left), ...(opts.dryRun === true ? [] : unknown)];
}

/** Remove the empty folders where `cleanFolder` removed something. */
const prune = (
  repo: string,
  cleaned: { folder: string; isCleaned: boolean }[],
  when: When = 'before',
): void =>
  orStop(
    repo,
    () => {
      for (const { folder } of cleaned.filter((c) => c.isCleaned))
        pruneEmptyDirs(join(repo, folder));
    },
    when,
  );

/**
 * Clean again right after a rebase, before anything is copied or committed: it can bring another map,
 * and a `.gitignore` that shows the copies.
 *
 * @param left - Repo paths of what `dropHiddenCopies` returned, and of other private copies. What git
 *   tracks now is shared and stays.
 */
export function dropLeftCopies(repo: string, left: string[], ts: string): void {
  const copies = orStop(repo, () => untracked(repo, left), 'after').map((path) =>
    path.replace(/\/$/, ''),
  );
  if (copies.length === 0) return;
  const placeOf = placesOrStop(repo, 'after');
  const cleaned = orStop(
    repo,
    () =>
      copyFolders(repo).flatMap((folder) => {
        const place = placeOf(folder);
        if (place === undefined) return [];
        const found = copies
          .filter((path) => path.startsWith(`${folder}/`))
          .map((path) => toRel(folder, path));
        const { isSynced } = place;
        return { folder, isSynced, ...cleanFolder(repo, folder, found, place, ts, false) };
      }),
    'after',
  );
  const [unmapped, others] = [false, true].map((is) =>
    cleaned.filter(({ isSynced }) => isSynced === is).flatMap(({ saved }) => saved),
  );
  const where = `Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`;
  if (unmapped.length > 0) {
    log(
      `removed ${fileCount(unmapped.length)} from the sync repo folder that this machine no longer syncs: ${nameList(unmapped)}. ${where}`,
    );
  }
  if (others.length > 0) {
    log(
      `removed ${fileCount(others.length)} that nomad keeps private from the sync repo folder: ${nameList(others)}. This machine has no such file, or a different one. ${where}`,
    );
  }
  prune(repo, cleaned, 'after');
}

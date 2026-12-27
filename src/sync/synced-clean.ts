/**
 * Removes the copies of private files that older versions left in the sync repo folder on every
 * push, and that the native Windows mirror makes before a pull.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence } from '../core/fs-presence.ts';
import { backUp } from '../core/utils.fs.ts';
import { readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureRaw, log, NomadFatal } from '../core/utils.ts';
import { planningRoots } from './extras/core.ts';
import { looseKey } from './remap.head.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { fileCount, nameList } from './synced-report.ts';
import type { SyncedRoot } from './synced-roots.ts';
import { recordedRoots } from './synced-record.ts';
import { ignoredIn } from './synced-ignore.ts';
import { BATCH } from './synced-state.ts';

const isFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/**
 * Repo folders that hold copies of this machine's files, of projects it no longer maps too. None
 * below a link: what is there is outside the sync repo.
 */
function copyFolders(repo: string): string[] {
  const namesIn = (dir: string): string[] =>
    isFolder(join(repo, dir)) ? readdirSync(join(repo, dir)) : [];
  // Elsewhere a shared name is a link into the sync repo, so what is there is no copy.
  const shared =
    process.platform === 'win32'
      ? namesIn('shared').filter((name) => !['extras', 'projects', 'skills'].includes(name))
      : [];
  return [
    'shared/skills',
    ...namesIn('shared/extras').flatMap((name) =>
      ['.claude', '.planning'].map((extra) => `shared/extras/${name}/${extra}`),
    ),
    ...shared.map((name) => `shared/${name}`),
  ].filter((folder) => {
    const path = join(repo, folder);
    // For a real folder that nothing is in the way of, `obstruction` names the folder itself.
    return obstruction(join(repo, 'shared'), path) === path;
  });
}

/**
 * Where each repo folder lives here, `''` for nowhere. Stops when path-map.json cannot be used:
 * without it, a private file in use looks the same as an old copy.
 */
function localFolders(repo: string): (folder: string) => string {
  const path = join(repo, 'path-map.json');
  let roots: SyncedRoot[];
  try {
    const recorded = recordedRoots(existsSync(path) ? readPathMap(path) : { projects: {} });
    roots = [...recorded.map(({ root }) => root), ...planningRoots()];
  } catch (err) {
    // A repair by hand conflicts with one another machine already pushed, so offer that one first.
    return die(
      `${escapeUnsafe(errorText(err))}. Nothing was pulled or sent. The sync repo folder has copies of private files, and nomad needs the map to tell which are old. ` +
        `If another machine already pushed a repaired path-map.json, go to ${escapeUnsafe(repo)} and run \`git fetch\` and then \`git checkout "@{u}" -- path-map.json\`. That replaces your path-map.json, so first save any edits you have not pushed. ` +
        `If not, repair ${escapeUnsafe(path)} by hand. Then try again.`,
    );
  }
  const exact = new Map(roots.map((root) => [root.repo, root.local]));
  const loose = new Map<string, Set<string>>();
  for (const { repo: name, local } of roots) {
    loose.set(looseKey(name), (loose.get(looseKey(name)) ?? new Set()).add(local));
  }
  return (folder) => {
    // Another spelling counts only when it leads to one folder.
    const spelled = [...(loose.get(looseKey(folder)) ?? [])];
    return exact.get(folder) ?? (spelled.length === 1 ? spelled[0] : '');
  };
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

/** `ignoredIn` for the folder's own `.gitignore` files, stopping when git cannot say. */
const hiddenIn = (repo: string, dir: string, rels: string[]): Set<string> =>
  rels.length === 0
    ? new Set()
    : (ignoredIn(repo, dir, rels, true) ?? die(`git could not check ${escapeUnsafe(dir)}`));

const isPlanning = (folder: string): boolean => folder.endsWith('/.planning');

/** A path in a repo folder as a repo path. */
const toRepoPath = (folder: string, rel: string): string => `${folder}/${rel.split(sep).join('/')}`;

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
  local: string,
  ts: string,
  isPreview: boolean,
): { saved: string[]; left: string[]; isCleaned: boolean } {
  const base = join(repo, folder);
  const isHere = (rel: string): boolean =>
    local !== '' && classifyPresence(join(local, rel)) !== 'absent';
  // A pull needs the copy of a file that no rule here hides, to keep that file.
  const askable = new Set(
    found.filter((rel) => isHere(rel) && obstruction(local, join(local, rel)) === undefined),
  );
  const privateHere = hiddenIn(repo, local, [...askable]);
  const isOpen = (rel: string): boolean => askable.has(rel) && !privateHere.has(rel);
  // Push and pull need this copy, see `privatePlanning`.
  const isRule = (rel: string): boolean => isPlanning(folder) && basename(rel) === '.gitignore';
  const isKept = (rel: string): boolean =>
    isOpen(rel) || isRule(rel) || isSameFile(join(base, rel), join(local, rel));
  const copies = found.filter((rel) => !isHere(rel) || !isKept(rel));
  const saved = copies.filter(
    (rel) => !isHere(rel) || !isSameContent(join(base, rel), join(local, rel)),
  );
  const paths = saved.map((rel) => toRepoPath(folder, rel));
  if (isPreview) return { saved: paths, left: [], isCleaned: false };
  for (const rel of saved) backUp(join(base, rel), ts, repo);
  for (const rel of copies) rmSync(join(base, rel), { recursive: true, force: true });
  return {
    saved: paths,
    left: found.filter(isOpen).map((rel) => toRepoPath(folder, rel)),
    isCleaned: copies.length > 0,
  };
}

/** Run a step of the cleanup. Any failure stops the command, before the rebase. */
function orStop<T>(repo: string, step: () => T): T {
  try {
    return step();
  } catch (err) {
    const why = err instanceof NomadFatal ? err.message : errorText(err);
    return die(
      `could not remove old copies of private files from the sync repo (${escapeUnsafe(why)}). Nothing was pulled or sent. Check that git works in ${escapeUnsafe(repo)}, and that no other program has those files open, then try again.`,
    );
  }
}

/** What each of `folders` has that a `.gitignore` in that folder hides. */
function listHidden(repo: string, folders: string[]): { folder: string; found: string[] }[] {
  if (folders.length === 0) return [];
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-per-directory=.gitignore'];
  const hidden = gitCaptureRaw(['--literal-pathspecs', ...list, '--', ...folders], repo);
  // A folder that is a git repo of its own is one entry, with a slash at the end.
  const paths = hidden.split('\0').map((path) => path.replace(/\/$/, ''));
  return folders
    .map((folder) => {
      const rels = paths
        .filter((path) => path.startsWith(`${folder}/`))
        .map((path) => path.slice(folder.length + 1).replaceAll('/', sep));
      // Git also counts a .gitignore above the folder.
      const own = hiddenIn(repo, join(repo, folder), rels);
      return { folder, found: rels.filter((rel) => own.has(rel)) };
    })
    .filter(({ found }) => found.length > 0);
}

/**
 * Remove the copies of private files from the sync repo folder: those a `.gitignore` there hides.
 * Call it right before a rebase, also on a dry run: once the rebase brings another `.gitignore`,
 * such a copy looks like any new file, and would be pulled or sent. A dry run only names those in
 * `.planning`: it copies nothing there, and what its rebase exposes goes on the list of private files.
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
  const hidden = orStop(repo, () => listHidden(repo, copyFolders(repo)));
  // With nothing to decide, a damaged path-map.json is no stop: the rebase may repair it.
  if (hidden.length === 0) return [];
  let localOf: ReturnType<typeof localFolders>;
  try {
    localOf = localFolders(repo);
  } catch (err) {
    // Those in `.planning` can wait for `dropLeftCopies`, as the rebase may repair the map.
    if (!hidden.every(({ folder }) => isPlanning(folder))) throw err;
    if (opts.dryRun === true) return [];
    return hidden.flatMap(({ folder, found }) => found.map((rel) => toRepoPath(folder, rel)));
  }
  const isPreview = (folder: string): boolean => opts.dryRun === true && isPlanning(folder);
  const cleaned = orStop(repo, () =>
    hidden.map(({ folder, found }) => ({
      folder,
      ...cleanFolder(repo, folder, found, localOf(folder), ts, isPreview(folder)),
      isPreview: isPreview(folder),
    })),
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
  prune(repo, cleaned);
  return cleaned.flatMap((c) => c.left);
}

/** Remove the empty folders where `cleanFolder` removed something. */
const prune = (repo: string, cleaned: { folder: string; isCleaned: boolean }[]): void =>
  orStop(repo, () => {
    for (const { folder } of cleaned.filter((c) => c.isCleaned)) pruneEmptyDirs(join(repo, folder));
  });

/** Those of `paths` that are in the sync repo folder and that git does not track, ignored or not. */
function untracked(repo: string, paths: string[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < paths.length; i += BATCH) {
    const batch = paths.slice(i, i + BATCH);
    const args = ['--literal-pathspecs', 'ls-files', '-z', '--others', '--', ...batch];
    found.push(...gitCaptureRaw(args, repo).split('\0').filter(Boolean));
  }
  return found;
}

/**
 * Clean again right after a rebase, before anything is copied or committed. It can bring a map without
 * the project, or the repaired map `dropHiddenCopies` had to wait for, and a `.gitignore` that shows
 * the copies.
 *
 * @param left - What `dropHiddenCopies` returned before the rebase, and other private copies, as repo
 *   paths. What git tracks now is shared and stays.
 */
export function dropLeftCopies(repo: string, left: string[], ts: string): void {
  const copies = orStop(repo, () => untracked(repo, left)).map((path) => path.replace(/\/$/, ''));
  if (copies.length === 0) return;
  const localOf = localFolders(repo);
  const cleaned = orStop(repo, () =>
    copyFolders(repo).map((folder) => {
      const found = copies
        .filter((path) => path.startsWith(`${folder}/`))
        .map((path) => path.slice(folder.length + 1).replaceAll('/', sep));
      const local = localOf(folder);
      return { folder, local, ...cleanFolder(repo, folder, found, local, ts, false) };
    }),
  );
  const [unmapped, others] = [true, false].map((is) =>
    cleaned.filter(({ local }) => (local === '') === is).flatMap(({ saved }) => saved),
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
  prune(repo, cleaned);
}

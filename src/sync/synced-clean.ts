/**
 * Removes the copies of private files that older versions left in the sync repo folder on every
 * push, and that the native Windows mirror makes before a pull.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence } from '../core/fs-presence.ts';
import { backupRepoWrite } from '../core/utils.fs.ts';
import { readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureRaw, log, NomadFatal } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { fileCount, nameList } from './synced-apply.ts';
import type { SyncedRoot } from './synced-files.ts';
import { recordedRoots } from './synced-record.ts';
import { ignoredIn } from './synced-state.ts';

const isFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === true;

/** Repo folders that hold copies of this machine's files, of projects it no longer maps too. */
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
    ...namesIn('shared/extras').map((name) => `shared/extras/${name}/.claude`),
    ...shared.map((name) => `shared/${name}`),
  ].filter((folder) => isFolder(join(repo, folder)));
}

/**
 * Where each repo folder lives here, `''` for nowhere. Stops when path-map.json cannot be used:
 * without it, a private file in use looks the same as an old copy.
 */
function localFolders(repo: string): (folder: string) => string {
  const path = join(repo, 'path-map.json');
  let roots: SyncedRoot[];
  try {
    roots = recordedRoots(existsSync(path) ? readPathMap(path) : { projects: {} }).map(
      ({ root }) => root,
    );
  } catch (err) {
    // A repair by hand conflicts with one another machine already pushed, so offer that one first.
    const git = `git -C ${shQuotePrintable(repo)}`;
    return die(
      `${escapeUnsafe(errorText(err))}. Nothing was pulled or sent. The sync repo folder has copies of private files, and nomad needs the map to tell which are old. ` +
        `If another machine already pushed a repaired path-map.json, take that one with \`${git} fetch\` and then \`${git} checkout "@{u}" -- path-map.json\`. ` +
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

/** Back up a copy. A link is saved as a link: copying one whose target is gone fails. */
function backUp(path: string, ts: string, repo: string): void {
  if (!lstatSync(path).isSymbolicLink()) return backupRepoWrite(path, ts, repo);
  const dst = join(backupBase(), ts, 'repo', relative(repo, path));
  // The native Windows mirror may have saved the whole folder earlier in this pull.
  if (lstatSync(dst, { throwIfNoEntry: false }) !== undefined) return;
  mkdirSync(dirname(dst), { recursive: true });
  symlinkSync(readlinkSync(path), dst);
}

/** Whether `local` leads to `copy` itself: through a link, a mount or another spelling. */
function isSameFile(copy: string, local: string): boolean {
  const x = lstatSync(copy, { bigint: true });
  // `local` as it is, then where it leads if it is a link. A link whose target is gone has none.
  const places = [lstatSync(local, { bigint: true })];
  if (classifyPresence(local) === 'resolves') places.push(statSync(local, { bigint: true }));
  return places.some((y) => x.ino === y.ino && x.dev === y.dev);
}

/** Whether both are files, or links, with the same content. */
function isSameContent(a: string, b: string): boolean {
  const [x, y] = [a, b].map((path) => lstatSync(path));
  if (x.isSymbolicLink() && y.isSymbolicLink()) return readlinkSync(a) === readlinkSync(b);
  return x.isFile() && y.isFile() && x.size === y.size && readFileSync(a).equals(readFileSync(b));
}

/** `ignoredIn` for the folder's own `.gitignore` files, stopping when git cannot say. */
const hiddenIn = (repo: string, dir: string, rels: string[]): Set<string> =>
  rels.length === 0
    ? new Set()
    : (ignoredIn(repo, dir, rels, true) ?? die(`git could not check ${escapeUnsafe(dir)}`));

/** Remove the copies in one folder. Returns the saved ones: no such file here, or another version. */
function cleanFolder(
  repo: string,
  folder: string,
  found: string[],
  local: string,
  ts: string,
): string[] {
  const base = join(repo, folder);
  const isHere = (rel: string): boolean =>
    local !== '' && classifyPresence(join(local, rel)) !== 'absent';
  // A file whose rule was removed here is no longer private, and a pull needs its copy to keep it.
  const askable = found.filter(
    (rel) => isHere(rel) && obstruction(local, join(local, rel)) === undefined,
  );
  const privateHere = hiddenIn(repo, local, askable);
  const isOpen = (rel: string): boolean => askable.includes(rel) && !privateHere.has(rel);
  const copies = found.filter(
    (rel) => !isOpen(rel) && !(isHere(rel) && isSameFile(join(base, rel), join(local, rel))),
  );
  const saved = copies.filter(
    (rel) => !isHere(rel) || !isSameContent(join(base, rel), join(local, rel)),
  );
  for (const rel of saved) backUp(join(base, rel), ts, repo);
  for (const rel of copies) rmSync(join(base, rel), { recursive: true, force: true });
  if (copies.length > 0) pruneEmptyDirs(base);
  return saved.map((rel) => `${folder}/${rel.split(sep).join('/')}`);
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
 * such a copy looks like any new file, and would be pulled or sent.
 *
 * @param ts - Backup timestamp, for copies without an identical file on this machine.
 */
export function dropHiddenCopies(repo: string, ts: string): void {
  if (!existsSync(join(repo, '.git'))) return;
  const hidden = orStop(repo, () => listHidden(repo, copyFolders(repo)));
  // With nothing to decide, a damaged path-map.json is no stop: the rebase may repair it.
  if (hidden.length === 0) return;
  const localOf = localFolders(repo);
  const saved = orStop(repo, () =>
    hidden.flatMap(({ folder, found }) => cleanFolder(repo, folder, found, localOf(folder), ts)),
  );
  if (saved.length === 0) return;
  log(
    `removed ${fileCount(saved.length)} that a .gitignore hides from the sync repo folder: ${nameList(saved)}. ` +
      `This machine has no such file, or a different one. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
  );
}

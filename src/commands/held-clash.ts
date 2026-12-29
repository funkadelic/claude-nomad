/**
 * Stops a command while a private file has the name of a file another machine shares. Only the user
 * can say which of the two should stay, so nomad changes neither.
 */

import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { backUp } from '../core/utils.fs.ts';
import { die, gitCaptureRaw, warn } from '../core/utils.ts';
import { leadsTo } from '../sync/extras/root-file.ts';
import { inGitForm } from '../sync/remap.head.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { isSameContent } from '../sync/synced-clean.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { withBlob } from '../sync/synced-state.ts';
import { bare, finder, listPath, orStop, type PushStatus, readList } from './held-files.ts';
import {
  asInGit,
  commitOf,
  foldersOf,
  heldFiles,
  hiddenHere,
  hiddenPaths,
  isAlwaysCopied,
  type LocalFile,
  localFiles,
  type Tree,
  treeOf,
} from './local-copies.ts';
import { replacedFolder, stopAtReplaced } from './replaced-private.ts';

/** Whether the folder `dir` above a private file is a link here, which push can have sent as one. */
function isLinkAt({ path, abs }: LocalFile, dir: string): boolean {
  const up = path.slice(dir.length + 1).split('/');
  const folder = join(abs, ...up.map(() => '..'));
  return lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() === true;
}

/**
 * Compare private files with the files of a commit.
 *
 * @returns `same`: those the commit has too. `clash`: those it has with other content, or with a file
 *   where one of them needs a folder, or the other way round.
 */
export function compareHeld(
  repo: string,
  held: LocalFile[],
  tree: Tree,
): { same: LocalFile[]; clash: LocalFile[] } {
  const folders = new Set([...tree.keys()].flatMap(foldersOf));
  const isNear = (file: LocalFile): boolean =>
    tree.has(file.path) ||
    folders.has(file.path) ||
    foldersOf(file.path).some((dir) => tree.has(dir) && !isLinkAt(file, dir));
  const near = held.filter(isNear);
  const both = near.flatMap((file) => {
    const blob = tree.get(file.path);
    return blob === undefined ? [] : [{ ...file, blob }];
  });
  const equal = new Set(withBlob(repo, both).map(({ path }) => path));
  const [same, clash] = [true, false].map((is) => near.filter((f) => equal.has(f.path) === is));
  return { same, clash };
}

/** Those of the private files `held` that clash with `tree`, and that no rule beside them protects. */
function clashOf(repo: string, held: LocalFile[], tree: Tree): LocalFile[] {
  const files = new Set(tree.keys());
  // `stopAtReplaced` decides about session files whose folder is a link or a file there.
  const { clash } = compareHeld(
    repo,
    held.filter(({ path }) => replacedFolder(path, files) === undefined),
    tree,
  );
  const safe = hiddenHere(
    repo,
    clash.map(({ path }) => path),
  );
  return clash.filter(({ path }) => !safe.has(path));
}

/** `found` as the disk spells the files now. The list can have git's spelling, or an earlier one. */
function asSpelledHere(repo: string, found: LocalFile[], tree: Tree): LocalFile[] {
  if (found.length === 0) return found;
  const byPath = new Map(found.map((file) => [file.path, file]));
  for (const file of localFiles(repo, new Set(tree.keys())).files) {
    if (byPath.has(file.path)) byPath.set(file.path, file);
  }
  return [...byPath.values()];
}

/** Stop and name `files`. `next` says how to replace the other version. */
function stop(files: LocalFile[], next: string): never {
  const what = files.length === 1 ? 'a private file here' : `${files.length} private files here`;
  // Two forms of an accent look the same, so naming both would not help.
  const respelled = files
    .filter(({ path, own = path }) => own.normalize() !== path.normalize())
    .map(({ path }) => path);
  const spelling =
    respelled.length === 0
      ? ''
      : ` The other machine spells the name differently (${nameList(respelled)}), and this disk treats both as one file.`;
  return die(
    `another machine shared something with the same name as ${what}: ${nameList(files.map(({ abs }) => abs))}.${spelling} nomad stopped before it copied anything, and changed neither version. ` +
      `To get the other version, move yours out of the synced folder, then run \`nomad pull\`. To replace the other version with yours, ${next}`,
  );
}

/**
 * Stop when the sync repo's last commit has another version of a private file. Call it before
 * anything is copied in either direction.
 */
export function stopAtClash(repo: string): void {
  const list = readList(repo);
  if (list.length === 0) return;
  const clash = orStop(repo, () => {
    const tree = treeOf(repo);
    // In git, only a line of its own makes a file private: the rest of its folder can be shared.
    const held = heldFiles(repo, list).filter(({ path }) => !tree.has(path) || list.includes(path));
    return asSpelledHere(repo, clashOf(repo, held, tree), tree);
  });
  if (clash.length === 0) return;
  stop(clash, `delete its line in ${escapeUnsafe(listPath(repo))}, then push again.`);
}

/** The files of the sync repo folder that are not in git, hidden ones too. */
const untrackedIn = (repo: string): LocalFile[] =>
  gitCaptureRaw(['ls-files', '-z', '--others', '--', 'shared'], repo)
    .split('\0')
    .filter(Boolean)
    .map((path) => ({ path: bare(path), abs: join(repo, bare(path)) }));

/** Say where the copies are that differed from the file here: it can be a version nobody else has. */
function nameSaved(files: LocalFile[], ts: string): void {
  if (files.length === 0) return;
  warn(
    `moved ${fileCount(files.length)} out of the way in the sync repo, as another machine shared something with the same name: ${nameList(files.map(({ path, own = path }) => own))}. What was there is saved in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
  );
}

/**
 * Between fetch and rebase: remove nomad's own copies of files here where git needs their place, as
 * git stops at them. A copy that is not as the file here is saved first. Stop instead at a private
 * file without another original, as in a linked shared folder: it is not nomad's copy.
 *
 * @param isPush - Leave a file with an original elsewhere to `stopAtClash` after the rebase: the
 *   line the user then deletes stays deleted. A pull stops here, as it applies some changes only in
 *   the run that brings them.
 * @param ts - Backup timestamp of this run.
 */
export function clearTheWay(repo: string, isPush: boolean, ts: string): void {
  if (!existsSync(join(repo, '.git'))) return;
  const stopAt = orStop(repo, () => {
    const list = readList(repo);
    const untracked = untrackedIn(repo);
    const incoming = commitOf(repo, '@{u}');
    if (incoming === undefined || list.length + untracked.length === 0) return [];
    const [head, tree] = [treeOf(repo), treeOf(repo, incoming)];
    const copies = asInGit(untracked, tree.keys());
    const { same, clash } = compareHeld(repo, copies, tree);
    const near = [...clash, ...same];
    const found = heldFiles(
      repo,
      near.map(({ path }) => path),
    );
    const originals = new Map(found.map(({ path, abs }) => [path, abs]));
    const find = finder(repo, list);
    const isListed = ({ path, own = path }: LocalFile): boolean => find(own) !== undefined;
    const isSpare = (file: LocalFile): boolean => {
      const original = originals.get(file.path);
      return original !== undefined && !leadsTo(original, file.abs);
    };
    // A pull on native Windows has a message of its own for the other shared folders.
    const isOurs = (file: LocalFile): boolean =>
      isListed(file) || isPush || isAlwaysCopied(file.path);
    const spare = near.filter((file) => isSpare(file) && isOurs(file));
    const older = spare.filter(({ path, abs }) => !isSameContent(originals.get(path)!, abs));
    for (const { abs } of older) backUp(abs, ts, repo);
    for (const { abs } of spare) rmSync(abs);
    nameSaved(older, ts);
    const isLeft = (file: LocalFile): boolean => isListed(file) && !isSpare(file);
    const equal = same.filter(isLeft);
    // Git also stops at a file with the same content, unless a rule hides it.
    const hidden = hiddenPaths(
      repo,
      equal.map(({ path }) => path),
    );
    const only = [...clash.filter(isLeft), ...equal.filter(({ path }) => !hidden.has(path))];
    const held = isPush ? [] : heldFiles(repo, list).filter(({ path }) => !head.has(path));
    return asSpelledHere(repo, [...clashOf(repo, asInGit(held, tree.keys()), tree), ...only], tree);
  });
  // Only now, as the copies just removed would block the pull after the folder is moved away. A push
  // stops after its rebase, so that its next run no longer goes by the rule the rebase removed.
  if (!isPush) stopAtReplaced(repo, '@{u}');
  if (stopAt.length === 0) return;
  // The list would get its line again, as the rule that hides the file can still be here.
  stop(stopAt, 'copy yours back over it after that, then push.');
}

/** Repo paths of files that a pull keeps here although the sync repo does not have them. */
const KEPT_BY_PULL = /^shared\/(projects\/|extras\/[^/]+\/(\.planning\/|CLAUDE\.md$))/;

/**
 * Remove nomad's copies of the files a push held, where a pull does not need them. A copy that stays
 * would be sent once the user deletes both the file here and its line.
 */
export function dropHeldCopies(repo: string, { paths, entries }: PushStatus): void {
  const kept = paths.filter((path) => KEPT_BY_PULL.test(path));
  const copies = new Map(kept.map((path) => [inGitForm(path), join(repo, path)]));
  orStop(repo, () => {
    for (const { path, abs } of heldFiles(repo, entries)) {
      const copy = copies.get(inGitForm(path));
      if (copy === undefined || !lexists(copy)) continue;
      // A link to the copy has no other original.
      if (!leadsTo(abs, copy) && isSameContent(abs, copy)) rmSync(copy);
    }
  });
}

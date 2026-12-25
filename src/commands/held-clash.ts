/**
 * Stops a command while a private file has the name of a file another machine shares. Only the user
 * can say which of the two should stay, so nomad changes neither.
 */

import { lstatSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import { die } from '../core/utils.ts';
import { isOneFile } from '../sync/remap.head.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { isSameContent } from '../sync/synced-clean.ts';
import { nameList } from '../sync/synced-report.ts';
import { withBlob } from '../sync/synced-state.ts';
import { bare, listPath, orStop, readList } from './held-files.ts';
import {
  commitOf,
  filesBelow,
  foldersOf,
  heldFiles,
  hiddenHere,
  hiddenPaths,
  type LocalFile,
  type Tree,
  treeOf,
} from './local-copies.ts';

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
  const { clash } = compareHeld(repo, held, tree);
  const safe = hiddenHere(
    repo,
    clash.map(({ path }) => path),
  );
  return clash.filter(({ path }) => !safe.has(path));
}

/** Stop and name `files`. `next` says how to replace the other version. */
function stop(files: LocalFile[], next: string): never {
  const what = files.length === 1 ? 'a private file here' : `${files.length} private files here`;
  return die(
    `another machine shared something with the same name as ${what}: ${nameList(files.map(({ abs }) => abs))}. nomad stopped before it copied anything, and changed neither version. ` +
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
    return clashOf(repo, held, tree);
  });
  if (clash.length === 0) return;
  stop(clash, `delete its line in ${escapeUnsafe(listPath(repo))}, then push again.`);
}

/** The files not in git that list entries stand for in the sync repo folder. */
function copiesIn(repo: string, entries: string[], tree: Tree): LocalFile[] {
  return entries
    .map(bare)
    .filter((entry) => !tree.has(entry))
    .flatMap((entry) => filesBelow(repo, entry.replaceAll('/', sep)))
    .map((path) => path.split(sep).join('/'))
    .filter((path) => !tree.has(path))
    .map((path) => ({ path, abs: join(repo, path) }));
}

/**
 * Between fetch and rebase: remove nomad's own copies of private files where git needs their place,
 * as git stops at them. Stop instead when the file is only there, as in a linked shared folder.
 *
 * @param isPush - Leave a file with an original elsewhere to `stopAtClash` after the rebase: the
 *   line the user then deletes stays deleted. A pull stops here, as it applies some changes only in
 *   the run that brings them.
 */
export function clearTheWay(repo: string, isPush: boolean): void {
  const list = readList(repo);
  if (list.length === 0) return;
  const found = orStop(repo, () => {
    const incoming = commitOf(repo, '@{u}');
    if (incoming === undefined) return { stopAt: [], remove: [] };
    const [head, tree] = [treeOf(repo), treeOf(repo, incoming)];
    const held = heldFiles(repo, list).filter(({ path }) => !head.has(path));
    const originals = new Map(held.map(({ path, abs }) => [path, abs]));
    const isSpare = ({ path, abs }: LocalFile): boolean => {
      const original = originals.get(path);
      return original !== undefined && !isOneFile(original, abs) && isSameContent(original, abs);
    };
    const { same, clash } = compareHeld(repo, copiesIn(repo, list, head), tree);
    // Git also stops at a file with the same content, unless a rule hides it.
    const hidden = hiddenPaths(
      repo,
      same.map(({ path }) => path),
    );
    const only = [...clash, ...same.filter(({ path }) => !hidden.has(path))];
    const mine = isPush ? [] : clashOf(repo, held, tree);
    return {
      stopAt: [...mine, ...only.filter((file) => !isSpare(file))],
      remove: [...clash, ...same].filter(isSpare),
    };
  });
  orStop(repo, () => found.remove.forEach(({ abs }) => rmSync(abs)));
  if (found.stopAt.length === 0) return;
  // The list would get its line again, as the rule that hides the file can still be here.
  stop(found.stopAt, 'copy yours back over it after that, then push.');
}

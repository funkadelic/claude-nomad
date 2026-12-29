/**
 * Stops a push or pull while the sync repo has a link or a file in place of a memory folder that has
 * private files here. A push would replace it by a folder without the rule that hides them.
 */

import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { manifestPath } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { die } from '../core/utils.ts';
import { knownFiles, readManifest } from '../sync/manifest.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { blobsEver, sentFromHere } from '../sync/synced-history.ts';
import { rulesAsGit, rulesFrom } from '../sync/synced-ignore.ts';
import { nameList } from '../sync/synced-report.ts';
import { lsTree } from '../sync/synced-state.ts';
import { finder, listPath, orStop, readList } from './held-files.ts';
import {
  commitOf,
  copiedRoots,
  foldersOf,
  isRule,
  type LocalFile,
  localFiles,
  rulesHere,
  treeOf,
} from './local-copies.ts';

const SESSIONS = 'shared/projects/';

/** A private file here, and what is in place of its folder or `.gitignore`. */
type Replaced = {
  file: LocalFile;
  place: string;
  /** The `.gitignore` files here that hide it, or that may have and are missing. */
  rules: string[];
  /** Whether one that is here hides it. */
  isHere: boolean;
  /** Whether only this machine changed the place: a synced file that is a folder here now. */
  isMine: boolean;
};

/** The path here of a folder above a file. */
const above = ({ path, abs }: LocalFile, dir: string): string =>
  join(abs, ...foldersOf(path.slice(dir.length + 1)).map(() => '..'), '..');

/** What a commit with `files` has in place of a folder above a session file. */
export const replacedFolder = (path: string, files: ReadonlySet<string>): string | undefined =>
  path.startsWith(SESSIONS)
    ? foldersOf(path)
        .slice(2)
        .find((dir) => files.has(dir))
    : undefined;

/** `replacedFolder`, or else a replaced `.gitignore` that is missing here. */
function placeOf(file: LocalFile, files: Set<string>, notRules: Set<string>): string | undefined {
  const taken = replacedFolder(file.path, files);
  // A link here is sent as a link, without the files behind it.
  if (taken !== undefined) return lstatSync(above(file, taken)).isDirectory() ? taken : undefined;
  // Directly in the session folder, a `.gitignore` has no effect.
  const dirs = foldersOf(file.path).slice(3);
  const isLost = (dir: string): boolean =>
    notRules.has(`${dir}/.gitignore`) && !lexists(join(above(file, dir), '.gitignore'));
  const dir = dirs.find(isLost);
  return dir && `${dir}/.gitignore`;
}

/** The files in a replaced folder, or below a replaced `.gitignore`, that must not be sent. */
export function replacedPrivate(repo: string, files: LocalFile[], ref: string): Replaced[] {
  const commit = commitOf(repo, ref);
  if (commit === undefined) return [];
  const tree = lsTree(repo, commit, SESSIONS);
  const names = new Set(tree.map(({ path }) => path));
  const links = new Set(tree.flatMap(({ path, mode }) => (mode === '120000' ? [path] : [])));
  const notRules = new Set([
    ...tree.flatMap(({ path }) => foldersOf(path).filter(isRule)),
    ...[...links].filter(isRule),
  ]);
  const found = files.flatMap((file) => {
    if (isRule(file.path) || names.has(file.path)) return [];
    const place = placeOf(file, names, notRules);
    return place === undefined ? [] : [{ file, place }];
  });
  if (found.length === 0) return [];
  const { sessions } = copiedRoots(repo);
  /** The place here of a rule, `''` for one that only counts in the sync repo. */
  const hereOf = (rule: string): string => {
    const root = sessions.find((one) => rule.startsWith(`${one.repo}/`));
    const isCopied = root !== undefined && foldersOf(rule).length > 3;
    return isCopied ? join(root.local, rule.slice(root.repo.length + 1)) : '';
  };
  const paths = found.map(({ file }) => file.path);
  const hiding = rulesFrom(repo, paths, (rule) => {
    const here = hereOf(rule);
    return lexists(here) ? rulesHere(here) : rulesAsGit(repo, rule);
  });
  const folders = found.map(({ place }) => (isRule(place) ? dirname(place) : place));
  const unique = [...new Set(folders)];
  const past = new Set(blobsEver(repo, ref, unique, SESSIONS).map(([path]) => path));
  const mine = sentFromHere(repo, unique, SESSIONS);
  const record = knownFiles(readManifest(manifestPath()));
  const isListed = finder(repo, readList(repo));
  return found.flatMap(({ file, place }, i) => {
    const rule = hiding.get(file.path);
    const here = rule === undefined ? '' : hereOf(rule);
    const isHere = lexists(here);
    // A rule that stays in the sync repo, or the user's own ignore file, as for a `.DS_Store`.
    if (rule !== undefined && here === '' && !rule.startsWith(`${folders[i]}/`)) return [];
    // Without a replaced folder, Git goes by any other rule.
    if (rule !== undefined && isRule(place) && (isHere || !notRules.has(rule))) return [];
    const isMine = mine.has(place) && !links.has(place);
    if (rule !== undefined) return [{ file, place, rules: here ? [here] : [], isHere, isMine }];
    // It can be lost with its folder. A pull drops it from the record, and one that hides itself is
    // not in the history.
    const missing = foldersOf(file.path)
      .filter((dir) => `${dir}/`.startsWith(`${folders[i]}/`))
      .map((dir) => ({ path: `${dir}/.gitignore`, abs: join(above(file, dir), '.gitignore') }))
      .filter(({ path, abs }) => !lexists(abs) && (past.has(path) || Object.hasOwn(record, abs)));
    const isLost = missing.length > 0 && !past.has(file.path);
    if (!isLost && (isRule(place) || isListed(file.path) === undefined)) return [];
    return [{ file, place, rules: missing.map(({ abs }) => abs), isHere, isMine }];
  });
}

/**
 * Stop when `ref` has a link or a file in place of a folder with private files. Call it before
 * anything is copied. The files stay on the list, so that they stay private if their rule is lost.
 */
export function stopAtReplaced(repo: string, ref: string): void {
  const all = orStop(repo, () => {
    const names = new Set(treeOf(repo, commitOf(repo, ref)).keys());
    // Push sends the folder with its rule then, and the list keeps the files back.
    return replacedPrivate(repo, localFiles(repo, names).files, ref).filter(
      ({ isHere, isMine }) => !isHere || !isMine,
    );
  });
  if (all.length === 0) return;
  // One thing at a time, as the way out differs. For a whole project, a pull cannot bring what is there.
  const isProject = ({ place }: Replaced): boolean => foldersOf(place).length === 2;
  const projects = all.filter(isProject);
  const taken = all.filter((one) => !isProject(one) && !isRule(one.place));
  const groups = [projects, taken, all];
  const which = groups.findIndex((group) => group.length > 0);
  const found = groups[which];
  const names = (of: (one: Replaced) => string[]): string =>
    nameList([...new Set(found.flatMap(of))]);
  const rules = names((one) => one.rules);
  const places = names(({ place }) => [place]);
  const undo = `undo that change with git in ${escapeUnsafe(repo)}: run \`git pull\`, find the commit with \`git log -- ${places}\`, undo it with \`git revert\`, and run \`git push\`. Then run \`nomad pull\``;
  const move = `move ${names(({ file, place }) => [above(file, place)])} out of the synced folder, then run \`nomad pull\``;
  const write = `write it again with a rule for them: ${rules}`;
  const keep = [undo, move, write][which];
  const open =
    rules === ''
      ? ''
      : `change the .gitignore so that it does not hide them, or make an empty one where it is missing: ${rules}. Then `;
  die(
    `the sync repo has something else, such as a link or a file, in place of ${places}. nomad stopped before it copied anything, as these files are private here: ${names(({ file }) => [file.abs])}. ` +
      `To keep them private, ${keep}. ` +
      `To share them, ${open}delete any lines they have in ${escapeUnsafe(listPath(repo))} and run \`nomad push\`, which replaces what is there. If it names them again, delete the lines once more. A \`nomad push --full-scan\` after that also sends the older ones`,
  );
}

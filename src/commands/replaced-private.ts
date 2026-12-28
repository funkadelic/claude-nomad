/**
 * Stops a push or pull while another machine has a link or a file in place of a memory folder that
 * has private files here. A push would replace it by a folder without the rule that hides them.
 */

import { lstatSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';

import { manifestPath } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { die } from '../core/utils.ts';
import { knownFiles, readManifest } from '../sync/manifest.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { blobsEver } from '../sync/synced-history.ts';
import { rulesAsGit, rulesFrom } from '../sync/synced-ignore.ts';
import { nameList } from '../sync/synced-report.ts';
import { lsTree } from '../sync/synced-state.ts';
import { listPath, orStop } from './held-files.ts';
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

/** A private file here, what is in place of its folder or `.gitignore`, and the rules that count for it. */
type Replaced = { file: LocalFile; place: string; rules: string[] };

/** The path here of a folder above a file. */
const above = ({ path, abs }: LocalFile, dir: string): string =>
  join(abs, ...foldersOf(path.slice(dir.length + 1)).map(() => '..'), '..');

/** What the commit has in place of a folder above the file, or of a `.gitignore` that is missing here. */
function placeOf(file: LocalFile, names: { files: Set<string>; notRules: Set<string> }) {
  // Directly in the session folder, a `.gitignore` has no effect.
  const dirs = foldersOf(file.path).slice(3);
  const taken = dirs.find((dir) => names.files.has(dir));
  // A link here is sent as a link, without the files behind it.
  if (taken !== undefined) return lstatSync(above(file, taken)).isDirectory() ? taken : undefined;
  const isLost = (dir: string): boolean =>
    names.notRules.has(`${dir}/.gitignore`) && !lexists(join(above(file, dir), '.gitignore'));
  const dir = dirs.find(isLost);
  return dir && `${dir}/.gitignore`;
}

/**
 * The files that a rule hides, and those that one may have hidden which is missing here, as it can be
 * lost with its folder. The record forgets such a rule on a pull, and the Git history has none that
 * hides itself, so both are asked. A file that was shared once is not private by a missing rule.
 */
export function replacedPrivate(repo: string, files: LocalFile[], ref: string): Replaced[] {
  const commit = commitOf(repo, ref);
  if (commit === undefined) return [];
  const tree = lsTree(repo, commit, SESSIONS);
  const names = {
    files: new Set(tree.map(({ path }) => path)),
    notRules: new Set([
      ...tree.flatMap(({ path }) => foldersOf(path).filter(isRule)),
      ...tree.filter(({ path, mode }) => mode === '120000' && isRule(path)).map(({ path }) => path),
    ]),
  };
  const found = files.flatMap((file) => {
    if (isRule(file.path) || names.files.has(file.path)) return [];
    const place = placeOf(file, names);
    return place === undefined ? [] : [{ file, place }];
  });
  if (found.length === 0) return [];
  const { sessions } = copiedRoots(repo);
  /** The place here of a rule, or the same path for one that only counts in the sync repo. */
  const hereOf = (rule: string): string => {
    const root = sessions.find((one) => rule.startsWith(`${one.repo}/`));
    const isCopied = root !== undefined && foldersOf(rule).length > 3;
    return isCopied ? join(root.local, rule.slice(root.repo.length + 1)) : rule;
  };
  const paths = found.map(({ file }) => file.path);
  const hiding = rulesFrom(repo, paths, (rule) => {
    const here = hereOf(rule);
    return here !== rule && lexists(here) ? rulesHere(here) : rulesAsGit(repo, rule);
  });
  const folders = found.map(({ place }) => (isRule(place) ? dirname(place) : place));
  const past = new Set(blobsEver(repo, ref, [...new Set(folders)], SESSIONS).map(([path]) => path));
  const record = knownFiles(readManifest(manifestPath()));
  return found.flatMap(({ file, place }, i) => {
    const rule = hiding.get(file.path);
    // Not the user's own ignore file outside the repo: that also hides a `.DS_Store`.
    if (rule !== undefined && !isAbsolute(rule)) return [{ file, place, rules: [hereOf(rule)] }];
    const missing = foldersOf(file.path)
      .filter((dir) => `${dir}/`.startsWith(`${folders[i]}/`))
      .map((dir) => ({ path: `${dir}/.gitignore`, abs: join(above(file, dir), '.gitignore') }))
      .filter(({ path, abs }) => !lexists(abs) && (past.has(path) || Object.hasOwn(record, abs)));
    if (missing.length === 0 || past.has(file.path)) return [];
    return [{ file, place, rules: missing.map(({ abs }) => abs) }];
  });
}

/**
 * Stop when `ref` has a link or a file in place of a folder with private files. Call it before
 * anything is copied.
 */
export function stopAtReplaced(repo: string, ref: string): void {
  const all = orStop(repo, () => {
    const names = new Set(treeOf(repo, commitOf(repo, ref)).keys());
    return replacedPrivate(repo, localFiles(repo, names).files, ref);
  });
  if (all.length === 0) return;
  // One thing at a time, as the way out differs.
  const taken = all.filter(({ place }) => !isRule(place));
  const found = taken.length > 0 ? taken : all;
  const names = (of: (one: Replaced) => string[]): string =>
    nameList([...new Set(found.flatMap(of))]);
  const rules = names((one) => one.rules);
  const keep =
    taken.length > 0
      ? `move ${names(({ file, place }) => [above(file, place)])} out of the synced folder, then run \`nomad pull\``
      : `write it again with a rule for them: ${rules}`;
  die(
    `another machine put something else, such as a link or a file, in place of ${names(({ place }) => [place])} in the sync repo. nomad stopped before it copied anything, as these files are private here: ${names(({ file }) => [file.abs])}. ` +
      `To keep them private, ${keep}. ` +
      `To share them, change the .gitignore so that it does not hide them, or make an empty one where it is missing: ${rules}. Then run \`nomad push\`, which replaces what the other machine put there. If it names them again, delete their lines in ${escapeUnsafe(listPath(repo))} and push again. A \`nomad push --full-scan\` after that also sends the older ones`,
  );
}

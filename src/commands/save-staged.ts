/**
 * Saves the staged versions of files in the sync repo that git would drop: a file can have one
 * version staged and another, or none, on disk. What nomad or its git commands staged was on disk, so
 * only `nomad pull --force-remote` saves it, in a stuck repo. A list in the repo's git folder
 * remembers those versions.
 */

import { isUtf8 } from 'node:buffer';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { freshBackupTs } from '../core/utils.fs.ts';
import { gitCaptureRaw } from '../core/utils.ts';
import { bytes, commitsOf, gitPath, listBytes, LONG_PATHS, textOf } from './repo-names.ts';

/** Backup folders for versions staged now, and for those git set aside before the pull. */
export const STAGED_FOLDERS = ['repo-staged', 'repo-staged-before-pull'] as const;

/** Git's note of what a merge set aside, which can stay behind after the merge. */
const OLD_NOTE = 'MERGE_AUTOSTASH';

/**
 * The files saved in one folder, and what the index had for each, see {@link entriesOf}. `aside` is
 * the commit they are from, if that is an old note of git.
 */
export type SavedFiles = { copies: string; paths: string[]; entries: string[]; aside?: string };

/** The name in an entry of {@link entriesOf}. */
const nameOf = (entry: string): string => entry.slice(entry.indexOf('\t') + 1);

/**
 * What a `git diff` of `args` finds added, changed or of another type, as `<mode> <id>\t<name>`. A
 * conflict or a deletion has no staged version.
 */
function entriesOf(repo: string, args: string[], env?: NodeJS.ProcessEnv): string[] {
  const flags = ['--raw', '-z', '--no-abbrev', '--no-renames', '--ignore-submodules=all'];
  const out = listBytes(repo, ['diff', ...flags, '--diff-filter=AMT', ...args, '--'], env);
  // Two fields per file: `:<old mode> <mode> <old id> <id> <letter>` and the name.
  return out.flatMap((field, i) => {
    if (i % 2 === 1) return [];
    const [, mode, , id] = field.split(' ');
    return `${mode} ${id}\t${out[i + 1]}`;
  });
}

/** Where the list of versions that nomad staged is. Git's own folder is never pushed. */
const listPath = (repo: string): string => gitPath(repo, 'info/nomad-staged');

/** The versions that nomad staged. Without a list, too much is saved, never too little. */
function ownEntries(repo: string): Set<string> {
  try {
    return new Set(readFileSync(listPath(repo), 'latin1').split('\0').filter(Boolean));
  } catch {
    return new Set();
  }
}

/** The result of `step`, `undefined` if it fails. */
export function attempt<T>(step: () => T): T | undefined {
  try {
    return step();
  } catch {
    return undefined;
  }
}

/**
 * What `nomad pull --force-remote` recovers from: a rebase or merge in progress, or only a list of
 * unmerged files.
 */
export type Recovery = 'stuck' | 'unmerged';

/**
 * Run a step that stages or commits files, and remember what it staged as not the user's. What is no longer
 * staged is forgotten. A failure to do so does not stop anything: a later run then saves a copy that
 * nobody needs.
 *
 * @param env - Environment of the step, so that this looks at the same index.
 */
export function notingStaged(repo: string, step: () => void, env?: NodeJS.ProcessEnv): void {
  const before = attempt(() => new Set(entriesOf(repo, ['--cached'], env)));
  try {
    step();
  } finally {
    attempt(() => {
      if (before === undefined) return;
      const now = entriesOf(repo, ['--cached'], env);
      const old = ownEntries(repo);
      const own = now.filter((entry) => old.has(entry) || !before.has(entry));
      if (own.length === old.size && own.every((entry) => old.has(entry))) return;
      const path = listPath(repo);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes(own.join('\0')));
    });
  }
}

/** Those of the saved files whose version git still has staged or in its old note. None if it cannot say. */
export function stillStaged(repo: string, { paths, entries, aside }: SavedFiles): Set<string> {
  // Not when git moved it to the stash: a `git stash pop` drops what was staged.
  const isKept = aside !== undefined && attempt(() => commitsOf(repo, OLD_NOTE)[0]) === aside;
  if (isKept) return new Set(paths);
  const index = attempt(() => listBytes(repo, ['ls-files', '--stage', '-z'])) ?? [];
  const now = new Set(index.map((line) => line.replace(/ 0\t/, '\t')));
  return new Set(paths.filter((_, i) => now.has(entries[i])));
}

/** Files with a version in the index that is not on disk and not in any of `trees`. */
function stagedOnly(repo: string, trees: string[], env: NodeJS.ProcessEnv): Set<string> {
  const flags = ['--name-only', '-z', '--no-renames', '--ignore-submodules=all'];
  const diff = (args: string[]): Set<string> =>
    new Set(listBytes(repo, ['diff', ...flags, ...args, '--'], env));
  const lists = trees.map((tree) => diff(['--cached', '--diff-filter=AMT', tree]));
  return new Set([...diff([])].filter((path) => lists.every((paths) => paths.has(path))));
}

/** Where the copy of a file is. As text if it can be: Node handles long paths on native Windows only so. */
const copyAt = (copies: string, name: string): string | Buffer =>
  isUtf8(bytes(name))
    ? join(copies, bytes(name).toString())
    : Buffer.concat([Buffer.from(`${copies}/`), bytes(name)]);

/**
 * Write those of the `found` versions that need a copy to the new folder `copies`, as git would
 * write them in the repo.
 *
 * @param trees - See {@link saveStaged}. When not set, each version gets a copy, also one on disk.
 */
function saveEntries(
  repo: string,
  copies: string,
  trees: string[] | undefined,
  found: string[],
): SavedFiles[] {
  if (found.length === 0) return [];
  const tmp = mkdtempSync(join(tmpdir(), 'nomad-index-'));
  try {
    // In a new index, git knows no times of the files on disk, so it compares the content. With
    // core.ignoreStat it would instead mark each file as unchanged.
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
    const lines = bytes(found.map((entry) => `${entry}\0`).join(''));
    const fill = ['-c', 'core.ignoreStat=false', 'update-index', '-z', '--index-info'];
    gitCaptureRaw(fill, repo, env, lines);
    const needed = trees && stagedOnly(repo, trees, env);
    const entries = found.filter((entry) => needed?.has(nameOf(entry)) !== false);
    if (entries.length === 0) return [];
    const names = entries.map(nameOf);
    // Without `trees`, no caller looks a file up by its name.
    const paths = names.map(trees ? textOf : (name) => bytes(name).toString());
    mkdirSync(dirname(copies), { recursive: true });
    // Git does not know who could read the file on disk, so only this user can open the folder. The
    // mode has no effect on native Windows.
    mkdirSync(copies, { mode: 0o700 });
    const prefix = `${copies.split(sep).join('/')}/`;
    const write = [...LONG_PATHS, 'checkout-index', '-z', '--stdin', `--prefix=${prefix}`];
    gitCaptureRaw(write, repo, env, bytes(names.map((name) => `${name}\0`).join('')));
    // Older versions of git exit 0 when they could not write a file.
    for (const name of names) lstatSync(copyAt(copies, name));
    return [{ copies, paths, entries }];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The backup folder name `ts`, or a new one if this run saved files of the sync repo there already. */
export function unusedStamp(ts: string): string {
  const isUsed = ['repo', ...STAGED_FOLDERS].some((name) =>
    existsSync(join(backupBase(), ts, name)),
  );
  return isUsed ? freshBackupTs(backupBase()) : ts;
}

/**
 * Those of the staged `paths` whose version to save: what nomad did not stage, `git add -N` ones too,
 * which have no version, and what it did stage where that can be the last copy.
 *
 * @param gone - Those of `paths` that are not on this machine.
 * @param root - Backup folder of this run for their staged versions. When not set, nothing is saved.
 * @throws When git cannot list or write one.
 */
export function saveByHand(
  repo: string,
  paths: string[],
  gone: ReadonlySet<string>,
  root?: string,
): string[] {
  const [asked, own] = [new Set(paths), ownEntries(repo)];
  const pathIn = (entry: string): string => bytes(nameOf(entry)).toString();
  const found = entriesOf(repo, ['--cached']).filter((entry) => asked.has(pathIn(entry)));
  // Also gone or changed on disk in the sync repo.
  const flags = ['--name-only', '-z', '--no-renames', '--ignore-submodules=all'];
  const changed = new Set(gone.size > 0 ? listBytes(repo, ['diff', ...flags, '--']) : []);
  const isSpare = (entry: string): boolean =>
    own.has(entry) && !(gone.has(pathIn(entry)) && changed.has(nameOf(entry)));
  const kept = found.filter((entry) => !isSpare(entry));
  if (root !== undefined) saveEntries(repo, join(root, STAGED_FOLDERS[0]), undefined, kept);
  const spare = new Set(found.filter(isSpare).map(pathIn));
  return paths.filter((path) => !spare.has(path));
}

/**
 * Save the staged versions, and those in the changes that git set aside before it stopped. In a
 * recovery, also those that nomad staged, as the user can have staged the same content since.
 *
 * @param root - Backup folder of this run. It has none of {@link STAGED_FOLDERS} yet.
 * @param trees - Commits and trees with versions that need no copy.
 * @throws When git cannot list or write one.
 */
export function saveStaged(
  repo: string,
  root: string,
  trees: string[],
  recovery?: Recovery,
): SavedFiles[] {
  const isStuck = recovery === 'stuck';
  const [now, before] = STAGED_FOLDERS.map((name) => join(root, name));
  const own = recovery === undefined ? ownEntries(repo) : new Set<string>();
  const staged = entriesOf(repo, ['--cached']).filter((entry) => !own.has(entry));
  const saved = saveEntries(repo, now, trees, staged);
  // Without a stuck repo, this can be an old note. A pull with new commits applies and deletes it, and
  // one without moves it to the stash.
  const notes = ['rebase-merge/autostash', 'rebase-apply/autostash', OLD_NOTE];
  const find = (): string[] => notes.flatMap((note) => commitsOf(repo, note));
  // Git can have deleted the commit of an old note, and then there is nothing to save.
  const [aside] = isStuck ? find() : (attempt(find) ?? []);
  if (aside === undefined) return saved;
  // The second parent of what git set aside is a commit of the index, the first the commit before.
  const known = [...trees, aside, `${aside}^1`];
  const old = saveEntries(repo, before, known, entriesOf(repo, [`${aside}^1`, `${aside}^2`]));
  return [...saved, ...old.map((files) => (isStuck ? files : { ...files, aside }))];
}

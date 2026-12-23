/**
 * Saves the staged versions of files in the sync repo that `nomad pull --force-remote` would lose: a
 * file can have one version staged and another, or none, on disk.
 */

import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { gitCaptureRaw } from '../core/utils.ts';
import { bytes, commitsOf, gitPath, listBytes, textOf } from './repo-names.ts';

/** Backup folders for versions staged now, and for those git set aside before the pull. */
export const STAGED_FOLDERS = ['repo-staged', 'repo-staged-before-pull'] as const;

/** The files saved in one folder. */
export type SavedFiles = { copies: string; paths: string[] };

/** Files with a version in the index that is not on disk and not in any of `trees`. */
function stagedOnly(repo: string, trees: string[], env: NodeJS.ProcessEnv): string[] {
  const flags = ['--name-only', '-z', '--no-renames', '--ignore-submodules=all'];
  const diff = (args: string[]): Set<string> =>
    new Set(listBytes(repo, ['diff', ...flags, ...args, '--'], env));
  // Added, changed or of another type: a conflict or a deletion has no staged version.
  const lists = trees.map((tree) => diff(['--cached', '--diff-filter=AMT', tree]));
  return [...diff([])].filter((path) => lists.every((paths) => paths.has(path))).map(textOf);
}

/** Make `index` a copy of the repo's own, without the marks that make git skip a file on disk. */
function copyIndex(repo: string, index: string, env: NodeJS.ProcessEnv): void {
  copyFileSync(gitPath(repo, 'index'), index);
  // Git trusts the time and size of a file older than the index. This makes it compare the content.
  utimesSync(index, 1, 1);
  const marked = listBytes(repo, ['ls-files', '-v', '-z'], env).filter((line) =>
    /^[a-zS]/.test(line),
  );
  const names = bytes(marked.map((line) => `${line.slice(2)}\0`).join(''));
  for (const mark of ['--no-assume-unchanged', '--no-skip-worktree']) {
    gitCaptureRaw(['update-index', mark, '-z', '--stdin'], repo, env, names);
  }
}

/**
 * Write those versions to the new folder `copies`, as git would write them in the repo.
 *
 * @param fill - Makes the index to read them from.
 */
function saveIndex(
  repo: string,
  copies: string,
  trees: string[],
  fill: (index: string, env: NodeJS.ProcessEnv) => void,
): SavedFiles[] {
  const tmp = mkdtempSync(join(tmpdir(), 'nomad-index-'));
  try {
    const index = join(tmp, 'index');
    const env = { ...process.env, GIT_INDEX_FILE: index };
    fill(index, env);
    const paths = stagedOnly(repo, trees, env);
    if (paths.length === 0) return [];
    mkdirSync(dirname(copies), { recursive: true });
    // Git does not know who could read the file on disk, so only this user can open the folder. The
    // mode has no effect on native Windows.
    mkdirSync(copies, { mode: 0o700 });
    const prefix = `${copies.split(sep).join('/')}/`;
    const names = paths.map((path) => `${path}\0`).join('');
    gitCaptureRaw(['checkout-index', '-z', '--stdin', `--prefix=${prefix}`], repo, env, names);
    // Older versions of git exit 0 when they could not write a file.
    for (const path of paths) lstatSync(join(copies, path));
    return [{ copies, paths }];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/**
 * Save the staged versions, and those in the changes that git set aside before it stopped.
 *
 * @param root - Backup folder of this run. It has none of {@link STAGED_FOLDERS} yet.
 * @param trees - Commits and trees with versions that need no copy.
 * @throws When git cannot list or write one.
 */
export function saveStaged(repo: string, root: string, trees: string[]): SavedFiles[] {
  const [now, before] = STAGED_FOLDERS.map((name) => join(root, name));
  const notes = ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH'];
  const [aside] = notes.flatMap((note) => commitsOf(repo, note));
  const saved = saveIndex(repo, now, trees, (index, env) => copyIndex(repo, index, env));
  if (aside === undefined) return saved;
  // The second parent of what git set aside is a commit of the index, the first the commit before.
  const known = [...trees, aside, `${aside}^1`];
  const fill = (_: string, env: NodeJS.ProcessEnv): string =>
    gitCaptureRaw(['read-tree', `${aside}^2`], repo, env);
  return [...saved, ...saveIndex(repo, before, known, fill)];
}

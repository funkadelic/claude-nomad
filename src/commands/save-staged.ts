/**
 * Saves the staged versions of files in the sync repo that `nomad pull --force-remote` would lose: a
 * file can have one version staged and another, or none, on disk.
 */

import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { gitProbe } from '../core/git-probe.ts';
import { gitCaptureRaw } from '../core/utils.ts';

/** Backup folders for versions staged now, and for those git set aside before the pull. */
export const STAGED_FOLDERS = ['repo-staged', 'repo-staged-before-pull'] as const;

/** The files saved in one folder. */
export type SavedFiles = { copies: string; paths: string[] };

/** Files with a version in the index that is not on disk and not in any of `trees`. */
function stagedOnly(repo: string, trees: string[], env: NodeJS.ProcessEnv): string[] {
  const diff = (args: string[]): string[] => {
    const flags = ['--name-only', '-z', '--no-renames', '--ignore-submodules=all'];
    return gitCaptureRaw(['diff', ...flags, ...args, '--'], repo, env)
      .split('\0')
      .filter(Boolean);
  };
  // Added, changed or of another type: a conflict or a deletion has no staged version.
  const lists = trees.map((tree) => diff(['--cached', '--diff-filter=AMT', tree]));
  const [first, ...rest] = [diff([]), ...lists].map((paths) => new Set(paths));
  return [...first].filter((path) => rest.every((paths) => paths.has(path)));
}

/** Write those versions to the new folder `copies`, as git would write them in the repo. */
function saveIndex(repo: string, copies: string, trees: string[], env = process.env): SavedFiles[] {
  const paths = stagedOnly(repo, trees, env);
  if (paths.length === 0) return [];
  mkdirSync(dirname(copies), { recursive: true });
  // Git does not know who could read the file on disk, so only this user can open the folder.
  mkdirSync(copies, { mode: 0o700 });
  const prefix = `${copies.split(sep).join('/')}/`;
  const names = paths.map((path) => `${path}\0`).join('');
  gitCaptureRaw(['checkout-index', '-z', '--stdin', `--prefix=${prefix}`], repo, env, names);
  // Older versions of git exit 0 when they could not write a file.
  for (const path of paths) lstatSync(join(copies, path));
  return [{ copies, paths }];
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
  const saved = saveIndex(repo, now, trees);
  const aside = ['rebase-merge/autostash', 'rebase-apply/autostash', 'MERGE_AUTOSTASH']
    .map((ref) => gitProbe(['rev-parse', '--verify', '-q', `${ref}^{commit}`], repo)?.trim())
    .find((id) => id !== undefined);
  if (aside === undefined) return saved;
  // The second parent of what git set aside is a commit of the index, the first the commit before.
  const tmp = mkdtempSync(join(tmpdir(), 'nomad-index-'));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
    gitCaptureRaw(['read-tree', `${aside}^2`], repo, env);
    return [...saved, ...saveIndex(repo, before, [...trees, aside, `${aside}^1`], env)];
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

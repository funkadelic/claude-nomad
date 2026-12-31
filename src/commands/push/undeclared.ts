/**
 * Takes files out of the next push that path-map.json has no place for any more. A push that stopped
 * or was refused leaves its files staged, and the project or folder can be taken out of the map since.
 */

import { join } from 'node:path';

import { backupBase, type PathMap } from '../../core/config.ts';
import { isNeverSync } from '../../core/config.never-sync.ts';
import { gitCaptureRaw, gitOrFatal, warn } from '../../core/utils.ts';
import { backUp } from '../../core/utils.fs.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';
import { fileCount, nameList } from '../../sync/synced-report.ts';
import { orStop } from '../../sync/synced-state.ts';
import { isOnDisk } from '../private-staged.ts';
import { attempt, notingStaged, saveByHand, unusedStamp } from '../save-staged.ts';
import { buildAllowList, isAllowed, isGsdDropped } from './allowlist.ts';
import { headResolves } from './first-push.ts';

/** Those of `paths` that the path-map.json of an earlier commit allowed. */
function onceAllowed(repo: string, paths: string[]): string[] {
  const left = new Set(paths);
  // With the reflog, as this push may just have taken back the only commit that had the entry.
  const list = ['rev-list', '--all', '--reflog', '--', 'path-map.json'];
  for (const commit of gitCaptureRaw(list, repo).split('\n').filter(Boolean)) {
    if (left.size === 0) break;
    // One that is deleted or damaged there allowed nothing.
    const allowed = attempt(() => {
      const text = gitCaptureRaw(['cat-file', 'blob', `${commit}:path-map.json`], repo);
      return buildAllowList(JSON.parse(text) as PathMap);
    });
    for (const path of left) if (isAllowed(path, allowed ?? [])) left.delete(path);
  }
  return paths.filter((path) => !left.has(path));
}

/**
 * Put staged files that only an earlier path-map.json allowed back to the last sent version, after
 * saving them. A file that was never sent leaves the sync repo folder. Others still stop the push.
 *
 * @param ts - Backup timestamp of this run.
 * @param opts.dryRun - Only name them.
 * @param opts.base - Commit a real push would go back to first, see `takeBackUnsent`.
 * @param taken - Files that this push leaves out anyway.
 * @returns Their repo paths.
 */
export function dropUndeclared(
  repo: string,
  map: PathMap | null,
  ts: string,
  { dryRun = false, base = 'HEAD' }: { dryRun?: boolean; base?: string },
  taken: ReadonlySet<string>,
): string[] {
  if (map === null || !headResolves(repo)) return [];
  const allowed = buildAllowList(map);
  const paths = orStop(repo, () => {
    const diff = ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=d', '-z', base];
    const staged = gitCaptureRaw(diff, repo).split('\0').filter(Boolean);
    const isLeft = (path: string): boolean =>
      isAllowed(path, allowed) || taken.has(path) || isNeverSync(path) || isGsdDropped(path);
    return onceAllowed(
      repo,
      staged.filter((path) => !isLeft(path)),
    );
  });
  if (paths.length === 0) return [];
  const stamp = unusedStamp(ts);
  const root = join(backupBase(), stamp);
  if (!dryRun) {
    // First the staged versions that are not on disk, then those on disk.
    orStop(repo, () => saveByHand(repo, paths, new Set(paths), root));
    for (const path of paths) if (isOnDisk(repo, path)) backUp(join(repo, path), stamp, repo);
    const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
    const args = ['restore', `--source=${base}`, '--staged', '--worktree', ...fromStdin];
    notingStaged(repo, () =>
      gitOrFatal(['--literal-pathspecs', ...args], 'git restore', repo, paths.join('\0')),
    );
  }
  const what = `${fileCount(paths.length)} that path-map.json has no place for any more: ${nameList(paths)}`;
  warn(
    dryRun
      ? `would leave out ${what}. The real push saves a copy first, and puts the last sent version, if any, back in the sync repo`
      : `left out ${what}. Copies are in ${escapeUnsafe(root)}, and the sync repo has the last sent version again, if there was one. To sync them, list the project or folder in path-map.json again, put back what is only in the copies, then push`,
  );
  return paths;
}

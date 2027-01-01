/**
 * Takes files out of the next push that path-map.json has no place for any more. A push that stopped
 * or was refused leaves its files staged, and the project or folder can be taken out of the map since.
 */

import { join } from 'node:path';

import { backupBase, type PathMap } from '../../core/config.ts';
import { isNeverSync } from '../../core/config.never-sync.ts';
import { gitProbe } from '../../core/git-probe.ts';
import { gitCaptureRaw, gitOrFatal, log, warn } from '../../core/utils.ts';
import { backUp } from '../../core/utils.fs.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';
import { fileCount, nameList } from '../../sync/synced-report.ts';
import { orStop } from '../../sync/synced-state.ts';
import { isOnDisk } from '../private-staged.ts';
import { TAKEN } from '../taken-back.ts';
import { attempt, notingStaged, saveByHand, unusedStamp } from '../save-staged.ts';
import { buildAllowList, isAllowed } from './allowlist.ts';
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

/** Those of `paths` that are on disk as in the commit that waits, or that this push took back. */
function asCommitted(repo: string, paths: string[], dryRun: boolean): string[] {
  const commit = dryRun ? 'HEAD' : TAKEN;
  if (gitProbe(['rev-parse', '--verify', '-q', commit], repo) === null) return [];
  const diff = gitCaptureRaw(['diff', '--name-only', '--no-renames', '-z', commit], repo);
  const changed = new Set(diff.split('\0'));
  return paths.filter((path) => !changed.has(path));
}

/** What push does with staged files that only an earlier path-map.json allowed, by repo path. */
export type Undeclared = {
  /** Session files and extras, which it leaves out. */
  taken: string[];
  /** Files of a folder that was in `sharedDirs`, which it still sends. */
  sent: string[];
};

/**
 * Put staged session files and extras that only an earlier path-map.json allowed back to the last sent
 * version, after saving them. One that was never sent leaves the sync repo folder. In a folder that was
 * in `sharedDirs`, the file in the sync repo is the one in use, so it stays, and goes out if an earlier
 * push had committed it like that. All others still stop the push.
 *
 * @param ts - Backup timestamp of this run.
 * @param opts.dryRun - Only name them.
 * @param opts.base - Commit a real push would go back to first, see `takeBackUnsent`.
 * @param out - Files that this push leaves out anyway.
 */
export function dropUndeclared(
  repo: string,
  map: PathMap | null,
  ts: string,
  { dryRun = false, base = 'HEAD' }: { dryRun?: boolean; base?: string },
  out: ReadonlySet<string>,
): Undeclared {
  if (map === null || !headResolves(repo)) return { taken: [], sent: [] };
  const allowed = buildAllowList(map);
  const isCopy = (path: string): boolean => /^shared\/(projects|extras)\//.test(path);
  const { taken, sent, isStopping } = orStop(repo, () => {
    const diff = ['diff', '--cached', '--name-only', '--no-renames', '--diff-filter=d', '-z', base];
    const staged = gitCaptureRaw(diff, repo).split('\0').filter(Boolean);
    const isLeft = (path: string): boolean =>
      isAllowed(path, allowed) || out.has(path) || isNeverSync(path);
    const paths = onceAllowed(
      repo,
      staged.filter((path) => !isLeft(path)),
    );
    const live = paths.filter((path) => !isCopy(path));
    const sent = live.length === 0 ? [] : asCommitted(repo, live, dryRun);
    return { taken: paths.filter(isCopy), sent, isStopping: sent.length < live.length };
  });
  // With others, the push stops.
  if (sent.length > 0 && !isStopping) {
    log(
      `${dryRun ? 'would send' : 'sending'} ${fileCount(sent.length)} of a folder that is no longer in sharedDirs, as an earlier push had committed them: ${nameList(sent)}. nomad does not send later changes to them`,
    );
  }
  if (taken.length > 0) {
    const copies = leaveOut(repo, taken, ts, { dryRun, base });
    const what = `${fileCount(taken.length)} that path-map.json has no place for any more: ${nameList(taken)}`;
    warn(
      dryRun
        ? `would leave out ${what}. The real push saves a copy first, and puts the last sent version, if any, back in the sync repo`
        : `left out ${what}. Copies are in ${escapeUnsafe(copies)}, and the sync repo has the last sent version again, if there was one. To sync them, list the project or extra in path-map.json again, then push`,
    );
  }
  return { taken, sent };
}

/**
 * Save staged files, then put them back to the version in `base`. A new one leaves the sync repo folder.
 *
 * @returns The backup folder.
 */
export function leaveOut(
  repo: string,
  paths: string[],
  ts: string,
  { dryRun, base }: { dryRun: boolean; base: string },
): string {
  const stamp = unusedStamp(ts);
  const root = join(backupBase(), stamp);
  if (dryRun) return root;
  // First the staged versions that are not on disk, then those on disk.
  orStop(repo, () => saveByHand(repo, paths, new Set(paths), root));
  for (const path of paths) if (isOnDisk(repo, path)) backUp(join(repo, path), stamp, repo);
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const args = ['restore', `--source=${base}`, '--staged', '--worktree', ...fromStdin];
  notingStaged(repo, () =>
    gitOrFatal(['--literal-pathspecs', ...args], 'git restore', repo, paths.join('\0')),
  );
  return root;
}

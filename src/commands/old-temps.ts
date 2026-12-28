/** Removes the temporary session files that a stopped push of nomad 0.71.2 or older left in the sync repo. */

import { existsSync, lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { backUp } from '../core/utils.fs.ts';
import { die, gitCaptureRaw, gitOrFatal, log } from '../core/utils.ts';
import { obstruction } from '../sync/remap.selective.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { relOf } from '../sync/synced-roots.ts';
import { upstreamRef } from '../sync/synced-state.ts';
import { copiedRoots, trackedFiles, treeOf } from './local-copies.ts';
import { notingStaged, saveByHand, unusedStamp } from './save-staged.ts';

const FOLDER = 'shared/projects';

/**
 * Tells whether a repo path is such a file: it has a name like `<file>.tmp.<number>`, and is neither on
 * this machine nor in the upstream commit. One that is there is the user's own.
 */
function tempFinder(repo: string): (path: string) => boolean {
  const { sessions, problem, isMapThere } = copiedRoots(repo);
  // Without the map, nobody can tell where a file would be here.
  if (problem !== undefined && isMapThere) return () => false;
  let shared: ReadonlySet<string> | undefined;
  return (path) => {
    if (!path.startsWith(`${FOLDER}/`) || !/\.tmp\.\d+$/.test(path)) return false;
    const root = sessions.find((one) => path.startsWith(`${one.repo}/`));
    if (root !== undefined && lexists(join(root.local, relOf(root, path)))) return false;
    // Without an upstream branch, no file is another machine's.
    shared ??=
      upstreamRef(repo) === undefined ? trackedFiles(repo) : new Set(treeOf(repo, '@{u}').keys());
    return !shared.has(path);
  };
}

/** Save the `found` files, on disk and staged, then take them out of the sync repo. */
function remove(repo: string, found: string[], stamp: string): void {
  // Never through a link, which can lead out of the sync repo.
  const onDisk = found.filter((path) => {
    const abs = join(repo, path);
    const isClear = obstruction(join(repo, 'shared'), abs) === undefined;
    return isClear && lstatSync(abs, { throwIfNoEntry: false }) !== undefined;
  });
  saveByHand(repo, found, new Set(found), join(backupBase(), stamp));
  for (const path of onDisk) backUp(join(repo, path), stamp, repo);
  for (const path of onDisk) rmSync(join(repo, path));
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const args = ['--literal-pathspecs', 'rm', '--cached', '-q', '-f', '--ignore-unmatch'];
  notingStaged(repo, () => gitOrFatal([...args, ...fromStdin], 'git rm', repo, found.join('\0')));
}

/**
 * Save and remove those files. They can hold the text of a private file, and no rule for it hides them.
 * Call it before anything is copied in either direction.
 *
 * @param ts - Backup timestamp of this run.
 * @param opts.dryRun - Only name them.
 * @param opts.isPulledFirst - The push half of a sync dry run, whose pull half named them already.
 * @returns Tells whether a repo path is such a file.
 */
export function dropOldTemps(
  repo: string,
  ts: string,
  { dryRun = false, isPulledFirst = false }: { dryRun?: boolean; isPulledFirst?: boolean },
): (path: string) => boolean {
  if (!existsSync(join(repo, '.git'))) return () => false;
  const stamp = unusedStamp(ts);
  let isTemp: (path: string) => boolean;
  let found: string[];
  try {
    isTemp = tempFinder(repo);
    const list = ['ls-files', '-z', '--cached', '--others', '--', FOLDER];
    found = [...new Set(gitCaptureRaw(list, repo).split('\0'))].filter(isTemp);
    if (!dryRun && found.length > 0) remove(repo, found, stamp);
  } catch (err) {
    return die(
      `could not remove temporary files of an earlier push from the sync repo (${escapeUnsafe(errorText(err))}). Nothing was copied to this machine or sent. Check that git works in ${escapeUnsafe(repo)}, that you may change the files in it, and that nomad can write to ${escapeUnsafe(backupBase())}. Then try again.`,
    );
  }
  if (found.length === 0 || isPulledFirst) return isTemp;
  const which = `${fileCount(found.length)} that an earlier push left in the sync repo folder`;
  log(
    dryRun
      ? `would remove ${which}, and save copies first: ${nameList(found)}`
      : `removed ${which}: ${nameList(found)}. Copies are in ${escapeUnsafe(join(backupBase(), stamp))}`,
  );
  return isTemp;
}

/**
 * Takes staged files that no commit has out of the next push once a `.gitignore` hides them. A push
 * that stopped leaves its files staged, and git goes by no rule for a staged file.
 */

import { existsSync, lstatSync } from 'node:fs';
import { join, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { die, gitCaptureRaw, gitErrorText, gitOrFatal, warn } from '../core/utils.ts';
import { pruneEmptyDirs } from '../sync/remap.mirror.ts';
import { obstruction } from '../sync/remap.selective.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { cleanFolder } from '../sync/synced-clean.ts';
import { rulesFrom, rulesOnDisk } from '../sync/synced-ignore.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { relOf, type SyncedRoot } from '../sync/synced-roots.ts';
import { orStop } from './held-files.ts';
import { copiedRoots, rulesHere, trackedFiles } from './local-copies.ts';
import { notingStaged, saveByHand, unusedStamp } from './save-staged.ts';

/** Repo paths of the staged files that no commit has, `git add -N` ones too. */
function stagedNew(repo: string): string[] {
  const list = gitCaptureRaw(['ls-files', '-z', '--', 'shared'], repo).split('\0').filter(Boolean);
  if (list.length === 0) return [];
  const tracked = trackedFiles(repo);
  return [...new Set(list)].filter((path) => !tracked.has(path));
}

/** Where a repo path is on this machine, `''` for one that push copies from nowhere. */
function placeOf({ roots, sessions }: ReturnType<typeof copiedRoots>, path: string): string {
  const isIn = (root: SyncedRoot): boolean => path.startsWith(`${root.repo}/`);
  const root = roots.find(isIn);
  if (root !== undefined) return join(root.local, relOf(root, path));
  const session = sessions.find(isIn);
  // Directly in a session folder, push copies only transcripts, and so no `.gitignore`.
  const isCopied = session !== undefined && relOf(session, path).includes(sep);
  return isCopied ? join(session.local, relOf(session, path)) : '';
}

/**
 * Repo paths of the staged files that no commit has and that are private now. Goes by the
 * `.gitignore` files here and those only the sync repo has. One that hides itself is private too.
 */
export function privateStaged(repo: string): string[] {
  if (!existsSync(join(repo, '.git'))) return [];
  return orStop(repo, () => {
    const staged = stagedNew(repo);
    if (staged.length === 0) return [];
    const copied = copiedRoots(repo);
    const rules = rulesFrom(repo, staged, (path) => {
      const here = placeOf(copied, path);
      return lexists(here) ? rulesHere(here) : rulesOnDisk(join(repo, path));
    });
    return staged.filter((path) => rules.has(path));
  });
}

/** Whether a file or link is at a repo path, and no link in a folder above it. */
function isOnDisk(repo: string, path: string): boolean {
  const abs = join(repo, path);
  const isClear = obstruction(join(repo, 'shared'), abs) === undefined;
  return isClear && lstatSync(abs, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Remove nomad's copies of `paths` from the sync repo folder. A memory file that is still here keeps
 * its copy, as push copies private ones too, and only once.
 *
 * @returns Those saved first, as this machine has no such file or a different one.
 */
function dropCopies(repo: string, paths: string[], ts: string, dryRun: boolean): string[] {
  const { roots, sessions } = copiedRoots(repo);
  const byRepo = new Map([...roots, ...sessions].map((root) => [root.repo, root]));
  return [...byRepo.values()].flatMap((root) => {
    const found = paths
      .filter((path) => path.startsWith(`${root.repo}/`) && isOnDisk(repo, path))
      .map((path) => relOf(root, path))
      .filter((rel) => !sessions.includes(root) || !lexists(join(root.local, rel)));
    const place = { local: root.local, isSynced: true };
    const { saved, isCleaned } = cleanFolder(repo, root.repo, found, place, ts, dryRun);
    if (isCleaned) pruneEmptyDirs(join(repo, root.repo));
    return saved;
  });
}

/**
 * Take staged files that are private now out of the index. Call it after the rebase, before anything
 * is copied. The user's own staged versions are saved and named, and so are copies that differ from
 * the file here. In between, a file is always saved, gone from disk or still staged.
 *
 * @param ts - Backup timestamp of this run.
 * @param opts.dryRun - Only name them.
 * @param opts.isPulledFirst - The push half of a sync dry run, whose pull half named them already.
 */
export function dropPrivateStaged(
  repo: string,
  ts: string,
  { dryRun = false, isPulledFirst = false }: { dryRun?: boolean; isPulledFirst?: boolean },
): void {
  if (isPulledFirst) return;
  const paths = privateStaged(repo);
  if (paths.length === 0) return;
  const stamp = unusedStamp(ts);
  const root = join(backupBase(), stamp);
  // The run can have saved other things there.
  const isSaved = (): boolean => unusedStamp(stamp) !== stamp;
  const names = new Set<string>();
  try {
    for (const path of saveByHand(repo, paths, dryRun ? undefined : root)) names.add(path);
    for (const path of dropCopies(repo, paths, stamp, dryRun)) names.add(path);
    if (!dryRun) {
      const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      const args = ['--literal-pathspecs', 'rm', '--cached', '-q', '-f', ...fromStdin];
      notingStaged(repo, () => gitOrFatal(args, 'git rm', repo, paths.join('\0')));
    }
  } catch (err) {
    // The message of a failed git command would show its arguments.
    const { stderr } = err as { stderr?: Buffer };
    const why = stderr === undefined ? errorText(err) : gitErrorText(stderr).trim();
    const saved = isSaved() ? ` What nomad saved so far is in ${escapeUnsafe(root)}.` : '';
    die(
      `could not take files that a .gitignore hides now out of the next push (${escapeUnsafe(why)}). Nothing was sent.${saved} ` +
        `Check that git works in ${escapeUnsafe(repo)}, that you may change the files in it, that their names are valid UTF-8, and that nomad can write to ${escapeUnsafe(backupBase())}. Then try again.`,
    );
  }
  if (names.size === 0) return;
  const which = `${fileCount(names.size)} that a .gitignore hides now out of what \`nomad push\` sends`;
  const list = nameList([...names]);
  const copies = isSaved() ? ` Copies are in ${escapeUnsafe(root)}.` : '';
  warn(
    dryRun
      ? `would take ${which}, and save copies first: ${list}`
      : `took ${which}: ${list}.${copies} To share one, change the rule that hides it, make sure the file is on this machine, then push`,
  );
}

/**
 * Takes files out of the next push that were deleted here after an earlier push could not send them.
 * Push copies `.planning`, sessions and memory files, and leaves a copy there whose file is gone.
 */

import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { classifyPresence } from '../../core/fs-presence.ts';
import { gitProbe } from '../../core/git-probe.ts';
import { gitCaptureRaw, warn } from '../../core/utils.ts';
import { isIgnoreFile } from '../../sync/remap.head.ts';
import { parentsOf } from '../../sync/remap.mirror.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';
import { fileCount, nameList } from '../../sync/synced-report.ts';
import { relOf, type SyncedRoot } from '../../sync/synced-roots.ts';
import { orStop, type SyncedState } from '../../sync/synced-state.ts';
import { copiedRoots } from '../local-copies.ts';
import { attempt } from '../save-staged.ts';
import { TAKEN } from '../taken-back.ts';
import { leaveOut } from './undeclared.ts';

/**
 * Whether the file of a repo path is surely deleted here: nothing is at its place, and the folder it
 * was in can be read. A missing project or `.planning` folder can be on a disk that is not there, and a
 * missing `.gitignore` can be lost with its folder.
 */
function isDeleted(root: SyncedRoot, path: string): boolean {
  const rel = relOf(root, path);
  const folder = rel === '' ? dirname(root.local) : root.local;
  if (isIgnoreFile(path) || attempt(() => readdirSync(folder)) === undefined) return false;
  const above = parentsOf(rel).map((dir) => classifyPresence(join(root.local, dir)));
  const isClear = above.every((at) => at === 'absent' || at === 'resolves');
  return isClear && classifyPresence(join(root.local, rel)) === 'absent';
}

/**
 * Leave out the files that only nomad's own waiting commits have and that were deleted here since, after
 * saving them. Skills and `.claude` need no such step, as push deletes their copies itself.
 *
 * @param ts - Backup timestamp of this run.
 * @param opts.dryRun - Only name them.
 * @param opts.base - For a dry run, the commit a real push would go back to, if any.
 * @param synced - Tells whether all sessions are gone, which is no deletion either.
 * @param left.isTemp - Finds temporary files, which push has removed already.
 * @param left.out - Other files that this push leaves out anyway.
 * @returns Their repo paths.
 */
export function dropDeleted(
  repo: string,
  ts: string,
  { dryRun, base }: { dryRun: boolean; base: string | undefined },
  synced: Pick<SyncedState, 'lostSessions'>,
  { isTemp, out }: { isTemp: (path: string) => boolean; out: ReadonlySet<string> },
): string[] {
  const [from, waited] = dryRun ? [base, 'HEAD'] : ['HEAD', TAKEN];
  const isWaiting = gitProbe(['rev-parse', '--verify', '-q', waited], repo) !== null;
  if (from === undefined || !isWaiting) return [];
  const list = (...args: string[]): string[] =>
    orStop(repo, () => gitCaptureRaw([...args, '--', 'shared'], repo))
      .split('\0')
      .filter(Boolean);
  // Not those that this push has taken out already.
  const staged = new Set(list('ls-files', '-z'));
  const diff = ['diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', from, waited];
  const added = list(...diff).filter((path) => staged.has(path) && !isTemp(path) && !out.has(path));
  if (added.length === 0) return [];
  const { roots, sessions } = copiedRoots(repo);
  const extras = roots.filter((root) => /^shared\/extras\/[^/]+\/(?!\.claude$)/.test(root.repo));
  const places = [...extras, ...(synced.lostSessions > 0 ? [] : sessions)];
  const paths = places.flatMap((root) =>
    added
      .filter((path) => path === root.repo || path.startsWith(`${root.repo}/`))
      .filter((path) => isDeleted(root, path)),
  );
  if (paths.length === 0) return [];
  const copies = leaveOut(repo, paths, ts, { dryRun, base: from });
  const what = `${fileCount(paths.length)} that you deleted here after a push could not send ${paths.length === 1 ? 'it' : 'them'}: ${nameList(paths)}`;
  warn(
    dryRun
      ? `would leave out ${what}. The real push saves a copy first`
      : `left out ${what}. Copies are in ${escapeUnsafe(copies)}`,
  );
  return paths;
}

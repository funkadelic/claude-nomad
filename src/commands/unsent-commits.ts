/** Takes back commits that an earlier push could not send, so that this push checks and sends them. */

import { gitCaptureRaw, gitOrFatal, log, warn } from '../core/utils.ts';
import { withSpinner } from '../render/spinner.ts';
import { unsentCommits } from '../sync/synced-history.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { orStop, upstreamRef } from '../sync/synced-state.ts';
import { unsentLeak } from './push/gitleaks.unsent.ts';
import { isMissingWhereItPushes } from './push/push-target.ts';
import { notingStaged } from './save-staged.ts';

/** The files in git that differ on disk from the commit `base`, by repo path. */
function changedSince(repo: string, base: string, ...flags: string[]): string[] {
  const args = ['diff', '--name-only', '--no-renames', ...flags, '-z', base];
  return orStop(repo, () => gitCaptureRaw(args, repo))
    .split('\0')
    .filter(Boolean);
}

/**
 * Take back the commits that pushes from this machine made and could not send. Their files stay
 * staged, so this push checks, scans, commits and names them like any others. Where git pushes to
 * another place that has them already, only when they have a private file or their scan finds
 * something. Commits that someone else made stay as they are, with a warning about private files.
 *
 * @param isPrivate - Tells whether a repo path must not go out.
 * @returns In a dry run, the commit the real push would go back to, if it would.
 */
export function takeBackUnsent(
  repo: string,
  isPrivate: (path: string) => boolean,
  dryRun: boolean,
): string | undefined {
  const upstream = upstreamRef(repo);
  if (upstream === undefined) return undefined;
  // Before the scan: `@{u}` can move on meanwhile, and a reset to it would undo what others sent.
  const sent = orStop(repo, () => gitCaptureRaw(['merge-base', '@{u}', 'HEAD'], repo)).trim();
  const { paths, isOwn } = unsentCommits(repo);
  if (paths.size === 0) return undefined;
  const found = [...paths].filter(isPrivate);
  if (!isOwn) {
    if (found.length > 0) {
      warn(
        `this push ${dryRun ? 'would send' : 'sends'} the text of ${fileCount(found.length)} that should stay private: ${nameList(found)}. It is in commits in the sync repo that were never sent, and nomad did not make all of them, so it leaves them as they are. If the text holds a secret, replace that secret`,
      );
    }
    return undefined;
  }
  const isClean = (): boolean =>
    dryRun || withSpinner('Checking commits that were not sent', () => unsentLeak(repo)) === null;
  if (found.length === 0 && !isMissingWhereItPushes(repo, upstream, sent) && isClean())
    return undefined;
  if (!dryRun) {
    notingStaged(repo, () => gitOrFatal(['reset', '-q', '--soft', sent], 'git reset', repo));
    return undefined;
  }
  // Without what is as upstream again, as after `nomad pull --take-synced`.
  const left = changedSince(repo, sent).filter((path) => paths.has(path));
  if (left.length > 0) {
    log(
      `an earlier push could not send its commit, so this one would send what is left of its changes to ${fileCount(left.length)}: ${nameList(left)}`,
    );
  }
  return sent;
}

/** What `git status` would add once the commits after `base`, if any, are taken back. */
export function takenBackStatus(repo: string, base: string | undefined): string {
  if (base === undefined) return '';
  return changedSince(repo, base, '--diff-filter=d')
    .map((path) => `A  ${path}\0`)
    .join('');
}

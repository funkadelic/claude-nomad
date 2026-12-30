/** Takes back commits that an earlier push could not send, when they must not go out as they are. */

import { gitCaptureRaw, gitOrFatal, warn } from '../core/utils.ts';
import { withSpinner } from '../render/spinner.ts';
import { unsentCommits } from '../sync/synced-history.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { orStop, upstreamRef } from '../sync/synced-state.ts';
import { unsentLeak } from './push/gitleaks.unsent.ts';
import { notingStaged } from './save-staged.ts';

/**
 * Take back the commits that were never sent when they have a private file: what goes out later would
 * have its text. Also when their scan finds something, as an allowed secret can be on another line
 * after the rebase. Their files stay staged, and this push scans and commits them again. Commits that
 * someone else made stay as they are, with a warning about private files.
 *
 * @param isPrivate - Tells whether a repo path must not go out.
 */
export function takeBackUnsent(
  repo: string,
  isPrivate: (path: string) => boolean,
  dryRun: boolean,
): void {
  if (upstreamRef(repo) === undefined) return;
  // Before the scan: `@{u}` can move on meanwhile, and a reset to it would undo what others sent.
  const sent = orStop(repo, () => gitCaptureRaw(['merge-base', '@{u}', 'HEAD'], repo)).trim();
  const { paths, isOwn } = unsentCommits(repo);
  const found = [...paths].filter(isPrivate);
  if (isOwn) {
    if (dryRun || paths.size === 0) return;
    const isClean = (): boolean =>
      withSpinner('Checking commits that were not sent', () => unsentLeak(repo)) === null;
    if (found.length === 0 && isClean()) return;
    return notingStaged(repo, () => gitOrFatal(['reset', '-q', '--soft', sent], 'git reset', repo));
  }
  if (found.length === 0) return;
  warn(
    `this push ${dryRun ? 'would send' : 'sends'} the text of ${fileCount(found.length)} that should stay private: ${nameList(found)}. It is in commits in the sync repo that were never sent, and nomad did not make all of them, so it leaves them as they are. If the text holds a secret, replace that secret`,
  );
}

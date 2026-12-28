/** Keeps private files of a commit that an earlier push could not send out of the next push. */

import { gitOrFatal, warn } from '../core/utils.ts';
import { unsentCommits } from '../sync/synced-history.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { upstreamRef } from '../sync/synced-state.ts';
import { notingStaged } from './save-staged.ts';

/**
 * Take back the commits that were never sent when they have a private file: what goes out later would
 * have its text. Their files stay staged, and this push commits them again. Commits that someone else
 * made stay as they are, with a warning.
 *
 * @param isPrivate - Tells whether a repo path must not go out.
 */
export function takeBackUnsent(
  repo: string,
  isPrivate: (path: string) => boolean,
  dryRun: boolean,
): void {
  if (upstreamRef(repo) === undefined) return;
  const { paths, isOwn } = unsentCommits(repo);
  const found = [...paths].filter(isPrivate);
  if (found.length === 0) return;
  if (isOwn) {
    if (dryRun) return;
    return notingStaged(repo, () =>
      gitOrFatal(['reset', '-q', '--soft', '@{u}'], 'git reset', repo),
    );
  }
  warn(
    `this push ${dryRun ? 'would send' : 'sends'} the text of ${fileCount(found.length)} that should stay private: ${nameList(found)}. It is in commits in the sync repo that were never sent, and nomad did not make all of them, so it leaves them as they are. If the text holds a secret, replace that secret`,
  );
}

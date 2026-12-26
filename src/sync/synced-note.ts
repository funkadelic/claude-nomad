/**
 * The note a pull leaves in the sync repo's git folder until its marks are saved. nomad can be
 * stopped in between, and push then has nothing else that tells it so.
 */

import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { gitInfoPath } from '../core/git-info-path.ts';
import { UNSAVED_PULL } from './synced-state.ts';

/** Leave the note. `false` when it was there already or cannot be written. */
function leaveNote(repo: string): boolean {
  try {
    const path = gitInfoPath(repo, UNSAVED_PULL);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, '', { flag: 'wx' });
    return true;
  } catch {
    return false;
  }
}

/** Remove the note. One that stays only matters for folders without a record, until the next pull. */
export function dropNote(repo: string): void {
  try {
    rmSync(gitInfoPath(repo, UNSAVED_PULL));
  } catch {
    // Every pull that can save its marks tries again.
  }
}

/**
 * Run the rebase of a pull with the note in place, also with a record: the rebase can bring another
 * history, for which that does not count. A rebase that fails takes its note away.
 */
export function notingPull(repo: string, dryRun: boolean, rebase: () => void): void {
  const isNoted = !dryRun && existsSync(join(repo, '.git')) && leaveNote(repo);
  try {
    rebase();
  } catch (err) {
    if (isNoted) dropNote(repo);
    throw err;
  }
}

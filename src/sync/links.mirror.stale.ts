/** What the native Windows pre-pull mirror must not copy into the sync repo, and when to skip. */

import { errorText } from '../core/error-text.ts';
import { warn } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { planFiles } from './synced-files.ts';
import { type SyncedRoot } from './synced-roots.ts';
import { readSynced, type SyncedState } from './synced-state.ts';

/** The warning for shared config the pre-pull pass could not compare, and so did not capture. */
function warnNotCompared(what: string, err: unknown, dryRun: boolean): void {
  const outcome = dryRun
    ? 'would not be captured into shared/'
    : 'was not captured into shared/ this run';
  warn(`${what} ${outcome}: ${escapeUnsafe(errorText(err))}`);
}

/**
 * Local files this machine did not change since its last sync while the sync repo's copy changed
 * or is gone, by `looseKey`, plus the files such a `.gitignore` keeps private. Copying them would
 * put old content back, or publish the private ones. `undefined`, with a warning,
 * when that cannot be told: the pull backs up a local edit before it replaces it, while a blind
 * copy could publish old content.
 */
export function staleFiles(
  name: string,
  root: SyncedRoot,
  synced: SyncedState,
  dryRun: boolean,
): Set<string> | undefined {
  try {
    const { rows, left, held } = planFiles(root, synced);
    // Left out here, the pull would take a file for one that another machine deleted.
    const own = new Set(rows.filter((r) => r.isMaybeOwn).map((r) => r.rel));
    return new Set([...left.filter((rel) => !own.has(rel)), ...held].map(looseKey));
  } catch (err) {
    warnNotCompared(name, err, dryRun);
    return undefined;
  }
}

/** The state to compare with, or `undefined` with a warning when a pre-pull pass cannot read it. */
export function readForMirror(
  repo: string,
  overlay: boolean,
  dryRun: boolean,
): SyncedState | undefined {
  try {
    return readSynced(repo);
  } catch (err) {
    if (!overlay) throw err;
    warnNotCompared('shared config', err, dryRun);
    return undefined;
  }
}

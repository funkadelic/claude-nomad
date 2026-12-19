/** Keeps this machine's record of which skills and project `.claude` files were last in sync. */

import { lstatSync } from 'node:fs';

import { repoHome, syncedRecordPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { warn } from '../core/utils.ts';
import { claudeExtraRoot, eachExtrasTarget, loadValidatedExtras } from './extras/core.ts';
import { buildManifest, writeManifest, type ManifestEntry } from './manifest.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { skillsRoot } from './skills-sync.ts';
import { planFiles, recordKey, type SyncedRoot } from './synced-files.ts';
import { readSynced, SYNCED_RECORD_KIND } from './synced-state.ts';

/** Every synced folder of this machine. */
function syncedRoots(): SyncedRoot[] {
  const extras = loadValidatedExtras({});
  const targets = extras === null ? [] : [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })];
  return [
    skillsRoot(),
    ...targets
      .filter((t) => t.dirname === '.claude')
      .map((t) => claudeExtraRoot(t.logical, t.localRoot)),
  ];
}

/**
 * Record which files are the same here and in the upstream commit. A file that differs keeps its
 * old entry, and one gone from both sides loses it. Call it only after a push reached the remote,
 * after a push with nothing to send, or after a pull was applied. A failure warns and never throws.
 */
export function recordSynced(): void {
  try {
    const state = readSynced(repoHome());
    if (state.firstCommit === '') return;
    const files: Record<string, ManifestEntry> = {};
    for (const row of syncedRoots().flatMap((root) => planFiles(root, state).rows)) {
      const key = recordKey(row);
      if (row.verdict === 'same') {
        const st = lstatSync(row.abs);
        files[key] = { size: st.size, mtime: st.mtimeMs, hash: row.theirs! };
      } else if (row.base !== undefined) {
        files[key] = state.record[key]!;
      }
    }
    writeManifest(syncedRecordPath(), buildManifest(files, SYNCED_RECORD_KIND, state.firstCommit));
  } catch (err) {
    warn(
      `could not update the record of synced files (${escapeUnsafe(errorText(err))}), so the next push may name or keep more files than it needs to`,
    );
  }
}

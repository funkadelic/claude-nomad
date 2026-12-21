/** Keeps this machine's record of which synced files were last the same here and in the sync repo. */

import { lstatSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import {
  allSharedLinks,
  backupBase,
  repoHome,
  syncedRecordPath,
  type PathMap,
} from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { backupBeforeWrite, backupExtrasWrite } from '../core/utils.fs.ts';
import { log, warn } from '../core/utils.ts';
import { claudeExtraRoot, eachExtrasTarget, loadValidatedExtras } from './extras/core.ts';
import { sharedNameRoot } from './links.mirror.ts';
import { buildManifest, writeManifest, type ManifestEntry } from './manifest.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { skillsRoot } from './skills-sync.ts';
import { fileCount, nameList } from './synced-apply.ts';
import { planFiles, recordKey, type SyncedRoot, type SyncedRow } from './synced-files.ts';
import { findPrivate, keptPaths, noteKept, planKept } from './synced-private.ts';
import { readSynced, SYNCED_RECORD_KIND, uncommitted, type SyncedState } from './synced-state.ts';

/** One synced folder, and how a pull removes files from it that another machine deleted. */
type Recorded = {
  root: SyncedRoot;
  /** Save a file before it is removed. Absent: a pull never removes files here. */
  backup?: (path: string, ts: string) => void;
  /** Remove a top-level entry only as a whole, as with a skill. */
  isWhole?: boolean;
};

/** Every synced folder of this machine. */
export function recordedRoots(map: PathMap | null): Recorded[] {
  const extras = loadValidatedExtras({});
  const targets = extras === null ? [] : [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })];
  const names =
    process.platform === 'win32' && map !== null ? allSharedLinks(map, { quiet: true }) : [];
  return [
    { root: skillsRoot(), backup: backupBeforeWrite, isWhole: true },
    ...targets
      .filter((t) => t.dirname === '.claude')
      .map(({ logical, localRoot }) => ({
        root: claudeExtraRoot(logical, localRoot),
        backup: (path: string, ts: string) => backupExtrasWrite(path, ts, localRoot),
      })),
    ...names.map((name) => ({ root: sharedNameRoot(name) })),
  ];
}

/** Top-level entry a relative path is in. */
const topOf = (row: SyncedRow): string => row.rel.split(sep)[0];

/**
 * Remove the unchanged files another machine deleted, each backed up first, and name them.
 * The other pull steps miss these when a push already took the deletion in.
 *
 * @param isGone - Whether a row is such a file.
 */
function removeGone(
  { root, backup, isWhole }: Recorded,
  rows: SyncedRow[],
  isGone: (row: SyncedRow) => boolean,
  ts: string,
  state: SyncedState,
): void {
  if (backup === undefined || !rows.some(isGone)) return;
  const priv = findPrivate(root, state);
  const fresh = rows.filter((r) => isWhole === true && r.isLocal && r.theirs === undefined);
  // A file git would not commit, such as `.DS_Store`, is no reason to keep a skill.
  const dropped = uncommitted(
    state.repo,
    fresh.filter((r) => r.base === undefined),
  );
  const stays = (r: SyncedRow): boolean =>
    r.isLocal && !isGone(r) && !priv.files.has(r.rel) && !dropped.has(r);
  const whole = new Set(isWhole === true ? rows.filter(stays).map(topOf) : []);
  const leaving = new Set(
    rows.filter((r) => isGone(r) && !whole.has(topOf(r))).map(({ rel }) => rel),
  );
  const kept = planKept(root, state, (rel) => leaving.has(rel), priv);
  noteKept(root, state, kept);
  const { files } = keptPaths(kept);
  const gone = rows.filter((r) => leaving.has(r.rel) && !files.has(r.rel));
  if (gone.length === 0) return;
  for (const { abs } of gone) backup(abs, ts);
  for (const { abs } of gone) rmSync(abs, { force: true });
  for (const top of new Set(gone.map(topOf))) {
    const dir = join(root.local, top);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(dir);
  }
  log(
    `removed ${fileCount(gone.length)} another machine deleted: ${nameList(gone.map((r) => r.abs))}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}`,
  );
}

/**
 * Record which files are the same here and in the upstream commit. A file that differs keeps its
 * old entry, and one gone from both sides loses it. One deleted here that stays in the sync repo is
 * marked: the next push must not take it for a new deletion, but if the old copy comes back, it has
 * to be known as old. Call it only after a push reached the remote, after a push with nothing to
 * send, or after a pull was applied. A failure warns and never throws.
 *
 * @param map - Parsed `path-map.json`, for the shared names native Windows copies.
 * @param pull - A pull's backup timestamp and state; only then are files another machine deleted
 *   removed here.
 */
export function recordSynced(
  map: PathMap | null,
  pull?: { ts: string; synced: SyncedState },
): void {
  try {
    const state = pull?.synced ?? readSynced(repoHome());
    if (state.firstCommit === '') return;
    const folders = recordedRoots(map);
    const rowsOf = (): SyncedRow[][] => folders.map(({ root }) => planFiles(root, state).rows);
    let rows = rowsOf();
    if (pull !== undefined) {
      // A project over the home folder also covers `~/.claude/skills`, and may still have the file.
      const held = new Set(
        rows
          .flat()
          .filter((r) => r.theirs !== undefined)
          .map((r) => r.abs),
      );
      const isGone = (r: SyncedRow): boolean =>
        r.verdict === 'leave' && r.theirs === undefined && !held.has(r.abs);
      folders.forEach((folder, i) => removeGone(folder, rows[i], isGone, pull.ts, state));
      rows = rowsOf();
    }
    const files: Record<string, ManifestEntry> = {};
    for (const row of rows.flat()) {
      const key = recordKey(row);
      if (row.verdict === 'same') {
        const st = lstatSync(row.abs);
        files[key] = { size: st.size, mtime: st.mtimeMs, hash: row.theirs! };
      } else if (row.base !== undefined) {
        const last = state.record![key]!;
        files[key] = row.verdict === 'keep' ? { ...last, isKept: true } : last;
      }
    }
    writeManifest(syncedRecordPath(), buildManifest(files, SYNCED_RECORD_KIND, state.firstCommit));
  } catch (err) {
    warn(
      `could not update the record of synced files (${escapeUnsafe(errorText(err))}), so the next push may name or keep more files than it needs to`,
    );
  }
}

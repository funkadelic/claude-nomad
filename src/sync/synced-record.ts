/** Keeps this machine's record of which synced files were last the same here and in the sync repo. */

import { existsSync, lstatSync, rmSync } from 'node:fs';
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
import {
  claudeExtraRoot,
  eachExtrasTarget,
  isSyncedCopy,
  loadValidatedExtras,
} from './extras/core.ts';
import { extrasEntries } from './extras/replaced.ts';
import { leadsTo } from './extras/root-file.ts';
import { sharedNameRoot } from './links.mirror.ts';
import { buildManifest, writeManifest, type ManifestEntry } from './manifest.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { skillsRoot } from './skills-sync.ts';
import { fileCount, nameList } from './synced-report.ts';
import { ABSENT, contentOf, isCache, UNKNOWN, type SyncedRow } from './synced-decide.ts';
import { planFiles } from './synced-files.ts';
import {
  folderKey,
  isIn,
  recordKey,
  relOnDisk,
  repoPathOf,
  treeFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { findPrivate, keptPaths, noteKept, planKept } from './synced-private.ts';
import { readRecord, readSynced, SYNCED_RECORD_KIND, type SyncedState } from './synced-state.ts';

/** One synced folder, and how a pull removes files from it that another machine deleted. */
type Recorded = {
  root: SyncedRoot;
  /** Save a file before it is removed. Absent: a pull never removes files here. */
  backup?: (path: string, ts: string) => void;
};

/** Every synced folder of this machine. */
export function recordedRoots(map: PathMap | null): Recorded[] {
  const extras = loadValidatedExtras({});
  const targets =
    extras === null
      ? []
      : [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })]
          .filter((t) => t.dirname === '.claude')
          .map((t) => ({ ...t, root: claudeExtraRoot(t.logical, t.localRoot, extras.map) }));
  const names =
    process.platform === 'win32' && map !== null ? allSharedLinks(map, { quiet: true }) : [];
  return [
    { root: skillsRoot(), backup: backupBeforeWrite },
    ...targets.map(({ root, localRoot }) => ({
      root,
      backup: (path: string, ts: string) => backupExtrasWrite(path, ts, localRoot),
    })),
    ...names.map((name) => ({ root: sharedNameRoot(name) })),
  ];
}

/**
 * Remove the unchanged files another machine deleted, each backed up first, and name them.
 * The other pull steps miss these when a push already took the deletion in.
 *
 * @param isGone - Whether a row is such a file.
 */
function removeGone(
  { root, backup }: Recorded,
  rows: SyncedRow[],
  isGone: (row: SyncedRow) => boolean,
  ts: string,
  state: SyncedState,
): void {
  if (backup === undefined || !rows.some(isGone)) return;
  const priv = findPrivate(root, state);
  const leaving = new Set(rows.filter(isGone).map((r) => relOnDisk(root, r)));
  const kept = planKept(root, state, (rel) => leaving.has(rel), priv);
  noteKept(root, state, kept);
  const { files } = keptPaths(kept);
  const gone = rows.filter((r) => isGone(r) && !files.has(relOnDisk(root, r)));
  if (gone.length === 0) return;
  for (const { abs } of gone) backup(abs, ts);
  for (const { abs } of gone) rmSync(abs, { force: true });
  for (const top of new Set(gone.map((r) => relOnDisk(root, r).split(sep)[0]))) {
    const dir = join(root.local, top);
    if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(dir);
  }
  log(
    `removed ${fileCount(gone.length)} another machine deleted: ${nameList(gone.map((r) => r.abs))}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}`,
  );
}

/** The record entry for one file after a push or pull, or `undefined` to have none. */
function entryOf(
  row: SyncedRow,
  state: SyncedState,
  {
    sent,
    isPull,
    isPartial,
    hasRecord,
  }: { sent: ReadonlySet<string>; isPull: boolean; isPartial: boolean; hasRecord: boolean },
): ManifestEntry | undefined {
  const { theirs, ids } = row;
  // Size and time are for the push manifest, which has the same format; nothing reads them here.
  const entry = (hash: string, mine?: string): ManifestEntry => ({
    size: 0,
    mtime: 0,
    hash,
    ...(mine !== undefined && { mine }),
  });
  // What push sent counts, not what is on disk by now: an edit made meanwhile is still to be sent.
  if (theirs !== undefined && (row.verdict === 'same' || sent.has(recordKey(row)))) {
    return entry(theirs);
  }
  // The pull would have put this file here, so that it is missing is no deletion made here.
  if (isPartial && ids.length === 0 && theirs !== undefined) return undefined;
  // A difference the pull left on purpose: its disk cannot store the exec bit, or private files
  // need the old .gitignore. One that was edited or added here is still to be sent.
  // Without a record of the folder that cannot be told, but for skills, where `isOld` says it.
  const isUnknown = !hasRecord && row.isOld === undefined && theirs !== undefined;
  const isSynced = row.mine === undefined ? isUnknown : ids.includes(row.mine);
  const isKeptRule = isSynced && state.keptIgnores.has(row.abs);
  // Where a pull failed, a mode may also be changed here, but not on a file it brought new content for.
  const isMode =
    ids.some((id) => contentOf(id) === contentOf(theirs)) &&
    (!isPartial || contentOf(theirs) !== contentOf(row.base));
  if (isPull && ids.length > 0 && (isMode || isKeptRule)) {
    return entry(theirs ?? ABSENT, ids[0]);
  }
  if (row.mine !== undefined) {
    return entry(row.base ?? ABSENT, row.mine === row.base ? undefined : row.mine);
  }
  return row.verdict === 'leave' && row.isOld === true ? entry(UNKNOWN, ids[0]) : undefined;
}

/** What `recordSynced` was called after. */
export type After = {
  /** A pull's backup timestamp: files another machine deleted are removed here. */
  ts?: string;
  /** The state that push or pull worked with. */
  synced?: SyncedState;
  /** Record only this folder, and keep the rest of the record as it is. */
  only?: SyncedRoot;
};

/** Whether nothing, or a link, is where the folder should be. */
function isAway(root: SyncedRoot): boolean {
  const st = lstatSync(root.local, { throwIfNoEntry: false });
  return st === undefined || st.isSymbolicLink();
}

/** The entry for a file seen only through a link to the sync repo's own copy. */
const linkedEntry = (theirs: string): ManifestEntry => ({
  size: 0,
  mtime: 0,
  hash: theirs,
  linked: true,
});

/** Entries for a folder that is the sync repo's own copy: what is there is what is upstream. */
function linkedEntries(root: SyncedRoot, state: SyncedState): Record<string, ManifestEntry> {
  const known = treeFiles(root, state).filter((rel) => !root.isExcluded(rel));
  const files = known.map((rel): [string, ManifestEntry] => {
    const repoPath = repoPathOf(root, rel);
    const key = recordKey({ repoPath, abs: join(root.local, rel) });
    return [key, linkedEntry(state.theirs.get(repoPath)!)];
  });
  return { [folderKey(root)]: { size: 0, mtime: 0, hash: ABSENT }, ...Object.fromEntries(files) };
}

/**
 * Entries to keep: of folders that are away, or that are not recorded this time. Those of a link to
 * the sync repo's own copy are marked as `linked`.
 *
 * @param only - The folders recorded this time, when others may have entries too.
 */
function oldEntries(
  state: SyncedState,
  away: Recorded[],
  only?: Recorded[],
): Record<string, ManifestEntry> {
  const isKept = (key: string): boolean =>
    away.some(({ root }) => isIn(root, key)) ||
    (only !== undefined && !only.some(({ root }) => isIn(root, key)));
  const live = away.filter(({ root }) => leadsTo(root.local, join(state.repo, root.repo)));
  // Entries come from a file anybody can edit; `planFiles` skips those of the wrong type. Read anew,
  // as a pull records one folder after the other with the same state.
  return Object.fromEntries(
    Object.entries(readRecord(state.firstCommit) ?? {})
      .filter((e): e is [string, ManifestEntry] => Boolean(e[1]) && isKept(e[0]))
      .map(([key, entry]) => [
        key,
        live.some(({ root }) => isIn(root, key)) ? { ...entry, linked: true } : entry,
      ]),
  );
}

/**
 * Record what each file was here and in the upstream commit at this sync. A file that differs keeps
 * its old entry, and one gone from both sides loses it. A folder that is missing here, or a link,
 * keeps all of its entries, as it may come back. Call it only after a push reached the remote, after
 * a push with nothing to send, or after a pull was applied. Without a path-map.json only the
 * folders known without it are recorded, and the rest of the record stays. A failure warns and never
 * throws.
 *
 * @param map - Parsed `path-map.json`, for the shared names native Windows copies.
 */
export function recordSynced(map: PathMap | null, { ts, synced, only }: After = {}): void {
  try {
    const isPull = ts !== undefined || only !== undefined;
    const state = isPull && synced !== undefined ? synced : readSynced(repoHome());
    if (state.firstCommit === '') return;
    const [away, here] = [true, false].map((is) =>
      (only === undefined ? recordedRoots(map) : [{ root: only }]).filter(
        ({ root }) => isAway(root) === is,
      ),
    );
    const linked = here.filter(({ root }) => isSyncedCopy(root, state.repo));
    const folders = here.filter((folder) => !linked.includes(folder));
    const plans = folders.map(({ root }) => planFiles(root, state));
    const rowsOf = (): SyncedRow[][] => folders.map(({ root }) => planFiles(root, state).rows);
    let rows = plans.map((plan) => plan.rows);
    if (ts !== undefined) {
      // Two projects can cover one folder, and the other may still have the file.
      const held = new Set(
        rows
          .flatMap((own, i) => own.filter((r) => !folders[i].root.isOwned(r.rel)))
          .filter((r) => r.theirs !== undefined)
          .map((r) => r.abs),
      );
      const isGone = (r: SyncedRow): boolean =>
        r.verdict === 'leave' &&
        r.theirs === undefined &&
        (r.mine !== undefined || isCache(r.rel)) &&
        !held.has(r.abs);
      folders.forEach((folder, i) => removeGone(folder, rows[i], isGone, ts, state));
      rows = rowsOf();
    }
    const after = { sent: synced?.sent ?? new Set<string>(), isPull };
    // Without a map the project folders are unknown, and their entries would be lost.
    const isSome = only !== undefined || !existsSync(join(state.repo, 'path-map.json'));
    const files = oldEntries(state, away, isSome ? here : undefined);
    for (const { root } of linked) Object.assign(files, linkedEntries(root, state));
    // One folder of its own leaves the entries of the others as they are.
    if (only === undefined) Object.assign(files, extrasEntries(state));
    folders.forEach(({ root }, i) => {
      const hasRecord = state.record?.[folderKey(root)] !== undefined;
      const isPartial = state.partial.has(folderKey(root));
      files[folderKey(root)] = { size: 0, mtime: 0, hash: ABSENT };
      // Push has named the files of an emptied folder. Forgotten, they stay without a word.
      if (!isPull && plans[i].emptied > 0) return;
      for (const row of rows[i]) {
        // One that is still missing after the link is gone was not in the folder itself since. What it
        // had before the link tells an old copy put back later from an edit.
        const isUnseen = row.theirs !== undefined && row.linked !== undefined;
        const entry = isUnseen
          ? row.linked
          : entryOf(row, state, { ...after, hasRecord, isPartial });
        if (entry !== undefined) files[recordKey(row)] = entry;
      }
    });
    writeManifest(syncedRecordPath(), buildManifest(files, SYNCED_RECORD_KIND, state.firstCommit));
  } catch (err) {
    warn(
      `could not update the record of synced files (${escapeUnsafe(errorText(err))}), so the next push may name or keep more files than it needs to`,
    );
  }
}

/**
 * Run the pull step that fills one folder, and record right away what it applied, also when it fails
 * halfway. Otherwise the next push would take an applied file for one changed here.
 *
 * @param root - The folder `apply` copies into.
 * @param synced - The state the pull works with.
 * @param apply - The step. What it throws goes on to the caller.
 */
export function recordApplied(root: SyncedRoot, synced: SyncedState, apply: () => void): void {
  // Noted in the state, as on native Windows the pull goes on and records this folder again.
  synced.partial.add(folderKey(root));
  try {
    apply();
    synced.partial.delete(folderKey(root));
  } finally {
    recordSynced(null, { synced, only: root });
  }
}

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
  planningRoots,
} from './extras/core.ts';
import { attempt, extrasEntries } from './extras/replaced.ts';
import { leadsTo } from './extras/root-file.ts';
import { sharedNameRoot } from './links.mirror.ts';
import {
  buildManifest,
  readManifest,
  writeManifest,
  type Manifest,
  type ManifestEntry,
} from './manifest.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { skillsRoot } from './skills-sync.ts';
import { fileCount, nameList } from './synced-report.ts';
import {
  ABSENT,
  contentOf,
  isCache,
  isChangedHere,
  UNKNOWN,
  type SyncedRow,
} from './synced-decide.ts';
import { planFiles } from './synced-files.ts';
import {
  folderKey,
  isIn,
  recordKey,
  relOnDisk,
  repoPathOf,
  skillOf,
  treeFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { asKept, isEdit } from './synced-pulled.ts';
import { lostEntries, restoreRules } from './synced-lost.ts';
import { findPrivate, keptPaths, noteKept, planKept } from './synced-private.ts';
import {
  filteredPaths,
  isRecordDamaged,
  marksIn,
  readRecord,
  readSynced,
  SYNCED_RECORD_KIND,
  type Mark,
  type SyncedState,
} from './synced-state.ts';
import { markOf, markUnfinished, startStep } from './synced-unfinished.ts';

/** One synced folder, and how a pull removes files from it that another machine deleted. */
type Recorded = {
  root: SyncedRoot;
  /** Save a file before it is removed. Absent: a pull never removes files here. */
  backup?: (path: string, ts: string) => void;
};

/** Whether `rel` is a cache file of a skill. One next to the skills is nobody's. */
const isCacheInSkill = (root: SyncedRoot, rel: string): boolean =>
  isCache(rel) && skillOf(root, rel, false) !== rel;

/** The entry for the skills folder itself, with the files a git filter changes. */
function skillsEntry(state: SyncedState, rows: SyncedRow[]): ManifestEntry {
  const paths = rows.map((r) => r.repoPath);
  // If git cannot tell, it can be any of them.
  const filtered = attempt(() => [...filteredPaths(state, paths)], paths);
  return { size: 0, mtime: 0, hash: ABSENT, ...(filtered.length > 0 && { filtered }) };
}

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
    merged,
    isPull,
    hasRecord,
  }: {
    sent: ReadonlySet<string>;
    merged?: ReadonlySet<string>;
    isPull: boolean;
    hasRecord: boolean;
  },
): ManifestEntry | undefined {
  const { theirs, ids } = row;
  // Size and time are for the push manifest, which has the same format; nothing reads them here.
  const entry = (hash: string, mine?: string): ManifestEntry => ({
    size: 0,
    mtime: 0,
    hash,
    ...(mine !== undefined && { mine }),
  });
  // Our change went out with another machine's in one version. This one is an old copy of that.
  if (merged?.has(row.repoPath) === true && row.verdict !== 'same' && ids.length > 0) {
    return entry(theirs ?? ABSENT, ids[0]);
  }
  // What push sent counts, not what is on disk by now: an edit made meanwhile is still to be sent.
  if (theirs !== undefined && (row.verdict === 'same' || sent.has(recordKey(row)))) {
    return entry(theirs);
  }
  // A difference the pull left on purpose: its disk cannot store the exec bit, or private files
  // need the old .gitignore. One that was edited or added here is still to be sent.
  // Without a record of the folder that cannot be told, but for skills, where `isOld` says it.
  const isUnknown = !hasRecord && row.isOld === undefined && theirs !== undefined;
  const isSynced = row.mine === undefined ? isUnknown : ids.includes(row.mine);
  const isKeptRule = isSynced && state.keptIgnores.has(row.abs);
  const isMode = ids.some((id) => contentOf(id) === contentOf(theirs));
  if (ids.length > 0 && ((isPull && isMode) || isKeptRule)) {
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
  /** Whether the pull step for `only` failed, so that the folder keeps its mark. */
  isStopped?: boolean;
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
 * Entries to keep: of folders that are away or that this pull did not finish, and of those not
 * recorded this time. Those of a link to the sync repo's own copy are marked as `linked`.
 *
 * @param done - The folders recorded this time.
 * @param isSome - Whether others may have entries too.
 */
function oldEntries(
  old: Manifest | undefined,
  away: Recorded[],
  done: Recorded[],
  isSome: boolean,
): Record<string, ManifestEntry> {
  const isAmong = (list: Recorded[], key: string): boolean =>
    list.some(({ root }) => isIn(root, key));
  const live = away.filter(({ root }) => leadsTo(root.local, join(repoHome(), root.repo)));
  // Entries come from a file anybody can edit; `planFiles` skips those of the wrong type.
  return Object.fromEntries(
    Object.entries(old?.files ?? {})
      .filter(([key]) => isAmong(away, key) || (isSome && !isAmong(done, key)))
      .map(([key, entry]) => [key, isAmong(live, key) ? { ...entry, linked: true } : entry]),
  );
}

/**
 * The marks to save. A finished pull step drops its own, a finished pull all but those of steps that
 * failed and of folders it does not know, and anything else none.
 */
function marksLeft(
  old: Manifest | undefined,
  state: SyncedState,
  folders: Recorded[],
  { ts, only, isStopped }: After,
): Record<string, Mark> {
  const marks = [...marksIn(old)];
  if (only !== undefined && isStopped !== true) {
    return Object.fromEntries(marks.filter(([key]) => key !== folderKey(only)));
  }
  if (ts !== undefined) {
    const isLeft = ([key]: [string, Mark]): boolean => {
      const step = state.steps.get(key);
      return step !== 'marked' && step !== 'done';
    };
    // A project that is not mapped here just now loses its entries, but may be mapped again.
    const forget = ([key, mark]: [string, Mark]): [string, Mark] => [
      key,
      state.steps.has(key) ? mark : { ...mark, isFirst: true },
    ];
    return Object.fromEntries(marks.filter(isLeft).map(forget));
  }
  const own = folders.flatMap(({ root }): [string, Mark][] => {
    const mark = markOf(root, state);
    return mark === undefined ? [] : [[folderKey(root), mark]];
  });
  return Object.fromEntries([...marks, ...own]);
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
 * @returns Whether that worked.
 */
export function recordSynced(
  map: PathMap | null,
  { ts, synced, only, isStopped }: After = {},
): boolean {
  try {
    const isPull = (ts !== undefined || only !== undefined) && isStopped !== true;
    const state = isPull && synced !== undefined ? synced : readSynced(repoHome());
    if (state.firstCommit === '') return true;
    // A step that failed can have kept some before it did.
    for (const [path, count] of synced?.keptIgnores ?? []) state.keptIgnores.set(path, count);
    const [away, here] = [true, false].map((is) =>
      (only === undefined ? recordedRoots(map) : [{ root: only }]).filter(
        ({ root }) => (isAway(root) || state.steps.get(folderKey(root)) === 'started') === is,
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
      // A stopped pull left these skills incomplete, and they have edits that are only here.
      const edited = plans.map(
        ({ dropped }, i) =>
          new Set(dropped.flat().map((rel) => skillOf(folders[i].root, rel, false))),
      );
      // Push would send these again as part of the skill, as a file next to them was kept.
      const skillIn = (r: SyncedRow): string =>
        /^shared\/skills\/[^/]+/.exec(r.repoPath)?.[0] ?? r.repoPath;
      const inUse = new Set(
        rows
          .flat()
          .filter((r) => r.theirs !== undefined)
          .map(skillIn),
      );
      const isNextToKept = (r: SyncedRow): boolean => inUse.has(skillIn(r)) && !isChangedHere(r);
      const isGone = (r: SyncedRow, i: number): boolean =>
        (r.verdict === 'leave' || isNextToKept(r)) &&
        r.theirs === undefined &&
        r.isMaybeOwn !== true &&
        !state.keptEdits.has(r.abs) &&
        (r.mine !== undefined || isCacheInSkill(folders[i].root, r.rel)) &&
        (r.isLost === true || !edited[i].has(skillOf(folders[i].root, r.rel, false))) &&
        !held.has(r.abs);
      folders.forEach((folder, i) =>
        removeGone(folder, rows[i], (row) => isGone(row, i), ts, state),
      );
      rows = rowsOf();
    }
    const after = {
      sent: synced?.sent ?? new Set<string>(),
      merged: isPull ? undefined : synced?.merged,
      isPull,
    };
    // Without a map the project folders are unknown, and their entries would be lost.
    const isSome = only !== undefined || !existsSync(join(state.repo, 'path-map.json'));
    if (isRecordDamaged()) throw new Error('nomad cannot read it');
    // Read anew, as a pull records one folder after the other with the same state.
    const old = readRecord(state.firstCommit);
    const files = oldEntries(old, away, here, isSome);
    for (const { root } of linked) Object.assign(files, linkedEntries(root, state));
    // One folder of its own leaves the entries of the others as they are.
    if (only === undefined) Object.assign(files, extrasEntries(state));
    folders.forEach(({ root }, i) => {
      const mark = markOf(root, state);
      // A push can have made a record of a folder no pull ever finished.
      const hasRecord = state.record?.[folderKey(root)] !== undefined && mark?.isFirst !== true;
      const isMarked = !isPull && mark !== undefined;
      files[folderKey(root)] =
        root.skills === '' ? skillsEntry(state, rows[i]) : { size: 0, mtime: 0, hash: ABSENT };
      Object.assign(files, lostEntries(root, state));
      // Push has named the files of an emptied folder. Forgotten, they stay without a word.
      if (!isPull && plans[i].emptied > 0) return;
      for (const read of rows[i]) {
        const row = isEdit(state, read) ? asKept(read) : read;
        const key = recordKey(row);
        // One that is still missing after the link is gone was not in the folder itself since. What it
        // had before the link tells an old copy put back later from an edit.
        const entry =
          row.linked ??
          (row.isUndecided ? old?.files[key] : entryOf(row, state, { ...after, hasRecord }));
        if (entry === undefined) continue;
        const isSettled = isMarked && row.isUndecided !== true;
        files[key] = isSettled ? { ...entry, settled: true } : entry;
      }
    });
    const record = buildManifest(files, SYNCED_RECORD_KIND, state.firstCommit);
    const unfinished = marksLeft(old, state, folders, { ts, only, isStopped });
    const isClear = Object.keys(unfinished).length === 0;
    writeManifest(syncedRecordPath(), isClear ? record : { ...record, unfinished });
    return true;
  } catch (err) {
    warn(
      `could not update the record of synced files (${escapeUnsafe(errorText(err))}). Check the free disk space and the permissions of ${escapeUnsafe(syncedRecordPath())}, then run \`nomad pull\` before you push again. Otherwise the next push can replace newer files in the sync repo with older ones, or delete files there`,
    );
    return false;
  }
}

/** Why files stay as they are after `patchRecord` failed. */
export const recordProblem = (): string => `nomad cannot write its record in ${syncedRecordPath()}`;

/**
 * Change these entries of the record at once and leave the rest. Returns `false` when it cannot be
 * read or written; the caller must then leave the files as they are.
 *
 * @param entries - By `recordKey`. `undefined` takes one out.
 */
export function patchRecord(entries: Record<string, ManifestEntry | undefined>): boolean {
  try {
    const record = readManifest(syncedRecordPath());
    // Without a record there is no entry either, but one that cannot be read now may be good later.
    if (record === null) return !isRecordDamaged();
    if (Object.entries(entries).every(([key, e]) => e === undefined && !record.files[key])) {
      return true;
    }
    const files = Object.entries({ ...record.files, ...entries }).filter(
      (e): e is [string, ManifestEntry] => e[1] !== undefined,
    );
    writeManifest(syncedRecordPath(), { ...record, files: Object.fromEntries(files) });
    return true;
  } catch {
    return false;
  }
}

/** `restoreRules` for this machine's folders, but not for one that is the sync repo's own copy. */
export function restoreLost(map: PathMap | null, state: SyncedState, dryRun = false): void {
  const roots = recordedRoots(map).map(({ root }) => root);
  const own = roots.filter((root) => !isSyncedCopy(root, state.repo));
  restoreRules(own, state, dryRun);
}

/**
 * Mark the folders a pull can copy into, before it changes the first one: push must not take old
 * files in those it did not reach for changes made here. A new `.planning` mark waits for its copy.
 *
 * @param map - Parsed `path-map.json`, for the shared names native Windows copies.
 */
export function markAll(map: PathMap | null, synced: SyncedState): void {
  // In a marked one, a pull undoes a file that was shortened here.
  const planning = planningRoots().filter((root) => synced.unfinished.has(folderKey(root)));
  markUnfinished([...recordedRoots(map).map(({ root }) => root), ...planning], synced);
}

/**
 * Run the pull step that fills one folder, and record right away what it applied. The folder stays
 * marked when the step fails or nomad is killed, so that push does not take its work for edits.
 *
 * @param root - The folder `apply` copies into.
 * @param synced - The state the pull works with.
 * @param apply - The step. What it throws goes on to the caller.
 */
export function recordApplied(root: SyncedRoot, synced: SyncedState, apply: () => void): void {
  startStep(root, synced);
  try {
    apply();
  } catch (err) {
    // What is here now is known, so a later change to it is one made here.
    recordSynced(null, { synced, only: root, isStopped: true });
    throw err;
  }
  synced.steps.set(folderKey(root), 'done');
  recordSynced(null, { synced, only: root });
}

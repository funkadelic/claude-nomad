/** Keeps this machine's record of which synced files were last the same here and in the sync repo. */

import { existsSync, lstatSync, realpathSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import {
  allSharedLinks,
  backupBase,
  repoHome,
  syncedRecordPath,
  type PathMap,
} from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence } from '../core/fs-presence.ts';
import { backupBeforeWrite, backupExtrasWrite, backupRepoWrite } from '../core/utils.fs.ts';
import { readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureRaw, log, warn } from '../core/utils.ts';
import { claudeExtraRoot, eachExtrasTarget, loadValidatedExtras } from './extras/core.ts';
import { sharedNameRoot } from './links.mirror.ts';
import { buildManifest, writeManifest, type ManifestEntry } from './manifest.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { skillsRoot } from './skills-sync.ts';
import { fileCount, nameList } from './synced-apply.ts';
import { planFiles, recordKey, type SyncedRoot, type SyncedRow } from './synced-files.ts';
import { findPrivate, keptPaths, noteKept, planKept } from './synced-private.ts';
import { readSynced, SYNCED_RECORD_KIND, type SyncedState } from './synced-state.ts';

/** One synced folder, and how a pull removes files from it that another machine deleted. */
type Recorded = {
  root: SyncedRoot;
  /** Save a file before it is removed. Absent: a pull never removes files here. */
  backup?: (path: string, ts: string) => void;
  /** Remove a top-level entry only as a whole, as with a skill. */
  isWhole?: boolean;
};

/** Every synced folder of this machine. */
function recordedRoots(map: PathMap | null): Recorded[] {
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

/** The synced folders before a rebase. It may be what repairs a damaged path-map.json, so go on. */
function rootsBeforeRebase(repo: string): SyncedRoot[] {
  try {
    const path = join(repo, 'path-map.json');
    return recordedRoots(existsSync(path) ? readPathMap(path) : null).map(({ root }) => root);
  } catch {
    return [skillsRoot()];
  }
}

/** Whether both paths lead to one file, as where a local folder is a link into the sync repo. */
function isSameFile(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

/**
 * Remove the copies of private files from the sync repo folder: those a `.gitignore` there hides.
 * Older versions left them on every push, and the native Windows mirror makes them before a pull.
 * Call it right before a rebase, also on a dry run: once the rebase brings another `.gitignore`,
 * such a copy looks like any new file, and would be pulled or sent.
 *
 * @param ts - Backup timestamp, for copies of files that are no longer on this machine.
 */
export function dropHiddenCopies(repo: string, ts: string): void {
  if (!existsSync(join(repo, '.git'))) return;
  const roots = rootsBeforeRebase(repo).filter((root) => existsSync(join(repo, root.repo)));
  if (roots.length === 0) return;
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-per-directory=.gitignore'];
  let hidden: string[];
  try {
    const folders = roots.map((root) => root.repo);
    hidden = gitCaptureRaw(['--literal-pathspecs', ...list, '--', ...folders], repo).split('\0');
  } catch {
    return die(
      `could not look for copies of private files in the sync repo. Check it with \`git -C ${shQuotePrintable(repo)} status\`, then try again.`,
    );
  }
  const saved: string[] = [];
  for (const root of roots) {
    const localOf = (path: string): string => join(root.local, path.slice(root.repo.length + 1));
    const copies = hidden
      .filter((path) => path.startsWith(`${root.repo}/`))
      .filter((path) => !isSameFile(join(repo, path), localOf(path)));
    for (const path of copies) {
      const copy = join(repo, path);
      if (['absent', 'unknown'].includes(classifyPresence(localOf(path)))) {
        backupRepoWrite(copy, ts, repo);
        saved.push(path);
      }
      rmSync(copy, { force: true });
    }
    if (copies.length > 0) pruneEmptyDirs(join(repo, root.repo));
  }
  if (saved.length === 0) return;
  log(
    `removed ${fileCount(saved.length)} from the sync repo folder that a .gitignore hides and that this machine no longer has: ${nameList(saved)}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
  );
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
  const stays = (r: SyncedRow): boolean => r.isLocal && !isGone(r) && !priv.files.has(r.rel);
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
 * old entry, and one gone from both sides loses it. Call it only after a push reached the remote,
 * after a push with nothing to send, or after a pull was applied. A failure warns and never throws.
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
        files[key] = state.record![key]!;
      }
    }
    writeManifest(syncedRecordPath(), buildManifest(files, SYNCED_RECORD_KIND, state.firstCommit));
  } catch (err) {
    warn(
      `could not update the record of synced files (${escapeUnsafe(errorText(err))}), so the next push may name or keep more files than it needs to`,
    );
  }
}

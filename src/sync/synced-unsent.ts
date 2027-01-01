/** Finds the changes made here and never sent in one synced folder: a pull keeps or names them. */

import { basename, join, sep } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { die } from '../core/utils.ts';
import { attempt, wereSynced } from './extras/replaced.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { contentOf, isCache, isChangedHere, UNKNOWN, type SyncedRow } from './synced-decide.ts';
import { planFiles, type SyncedPlan } from './synced-files.ts';
import { historyOf, isHistoryKnown } from './synced-history.ts';
import {
  reportFromOthers,
  reportRemovals,
  reportReplaced,
  reportUnchecked,
} from './synced-report.ts';
import { folderKey, hasRealFolder, type SyncedRoot } from './synced-roots.ts';
import { filteredPaths, idsOnDisk, type SyncedState } from './synced-state.ts';
import { markOf } from './synced-unfinished.ts';

/**
 * Changes never sent (the changed files of each skill the pull removes, and all other files), and the
 * files only another machine changed.
 */
type Unsent = { skills: string[][]; files: SyncedRow[]; updated: SyncedRow[] };

/**
 * Whether the file is here as last synced, and the sync repo has another version of it. Where the
 * record has a version of this machine alone, that text was never synced.
 */
const isUpdate = (r: SyncedRow): boolean =>
  r.ids.length > 0 &&
  contentOf(r.mine) === contentOf(r.base) &&
  r.theirs !== undefined &&
  !r.ids.includes(r.theirs) &&
  !isChangedHere(r);

/** The files of one folder that only another machine changed. None when that cannot be told. */
export function updatedFiles(root: SyncedRoot, state: SyncedState): SyncedRow[] {
  if (state.isFailed || !hasRealFolder(root)) return [];
  return attempt(() => planFiles(root, state, true).rows.filter(isUpdate), []);
}

/**
 * The recorded blobs of `rows`, by repo path. Goes by the local path, as the record has another repo
 * path after a project was renamed in the sync repo.
 */
function recordedBlobs(state: SyncedState, rows: SyncedRow[]): [string, string][] {
  const repoPaths = new Map(rows.map((r) => [r.abs, r.repoPath]));
  return Object.entries(state.record ?? {}).flatMap(([key, entry]): [string, string][] => {
    const repoPath = repoPaths.get(key.split('\0')[1]);
    // `String`, as the record is a file that can be damaged.
    const blob = contentOf(String(entry?.mine ?? entry?.hash));
    return repoPath === undefined || blob === undefined ? [] : [[repoPath, blob]];
  });
}

/** Find what a pull may change, or `undefined` when that cannot be told. Never throws. */
export function findUnsent(root: SyncedRoot, state: SyncedState): Unsent | undefined {
  return attempt((): Unsent | undefined => {
    if (!hasRealFolder(root)) return { skills: [], files: [], updated: [] };
    if (state.isFailed) return undefined;
    const { rows, resent, added, dropped, ignored, linked } = planFiles(root, state, true);
    const skills = [...resent, ...added, ...dropped];
    const skip = new Set([...skills.flat(), ...ignored, ...linked]);
    const changed = rows.filter(
      (r) =>
        r.ids.length > 0 &&
        isChangedHere(r) &&
        !isCache(r.rel) &&
        !skip.has(r.rel) &&
        !state.announced.has(r.abs),
    );
    const old = wereSynced(state, changed, root.repo, recordedBlobs(state, changed));
    return {
      skills: skills.map((files) => editedFirst(rows, files).map((rel) => join(root.local, rel))),
      files: changed.filter((r) => !old.has(r.abs)),
      updated: rows.filter(isUpdate),
    };
  }, undefined);
}

/** Whether `rel` is a file of a Git repo inside the folder, which no push can send. */
const isInRepo = (rel: string): boolean => rel.toLowerCase().split(sep).includes('.git');

/** The files of a skill that goes, one the user edited first: only one of them is named. */
function editedFirst(rows: SyncedRow[], rels: string[]): string[] {
  const known = new Set(rows.filter((r) => r.mine !== undefined).map((r) => r.rel));
  const rank = (rel: string): number => (isInRepo(rel) ? 2 : Number(!known.has(rel)));
  return [...rels].sort((a, b) => rank(a) - rank(b));
}

/**
 * The files of the skills folder that seem edited or added here, and that a push can send: no link,
 * and nothing where the sync repo has a folder for the file, or the other way round. No .gitignore
 * while theirs is in use.
 *
 * @param filtered - The files git stored with other content at the last sync.
 */
function findEdits(
  state: SyncedState,
  { rows, dropped, ignored }: SyncedPlan,
  filtered: string[],
): SyncedRow[] {
  const skip = new Set([...dropped.flat(), ...ignored]);
  const theirs = new Set(rows.filter((r) => r.theirs !== undefined).map((r) => r.rel));
  const theirDirs = new Set([...theirs].flatMap(parentsOf));
  const isText = (r: SyncedRow): boolean =>
    r.ids.length > 0 &&
    !r.ids[0].startsWith('120000') &&
    !r.ids.some((id) => [r.mine, r.theirs].map(contentOf).includes(contentOf(id)));
  const edits = rows.filter(
    (r) =>
      r.verdict !== 'hold' &&
      isText(r) &&
      !isCache(r.rel) &&
      !isInRepo(r.rel) &&
      !skip.has(r.rel) &&
      !theirDirs.has(r.rel) &&
      !parentsOf(r.rel).some((dir) => theirs.has(dir)) &&
      (basename(r.rel) !== '.gitignore' || contentOf(r.theirs) === contentOf(r.mine)),
  );
  const paths = edits.map((r) => r.repoPath);
  const unsure = new Set([...filtered, ...filteredPaths(state, paths)]);
  return edits.filter((r) => !unsure.has(r.repoPath));
}

/** `keepUnsent` for a folder whose record can tell an edit. Throws when something cannot be read. */
function noteUnsent(
  root: SyncedRoot,
  state: SyncedState,
  record: NonNullable<SyncedState['record']>,
): void {
  const plan = planFiles(root, state, true);
  const nameOf = (rel: string): string => rel.split(sep)[0];
  const hidden = new Set(plan.hidden);
  const found = findEdits(state, plan, [record[folderKey(root)]?.filtered ?? []].flat());
  if (found.length > 0 && !isHistoryKnown(state)) return;
  // A text the sync repo once had can be an old copy, or an edit that was undone. With any line
  // endings, as the rule that converts them may be gone.
  const wasSynced = historyOf({ ...state, autocrlf: 'true' });
  const edits = found.filter((r) => !wasSynced(r));
  const repos = new Set(plan.rows.filter((r) => isInRepo(r.rel)).map((r) => nameOf(r.rel)));
  const alone = new Set([...plan.resent, ...plan.added].map((files) => nameOf(files[0])));
  const known = Object.keys(record);
  const had = new Set(plan.rows.filter((r) => r.mine !== undefined).map((r) => nameOf(r.rel)));
  const wasHere = (name: string): boolean =>
    had.has(name) ||
    ['/', '\0'].some((end) => known.some((k) => k.startsWith(`${root.repo}/${name}${end}`)));
  const gone = new Set([...alone].filter(wasHere));
  // Only an edit of a file that was synced makes a pull keep a skill that another machine deleted.
  const isReason = (r: SyncedRow): boolean =>
    r.mine !== undefined && !hidden.has(r.rel) && !repos.has(nameOf(r.rel));
  for (const r of edits.filter((r) => gone.has(nameOf(r.rel)) && isReason(r))) {
    state.keptSkills.set(nameOf(r.rel), r.abs);
  }
  for (const name of gone) if (!state.keptSkills.has(name)) state.goneSkills.add(name);
  const howFor = (r: SyncedRow): 'here' | 'both' | 'hidden' | 'skill' => {
    if (alone.has(nameOf(r.rel))) return 'skill';
    if (hidden.has(r.rel)) return 'hidden';
    return r.theirs === r.base && r.mine !== UNKNOWN ? 'here' : 'both';
  };
  for (const r of edits) {
    if (!state.goneSkills.has(nameOf(r.rel))) state.keptEdits.set(r.abs, howFor(r));
  }
  // The sync repo can still have a system file of such a skill, and the copy step would clear the rest.
  for (const r of plan.rows) {
    if (state.keptSkills.has(nameOf(r.rel))) state.keptEdits.set(r.abs, 'skill');
  }
}

/**
 * Note in `state` which files of the skills folder a pull keeps, as they were changed here and never
 * sent, and which skills that another machine deleted it keeps or removes. Notes none when nomad
 * cannot tell an edit from an old copy: `namingUnsent` then says what the pull replaced. Stops when
 * anything else cannot be read.
 */
export function keepUnsent(root: SyncedRoot, state: SyncedState): void {
  for (const notes of [state.keptEdits, state.keptSkills, state.goneSkills]) notes.clear();
  const { record } = state;
  // Only after a finished pull of this folder does the record tell an edit from an old copy.
  if (record?.[folderKey(root)] === undefined || markOf(root, state)?.isFirst === true) return;
  try {
    noteUnsent(root, state, record);
  } catch (err) {
    if (!isHistoryKnown(state)) return;
    die(
      `could not tell which files in ${escapeUnsafe(root.local)} you changed (${escapeUnsafe(errorText(err))}), so the pull stopped before it replaced any of them. Check the free disk space, the permissions there and that git works in ${escapeUnsafe(state.repo)}, then run the command again`,
    );
  }
}

/** Whether a change is no longer here, or `undefined` when that cannot be read. */
function isLost(root: SyncedRoot, state: SyncedState, r: SyncedRow): boolean | undefined {
  const isOther = (): boolean => idsOnDisk(state, [{ ...r, wanted: [] }])[0][0] !== r.ids[0];
  // A link or a file took the place of a folder above, wherever that link leads.
  const isBlocked = (): true | undefined =>
    obstruction(root.local, r.abs) === undefined ? undefined : true;
  return attempt(isOther, undefined) ?? attempt(isBlocked, undefined);
}

/** Name those of the changes that are no longer here. Never throws. */
function reportLost(
  root: SyncedRoot,
  state: SyncedState,
  { skills, files, updated }: Unsent,
  ts: string,
): void {
  const lost = files.map((r) => isLost(root, state, r));
  reportRemovals(skills, ts);
  reportReplaced(
    files.filter((_, i) => lost[i]).map((r) => r.abs),
    ts,
  );
  if (lost.includes(undefined)) reportUnchecked(root.local, ts);
  // Only for a project's `.claude`: a pull does not report such files in a skill.
  if (root.skills !== 'skills') return;
  const done = updated.filter((r) => isLost(root, state, r));
  reportFromOthers(
    done.map((r) => r.abs),
    [],
    ts,
  );
}

/**
 * Run the pull step `copy` for one folder, which has a backup by now. Then name the changes it
 * removed or replaced, or say that nobody can tell. Also when it failed, as no later pull can. What
 * it throws goes on to the caller.
 */
export function namingUnsent(
  root: SyncedRoot,
  state: SyncedState,
  ts: string,
  copy: () => void,
): void {
  const unsent = findUnsent(root, state);
  try {
    copy();
  } finally {
    if (unsent === undefined) reportUnchecked(root.local, ts);
    else reportLost(root, state, unsent, ts);
  }
}

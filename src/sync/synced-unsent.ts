/** Finds the changes made here and never sent in one synced folder: a pull keeps or names them. */

import { basename, join, sep } from 'node:path';

import { attempt, wereSynced } from './extras/replaced.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import {
  ABSENT,
  contentOf,
  isCache,
  isChangedHere,
  UNKNOWN,
  type SyncedRow,
} from './synced-decide.ts';
import { planFiles, type SyncedPlan } from './synced-files.ts';
import { historyOf } from './synced-history.ts';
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
      skills: skills.map((files) => files.map((rel) => join(root.local, rel))),
      files: changed.filter((r) => !old.has(r.abs)),
      updated: rows.filter(isUpdate),
    };
  }, undefined);
}

/** Whether the record tells an edit from an old copy: a pull finished this folder once. */
const hasRecord = (root: SyncedRoot, state: SyncedState): boolean =>
  state.record?.[folderKey(root)] !== undefined && markOf(root, state)?.isFirst !== true;

/** Whether `rel` is a file of a Git repo inside the folder, which no push can send. */
const isInRepo = (rel: string): boolean => rel.toLowerCase().split(sep).includes('.git');

/**
 * The files of the skills folder that were surely edited or added here, and that a push can send: no
 * link, and nothing where the sync repo has a folder for the file, or the other way round. Of two
 * changes, push sends no older synced text, and no .gitignore while theirs is in use.
 */
function findEdits(state: SyncedState, { rows, dropped, ignored }: SyncedPlan): SyncedRow[] {
  const skip = new Set([...dropped.flat(), ...ignored]);
  const theirs = new Set(rows.filter((r) => r.theirs !== undefined).map((r) => r.rel));
  const theirDirs = new Set([...theirs].flatMap(parentsOf));
  const wasSynced = historyOf(state);
  const isText = (r: SyncedRow): boolean =>
    r.ids.length > 0 &&
    !r.ids[0].startsWith('120000') &&
    !r.ids.some((id) => [r.mine, r.theirs].map(contentOf).includes(contentOf(id)));
  const isSendable = (r: SyncedRow): boolean =>
    basename(r.rel) === '.gitignore'
      ? contentOf(r.theirs) === contentOf(r.mine)
      : r.theirs === r.base || !wasSynced(r);
  const edits = rows.filter(
    (r) =>
      r.verdict !== 'hold' &&
      isText(r) &&
      !isCache(r.rel) &&
      !isInRepo(r.rel) &&
      !skip.has(r.rel) &&
      !theirDirs.has(r.rel) &&
      !parentsOf(r.rel).some((dir) => theirs.has(dir)) &&
      isSendable(r),
  );
  const filtered = filteredPaths(
    state,
    edits.map((r) => r.repoPath),
  );
  return edits.filter((r) => !filtered.has(r.repoPath));
}

/**
 * Note in `state` which files of the skills folder a pull keeps, as they were changed here and never
 * sent, and which skills that another machine deleted it keeps or removes. Notes none when that cannot
 * be told: `namingUnsent` then says what the pull replaced. Never throws.
 */
export function keepUnsent(root: SyncedRoot, state: SyncedState): void {
  attempt(() => {
    if (!hasRecord(root, state)) return;
    const plan = planFiles(root, state, true);
    const nameOf = (rel: string): string => rel.split(sep)[0];
    const hidden = new Set(plan.hidden);
    const edits = findEdits(state, plan);
    const repos = new Set(plan.rows.filter((r) => isInRepo(r.rel)).map((r) => nameOf(r.rel)));
    const alone = new Set([...plan.resent, ...plan.added].map((files) => nameOf(files[0])));
    const wasHere = (name: string): boolean =>
      Object.entries(state.record ?? {}).some(
        ([key, entry]) =>
          entry?.hash !== ABSENT &&
          ['/', '\0'].some((end) => key.startsWith(`${root.repo}/${name}${end}`)),
      );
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
  }, undefined);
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

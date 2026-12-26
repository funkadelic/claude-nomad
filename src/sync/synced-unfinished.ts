/**
 * Marks synced folders in the record while a pull copies into them. A mark that is still there means
 * that no pull finished since, so what it may have changed is no change made here. Pushes keep it.
 */

import { lstatSync } from 'node:fs';
import { join, sep } from 'node:path';

import { syncedRecordPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { gitProbe } from '../core/git-probe.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { die, warn } from '../core/utils.ts';
import { buildManifest, readManifest, writeManifest, type Manifest } from './manifest.ts';
import { looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { hasOlder, neverShared, withCommit } from './synced-commits.ts';
import { cutOffs } from './synced-cut.ts';
import { contentOf, decide, isCache, type SyncedRow, type Verdict } from './synced-decide.ts';
import { historyOf, pastBlobs } from './synced-history.ts';
import { dropNote } from './synced-note.ts';
import { folderKey, repoPathOf, skillOf, type SyncedRoot } from './synced-roots.ts';
import {
  hasNote,
  idsOnDisk,
  isRecordDamaged,
  lsTree,
  marksIn,
  SYNCED_RECORD_KIND,
  type Candidate,
  type Mark,
  type SyncedState,
} from './synced-state.ts';

/** The mark of a folder, or `undefined` when the last pull finished it. */
export function markOf(root: SyncedRoot, state: SyncedState): Mark | undefined {
  const key = folderKey(root);
  const own = state.unfinished.get(key);
  if (own !== undefined || !state.isUnsaved) return own;
  // No mark was saved, so a folder without a record may hold old files. .planning never has entries.
  const isPlanning = root.repo.endsWith('/.planning');
  const isKnown = isPlanning ? state.record !== undefined : state.record?.[key] !== undefined;
  return isKnown ? undefined : { commits: [''], isFirst: true };
}

/** Entries without what pushes said of the files, as the pull can change them again. */
const unsettled = (files: Manifest['files']): Manifest['files'] =>
  Object.fromEntries(
    Object.entries(files).map(([key, entry]) => [key, { ...entry, settled: undefined }]),
  );

/**
 * Write the record. One that is damaged is replaced, as writing to it keeps its permissions, and those
 * can be why nomad cannot read it. It stays until the new one is complete, since it may be good.
 */
function writeRecord(record: Manifest): void {
  const path = syncedRecordPath();
  if (!isRecordDamaged()) return writeManifest(path, record);
  const fresh = `${path}.new`;
  writeManifest(fresh, record);
  renameAtomicRetry(fresh, path);
}

/** Save the marks of `roots`, all in one write. */
function saveMarks(roots: SyncedRoot[], state: SyncedState): void {
  const old = readManifest(syncedRecordPath());
  const isUsable =
    old?.scannerVersion === SYNCED_RECORD_KIND &&
    (state.isFailed || old.configHash === state.firstCommit);
  if (!isUsable && state.firstCommit === '') return;
  const record = isUsable ? old : buildManifest({}, SYNCED_RECORD_KIND, state.firstCommit);
  const marks = marksIn(record);
  for (const root of roots) {
    const key = folderKey(root);
    const before = marks.get(key);
    marks.set(key, {
      // An earlier pull that was stopped here can have left files of its own commit.
      commits: withCommit(state.repo, before?.commits ?? [], state.commit),
      isFirst: before?.isFirst ?? record.files[key] === undefined,
    });
  }
  const files = unsettled(record.files);
  writeRecord({ ...record, files, unfinished: Object.fromEntries(marks) });
}

/** Stop a pull that could not save its marks. */
const stopUnsaved = (state: SyncedState, why: string): never =>
  die(
    `the pull stopped before it copied all of your synced files, because it could not save its record in ${escapeUnsafe(syncedRecordPath())} (${why}). Check the free disk space and the permissions there, then run \`nomad pull\` again` +
      (hasNote(state.repo) ? '' : '. Do not push before that: it could send old files'),
  );

/**
 * Mark folders before a pull copies into them; those this pull already marked are skipped.
 *
 * @param onUnsaved - What to do when the marks cannot be saved. Stops the pull when absent.
 */
export function markUnfinished(
  roots: SyncedRoot[],
  state: SyncedState,
  onUnsaved: (why: string) => void = (why) => stopUnsaved(state, why),
): void {
  const fresh = roots.filter((root) => !state.steps.has(folderKey(root)));
  if (fresh.length === 0) return;
  try {
    saveMarks(fresh, state);
  } catch (err) {
    onUnsaved(escapeUnsafe(errorText(err)));
    return;
  }
  for (const root of fresh) state.steps.set(folderKey(root), 'marked');
  // A pull that could not read the sync repo may have saved none.
  if (!state.isFailed) dropNote(state.repo);
}

/** Begin the pull step that fills one folder. Until it is `done`, the folder keeps its mark. */
export function startStep(
  root: SyncedRoot,
  state: SyncedState,
  onUnsaved?: (why: string) => void,
): void {
  markUnfinished([root], state, onUnsaved);
  state.steps.set(folderKey(root), 'started');
}

/**
 * `startStep` for a project's `.planning`, which goes on when the mark cannot be saved. The folders
 * before it are done, and the next pull no longer sees which files another machine deleted.
 */
export function startPlanning(root: SyncedRoot, state: SyncedState): void {
  startStep(root, state, (why) =>
    warn(
      `could not save the record of synced files in ${escapeUnsafe(syncedRecordPath())} (${why}). The pull goes on and copies into ${escapeUnsafe(root.local)}. Check the free disk space and the permissions of the record. If this pull stops before it is done, your next push can send old or cut-off files from that folder, or bring back files another machine deleted`,
    ),
  );
}

/** A local file, with the ids the sync repo has for it and those that stopped pulls brought. */
type Found = Candidate & { rel: string };

/** What stopped pulls may have brought into a folder. */
type Brought = {
  /** Git ids by repo path, one map for each commit. */
  trees: Map<string, string>[];
  /** Whether git still has every commit those pulls brought. */
  isComplete: boolean;
  /** Whether the upstream history has every commit the mark left out (`hasOlder`). */
  hasOlder: boolean;
  /** Whether no pull ever finished this folder. */
  isFirst: boolean;
  /** Whether the pull that runs now has finished it. */
  isDone: boolean;
};

/** The git ids those pulls had for a repo path. */
export const idsBrought = (brought: Brought | undefined, repoPath: string): string[] =>
  brought?.trees.flatMap((tree) => tree.get(repoPath) ?? []) ?? [];

/** What stopped pulls may have brought into a folder, or `undefined` when it has no mark. */
export function broughtInto(root: SyncedRoot, state: SyncedState): Brought | undefined {
  const mark = markOf(root, state);
  if (mark === undefined) return undefined;
  const trees: Map<string, string>[] = [];
  for (const commit of mark.commits) {
    // A new clone of the sync repo may not have the commit. In a damaged record it can be any text.
    if (gitProbe(['cat-file', '-e', `${commit}^{commit}`], state.repo) === null) continue;
    const files = lsTree(state.repo, commit, root.repo);
    const idOf = (mode: string, blob: string): string => `${state.modes ? mode : '100644'} ${blob}`;
    trees.push(new Map(files.map((f) => [f.path, idOf(f.mode, f.blob)])));
  }
  return {
    trees,
    isComplete: trees.length === mark.commits.length,
    hasOlder: hasOlder(state, mark, trees.length),
    isFirst: mark.isFirst,
    isDone: state.steps.get(folderKey(root)) === 'done',
  };
}

/** `row` with other knowledge about it, and decided again. */
const decideAgain = (row: SyncedRow, known: Partial<SyncedRow>): SyncedRow => {
  const next = { ...row, ...known };
  return { ...next, verdict: decide(next) };
};

/** A file that is missing: removed by the copy, not brought yet or deleted here, nobody can tell. */
const settleMissing = (row: SyncedRow): SyncedRow =>
  decideAgain(row, {
    base: undefined,
    mine: undefined,
    isLost: true,
    isUndecided: row.mine !== undefined,
  });

/** What the file is known to be when it is one a stopped pull brought. */
function asBrought(row: SyncedRow, known: string[]): SyncedRow | undefined {
  const { ids, mine } = row;
  const base =
    known.find((id) => ids.includes(id)) ??
    // A disk that cannot store the exec bit changes it. On old content it was changed here.
    (ids.some((id) => contentOf(id) === contentOf(mine))
      ? undefined
      : known.find((id) => ids.some((own) => contentOf(own) === contentOf(id))));
  return base === undefined ? undefined : decideAgain(row, { base, mine: ids[0] });
}

/** Whether the sync repo ever had this file with the content it has here. */
function wasShared(
  root: SyncedRoot,
  state: SyncedState,
  { ids, repoPath }: Pick<SyncedRow, 'ids' | 'repoPath'>,
): boolean {
  const past = pastBlobs(state, root.repo).get(repoPath);
  return ids.some((id) => past?.has(contentOf(id)!));
}

/**
 * Whether each file is cut off, compared with every version a stopped pull may have brought. With a
 * commit unknown, that is any the sync repo ever had, unless the file is the same as one of those.
 */
function cutsAmong(
  root: SyncedRoot,
  state: SyncedState,
  brought: Brought,
  files: Pick<SyncedRow, 'abs' | 'repoPath'>[],
): (boolean | undefined)[] {
  const known = files.map(({ abs, repoPath }) => {
    const wanted = [state.theirs.get(repoPath), ...idsBrought(brought, repoPath)];
    return { abs, repoPath, wanted };
  });
  if (brought.isComplete) return cutOffs(state.repo, known);
  const past = pastBlobs(state, root.repo);
  const all = known.map((file) => {
    const blobs = [...(past.get(file.repoPath) ?? [])];
    return { ...file, wanted: [...file.wanted, ...blobs.map((blob) => `100644 ${blob}`)] };
  });
  const ids = idsOnDisk(state, all);
  const isWhole = (i: number): boolean => wasShared(root, state, { ...all[i], ids: ids[i] });
  return cutOffs(
    state.repo,
    all.map((file, i) => (isWhole(i) ? known[i] : file)),
  );
}

/**
 * A file the sync repo does not have, in a folder no pull ever finished. Its content can be this
 * machine's own although it was synced once: push holds it back and a pull does not remove it.
 */
function settleOwn(
  root: SyncedRoot,
  state: SyncedState,
  row: SyncedRow,
  isCut: boolean,
): SyncedRow {
  const isOld = wasShared(root, state, row);
  const isLost = !isOld && isCut;
  const isSkill = skillOf(root, row.rel, false) !== undefined;
  // For skills, the history tells an old file from an edit.
  if (!isLost && (isSkill || !isOld)) return row;
  const own = { isLost, isUndecided: true, isMaybeOwn: true };
  return decideAgain(row, { base: undefined, mine: row.ids[0], ...own });
}

/** Whether push would send a file with this verdict. */
const isSent = (verdict: Verdict): boolean => verdict === 'copy' || verdict === 'replace';

/**
 * `row` as far as a stopped pull leaves it known.
 *
 * @param cut - Whether the file is cut off, `undefined` when nobody can tell.
 */
function settle(
  root: SyncedRoot,
  state: SyncedState,
  row: SyncedRow,
  brought: Brought,
  cut: boolean | undefined,
): SyncedRow {
  const { rel, ids, theirs, mine, verdict } = row;
  if (row.isSettled) return row;
  const known = idsBrought(brought, row.repoPath);
  if (ids.length === 0) return settleMissing(row);
  if (!isSent(verdict)) return row;
  if (brought.isFirst && mine === undefined && theirs === undefined) {
    return settleOwn(root, state, row, cut !== false);
  }
  const applied = asBrought(row, known);
  if (applied !== undefined || brought.isDone) return applied ?? row;
  const unknown = { base: undefined, mine: ids[0], isUndecided: true };
  if (cut !== false) {
    return decideAgain(row, { ...unknown, isLost: true, isMaybeOwn: cut === undefined });
  }
  // Without a record an old file looks like an edit. For skills, the history tells them apart.
  const canTell = brought.isComplete && !(brought.isFirst && mine === undefined);
  if (canTell || skillOf(root, rel, false) !== undefined) return row;
  const isTheirs = theirs !== undefined || known.length > 0;
  return isTheirs || wasShared(root, state, row) ? decideAgain(row, unknown) : row;
}

/** `rows` of a folder in which a pull was stopped, without what that pull may have done. */
export function settleRows(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
  brought: Brought,
): SyncedRow[] {
  const skillAt = (rel: string): string | undefined => skillOf(root, rel, false);
  const relOf = (path: string): string => path.slice(root.repo.length + 1).replaceAll('/', sep);
  // Files on neither side have no row, but a skill that lacks one of them is not whole.
  const paths = new Set(rows.map((r) => r.repoPath));
  const parts = new Set(
    brought.trees
      .flatMap((tree) => [...tree.keys()])
      .filter((path) => !paths.has(path))
      .map(relOf)
      .filter((rel) => !root.isExcluded(rel))
      .map(skillAt),
  );
  // Nor can it be told of any skill when only some of the commits are known, but for one that the
  // history shows was never synced.
  const isPartKnown = !brought.isComplete && brought.trees.length > 0;
  const nameOf = (rel: string): string => looseKey(skillAt(rel) ?? '');
  const past = brought.hasOlder
    ? new Set([...pastBlobs(state, root.repo).keys()].map((path) => nameOf(relOf(path))))
    : undefined;
  const asked = rows.filter((row) => isSent(row.verdict));
  const cuts = cutsAmong(root, state, brought, asked);
  const cutOf = new Map(asked.map((row, i) => [row, cuts[i]]));
  const edits = new Set(brought.hasOlder ? neverShared(root, state, asked) : []);
  const knownFor = (row: SyncedRow): Brought =>
    edits.has(row) ? { ...brought, isComplete: true } : brought;
  return rows.map((row) => ({
    ...settle(root, state, row, knownFor(row), cutOf.get(row)),
    isPart: (isPartKnown && past?.has(nameOf(row.rel)) !== false) || parts.has(skillAt(row.rel)),
  }));
}

/**
 * The local files of a marked folder that a stopped pull left cut off, those where nobody can tell,
 * and all but the cut ones.
 */
function splitCut(
  root: SyncedRoot,
  state: SyncedState,
): { cut: Found[]; unsure: Found[]; rest: Found[] } {
  const brought = broughtInto(root, state);
  if (brought === undefined) return { cut: [], unsure: [], rest: [] };
  const files = listFiles(root.local, root.isExcluded).map((rel): Found => {
    const repoPath = repoPathOf(root, rel);
    const wanted = [state.theirs.get(repoPath), ...idsBrought(brought, repoPath)];
    return { rel, repoPath, abs: join(root.local, rel), wanted };
  });
  const ids = idsOnDisk(state, files);
  const differing = files.filter((f, i) => !ids[i].some((id) => f.wanted.includes(id)));
  const cuts = cutsAmong(root, state, brought, differing);
  const cut = new Set(differing.filter((_, i) => cuts[i] === true));
  return {
    cut: [...cut],
    unsure: differing.filter((_, i) => cuts[i] === undefined),
    rest: files.filter((f) => !cut.has(f)),
  };
}

/**
 * Relative paths of the files a stopped pull left cut off.
 *
 * @param isPush - Count files where nobody can tell: push does not send them, a pull keeps them.
 */
export function cutFiles(root: SyncedRoot, state: SyncedState, isPush = false): Set<string> {
  const { cut, unsure } = splitCut(root, state);
  return new Set([...cut, ...(isPush ? unsure : [])].map(({ rel }) => rel));
}

/**
 * Names of the skills here with a file that a stopped pull cut off, for a pull that finds them
 * deleted. One that also has files of the user's own counts only when that is sure (`isSure`).
 */
export function skillsBrought(root: SyncedRoot, state: SyncedState): Set<string> {
  const { cut, rest } = splitCut(root, state);
  const nameOf = ({ rel }: Found): string => rel.split(sep)[0];
  // What the sync repo ever had is no edit, whatever its mode. Running a skill makes cache files.
  const wasSynced = historyOf(state);
  const own = new Set(rest.filter((f) => !isCache(f.rel) && !wasSynced(f)).map(nameOf));
  const isFirst = markOf(root, state)?.isFirst;
  // An empty file can be the same by chance, and in a folder no pull ever finished it can be older.
  const isSure = (f: Found): boolean => isFirst === false && lstatSync(f.abs).size > 0;
  return new Set(cut.filter((f) => !own.has(nameOf(f)) || isSure(f)).map(nameOf));
}

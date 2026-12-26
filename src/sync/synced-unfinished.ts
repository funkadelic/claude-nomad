/**
 * Marks the synced folders in the record while a pull copies into them. A mark that is still there
 * means that no pull finished since, so the files it may have changed are not taken for changes
 * made here. Pushes keep it.
 */

import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { syncedRecordPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { gitInfoPath } from '../core/git-info-path.ts';
import { gitProbe } from '../core/git-probe.ts';
import { die, gitCaptureBuffer } from '../core/utils.ts';
import { buildManifest, readManifest, writeManifest, type Manifest } from './manifest.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { contentOf, decide, isCache, type SyncedRow } from './synced-decide.ts';
import { blobsEver, historyOf } from './synced-history.ts';
import { folderKey, repoPathOf, skillOf, type SyncedRoot } from './synced-roots.ts';
import {
  idsOnDisk,
  lsTree,
  marksIn,
  orStop,
  SYNCED_RECORD_KIND,
  UNSAVED_PULL,
  type Candidate,
  type Mark,
  type SyncedState,
} from './synced-state.ts';

/** The mark of a folder, or `undefined` when the last pull finished it. */
export function markOf(root: SyncedRoot, state: SyncedState): Mark | undefined {
  const key = folderKey(root);
  const own = state.unfinished.get(key);
  if (own !== undefined || state.unsaved === undefined) return own;
  // The first pull could not save a mark, so a folder without a record may hold old files.
  const isKnown = state.record?.[key] !== undefined;
  return isKnown ? undefined : { commits: state.unsaved, isFirst: true };
}

/** Entries without what pushes said of the files, as the pull can change them again. */
const unsettled = (files: Manifest['files']): Manifest['files'] =>
  Object.fromEntries(
    Object.entries(files).map(([key, entry]) => [key, { ...entry, settled: undefined }]),
  );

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
      commits: [...new Set([...(before?.commits ?? []), state.commit])],
      isFirst: before?.isFirst ?? record.files[key] === undefined,
    });
  }
  const files = unsettled(record.files);
  writeManifest(syncedRecordPath(), { ...record, files, unfinished: Object.fromEntries(marks) });
}

/** Leave word in the sync repo's git folder that a pull could not save its marks. */
function noteUnsaved({ repo, commit }: Pick<SyncedState, 'repo' | 'commit'>): boolean {
  try {
    const path = gitInfoPath(repo, UNSAVED_PULL);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, commit);
    return true;
  } catch {
    return false;
  }
}

/** Remove the note. One that stays only matters for folders without a record, until the next pull. */
function dropNote(repo: string): void {
  try {
    rmSync(gitInfoPath(repo, UNSAVED_PULL));
  } catch {
    // Mostly there is none. Every pull that can save its marks tries again.
  }
}

/**
 * Run the rebase of a pull. When this machine has no record, a note says so meanwhile and until the
 * pull saves its marks: nomad can be stopped in between. A rebase that fails takes its note away.
 */
export function notingFirstPull(repo: string, dryRun: boolean, rebase: () => void): void {
  const isNoted =
    !dryRun &&
    readManifest(syncedRecordPath()) === null &&
    existsSync(join(repo, '.git')) &&
    !existsSync(gitInfoPath(repo, UNSAVED_PULL)) &&
    noteUnsaved({ repo, commit: '' });
  try {
    rebase();
  } catch (err) {
    if (isNoted) dropNote(repo);
    throw err;
  }
}

/**
 * Mark folders before a pull copies into them; those this pull already marked are skipped. Stops the
 * pull when the marks cannot be saved.
 */
export function markUnfinished(roots: SyncedRoot[], state: SyncedState): void {
  const fresh = roots.filter((root) => !state.steps.has(folderKey(root)));
  if (fresh.length === 0) return;
  try {
    saveMarks(fresh, state);
  } catch (err) {
    // With a record, push knows which files are old. Without one it has to be told.
    const isSafe = noteUnsaved(state);
    die(
      `the pull stopped before it copied your synced files, because it could not save its record in ${escapeUnsafe(syncedRecordPath())} (${escapeUnsafe(errorText(err))}). Check the free disk space and the permissions there, then run \`nomad pull\` again` +
        (isSafe ? '' : '. Do not push before that: it could send old files'),
    );
  }
  for (const root of fresh) state.steps.set(folderKey(root), 'marked');
  dropNote(state.repo);
}

/** Begin the pull step that fills one folder. Until it is `done`, the folder keeps its mark. */
export function startStep(root: SyncedRoot, state: SyncedState): void {
  markUnfinished([root], state);
  state.steps.set(folderKey(root), 'started');
}

/** A local file, with the ids the sync repo has for it and those that stopped pulls brought. */
type Found = Candidate & { rel: string };

/** What stopped pulls may have brought into a folder. */
export type Brought = {
  /** Git ids by repo path, one map for each commit. */
  trees: Map<string, string>[];
  /** Whether git still has every commit those pulls brought. */
  isComplete: boolean;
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
    isFirst: mark.isFirst,
    isDone: state.steps.get(folderKey(root)) === 'done',
  };
}

/**
 * Whether the file is only the first part of one of the versions `ids`, as a copy that was stopped
 * leaves it. After a power failure it can also end in zero bytes.
 */
function isCutOff(state: SyncedState, abs: string, ids: readonly (string | undefined)[]): boolean {
  if (!lstatSync(abs).isFile()) return false;
  const text = (bytes: Buffer): string => bytes.toString('latin1').replaceAll('\r', '');
  const here = text(readFileSync(abs));
  let end = here.length;
  while (here[end - 1] === '\0') end--;
  return ids.some((id) => {
    const blob = contentOf(id);
    if (blob === undefined) return false;
    const whole = text(
      orStop(state.repo, () => gitCaptureBuffer(['cat-file', 'blob', blob], state.repo)),
    );
    return whole !== here && whole.startsWith(here.slice(0, end));
  });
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
function wasShared(state: SyncedState, { ids, repoPath }: SyncedRow): boolean {
  const past = blobsEver(state.repo, state.commit, [repoPath], repoPath).map(([, blob]) => blob);
  return ids.some((id) => past.includes(contentOf(id)!));
}

/**
 * A file the sync repo does not have, in a folder no pull ever finished. It can be this machine's own
 * although its content was synced once, so push holds it back and a pull does not remove it.
 */
function settleOwn(
  root: SyncedRoot,
  state: SyncedState,
  row: SyncedRow,
  known: string[],
): SyncedRow {
  const isOld = wasShared(state, row);
  const isLost = !isOld && isCutOff(state, row.abs, known);
  const isSkill = skillOf(root, row.rel, false) !== undefined;
  // For skills, the history tells an old file from an edit.
  if (!isLost && (isSkill || !isOld)) return row;
  const own = { isLost, isUndecided: true, isMaybeOwn: true };
  return decideAgain(row, { base: undefined, mine: row.ids[0], ...own });
}

/** `row` as far as a stopped pull leaves it known. */
function settle(root: SyncedRoot, state: SyncedState, row: SyncedRow, brought: Brought): SyncedRow {
  const { rel, abs, ids, theirs, mine, verdict } = row;
  if (row.isSettled) return row;
  const known = idsBrought(brought, row.repoPath);
  if (ids.length === 0) return settleMissing(row);
  if (verdict !== 'copy' && verdict !== 'replace') return row;
  if (brought.isFirst && mine === undefined && theirs === undefined) {
    return settleOwn(root, state, row, known);
  }
  const applied = asBrought(row, known);
  if (applied !== undefined || brought.isDone) return applied ?? row;
  const unknown = { base: undefined, mine: ids[0], isUndecided: true };
  if (isCutOff(state, abs, [theirs, ...known]))
    return decideAgain(row, { ...unknown, isLost: true });
  // Without a record an old file looks like an edit. For skills, the history tells them apart.
  const canTell = brought.isComplete && !(brought.isFirst && mine === undefined);
  if (canTell || skillOf(root, rel, false) !== undefined) return row;
  const isTheirs = theirs !== undefined || known.length > 0;
  return isTheirs || wasShared(state, row) ? decideAgain(row, unknown) : row;
}

/** `rows` of a folder in which a pull was stopped, without what that pull may have done. */
export function settleRows(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
  brought: Brought,
): SyncedRow[] {
  // Files on neither side have no row, but a skill that lacks one of them is not whole.
  const paths = new Set(rows.map((r) => r.repoPath));
  const parts = new Set(
    brought.trees
      .flatMap((tree) => [...tree.keys()])
      .filter((path) => !paths.has(path))
      .map((path) => path.slice(root.repo.length + 1).replaceAll('/', sep))
      .filter((rel) => !root.isExcluded(rel))
      .map((rel) => skillOf(root, rel, false)),
  );
  return rows.map((row) => ({
    ...settle(root, state, row, brought),
    isPart: parts.has(skillOf(root, row.rel, false)),
  }));
}

/** The local files of a marked folder that a stopped pull left cut off, and the others. */
function splitCut(root: SyncedRoot, state: SyncedState): { cut: Found[]; rest: Found[] } {
  const brought = broughtInto(root, state);
  if (brought === undefined) return { cut: [], rest: [] };
  const files = listFiles(root.local, root.isExcluded).map((rel): Found => {
    const repoPath = repoPathOf(root, rel);
    const wanted = [state.theirs.get(repoPath), ...idsBrought(brought, repoPath)];
    return { rel, repoPath, abs: join(root.local, rel), wanted };
  });
  const ids = idsOnDisk(state, files);
  const isCut = ({ abs, wanted }: Found, i: number): boolean =>
    !ids[i].some((id) => wanted.includes(id)) && isCutOff(state, abs, wanted);
  const cut = files.filter(isCut);
  return { cut, rest: files.filter((f) => !cut.includes(f)) };
}

/** Relative paths of the files a stopped pull left cut off. */
export const cutFiles = (root: SyncedRoot, state: SyncedState): Set<string> =>
  new Set(splitCut(root, state).cut.map(({ rel }) => rel));

/**
 * Names of the skills here with a file that a stopped pull cut off, for a pull that finds them deleted
 * on another machine. One that also has files of the user's own only counts when the cut one is not
 * empty, and not in a folder no pull ever finished: such a file can be the same by chance, or older.
 */
export function skillsBrought(root: SyncedRoot, state: SyncedState): Set<string> {
  const { cut, rest } = splitCut(root, state);
  const nameOf = ({ rel }: Found): string => rel.split(sep)[0];
  // What the sync repo ever had is no edit, whatever its mode is now. Running a skill makes cache files.
  const wasSynced = historyOf(state);
  const own = new Set(rest.filter((f) => !isCache(f.rel) && !wasSynced(f)).map(nameOf));
  const isFirst = markOf(root, state)?.isFirst;
  const isSure = (f: Found): boolean => isFirst === false && lstatSync(f.abs).size > 0;
  return new Set(cut.filter((f) => !own.has(nameOf(f)) || isSure(f)).map(nameOf));
}

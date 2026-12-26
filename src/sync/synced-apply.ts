/** Carries out the plans of `synced-files.ts` in the sync repo. */

import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { backupBase, MAX_SESSION_FILE_BYTES } from '../core/config.ts';
import { backupRepoWrite, backUp } from '../core/utils.fs.ts';
import { gitOrFatal, gitStatusPorcelainZ, log } from '../core/utils.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { isStarterContent } from './starter-content.ts';
import type { SyncedRow } from './synced-decide.ts';
import { planFiles } from './synced-files.ts';
import {
  hasRealFolder,
  isWithin,
  recordKey,
  relOnDisk,
  repoPathOf,
  upstreamFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { fileCount, nameList } from './synced-report.ts';
import { planKept } from './synced-private.ts';
import { BATCH, idsOnDisk, orStop, type Candidate, type SyncedState } from './synced-state.ts';

/** Copy one file or link to `dst` under `base`, replacing whatever is in the way. */
export function copyEntry(src: string, base: string, dst: string): void {
  rmSync(obstruction(base, dst) ?? dst, { recursive: true, force: true });
  mkdirSync(dirname(dst), { recursive: true });
  if (lstatSync(src).isSymbolicLink()) return symlinkSync(readlinkSync(src), dst);
  copyFileSync(src, dst);
  // On Windows the copy keeps the old time, and git skips a file whose size and time, in whole
  // seconds, are those it remembers.
  const now = new Date();
  utimesSync(dst, now, now);
}

/** Stands for the id of a file that is too large to read, and equals none. */
const TOO_LARGE = 'too large';

const sizeOf = (path: string): number => lstatSync(path, { throwIfNoEntry: false })?.size ?? 0;

/**
 * `idsOnDisk` for files in the sync repo. A file over the limit for a push cannot be a synced one, so
 * it is read only when `local`, the file on this machine, has the same size.
 */
function repoIds(state: SyncedState, files: (Candidate & { local?: string })[]): string[][] {
  const large = files.map(({ abs, local }) => {
    const size = sizeOf(abs);
    return size > MAX_SESSION_FILE_BYTES && (local === undefined || sizeOf(local) !== size);
  });
  const read = idsOnDisk(
    state,
    files.filter((_, i) => !large[i]),
    true,
  ).values();
  return large.map((isLarge) => (isLarge ? [TOO_LARGE] : read.next().value!));
}

/** Of `rels`, the upstream files whose copy in the sync repo is missing or differs. */
function changedInRepo(root: SyncedRoot, state: SyncedState, rels: string[]): string[] {
  const target = join(state.repo, root.repo);
  const onDisk = new Set(listFiles(target));
  const files = rels
    .filter((rel) => onDisk.has(rel))
    .map((rel) => {
      const repoPath = repoPathOf(root, rel);
      return { rel, abs: join(target, rel), repoPath, wanted: [state.theirs.get(repoPath)] };
    });
  const ids = repoIds(state, files);
  const intact = files.filter((f, i) => ids[i].includes(f.wanted[0]!)).map((f) => f.rel);
  const isIntact = new Set(intact);
  return rels.filter((rel) => !isIntact.has(rel));
}

/** Files in the repo folder that the upstream commit does not have. */
const leftoversOf = (root: SyncedRoot, state: SyncedState): string[] =>
  listFiles(join(state.repo, root.repo)).filter((rel) => !state.theirs.has(repoPathOf(root, rel)));

/** Tells where a push saved files of the sync repo. Empty for a dry run, which saves none. */
const copiesIn = (ts: string, dryRun: boolean): string =>
  dryRun ? '' : `. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`;

/** Whether a file is the `CLAUDE.md` that `nomad init` made. Only a small file can be. */
const isStarter = (path: string): boolean => sizeOf(path) < 1024 && isStarterContent(path);

/**
 * Save and name the files in the repo folder whose content neither this machine nor the upstream
 * commit has, as the push is about to undo them. The message covers both causes: an edit by hand
 * looks the same as an older version nomad copied there. A file git ignores is only saved, as nomad
 * puts those there itself.
 *
 * @param linked - Paths that local links lead to, and that are left alone.
 */
function saveUnsent(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
  linked: ReadonlySet<string>,
  ts: string,
  dryRun: boolean,
): void {
  const target = join(state.repo, root.repo);
  const here = new Map(rows.map((r) => [r.rel, r]));
  const files = listFiles(target)
    .filter((rel) => basename(rel) !== '.gitkeep' && !isWithin(rel, linked))
    .map((rel) => {
      const repoPath = repoPathOf(root, rel);
      const wanted = [state.theirs.get(repoPath), ...(here.get(rel)?.ids ?? [])];
      return { abs: join(target, rel), repoPath, wanted, local: here.get(rel)?.abs };
    });
  const ids = repoIds(state, files);
  // Something that is neither a file nor a link has no id, and nothing to save.
  const unsent = files.filter(
    ({ abs, wanted }, i) =>
      ids[i].length > 0 && !ids[i].some((id) => wanted.includes(id)) && !isStarter(abs),
  );
  if (unsent.length === 0) return;
  if (!dryRun) for (const { abs } of unsent) backUp(abs, ts, state.repo);
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(state.repo, '.git'))) return;
  const status = orStop(state.repo, () =>
    gitStatusPorcelainZ(state.repo, { untrackedAll: true, noRenames: true }),
  );
  // Git gives a clone inside the folder as one entry, with a slash at the end.
  const names = status
    .split('\0')
    .map((record) => record.slice(3))
    .filter((path) =>
      unsent.some(
        (f) => f.repoPath === path || (path.endsWith('/') && f.repoPath.startsWith(path)),
      ),
    );
  if (names.length === 0) return;
  log(
    `${dryRun ? 'would clear' : 'cleared'} file versions from the sync repo that were never sent: ${nameList(names)}. An earlier run of nomad left them there, or someone edited the sync repo by hand${copiesIn(ts, dryRun)}. ${escapeUnsafe(root.local)} stays as it is. To send a change, make it there`,
  );
}

/**
 * Remove what a stopped push left in the repo folder, and put back the files that stay.
 *
 * @param linked - Paths that local links lead to, and that are left alone.
 */
function resetFolder(
  root: SyncedRoot,
  state: SyncedState,
  staying: string[],
  linked: ReadonlySet<string> = new Set(),
): void {
  for (const rel of leftoversOf(root, state).filter((rel) => !isWithin(rel, linked))) {
    rmSync(join(state.repo, root.repo, rel), { force: true });
  }
  if (changedInRepo(root, state, staying).length === 0) return;
  const config = ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false'];
  const except = [...linked].map((rel) => `:(exclude,literal)${repoPathOf(root, rel)}`);
  const paths = [`:(literal)${root.repo}`, ...except];
  const restore = ['restore', '--source=@{u}', '--worktree', '--', ...paths];
  gitOrFatal([...config, ...restore], 'git restore', state.repo);
}

/**
 * Take files git ignores out of the index. A stopped push can have staged them, and git commits what
 * is staged, ignored or not. They stay in the folder, where the next pull finds them.
 * `-f`: git otherwise refuses when the staged content is neither the file's nor the last commit's.
 */
function unstage(repo: string, repoPaths: string[]): void {
  const remove = ['--literal-pathspecs', 'rm', '-q', '--cached', '-f', '--ignore-unmatch', '--'];
  for (let i = 0; i < repoPaths.length; i += BATCH) {
    gitOrFatal([...remove, ...repoPaths.slice(i, i + BATCH)], 'git rm', repo);
  }
}

/** Drop empty folders: an empty `.git` left behind would make the gitlink guard refuse every push. */
function pruneRepoFolder(root: SyncedRoot, state: SyncedState): void {
  const target = join(state.repo, root.repo);
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(target);
}

/** How many of the `left` files a pull would change here: not those it keeps for private files. */
function countLeft(root: SyncedRoot, state: SyncedState, left: string[]): number {
  if (left.length === 0) return 0;
  const { files, ignores } = planKept(root, state, (rel) => left.includes(rel));
  return left.filter((rel) => !files.has(rel) && !ignores.has(rel)).length;
}

/**
 * Bring one synced folder of the sync repo to what its plan says: send what changed here, remove
 * what was deleted here, and leave the rest as the other machines have it. Files a stopped push
 * left behind are removed first. When a skills or `.claude` folder has nothing left here, its files
 * stay in the sync repo and are counted in `state.emptied`.
 *
 * @param ts - Backup timestamp; unsent changes in the repo folder are saved under it first.
 * @param dryRun - When `true`, only say what would be undone and count what would be replaced or
 *   left, writing nothing.
 */
export function pushFiles(root: SyncedRoot, state: SyncedState, ts: string, dryRun = false): void {
  const plan = planFiles(root, state);
  for (const what of [
    'replaced',
    'unchecked',
    'spared',
    'unsent',
    'hidden',
    'undecided',
  ] as const) {
    state[what].push(...plan[what].map((rel) => repoPathOf(root, rel)));
  }
  state.resent.push(...plan.resent.map((files) => repoPathOf(root, files[0])));
  const changedThere = plan.rows.filter(
    (r) => r.verdict === 'leave' && r.theirs !== r.base && r.isUndecided !== true,
  );
  state.left += countLeft(
    root,
    state,
    changedThere.map((r) => relOnDisk(root, r)),
  );
  state.kept += plan.kept.length;
  if (plan.emptied > 0)
    state.emptied.push({ local: root.local, repo: root.repo, count: plan.emptied });
  if (!state.isPulledFirst) saveUnsent(root, state, plan.rows, plan.linked, ts, dryRun);
  if (dryRun) return;
  const target = join(state.repo, root.repo);
  const changes = new Set([...plan.copy, ...plan.remove]);
  const staying = plan.rows.filter(
    (r) => r.theirs !== undefined && !changes.has(r.rel) && !isWithin(r.rel, plan.linked),
  );
  // In this order: the restore deletes tracked files the upstream commit lacks, and removing
  // before copying keeps a file whose name only changed case.
  resetFolder(
    root,
    state,
    staying.map((r) => r.rel),
    plan.linked,
  );
  for (const rel of plan.remove) rmSync(join(target, rel), { recursive: true, force: true });
  const copy = new Set(plan.copy);
  for (const row of plan.rows.filter((r) => copy.has(r.rel))) {
    copyEntry(row.abs, target, join(target, row.rel));
    state.sent.add(recordKey(row));
  }
  unstage(
    state.repo,
    plan.copy.filter((rel) => plan.ignored.has(rel)).map((rel) => repoPathOf(root, rel)),
  );
  pruneRepoFolder(root, state);
}

/** Whether the local side is a link to the repo folder itself, so edits there are this machine's own. */
export function isLiveLink(root: SyncedRoot, state: SyncedState): boolean {
  try {
    return realpathSync(root.local) === realpathSync(join(state.repo, root.repo));
  } catch {
    return false;
  }
}

/**
 * For a synced folder with no real folder on this machine: take what a stopped push left in the
 * repo folder out of the next commit, and say so. Removes nothing the upstream commit has. Before
 * the first push there is no such commit to go back to, so nothing changes.
 *
 * @param ts - Backup timestamp; the repo folder is saved under it first.
 */
export function keepUpstream(
  root: SyncedRoot,
  state: SyncedState,
  ts: string,
  dryRun = false,
): void {
  if (state.firstCommit === '' || isLiveLink(root, state)) return;
  const staying = upstreamFiles(root, state);
  const count = leftoversOf(root, state).length + changedInRepo(root, state, staying).length;
  if (count === 0) return;
  if (!dryRun) {
    backupRepoWrite(join(state.repo, root.repo), ts, state.repo);
    resetFolder(root, state, staying);
    pruneRepoFolder(root, state);
  }
  log(
    `${dryRun ? 'would undo' : 'undid'} changes to ${fileCount(count)} in ${escapeUnsafe(root.repo)} of the sync repo that were never sent and are not on this machine${copiesIn(ts, dryRun)}`,
  );
}

/**
 * Copy what a push would send from one synced folder into the throwaway tree `tmpRoot`, at the
 * same repo paths. Returns how many files that was.
 */
export function stageFiles(root: SyncedRoot, state: SyncedState, tmpRoot: string): number {
  const { copy, rows, ignored } = planFiles(root, state);
  const target = join(tmpRoot, root.repo);
  const sent = rows.filter((r) => copy.includes(r.rel) && !ignored.has(r.rel));
  for (const { abs, rel } of sent) copyEntry(abs, target, join(target, rel));
  return sent.length;
}

/**
 * Skills with changes never sent that a pull is about to remove, as the sync repo lacks them:
 * the changed files of each. Only for a message, so a folder that cannot be read has none.
 *
 * @param isRemoved - Whether the pull removes a local file the sync repo lacks.
 */
export function unsentRemovals(
  root: SyncedRoot,
  state: SyncedState,
  isRemoved: (rel: string) => boolean = () => true,
): string[][] {
  if (state.isFailed) return [];
  try {
    if (!hasRealFolder(root)) return [];
    const { resent, added, dropped } = planFiles(root, state, true);
    return [...resent, ...added, ...dropped]
      .filter((files) => isRemoved(files[0]))
      .map((files) => files.map((rel) => join(root.local, rel)));
  } catch {
    return [];
  }
}

/** Carries out the plans of `synced-files.ts` in the sync repo. */

import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { backupRepoWrite } from '../core/utils.fs.ts';
import { gitOrFatal, log } from '../core/utils.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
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
import { fileCount } from './synced-report.ts';
import { planKept } from './synced-private.ts';
import { BATCH, idsOnDisk, type SyncedState } from './synced-state.ts';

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
  const ids = idsOnDisk(state, files);
  const intact = files.filter((f, i) => ids[i].includes(f.wanted[0]!)).map((f) => f.rel);
  const isIntact = new Set(intact);
  return rels.filter((rel) => !isIntact.has(rel));
}

/** Files in the repo folder that the upstream commit does not have. */
const leftoversOf = (root: SyncedRoot, state: SyncedState): string[] =>
  listFiles(join(state.repo, root.repo)).filter((rel) => !state.theirs.has(repoPathOf(root, rel)));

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
 * @param dryRun - When `true`, only count what would be replaced or left, writing nothing.
 */
export function pushFiles(root: SyncedRoot, state: SyncedState, dryRun = false): void {
  const plan = planFiles(root, state);
  for (const what of ['replaced', 'unchecked', 'spared', 'unsent', 'hidden'] as const) {
    state[what].push(...plan[what].map((rel) => repoPathOf(root, rel)));
  }
  state.resent.push(...plan.resent.map((files) => repoPathOf(root, files[0])));
  const changedThere = plan.rows.filter((r) => r.verdict === 'leave' && r.theirs !== r.base);
  state.left += countLeft(
    root,
    state,
    changedThere.map((r) => relOnDisk(root, r)),
  );
  state.kept += plan.kept.length;
  if (plan.emptied > 0)
    state.emptied.push({ local: root.local, repo: root.repo, count: plan.emptied });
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
  const saved = dryRun ? '' : `. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`;
  log(
    `${dryRun ? 'would undo' : 'undid'} changes to ${fileCount(count)} in ${escapeUnsafe(root.repo)} of the sync repo that were never sent and are not on this machine${saved}`,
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
    const { resent, added } = planFiles(root, state, true);
    return [...resent, ...added]
      .filter((files) => isRemoved(files[0]))
      .map((files) => files.map((rel) => join(root.local, rel)));
  } catch {
    return [];
  }
}

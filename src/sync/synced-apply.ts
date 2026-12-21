/** Carries out the plans of `synced-files.ts` in the sync repo, and tells the user about them. */

import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { backupRepoWrite } from '../core/utils.fs.ts';
import { gitOrFatal, log, warn } from '../core/utils.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { planFiles, repoPathOf, upstreamFiles, type SyncedRoot } from './synced-files.ts';
import { planKept } from './synced-private.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';

/** Most file names one message lists. */
const MAX_NAMES = 10;

/** Copy one file or link to `dst` under `base`, replacing whatever is in the way. */
function copyEntry(src: string, base: string, dst: string): void {
  rmSync(obstruction(base, dst) ?? dst, { recursive: true, force: true });
  mkdirSync(dirname(dst), { recursive: true });
  if (lstatSync(src).isSymbolicLink()) symlinkSync(readlinkSync(src), dst);
  else copyFileSync(src, dst);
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

/** Remove what a stopped push left in the repo folder, and put back the files that stay. */
function resetFolder(root: SyncedRoot, state: SyncedState, staying: string[]): void {
  for (const rel of leftoversOf(root, state)) {
    rmSync(join(state.repo, root.repo, rel), { force: true });
  }
  if (changedInRepo(root, state, staying).length === 0) return;
  const config = ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false'];
  const restore = ['restore', '--source=@{u}', '--worktree', '--', root.repo];
  gitOrFatal([...config, '--literal-pathspecs', ...restore], 'git restore', state.repo);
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
 * left behind are removed first.
 *
 * @param dryRun - When `true`, only count what would be replaced or left, writing nothing.
 */
export function pushFiles(root: SyncedRoot, state: SyncedState, dryRun = false): void {
  const plan = planFiles(root, state);
  state.replaced.push(...plan.replaced.map((rel) => repoPathOf(root, rel)));
  state.unchecked.push(...plan.unchecked.map((rel) => repoPathOf(root, rel)));
  state.resent.push(...plan.resent.map((rel) => repoPathOf(root, rel)));
  state.spared.push(...plan.spared.map((rel) => repoPathOf(root, rel)));
  state.left += countLeft(root, state, plan.left);
  state.kept += plan.kept.length;
  if (dryRun) return;
  const target = join(state.repo, root.repo);
  const changes = new Set([...plan.copy, ...plan.remove]);
  const staying = plan.rows.filter((r) => r.theirs !== undefined && !changes.has(r.rel));
  // In this order: the restore deletes tracked files the upstream commit lacks, and removing
  // before copying keeps a file whose name only changed case.
  resetFolder(
    root,
    state,
    staying.map((r) => r.rel),
  );
  for (const rel of plan.remove) rmSync(join(target, rel), { recursive: true, force: true });
  for (const rel of plan.copy) copyEntry(join(root.local, rel), target, join(target, rel));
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
  const { copy } = planFiles(root, state);
  const target = join(tmpRoot, root.repo);
  for (const rel of copy) copyEntry(join(root.local, rel), target, join(target, rel));
  return copy.length;
}

/** File names for one message, made safe to print, the rest as a count. */
export function nameList(paths: readonly string[]): string {
  const names = paths.slice(0, MAX_NAMES).map(escapeUnsafe).join(', ');
  const more = paths.length - MAX_NAMES;
  return more > 0 ? `${names} and ${more} more` : names;
}

/** `1 file`, `2 files`. */
export const fileCount = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`;

/** Tell the user about skills that stay although one machine deleted them. */
function reportSkills({ resent, spared }: SyncedState, dryRun: boolean): void {
  const count = (paths: string[]): string =>
    `${paths.length} ${paths.length === 1 ? 'skill' : 'skills'}`;
  if (resent.length > 0) {
    log(
      `${dryRun ? 'would send' : 'sent'} ${count(resent)} again that another machine had deleted, because of a change on this machine: ${nameList(resent)}. To delete a skill for good, delete it here and push`,
    );
  }
  if (spared.length > 0) {
    log(
      `${dryRun ? 'would keep' : 'kept'} ${count(spared)} you deleted in the sync repo, because of a change on another machine: ${nameList(spared)}. The next pull brings back what you deleted. To delete a skill for good, delete it again after that and push`,
    );
  }
}

/** Tell the user what push replaced, left alone, kept or held back, and what to do next. */
export function reportPush(state: SyncedState, dryRun = false): void {
  if (state.replaced.length > 0) {
    const git = `git -C ${shQuotePrintable(state.repo)} log -p -- ${shQuotePrintable(state.replaced[0])}`;
    warn(
      `this machine's copy ${dryRun ? 'would replace' : 'replaced'} ${fileCount(state.replaced.length)} that another machine may have changed: ${nameList(state.replaced)}. ` +
        `To see earlier versions, run for example \`${git}\``,
    );
  }
  if (state.unchecked.length > 0) {
    warn(
      `${dryRun ? 'would not send' : 'did not send'} ${fileCount(state.unchecked.length)}: ${nameList(state.unchecked)}. There is a .gitignore above, and git could not say whether it keeps them private. Check that git works in ${escapeUnsafe(state.repo)}, then push again`,
    );
  }
  reportSkills(state, dryRun);
  if (state.left > 0) {
    // A pull replaces edits that were not sent yet, so a dry run must not suggest it first.
    const next = dryRun ? 'push first, then run `nomad pull`' : 'run `nomad pull`';
    log(
      `${dryRun ? 'would keep' : 'kept'} another machine's changes to ${fileCount(state.left)}; ${next} to get them`,
    );
  }
  if (state.kept > 0 && state.firstCommit !== '' && state.record === undefined) {
    log(
      `${dryRun ? 'would keep' : 'kept'} ${fileCount(state.kept)} found in the sync repo but not on this machine. ` +
        'nomad has no record yet of what this machine had, so it cannot tell a file you deleted from one another machine added. ' +
        'Anything you did delete comes back on the next pull; delete it again then.',
    );
  }
}

/** Tell the user which old `.gitignore` files a pull kept for private files, and how to move on. */
export function reportPull(state: SyncedState, dryRun = false): void {
  const verb = dryRun ? 'would keep' : 'kept';
  if (state.keptIgnores.size > 0) {
    const names = [...state.keptIgnores].map(([path, n]) => `${path} (hides ${fileCount(n)})`);
    const what =
      names.length === 1
        ? 'this .gitignore as it is'
        : `these ${names.length} .gitignore files as they are`;
    warn(
      `${verb} ${what}: ${nameList(names)}. ` +
        'The sync repo has a different version or none. Taking that over would stop hiding those files, and your next push would send them. ' +
        'To take the synced version, move or delete those files, then run `nomad pull` again',
    );
  }
  if (state.unsure.size > 0) {
    warn(
      `${verb} every file next to a .gitignore that is only on this machine, in ${nameList([...state.unsure])}: git could not say which of them are private. Check that git works in ${escapeUnsafe(state.repo)}, then run \`nomad pull\` again`,
    );
  }
}

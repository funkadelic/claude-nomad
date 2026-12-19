/** Carries out the plans of `synced-files.ts` in the sync repo, and tells the user about them. */

import { copyFileSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { gitOrFatal, log, warn } from '../core/utils.ts';
import { pruneEmptyDirs } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { planFiles, repoPathOf, type SyncedPlan, type SyncedRoot } from './synced-files.ts';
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

/** Put the files that stay back to the upstream commit's content, when a stopped push changed them. */
function restoreStaying(root: SyncedRoot, state: SyncedState, plan: SyncedPlan): void {
  const target = join(state.repo, root.repo);
  const onDisk = new Set(listFiles(target));
  const changes = new Set([...plan.copy, ...plan.remove]);
  const staying = plan.rows.filter((r) => r.theirs !== undefined && !changes.has(r.rel));
  const present = staying.filter((r) => onDisk.has(r.rel));
  const ids = idsOnDisk(
    state,
    present.map((r) => ({ ...r, abs: join(target, r.rel), wanted: [r.theirs] })),
  );
  const isIntact = present.every((r, i) => ids[i].includes(r.theirs!));
  if (isIntact && present.length === staying.length) return;
  const config = ['-c', 'core.longpaths=true', '-c', 'core.autocrlf=false'];
  const restore = ['restore', '--source=@{u}', '--worktree', '--', root.repo];
  gitOrFatal([...config, '--literal-pathspecs', ...restore], 'git restore', state.repo);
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
  state.left += plan.left.length;
  if (dryRun) return;
  const target = join(state.repo, root.repo);
  for (const rel of listFiles(target)) {
    if (!state.theirs.has(repoPathOf(root, rel))) rmSync(join(target, rel), { force: true });
  }
  // In this order: the restore deletes tracked files the upstream commit lacks, and removing
  // before copying keeps a file whose name only changed case.
  restoreStaying(root, state, plan);
  for (const rel of plan.remove) rmSync(join(target, rel), { recursive: true, force: true });
  for (const rel of plan.copy) copyEntry(join(root.local, rel), target, join(target, rel));
  // An empty `.git` left behind would make the gitlink guard refuse every later push.
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(target);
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

/** Tell the user which repo files their copy replaced, and how many were left for the next pull. */
export function reportPush(state: SyncedState, dryRun = false): void {
  if (state.replaced.length > 0) {
    const git = `git -C ${shQuotePrintable(state.repo)} log -p -- ${shQuotePrintable(state.replaced[0])}`;
    warn(
      `this machine's copy ${dryRun ? 'would replace' : 'replaced'} ${fileCount(state.replaced.length)} that another machine may have changed: ${nameList(state.replaced)}. ` +
        `To see earlier versions, run for example \`${git}\``,
    );
  }
  if (state.left > 0) {
    log(
      `${dryRun ? 'would keep' : 'kept'} another machine's changes to ${fileCount(state.left)}; run \`nomad pull\` to get them`,
    );
  }
}

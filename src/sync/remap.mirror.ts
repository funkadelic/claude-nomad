import { lstatSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { die, log } from '../core/utils.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { type ManifestDiff } from './manifest.ts';
import {
  applySelective,
  obstruction,
  repoPath,
  selectionNeedsMirror,
  selectiveWouldChange,
} from './remap.selective.ts';
import { isOversize, listFiles, stageableFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';

/** Suffix of the temp folder a copy is built in, beside the folder it fills. */
export const TMP_SUFFIX = '.nomad-tmp';

/** What a full re-copy of one project does to its repo folder. Paths are relative to it. */
export type MirrorPlan = {
  /** Whether it copies in or removes anything. */
  staged: boolean;
  /** Repo files to remove. */
  remove: string[];
  /** How many files that only the repo has stay there. */
  kept: number;
};

/** Every folder above `rel`, starting with the project folder itself (`''`). */
function parentsOf(rel: string): string[] {
  if (rel === '') return [];
  const parts = rel.split(sep);
  return parts.map((_, i) => parts.slice(0, i).join(sep));
}

/** Refuse a project folder that is a link or a file: its copy would replace the whole repo folder. */
function assertPlainLocalDir(localDir: string): void {
  if (lstatSync(localDir).isDirectory()) return;
  die(
    `${escapeUnsafe(localDir)} is a link or a file, not a real folder, so push cannot copy its sessions. ` +
      'Put the real session folder at that path, then push again.',
  );
}

/**
 * Decide a full re-copy of one project, writing nothing. A file only the repo has is kept unless
 * the local file is over `cap`, `deleted` names it, or it is a link `deleted` paths went through.
 *
 * @param deleted - Absolute local paths the old manifest has and this machine no longer has.
 */
export function planMirror(
  localDir: string,
  repoDst: string,
  deleted: readonly string[] = [],
  cap?: number,
): MirrorPlan {
  assertPlainLocalDir(localDir);
  const staged = new Set(stageableFiles(localDir, cap));
  const stagedDirs = new Set([...staged].flatMap(parentsOf));
  const overCap = new Set(
    listFiles(localDir).filter((rel) => isOversize(join(localDir, rel), cap)),
  );
  const gone = new Set(
    deleted
      .map((src) => repoPath(localDir, repoDst, src))
      .filter((dst) => dst !== undefined)
      .map((dst) => relative(repoDst, dst)),
  );
  const goneDirs = new Set([...gone].flatMap(parentsOf));

  /** Whether the local copy replaces `rel`: same path, or one is a folder where the other is not. */
  const isReplaced = (rel: string): boolean =>
    staged.has(rel) || stagedDirs.has(rel) || parentsOf(rel).some((dir) => staged.has(dir));
  const isDeletedLink = (rel: string): boolean =>
    goneDirs.has(rel) && lstatSync(join(repoDst, rel)).isSymbolicLink();

  const remove: string[] = [];
  let kept = 0;
  for (const rel of listFiles(repoDst)) {
    if (isReplaced(rel)) continue;
    if (overCap.has(rel) || gone.has(rel) || isDeletedLink(rel)) remove.push(rel);
    else kept++;
  }
  return { staged: staged.size > 0 || remove.length > 0, remove, kept };
}

/**
 * Apply `plan`. `copyLocal` fills the temp folder first, so a failed copy leaves the repo folder
 * alone; then each file is moved in with one rename, and files the plan keeps are never touched.
 */
export function applyMirror(
  plan: MirrorPlan,
  repoDst: string,
  copyLocal: (tmp: string) => void,
): void {
  const tmp = `${repoDst}${TMP_SUFFIX}`;
  copyLocal(tmp);
  for (const rel of plan.remove) rmSync(join(repoDst, rel), { force: true });
  for (const rel of listFiles(tmp)) {
    const dst = join(repoDst, rel);
    const blocker = obstruction(repoDst, dst);
    if (blocker !== undefined) rmSync(blocker, { recursive: true, force: true });
    mkdirSync(dirname(dst), { recursive: true });
    renameAtomicRetry(join(tmp, rel), dst);
  }
  rmSync(tmp, { recursive: true, force: true });
}

/** What every project of one push shares. */
export type PushContext = {
  /** Manifest diff, or `undefined` to re-copy every project in full. */
  selection: ManifestDiff | undefined;
  /** Paths the old manifest has and this machine no longer has; `undefined` with no manifest. */
  deleted: readonly string[] | undefined;
  /** Copy one local project folder to a path that holds nothing. */
  copyLocal: (localDir: string, dst: string) => void;
};

/** One project's push, decided before anything is written. */
export type ProjectPush = {
  logical: string;
  repoDst: string;
  /** How many files that only the repo has a full re-copy keeps. */
  kept: number;
  /** Whether `write` would stage anything. */
  wouldStage: () => boolean;
  /** Write it; returns whether it staged anything. */
  write: () => boolean;
};

/** Decide how to push one project: the manifest's changes file by file, or a full re-copy. */
export function planProject(
  logical: string,
  localDir: string,
  repoDst: string,
  ctx: PushContext,
): ProjectPush {
  const sel = ctx.selection;
  if (sel !== undefined && !selectionNeedsMirror(sel, localDir, repoDst)) {
    return {
      logical,
      repoDst,
      kept: 0,
      wouldStage: () => selectiveWouldChange(sel, localDir, repoDst),
      write: () => applySelective(sel, localDir, repoDst) > 0,
    };
  }
  const plan = planMirror(localDir, repoDst, ctx.deleted);
  const write = (): boolean => {
    applyMirror(plan, repoDst, (tmp) => ctx.copyLocal(localDir, tmp));
    return plan.staged;
  };
  return { logical, repoDst, kept: plan.kept, wouldStage: () => plan.staged, write };
}

/** Say how many files only the repo has were kept because there is no record to tell deletions by. */
export function reportKept(count: number, dryRun: boolean): void {
  if (count === 0) return;
  log(
    `${dryRun ? 'would keep' : 'kept'} ${count} session ${count === 1 ? 'file' : 'files'} found in the sync repo but not on this machine. ` +
      'nomad has no record of what this machine had at an earlier push, so it cannot tell a session you deleted from one another machine added. ' +
      'Anything you did delete comes back on the next pull.',
  );
}

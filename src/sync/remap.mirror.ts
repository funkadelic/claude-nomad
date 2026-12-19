import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { HOST, type PathMap } from '../core/config.ts';
import { die, log } from '../core/utils.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { type ManifestDiff } from './manifest.ts';
import { restoreKept, type CompareWithHead, type Restore } from './remap.head.ts';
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
  /** Kept files to put back to git HEAD's content. */
  restore: Restore[];
  /** How many files that only the repo has stay there. */
  kept: number;
};

/** Every folder above `rel`, starting with the project folder itself (`''`). */
export function parentsOf(rel: string): string[] {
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

/** Refuse a project link whose target is missing: every session behind it would read as deleted. */
function assertReachable(localDir: string): void {
  if (existsSync(localDir)) return;
  die(
    `${escapeUnsafe(localDir)} is a link to a folder nomad cannot reach, so push cannot tell which sessions you deleted. ` +
      'Reconnect that folder or remove the link, then push again.',
  );
}

/**
 * Decide a full re-copy of one project, writing nothing. A file only the repo has is kept unless
 * the local file is over `cap`, `deleted` names it, it is a link `deleted` paths went through, or
 * git HEAD does not have it. The last cannot come from another machine, as push rebases first.
 *
 * @param deleted - Absolute local paths the old manifest has and this machine no longer has.
 */
export function planMirror(
  localDir: string,
  repoDst: string,
  compareWithHead: CompareWithHead,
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
  /** Whether `rel` is the repo copy of an over-cap local file, or in a folder where that file is. */
  const isOverCap = (rel: string): boolean => [rel, ...parentsOf(rel)].some((p) => overCap.has(p));
  const isDeletedLink = (rel: string): boolean =>
    goneDirs.has(rel) && lstatSync(join(repoDst, rel)).isSymbolicLink();

  const remove: string[] = [];
  const rest: string[] = [];
  for (const rel of listFiles(repoDst)) {
    if (isReplaced(rel)) continue;
    const drop = isOverCap(rel) || gone.has(rel) || isDeletedLink(rel);
    (drop ? remove : rest).push(rel);
  }
  const { leftover, restore } = compareWithHead(repoDst, rest);
  remove.push(...leftover);
  return {
    staged: staged.size > 0 || remove.length > 0,
    remove,
    restore,
    kept: rest.length - leftover.length,
  };
}

/** Remove `dir` and the folders in it that hold no files, without following links. */
export function pruneEmptyDirs(dir: string): void {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(join(dir, e.name));
  }
  if (readdirSync(dir).length === 0) rmdirSync(dir);
}

/**
 * Apply `plan`. Kept files go back to HEAD's content first, so a local file wins where two names
 * are one file on disk. `copyLocal` then fills the temp folder, so a failed copy removes
 * nothing and copies nothing in; after that each file is moved in with one rename.
 */
export function applyMirror(
  plan: MirrorPlan,
  repo: string,
  repoDst: string,
  copyLocal: (tmp: string) => void,
): void {
  const tmp = `${repoDst}${TMP_SUFFIX}`;
  restoreKept(plan.restore, repo, repoDst, tmp);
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
  // An empty `.git` left behind would make the gitlink guard refuse every later push.
  if (lstatSync(repoDst, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(repoDst);
}

/** The temp folders a full re-copy of `logical` uses: its own, and `copyDirJsonlOnly`'s inside that. */
const tempNames = (logical: string): string[] =>
  [1, 2].map((n) => `${logical}${TMP_SUFFIX.repeat(n)}`);

/**
 * Names under `shared/projects` that hold only what a stopped push left: the temp folders of each
 * project mapped on this host, leaving out any name that is itself a project on some host.
 */
export function strayCopyPaths(map: PathMap): string[] {
  return Object.entries(map.projects)
    .filter(([, hosts]) => hosts[HOST] && hosts[HOST] !== 'TBD')
    .flatMap(([logical]) => tempNames(logical))
    .filter((name) => !Object.hasOwn(map.projects, name));
}

/** Remove the temp folders a stopped push left; the allow-list would refuse every later push. */
export function clearStrayCopies(repoProjects: string, map: PathMap): void {
  for (const name of strayCopyPaths(map)) {
    rmSync(join(repoProjects, name), { recursive: true, force: true });
  }
}

/** Refuse a full re-copy whose temp folder would replace another project's folder. */
function assertTempNamesFree(logical: string, map: PathMap): void {
  const taken = tempNames(logical).find((name) => Object.hasOwn(map.projects, name));
  if (taken === undefined) return;
  die(
    `path-map.json has a project named ${escapeUnsafe(taken)}, the name push uses for its temporary copy of ${escapeUnsafe(logical)}. ` +
      'Rename that project, then push again.',
  );
}

/** What every project of one push shares. */
export type PushContext = {
  /** Sync repo root. */
  repo: string;
  map: PathMap;
  /** Manifest diff, or `undefined` to re-copy every project in full. */
  selection: ManifestDiff | undefined;
  /** Paths the old manifest has and this machine no longer has; `undefined` with no manifest. */
  deleted: readonly string[] | undefined;
  compareWithHead: CompareWithHead;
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
  assertReachable(localDir);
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
  assertTempNamesFree(logical, ctx.map);
  const plan = planMirror(localDir, repoDst, ctx.compareWithHead, ctx.deleted);
  const write = (): boolean => {
    applyMirror(plan, ctx.repo, repoDst, (tmp) => ctx.copyLocal(localDir, tmp));
    return plan.staged;
  };
  return { logical, repoDst, kept: plan.kept, wouldStage: () => plan.staged, write };
}

/** Say how many files only the repo has were kept because there is no record to tell deletions by. */
export function reportKept(count: number, dryRun: boolean): void {
  if (count === 0) return;
  log(
    `${dryRun ? 'would keep' : 'kept'} ${count} session ${count === 1 ? 'file' : 'files'} found in the sync repo but not among the sessions on this machine. ` +
      'nomad has no record of what this machine had at an earlier push, so it cannot tell a session you deleted from one another machine added. ' +
      'Anything you did delete comes back on the next pull.',
  );
}

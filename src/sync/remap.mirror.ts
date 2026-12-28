import { existsSync, lstatSync, mkdirSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import { HOST, type PathMap } from '../core/config.ts';
import { die } from '../core/utils.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { type ManifestDiff } from './manifest.ts';
import {
  isBehind,
  isIgnoreFile,
  restoreKept,
  type CompareWithHead,
  type Restore,
} from './remap.head.ts';
import {
  applySelective,
  obstruction,
  refreshTime,
  repoPath,
  selectionNeedsMirror,
  selectiveWouldChange,
  TMP_FILE,
} from './remap.selective.ts';
import { isOversize, listFiles, skipOversize, stageableFiles } from './remap.size.ts';
import { judgeProject, putBack, type Judged, type Theirs } from './remap.theirs.ts';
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
  /** Local files not copied in, as the repo has a newer version, or links to its own (`ownLinks`). */
  keep: ReadonlySet<string>;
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
 * git HEAD does not have it. The last cannot come from another machine, as push rebases first. It
 * goes for no `.gitignore`: one that is missing here does not count as deleted.
 *
 * @param deleted - Absolute local paths the old manifest has and this machine no longer has.
 * @param keep - Local files not to copy in. What the repo has in their place stays.
 */
export function planMirror(
  localDir: string,
  repoDst: string,
  compareWithHead: CompareWithHead,
  deleted: readonly string[] = [],
  cap?: number,
  keep: ReadonlySet<string> = new Set(),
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
    if (isReplaced(rel) || [rel, ...parentsOf(rel)].some((p) => keep.has(p))) continue;
    const drop = isOverCap(rel) || gone.has(rel) || isDeletedLink(rel);
    (drop ? remove : rest).push(rel);
  }
  const { leftover, restore } = compareWithHead(repoDst, rest);
  // A `.gitignore` can also be lost with its folder, and the files it hides here must stay private.
  const old = leftover.filter((rel) => !isIgnoreFile(rel));
  remove.push(...old);
  return {
    staged: [...staged].some((rel) => !keep.has(rel)) || remove.length > 0,
    remove,
    restore,
    keep,
    kept: rest.length - old.length,
  };
}

/** Remove `dir` and the folders in it that hold no files, but not those behind `keep`. Never follows links. */
export function pruneEmptyDirs(dir: string, keep: readonly string[] = []): void {
  if (isBehind(dir, keep)) return;
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) pruneEmptyDirs(join(dir, e.name), keep);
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
  // Each `.gitignore` last: a push can stop in between, and it hides the others until then.
  const rulesLast = plan.remove.toSorted((a, b) => +isIgnoreFile(a) - +isIgnoreFile(b));
  for (const rel of rulesLast) rmSync(join(repoDst, rel), { force: true });
  for (const rel of listFiles(tmp).filter((rel) => !plan.keep.has(rel))) {
    const dst = join(repoDst, rel);
    const blocker = obstruction(repoDst, dst);
    if (blocker !== undefined) rmSync(blocker, { recursive: true, force: true });
    mkdirSync(dirname(dst), { recursive: true });
    refreshTime(join(tmp, rel));
    renameAtomicRetry(join(tmp, rel), dst);
  }
  rmSync(tmp, { recursive: true, force: true });
  // An empty `.git` left behind would make the gitlink guard refuse every later push.
  if (!lstatSync(repoDst, { throwIfNoEntry: false })?.isDirectory()) return;
  pruneEmptyDirs(
    repoDst,
    [...plan.keep].map((rel) => join(repoDst, rel)),
  );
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

/** Remove the temp folders and file a stopped push left; the allow-list would refuse every later push. */
export function clearStrayCopies(repoProjects: string, map: PathMap): void {
  rmSync(join(repoProjects, '..', '..', TMP_FILE), { force: true });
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
  /** What the other machines have. */
  theirs: Theirs;
  /** Copy one local project folder, but not the paths of `leave`, to a path that holds nothing. */
  copyLocal: (localDir: string, dst: string, leave: ReadonlySet<string>) => void;
};

/** One project's push, decided before anything is written. */
export type ProjectPush = {
  logical: string;
  repoDst: string;
  /** How many files that only the repo has a full re-copy keeps. */
  kept: number;
  localDir: string;
  /** Local files push looked at, relative to `localDir`. */
  rels: string[];
  /** Files deleted here since the last push, relative to `localDir`. */
  gone: string[];
  judged: Judged;
  /** Whether `write` would stage anything. */
  wouldStage: () => boolean;
  /** Write it; returns whether it staged anything. */
  write: () => boolean;
};

/**
 * Decide how to push one project: the manifest's changes file by file, or a full re-copy.
 *
 * @param linked - What `ownLinks` found. Neither these links nor their repo copies are touched.
 */
export function planProject(
  logical: string,
  localDir: string,
  repoDst: string,
  ctx: PushContext,
  linked: readonly string[],
): ProjectPush {
  assertReachable(localDir);
  const { selection, theirs } = ctx;
  const under = (paths: Iterable<string> = []): string[] =>
    [...paths]
      .filter((src) => repoPath(localDir, repoDst, src) !== undefined)
      .map((src) => relative(localDir, src));
  const gone = under(ctx.deleted);
  const isSelective =
    selection !== undefined && !selectionNeedsMirror(selection, localDir, repoDst);
  if (!isSelective) {
    assertTempNamesFree(logical, ctx.map);
    assertPlainLocalDir(localDir);
  }
  const rels = isSelective
    ? under(selection.changed)
    : stageableFiles(localDir, Infinity).filter((rel) => !linked.includes(rel));
  const judged = judgeProject(theirs, logical, localDir, { rels, gone });
  const project = { logical, repoDst, localDir, rels, gone, judged };
  const abs = (paths: readonly string[]): string[] => paths.map((rel) => join(localDir, rel));
  const deleted = abs(gone.filter((rel) => !judged.spared.has(rel)));
  if (isSelective) {
    const sel = { changed: new Set(abs(rels.filter((rel) => !judged.keep.has(rel)))), deleted };
    return {
      ...project,
      kept: 0,
      wouldStage: () => selectiveWouldChange(sel, localDir, repoDst),
      write: () => {
        for (const rel of judged.tooBig) skipOversize(join(localDir, rel));
        const count = applySelective(sel, localDir, repoDst);
        putBack(theirs, repoDst, judged);
        return count > 0;
      },
    };
  }
  const compare = ctx.compareWithHead;
  // The sync repo can spell a linked folder differently.
  const own = linked.map((rel) => join(repoDst, rel));
  const synced = listFiles(repoDst).filter((rel) => isBehind(join(repoDst, rel), own));
  const keep = new Set([...judged.keep.keys(), ...linked, ...synced]);
  const plan = planMirror(localDir, repoDst, compare, deleted, undefined, keep);
  const leave = new Set(abs(linked));
  return {
    ...project,
    kept: plan.kept,
    wouldStage: () => plan.staged,
    write: () => {
      applyMirror(plan, ctx.repo, repoDst, (tmp) => ctx.copyLocal(localDir, tmp, leave));
      putBack(theirs, repoDst, judged);
      return plan.staged;
    },
  };
}

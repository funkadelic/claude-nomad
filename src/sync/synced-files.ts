/**
 * Decides what push does with each skill, project `.claude` file and native Windows shared file.
 * The one owner of those rules: it compares the local file, the sync repo's upstream commit, and
 * the record of what was last in sync here. `synced-apply.ts` carries the plan out.
 */

import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';

import { isDeniedName } from '../core/config.ts';
import { die } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { idsOnDisk, ignoredIn, type SyncedState } from './synced-state.ts';

/** One synced folder, or one synced file, whose only relative path is then `''`. */
export type SyncedRoot = {
  /** Absolute local path. */
  local: string;
  /** Path in the sync repo, with `/`. */
  repo: string;
  /** Whether a relative path never syncs. */
  isExcluded: (rel: string) => boolean;
  /** Folder in it with one skill per subfolder: `''` when that is the synced folder itself. */
  skills?: '' | 'skills';
};

/** What to do with one file. `keep` is a file only the sync repo has, `hold` one that stays private. */
export type Verdict = 'same' | 'leave' | 'copy' | 'replace' | 'delete' | 'keep' | 'hold';

/** One file of a synced folder. `rel` has the platform's separator. */
export type SyncedRow = {
  rel: string;
  repoPath: string;
  /** Absolute local path, whether or not the file is there. */
  abs: string;
  isLocal: boolean;
  theirs: string | undefined;
  base: string | undefined;
  verdict: Verdict;
};

/** Everything push does to one synced folder, as relative paths. */
export type SyncedPlan = {
  rows: SyncedRow[];
  copy: string[];
  remove: string[];
  replaced: string[];
  left: string[];
  kept: string[];
  held: string[];
  /** The part of `held` git could not check. */
  unchecked: string[];
};

/**
 * Describe one synced folder.
 *
 * @param deny - Names that never sync, at any depth.
 * @param isRootDenied - Names that never sync at the top level only.
 */
export function syncedRoot(
  local: string,
  repo: string,
  deny: Set<string>,
  isRootDenied: (name: string) => boolean = () => false,
): SyncedRoot {
  const isExcluded = (rel: string): boolean => {
    const names = rel.split(sep);
    return isRootDenied(names[0]) || names.some((name) => isDeniedName(deny, name));
  };
  return { local, repo, isExcluded };
}

/** Whether the local side is a real folder: not missing, not a link, not a file. */
export const hasRealFolder = (root: SyncedRoot): boolean =>
  lstatSync(root.local, { throwIfNoEntry: false })?.isDirectory() === true;

/** Repo path of `rel` in `root`. */
export const repoPathOf = (root: SyncedRoot, rel: string): string =>
  rel === '' ? root.repo : `${root.repo}/${rel.split(sep).join('/')}`;

/** Record key. Both sides are in it, so a moved or renamed project has no record. */
export const recordKey = (row: Pick<SyncedRow, 'repoPath' | 'abs'>): string =>
  `${row.repoPath}\0${row.abs}`;

/**
 * Decide one file.
 *
 * @param local - The local file's possible ids; empty when it is gone.
 * @param theirs - Its id in the upstream commit.
 * @param base - Its id when it was last in sync here.
 */
export function decide(local: readonly string[], theirs?: string, base?: string): Verdict {
  if (local.length === 0) return base !== undefined && theirs === base ? 'delete' : 'keep';
  if (theirs !== undefined && local.includes(theirs)) return 'same';
  if (base !== undefined && local.includes(base)) return 'leave';
  return theirs === undefined || theirs === base ? 'copy' : 'replace';
}

/** Refuse when a folder above the target in the sync repo is a link or a file. */
function assertPlainParents(root: SyncedRoot, repo: string): void {
  const target = join(repo, root.repo);
  const blocker = obstruction(join(repo, 'shared'), target);
  if (blocker === undefined || blocker === target) return;
  die(
    `${escapeUnsafe(blocker)} is a link or a file, not a real folder. Put the real folder there, then try again.`,
  );
}

/** Whether both spellings name one file, as on a disk that ignores case. */
const isOneFile = (a: string, b: string): boolean =>
  existsSync(a) && lstatSync(a, { bigint: true }).ino === lstatSync(b, { bigint: true }).ino;

/** Local files of `root`, each under the sync repo's spelling when the disk treats both as one file. */
export function localFiles(root: SyncedRoot, state: SyncedState, theirs: string[]): Set<string> {
  const local = new Set(listFiles(root.local, root.isExcluded));
  const spelled = new Map([...local].map((rel) => [looseKey(rel), rel]));
  for (const rel of theirs) {
    const here = spelled.get(looseKey(rel));
    if (here === undefined || local.has(rel) || state.theirs.has(repoPathOf(root, here))) continue;
    if (!isOneFile(join(root.local, rel), join(root.local, here))) continue;
    local.delete(here);
    local.add(rel);
  }
  return local;
}

/** Whether `rel` is in the folder of the file `other`, or below it, on a disk that ignores case too. */
const isBeside = (rel: string, other: string): boolean =>
  parentsOf(looseKey(rel)).includes(dirname(other) === '.' ? '' : looseKey(dirname(other)));

/**
 * Hold back new files that a local `.gitignore` keeps private. Not even a copy git ignores may reach
 * the sync repo: it would become an ordinary file once another machine changes the `.gitignore`.
 * Returns what git could not check, also held.
 */
function holdIgnored(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): string[] {
  const ignores = rows.filter((r) => basename(r.rel) === '.gitignore');
  const atRisk = rows.filter(
    (r) =>
      r.verdict === 'copy' && r.theirs === undefined && ignores.some((s) => isBeside(r.rel, s.rel)),
  );
  if (atRisk.length === 0) return [];
  const ignored = ignoredIn(
    state.repo,
    root.local,
    atRisk.map((r) => r.rel),
    true,
  );
  const held = atRisk.filter((r) => ignored?.has(r.rel) !== false);
  for (const row of held) row.verdict = 'hold';
  return ignored === undefined ? held.map((r) => r.rel) : [];
}

/** The skill folder `rel` is in, if any. */
function skillOf(root: SyncedRoot, rel: string): string | undefined {
  if (root.skills === undefined) return undefined;
  const names = rel.split(sep);
  if (root.skills !== '' && names[0] !== root.skills) return undefined;
  const depth = root.skills === '' ? 1 : 2;
  return names.length > depth ? names.slice(0, depth).join(sep) : undefined;
}

/**
 * When a skill another machine deleted has a change to send, send all of it: part of a skill is a
 * broken one, and the next pull would remove the rest here too. Returns whether there was any.
 */
function sendWholeSkills(root: SyncedRoot, rows: SyncedRow[]): boolean {
  const skillsOf = (some: SyncedRow[]): Set<string | undefined> =>
    new Set(some.map((r) => skillOf(root, r.rel)));
  const upstream = skillsOf(rows.filter((r) => r.theirs !== undefined));
  const changed = skillsOf(rows.filter((r) => r.verdict === 'copy'));
  const rest = rows.filter((r) => {
    const skill = skillOf(root, r.rel);
    return (
      r.verdict === 'leave' && skill !== undefined && changed.has(skill) && !upstream.has(skill)
    );
  });
  for (const row of rest) row.verdict = 'copy';
  return rest.length > 0;
}

/** Paths in the upstream commit's copy of `root`, relative to it. */
export function treeFiles(root: SyncedRoot, state: SyncedState): string[] {
  return [...state.theirs.keys()]
    .filter((path) => path === root.repo || path.startsWith(`${root.repo}/`))
    .map((path) => path.slice(root.repo.length + 1).replaceAll('/', sep));
}

/** `treeFiles`, after refusing a link or a file above the repo folder. */
export function upstreamFiles(root: SyncedRoot, state: SyncedState): string[] {
  assertPlainParents(root, state.repo);
  return treeFiles(root, state);
}

/** Plan one synced folder, writing nothing. */
export function planFiles(root: SyncedRoot, state: SyncedState): SyncedPlan {
  const inGit = upstreamFiles(root, state);
  const theirs = inGit.filter((rel) => !root.isExcluded(rel));
  const local = localFiles(root, state, theirs);

  const files = [...new Set([...local, ...theirs])].map((rel) => {
    const at = { rel, repoPath: repoPathOf(root, rel), abs: join(root.local, rel) };
    const base: unknown = state.record?.[recordKey(at)]?.hash;
    return {
      ...at,
      isLocal: local.has(rel),
      theirs: state.theirs.get(at.repoPath),
      base: typeof base === 'string' ? base : undefined,
    };
  });
  const here = files.filter((f) => f.isLocal);
  const ids = idsOnDisk(
    state,
    here.map((f) => ({ ...f, wanted: [f.theirs, f.base] })),
  );
  const idsOf = new Map(here.map((f, i) => [f.rel, ids[i]]));
  const rows: SyncedRow[] = files.map((f) => ({
    ...f,
    verdict: decide(idsOf.get(f.rel) ?? [], f.theirs, f.base),
  }));
  const unchecked = holdIgnored(root, state, rows);
  // Held files are no change to send. What goes along with one may have to be held itself.
  if (sendWholeSkills(root, rows)) unchecked.push(...holdIgnored(root, state, rows));

  const pick = (...verdicts: Verdict[]): string[] =>
    rows.filter((r) => verdicts.includes(r.verdict)).map((r) => r.rel);
  const copy = new Set(pick('copy', 'replace'));
  const copyDirs = new Set([...copy].flatMap(parentsOf));
  // A repo file where this machine now has a folder, or the other way round, cannot stay.
  const isInTheWay = (rel: string): boolean =>
    copyDirs.has(rel) || parentsOf(rel).some((dir) => copy.has(dir));
  const inTheWay = pick('keep').filter(isInTheWay);
  return {
    rows,
    copy: [...copy],
    remove: [...inGit.filter(root.isExcluded), ...pick('delete'), ...inTheWay],
    replaced: [...pick('replace'), ...inTheWay],
    left: pick('leave'),
    // Something that is neither a file nor a link is `keep` too, and not in the sync repo.
    kept: pick('keep').filter((rel) => state.theirs.has(repoPathOf(root, rel)) && !isInTheWay(rel)),
    held: pick('hold'),
    unchecked,
  };
}

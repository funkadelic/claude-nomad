/**
 * Decides what push does with each skill, project `.claude` file and native Windows shared file.
 * The one owner of those rules: it compares the local file, the sync repo's upstream commit, and
 * the record of what was last in sync here. `synced-apply.ts` carries the plan out.
 */

import { existsSync, lstatSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import { isDeniedName } from '../core/config.ts';
import { die } from '../core/utils.ts';
import { ABSENT, decide, decideSkill, type SyncedRow, type Verdict } from './synced-decide.ts';
import { historyOf } from './synced-history.ts';
import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { idsOnDisk, ignoredIn, ignoreRules, type SyncedState } from './synced-state.ts';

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
  /** A changed file of each skill sent whole again after another machine deleted it. */
  resent: string[];
  /** A changed file of each skill deleted here that stays, as another machine changed it. */
  spared: string[];
  /** Files of skills that changed here and are not sent, as the other copy stays. */
  unsent: string[];
  /** New files that another machine's `.gitignore` hides, so git will not commit them. */
  hidden: string[];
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

const isSent = (r: SyncedRow): boolean => r.verdict === 'copy' || r.verdict === 'replace';

/** Path of a file in the local folder, which may spell a skill's name differently than `rel`. */
export const relOnDisk = (root: SyncedRoot, row: Pick<SyncedRow, 'abs'>): string =>
  relative(root.local, row.abs);

/**
 * Hold back files that a local `.gitignore` keeps private, also where the sync repo has a file of
 * that name. Not even a copy git ignores may reach the sync repo: it would become an ordinary file
 * once another machine changes the `.gitignore`. Returns what git could not check, held as well.
 */
function holdIgnored(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): string[] {
  const ignores = rows.filter((r) => basename(r.rel) === '.gitignore');
  const atRisk = rows.filter(
    (r) => r.ids.length > 0 && r.verdict !== 'same' && ignores.some((s) => isBeside(r.rel, s.rel)),
  );
  if (atRisk.length === 0) return [];
  const ignored = ignoredIn(
    state.repo,
    root.local,
    atRisk.map((r) => relOnDisk(root, r)),
    true,
  );
  const held = atRisk.filter((r) => ignored?.has(relOnDisk(root, r)) !== false);
  const unchecked = ignored === undefined ? held.filter(isSent).map((r) => r.rel) : [];
  for (const row of held) row.verdict = 'hold';
  return unchecked;
}

/**
 * The skill `rel` belongs to, if any: its name in the skills folder, a link or a single file too.
 *
 * @param isOne - Whether the skills folder itself is a link or a file on one side.
 */
function skillOf(root: SyncedRoot, rel: string, isOne: boolean): string | undefined {
  if (root.skills === undefined) return undefined;
  const names = rel.split(sep);
  if (root.skills === '') return names[0];
  if (names[0] !== root.skills) return undefined;
  return names.slice(0, isOne ? 1 : 2).join(sep);
}

/** Decide each skill in `rows` as a whole. */
function decideSkills(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
): Pick<SyncedPlan, 'resent' | 'spared' | 'unsent'> {
  const isOne = root.skills !== '' && rows.some((r) => r.rel === root.skills);
  const skills = new Map<string, SyncedRow[]>();
  for (const row of rows) {
    const skill = skillOf(root, row.rel, isOne);
    if (skill !== undefined) skills.set(skill, [...(skills.get(skill) ?? []), row]);
  }
  // Before the first push nothing is another machine's, so having no record means nothing.
  const hasRecord = state.record !== undefined || state.firstCommit === '';
  const wasSynced = historyOf(state);
  const notes = [...skills].map(([skill, own]) => decideSkill(skill, own, hasRecord, wasSynced));
  return {
    resent: notes.flatMap((n) => n.resent ?? []),
    spared: notes.flatMap((n) => n.spared ?? []),
    unsent: notes.flatMap((n) => n.unsent),
  };
}

/**
 * Skills whose name is spelled differently upstream while the disk treats both as one folder, by
 * their upstream name. Without this, a new file in one would look like part of another skill.
 */
function respelledSkills(
  root: SyncedRoot,
  local: Iterable<string>,
  theirs: string[],
): Map<string, string> {
  const namesIn = (rels: Iterable<string>): Set<string> =>
    new Set([...rels].map((rel) => skillOf(root, rel, false)).filter((n) => n !== undefined));
  const upstream = namesIn(theirs);
  const known = new Map([...upstream].map((name) => [looseKey(name), name]));
  const respelled = new Map<string, string>();
  for (const here of namesIn(local)) {
    const there = known.get(looseKey(here));
    if (there === undefined || upstream.has(here)) continue;
    if (isOneFile(join(root.local, there), join(root.local, here))) respelled.set(there, here);
  }
  return respelled;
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

/** Every file of `root` on either side, with what `decide` says of it. */
function readRows(root: SyncedRoot, state: SyncedState, theirs: string[]): SyncedRow[] {
  const onDisk = localFiles(root, state, theirs);
  const respelled = respelledSkills(root, onDisk, theirs);
  const names = new Map([...respelled].map(([there, here]) => [here, there]));
  const rename = (rel: string, by: Map<string, string>): string => {
    const skill = skillOf(root, rel, false) ?? '';
    return (by.get(skill) ?? skill) + rel.slice(skill.length);
  };
  const local = new Set([...onDisk].map((rel) => rename(rel, names)));
  const files = [...new Set([...local, ...theirs])].map((rel) => {
    const abs = join(root.local, rename(rel, respelled));
    const at = { rel, repoPath: repoPathOf(root, rel), abs };
    const { hash, mine }: { hash?: unknown; mine?: unknown } = state.record?.[recordKey(at)] ?? {};
    const base = typeof hash === 'string' ? hash : undefined;
    return {
      ...at,
      theirs: state.theirs.get(at.repoPath),
      base: base === ABSENT ? undefined : base,
      mine: base !== undefined && typeof mine === 'string' ? mine : base,
    };
  });
  const here = files.filter((f) => local.has(f.rel));
  const ids = idsOnDisk(
    state,
    here.map((f) => ({ ...f, wanted: [f.theirs, f.mine] })),
  );
  const idsOf = new Map(here.map((f, i) => [f.rel, ids[i]]));
  return files.map((f) => {
    const row = { ...f, ids: idsOf.get(f.rel) ?? [] };
    return { ...row, verdict: decide(row) };
  });
}

/** Plan one synced folder, writing nothing. */
export function planFiles(root: SyncedRoot, state: SyncedState): SyncedPlan {
  const inGit = upstreamFiles(root, state);
  const rows = readRows(
    root,
    state,
    inGit.filter((rel) => !root.isExcluded(rel)),
  );
  const unchecked = holdIgnored(root, state, rows);

  const fresh = rows.filter((r) => r.verdict === 'copy' && r.theirs === undefined);
  const rules = ignoreRules(
    state.repo,
    fresh.map((r) => r.repoPath),
  );
  // Rules in this folder come from its other copy, which may be replaced; those above it stay.
  const isOwnRule = (rule: string): boolean => rule.startsWith(`${root.repo}/`);
  const isDropped = (r: SyncedRow): boolean =>
    rules.has(r.repoPath) && !isOwnRule(rules.get(r.repoPath)!);
  const notes = decideSkills(
    root,
    state,
    rows.filter((r) => r.verdict !== 'hold' && !isDropped(r)),
  );

  const pick = (...verdicts: Verdict[]): string[] =>
    rows.filter((r) => verdicts.includes(r.verdict)).map((r) => r.rel);
  const copy = new Set(pick('copy', 'replace'));
  const copyDirs = new Set([...copy].flatMap(parentsOf));
  // A repo file where this machine now has a folder, or the other way round, cannot stay.
  const isInTheWay = (rel: string): boolean =>
    copyDirs.has(rel) || parentsOf(rel).some((dir) => copy.has(dir));
  const inTheWay = pick('keep').filter(isInTheWay);
  const changing = new Set(
    rows.filter((r) => isSent(r) || r.verdict === 'delete').map((r) => r.repoPath),
  );
  const isHidden = (r: SyncedRow): boolean => {
    const rule = rules.get(r.repoPath);
    return rule !== undefined && isSent(r) && isOwnRule(rule) && !changing.has(rule);
  };
  return {
    rows,
    copy: [...copy],
    remove: [...inGit.filter(root.isExcluded), ...pick('delete'), ...inTheWay],
    replaced: [
      ...pick('replace'),
      ...rows.filter((r) => r.verdict === 'delete' && r.theirs !== r.base).map((r) => r.rel),
      ...inTheWay,
    ],
    left: pick('leave'),
    // Something that is neither a file nor a link is `keep` too, and not in the sync repo.
    kept: pick('keep').filter((rel) => state.theirs.has(repoPathOf(root, rel)) && !isInTheWay(rel)),
    held: pick('hold'),
    unchecked,
    ...notes,
    hidden: rows.filter(isHidden).map((r) => r.rel),
  };
}

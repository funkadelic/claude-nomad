/**
 * Decides what push does with each skill, project `.claude` file and native Windows shared file.
 * The one owner of those rules: it compares the local file, the sync repo's upstream commit, and
 * the record of what was last in sync here. `synced-apply.ts` carries the plan out.
 */

import { basename, dirname, join } from 'node:path';

import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { listFiles } from './remap.size.ts';
import { ABSENT, decide, decideSkill, type SyncedRow, type Verdict } from './synced-decide.ts';
import { historyOf } from './synced-history.ts';
import { ignoredIn, ignoreRules } from './synced-ignore.ts';
import {
  folderKey,
  isOneFile,
  localFiles,
  recordKey,
  relOnDisk,
  repoPathOf,
  skillOf,
  upstreamFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';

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
  /** A changed file of each skill that was never in sync here, and that the sync repo lacks. */
  added: string[];
  /** Files of skills that changed here and are not sent, as the other copy stays. */
  unsent: string[];
  /** New files that another machine's `.gitignore` hides, so git will not commit them. */
  hidden: string[];
};

/**
 * A lookup for record entries. The sync repo and the disk can spell a name differently, and the sync
 * repo's spelling is gone once another machine deletes the file, so one of the two may differ in case.
 */
function entriesOf(
  state: SyncedState,
): (at: Pick<SyncedRow, 'repoPath' | 'abs'>) => { hash?: unknown; mine?: unknown } {
  const record = state.record ?? {};
  const loose = new Map<string, string>();
  for (const key of Object.keys(record)) {
    const [repoPath, abs = ''] = key.split('\0');
    loose.set(`${repoPath}\0${looseKey(abs)}`, key).set(`${looseKey(repoPath)}\0${abs}`, key);
  }
  return ({ repoPath, abs }) =>
    record[recordKey({ repoPath, abs })] ??
    record[loose.get(`${repoPath}\0${looseKey(abs)}`) ?? ''] ??
    record[loose.get(`${looseKey(repoPath)}\0${abs}`) ?? ''] ??
    {};
}

/** Whether `rel` is in the folder of the file `other`, or below it, on a disk that ignores case too. */
const isBeside = (rel: string, other: string): boolean =>
  parentsOf(looseKey(rel)).includes(dirname(other) === '.' ? '' : looseKey(dirname(other)));

const isSent = (r: SyncedRow): boolean => r.verdict === 'copy' || r.verdict === 'replace';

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

/** Decide each skill in `rows` as a whole. */
function decideSkills(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
): Pick<SyncedPlan, 'resent' | 'spared' | 'added' | 'unsent'> {
  const isOne = root.skills !== '' && rows.some((r) => r.rel === root.skills);
  const skills = new Map<string, SyncedRow[]>();
  for (const row of rows) {
    const skill = skillOf(root, row.rel, isOne);
    if (skill !== undefined) skills.set(skill, [...(skills.get(skill) ?? []), row]);
  }
  // Before the first push nothing is another machine's, so having no record means nothing.
  const hasRecord = state.record?.[folderKey(root)] !== undefined || state.firstCommit === '';
  const wasSynced = historyOf(state);
  const notes = [...skills].map(([skill, own]) => decideSkill(skill, own, hasRecord, wasSynced));
  return {
    resent: notes.flatMap((n) => n.resent ?? []),
    spared: notes.flatMap((n) => n.spared ?? []),
    added: notes.flatMap((n) => n.added ?? []),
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

/** Every file of `root` on either side, with what `decide` says of it. */
function readRows(root: SyncedRoot, state: SyncedState, theirs: string[]): SyncedRow[] {
  const onDisk = localFiles(root, state, theirs);
  // From the plain listing: `localFiles` already gives known files their upstream spelling.
  const respelled = respelledSkills(root, listFiles(root.local, root.isExcluded), theirs);
  const names = new Map([...respelled].map(([there, here]) => [here, there]));
  const rename = (rel: string, by: Map<string, string>): string => {
    const skill = skillOf(root, rel, false) ?? '';
    return (by.get(skill) ?? skill) + rel.slice(skill.length);
  };
  const local = new Set([...onDisk].map((rel) => rename(rel, names)));
  const entryFor = entriesOf(state);
  const files = [...new Set([...local, ...theirs])].map((rel) => {
    const abs = join(root.local, rename(rel, respelled));
    const at = { rel, repoPath: repoPathOf(root, rel), abs };
    const { hash, mine } = entryFor(at);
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

/**
 * Local files the sync repo lacks and git would not commit: `dropped` because of a rule outside this
 * folder, `hidden` with the repo path of another machine's `.gitignore` in it.
 */
function findIgnored(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
): { dropped: Set<SyncedRow>; hidden: Map<SyncedRow, string> } {
  const fresh = rows.filter(
    (r) => r.ids.length > 0 && r.theirs === undefined && r.verdict !== 'hold',
  );
  const rules = ignoreRules(
    state.repo,
    fresh.map((r) => r.repoPath),
  );
  const dropped = new Set<SyncedRow>();
  const hidden = new Map<SyncedRow, string>();
  for (const row of fresh) {
    const rule = rules.get(row.repoPath);
    if (rule === undefined) continue;
    if (!rule.startsWith(`${root.repo}/`)) dropped.add(row);
    // One the upstream commit lacks was left by a stopped push, and goes before the next commit.
    else if (state.theirs.has(rule)) hidden.set(row, rule);
  }
  return { dropped, hidden };
}

/**
 * Leave another machine's new or changed `.gitignore` alone while it hides a file that is only here:
 * without it that file would go out. Returns the local versions that are not sent because of that.
 */
function keepTheirRules(rows: SyncedRow[], inUse: Set<string>): string[] {
  const kept = rows.filter(
    (r) =>
      inUse.has(r.repoPath) &&
      r.theirs !== r.base &&
      (r.verdict === 'replace' || r.verdict === 'delete'),
  );
  for (const r of kept) r.verdict = r.ids.length > 0 ? 'leave' : 'keep';
  return kept.filter((r) => r.verdict === 'leave').map((r) => r.rel);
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

  const { dropped, hidden } = findIgnored(root, state, rows);
  const isIgnored = (r: SyncedRow): boolean => dropped.has(r) || hidden.has(r);
  // Git will not commit these, so they must not push another machine's file out of their way.
  const upstreamDirs = new Set(inGit.flatMap(parentsOf));
  const isBlocked = (r: SyncedRow): boolean =>
    upstreamDirs.has(r.rel) ||
    parentsOf(r.rel).some((dir) => state.theirs.has(repoPathOf(root, dir)));
  const notSent = [...hidden.keys()].filter(isSent);
  for (const r of rows) if (isIgnored(r) && isBlocked(r)) r.verdict = 'leave';
  const notes = decideSkills(
    root,
    state,
    rows.filter((r) => r.verdict !== 'hold' && !isIgnored(r)),
  );
  const keptRules = keepTheirRules(rows, new Set(hidden.values()));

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
    unsent: [...notes.unsent, ...keptRules],
    hidden: notSent.filter((r) => !changing.has(hidden.get(r)!)).map((r) => r.rel),
  };
}

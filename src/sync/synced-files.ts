/**
 * Decides what push does with each skill, project `.claude` file and native Windows shared file.
 * The one owner of those rules: it compares the local file, the sync repo's upstream commit, and
 * the record of what was last in sync here. `synced-apply.ts` carries the plan out.
 */

import { basename, dirname, join } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import type { ManifestEntry } from './manifest.ts';
import { looseKey } from './remap.head.ts';
import { parentsOf } from './remap.mirror.ts';
import { listFiles } from './remap.size.ts';
import {
  ABSENT,
  contentOf,
  decide,
  decideSkill,
  isChangedHere,
  isCache,
  isTaken,
  type SyncedRow,
  type Verdict,
} from './synced-decide.ts';
import { historyOf, pastBlobs } from './synced-history.ts';
import { ignoredIn, ignoreRules, rulesOnDisk } from './synced-ignore.ts';
import { findLost, type Lost } from './synced-lost.ts';
import {
  folderKey,
  isOwnLink,
  isWithin,
  localFiles,
  relOnDisk,
  repoPathOf,
  skillOf,
  upstreamFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { entriesOf, rename, respelledFolders } from './synced-spelling.ts';
import { rowsAfterPull } from './synced-pulled.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';
import { broughtInto, idsBrought, settleRows } from './synced-unfinished.ts';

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
  /** The changed files of each skill sent whole again after another machine deleted it. */
  resent: string[][];
  /** A changed file of each skill deleted here that stays, as another machine changed it. */
  spared: string[];
  /** The files of each skill that was never in sync here, and that the sync repo lacks. */
  added: string[][];
  /** The changed files of each skill another machine deleted that may be here only in part. */
  dropped: string[][];
  /** Files of skills that changed here and are not sent, as the other copy stays. */
  unsent: string[];
  /** New files that another machine's `.gitignore` hides, so git will not commit them. */
  hidden: string[];
  /** Files a missing `.gitignore` hid, which stay private (`synced-lost.ts`). */
  freed: SyncedRow[];
  /** Where those `.gitignore` files were. */
  lostRules: string[];
  /** Files a stopped pull may have changed, and that this push neither sends nor deletes. */
  undecided: string[];
  /** How many files stay in the sync repo because this folder has nothing left (`isEmptied`). */
  emptied: number;
  /** Every file git will not commit. For a pull, not those another machine's `.gitignore` hides. */
  ignored: Set<string>;
  /** Links to their own copy in the sync repo. What is there is this machine's, so push leaves it. */
  linked: Set<string>;
};

/** Whether `rel` is in the folder of the file `other`, or below it, on a disk that ignores case too. */
const isBeside = (rel: string, other: string): boolean =>
  parentsOf(looseKey(rel)).includes(dirname(other) === '.' ? '' : looseKey(dirname(other)));

const isRule = (r: SyncedRow): boolean => basename(r.rel) === '.gitignore';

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

/**
 * The `.gitignore` files that are missing here, in a folder that still has files. It may be lost, so
 * push leaves it in the sync repo, unless the user deleted it from the sync repo folder as well.
 */
function keepMissingRules(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): Set<SyncedRow> {
  if (root.skills === undefined) return new Set();
  const here = rows.filter((r) => r.ids.length > 0 && !isCache(r.rel));
  const missing = rows.filter(
    (r) =>
      isRule(r) &&
      r.ids.length === 0 &&
      lexists(join(state.repo, r.repoPath)) &&
      here.some((other) => isBeside(other.rel, r.rel)),
  );
  for (const r of missing) r.verdict = 'keep';
  return new Set(missing);
}

/** Hold back the files a missing `.gitignore` hid. Returns those that push would have sent. */
function holdFreed(root: SyncedRoot, rows: SyncedRow[], { files }: Lost): SyncedRow[] {
  // The sync repo and the disk can spell a name in another case.
  const names = new Set([...files].map(looseKey));
  const held = rows.filter((r) => r.verdict !== 'same' && names.has(looseKey(relOnDisk(root, r))));
  const freed = held.filter((r) => isSent(r) && !isCache(r.rel));
  for (const r of held) r.verdict = 'hold';
  return freed;
}

/** Decide each skill in `rows` as a whole. */
function decideSkills(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
): Pick<SyncedPlan, 'resent' | 'spared' | 'added' | 'dropped' | 'unsent'> {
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
    resent: notes.flatMap((n) => (n.resent ? [n.resent] : [])),
    spared: notes.flatMap((n) => n.spared ?? []),
    added: notes.flatMap((n) => (n.added ? [n.added] : [])),
    dropped: notes.flatMap((n) => (n.dropped?.length ? [n.dropped] : [])),
    unsent: notes.flatMap((n) => n.unsent),
  };
}

/** Every file of `root` on either side, with what `decide` says of it. */
function readRows(root: SyncedRoot, state: SyncedState, theirs: string[]): SyncedRow[] {
  const onDisk = localFiles(root, state, theirs);
  // From the plain listing: `localFiles` already gives known files their upstream spelling.
  const respelled = respelledFolders(root, listFiles(root.local, root.isExcluded), theirs);
  const names = new Map([...respelled].map(([there, here]) => [here, there]));
  const local = new Set([...onDisk].map((rel) => rename(rel, names)));
  const entryFor = entriesOf(root, state);
  const files = [...new Set([...local, ...theirs])].map((rel) => {
    const abs = join(root.local, rename(rel, respelled));
    const at = { rel, repoPath: repoPathOf(root, rel), abs };
    const entry = entryFor(at);
    const linked = entry.linked === true && !local.has(rel) ? entry : undefined;
    const { hash, mine, settled } = linked === undefined ? entry : {};
    const base = typeof hash === 'string' ? hash : undefined;
    return {
      ...at,
      theirs: state.theirs.get(at.repoPath),
      base: base === ABSENT ? undefined : base,
      mine: base !== undefined && typeof mine === 'string' ? mine : base,
      // Only written back to the record, so its types are checked when it is read again.
      linked: linked as ManifestEntry | undefined,
      isSettled: settled === true,
    };
  });
  const here = files.filter((f) => local.has(f.rel));
  const brought = broughtInto(root, state);
  const ids = idsOnDisk(
    state,
    here.map((f) => ({
      ...f,
      wanted: [f.theirs, f.mine, ...idsBrought(brought, f.repoPath)],
    })),
  );
  const idsOf = new Map(here.map((f, i) => [f.rel, ids[i]]));
  const read = files.map((f) => ({ ...f, ids: idsOf.get(f.rel) ?? [] }));
  const isPulled = state.isPulledFirst === true && root.skills === '';
  const rows = (isPulled ? rowsAfterPull(state, read) : read).map((row) => ({
    ...row,
    verdict: decide(row),
  }));
  return brought === undefined ? rows : settleRows(root, state, rows, brought);
}

/** Local text of `.gitignore` files by repo path, `undefined` for one that is gone. */
type RuleTexts = ReadonlyMap<string, Buffer | undefined>;

/** The `.gitignore` files among `rows` with one of `verdicts`. */
const rulesWith = (rows: SyncedRow[], ...verdicts: Verdict[]): RuleTexts =>
  new Map(
    rows
      .filter((r) => basename(r.rel) === '.gitignore' && verdicts.includes(r.verdict))
      .map((r) => [r.repoPath, rulesOnDisk(r.abs)]),
  );

/**
 * Local files the sync repo lacks and git would not commit: `dropped` because of a rule outside this
 * folder, `hidden` with the repo path of another machine's `.gitignore` in it.
 *
 * @param changed - The `.gitignore` files the push is expected to send or delete.
 */
function findIgnored(
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
  changed: RuleTexts,
): { dropped: Set<SyncedRow>; hidden: Map<SyncedRow, string> } {
  const fresh = rows.filter(
    (r) => r.ids.length > 0 && r.theirs === undefined && r.verdict !== 'hold',
  );
  const rules = ignoreRules(
    state,
    root.repo,
    fresh.map((r) => r.repoPath),
    changed,
  );
  const dropped = new Set<SyncedRow>();
  const hidden = new Map<SyncedRow, string>();
  for (const row of fresh) {
    const rule = rules.get(row.repoPath);
    if (rule === undefined) continue;
    if (rule.startsWith(`${root.repo}/`)) hidden.set(row, rule);
    else dropped.add(row);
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
      inUse.has(r.repoPath) && !isTaken(r) && (r.verdict === 'replace' || r.verdict === 'delete'),
  );
  for (const r of kept) r.verdict = r.ids.length > 0 ? 'leave' : 'keep';
  return kept.filter((r) => r.ids.length > 0 && isChangedHere(r)).map((r) => r.rel);
}

/**
 * Whether a skills folder or a project's `.claude` that was synced here has no file left that push
 * would send. Something may have deleted the folder and made it again, so that is no deletion.
 */
const isEmptied = (
  root: SyncedRoot,
  state: SyncedState,
  rows: SyncedRow[],
  isIgnored: (r: SyncedRow) => boolean,
  linked: ReadonlySet<string>,
): boolean =>
  root.skills !== undefined &&
  state.record?.[folderKey(root)] !== undefined &&
  linked.size === 0 &&
  rows.every((r) => r.ids.length === 0 || r.verdict === 'hold' || isIgnored(r));

/** Whether another machine's file is in the way of a new one. */
function blockedBy(
  root: SyncedRoot,
  state: SyncedState,
  inGit: string[],
): (r: SyncedRow) => boolean {
  const upstreamDirs = new Set(inGit.flatMap(parentsOf));
  return (r) =>
    upstreamDirs.has(r.rel) ||
    parentsOf(r.rel).some((dir) => state.theirs.has(repoPathOf(root, dir)));
}

/**
 * Of the names nomad also syncs by itself, send only what is new or was changed only here, such as
 * `settings.json`. `updateHomeCopies` then makes the rest follow `shared/<name>`.
 */
function holdOwned(
  root: SyncedRoot,
  rows: SyncedRow[],
  isBlocked: (r: SyncedRow) => boolean,
): void {
  for (const r of rows) {
    if (!root.isOwned(r.rel) || r.verdict === 'same') continue;
    if (r.verdict !== 'copy' || isBlocked(r)) r.verdict = 'hold';
  }
}

/** Most times a folder is planned again. Two are enough in all known cases. */
const MAX_ROUNDS = 5;

/**
 * Plan one synced folder, writing nothing. Which files git ignores depends on the .gitignore files
 * that go out, and those depend on what is decided for their skills, so plan again until both fit.
 *
 * @param isPull - Count files that another machine's `.gitignore` hides as part of their skill: a
 *   pull that removes the skill removes them too.
 */
export function planFiles(root: SyncedRoot, state: SyncedState, isPull = false): SyncedPlan {
  const lost = findLost(root, state);
  let { plan, asked } = planOnce(root, state, isPull, lost);
  for (let round = 1; round < MAX_ROUNDS; round++) {
    const sent = rulesWith(plan.rows, 'copy', 'replace', 'delete');
    if (sent.size === asked.size && [...sent.keys()].every((path) => asked.has(path))) break;
    ({ plan, asked } = planOnce(root, state, isPull, lost, sent));
  }
  return plan;
}

/**
 * Leave a newer version alone where the file here is one that the sync repo had before, although no
 * record says so. The pull that follows takes the newer one, as it would without this push. Skills are
 * decided as a whole.
 */
function leaveOld(root: SyncedRoot, state: SyncedState, rows: SyncedRow[]): void {
  const unknown = rows.filter(
    (r) =>
      r.verdict === 'replace' && r.mine === undefined && skillOf(root, r.rel, false) === undefined,
  );
  if (unknown.length === 0) return;
  const past = pastBlobs(state, root.repo);
  for (const r of unknown) {
    if (r.ids.some((id) => past.get(r.repoPath)?.has(contentOf(id)!))) r.verdict = 'leave';
  }
}

const isMerged = (state: SyncedState, r: SyncedRow): boolean =>
  state.merged?.has(r.repoPath) === true;

/** Leave the files alone where the sync repo has our change and another machine's together. */
function leaveMerged(state: SyncedState, rows: SyncedRow[]): void {
  for (const r of rows.filter((r) => isMerged(state, r))) {
    if (r.verdict === 'hold' || r.verdict === 'same') continue;
    r.verdict = r.ids.length > 0 ? 'leave' : 'keep';
  }
}

/**
 * One round of `planFiles`.
 *
 * @param lost - What missing `.gitignore` files hid.
 * @param rules - The `.gitignore` files the round before sends. At first, those only this machine changed.
 */
function planOnce(
  root: SyncedRoot,
  state: SyncedState,
  isPull: boolean,
  lost: Lost,
  rules?: RuleTexts,
): { plan: SyncedPlan; asked: RuleTexts } {
  const inGit = upstreamFiles(root, state);
  const rows = readRows(
    root,
    state,
    inGit.filter((rel) => !root.isExcluded(rel)),
  );
  const linked = new Set(
    rows
      // One that is as upstream need not be here, in the preview of a sync.
      .filter(
        (r) =>
          r.ids.length > 0 &&
          r.verdict !== 'same' &&
          isOwnLink(r.abs, join(state.repo, r.repoPath)),
      )
      .map((r) => r.rel),
  );
  for (const r of rows) if (isWithin(r.rel, linked)) r.verdict = 'hold';
  const isBlocked = blockedBy(root, state, inGit);
  holdOwned(root, rows, isBlocked);
  const freed = holdFreed(root, rows, lost);
  const unchecked = holdIgnored(root, state, rows);
  if (!lost.isSure) unchecked.push(...freed.map((r) => r.rel));
  const missing = keepMissingRules(root, state, rows);

  const asked = rules ?? rulesWith(rows, 'copy', 'delete');
  const { dropped, hidden } = findIgnored(root, state, rows, asked);
  const isIgnored = (r: SyncedRow): boolean => dropped.has(r) || hidden.has(r);
  // Git will not commit hidden files, so they must not push another machine's file out of their way.
  // Files that using a skill makes are not worth a word.
  const [blocked, notSent] = [true, false].map((is) =>
    [...hidden.keys()].filter((r) => isSent(r) && !isCache(r.rel) && isBlocked(r) === is),
  );
  for (const r of rows) if (isIgnored(r) && isBlocked(r)) r.verdict = 'leave';
  const isEmpty = isEmptied(root, state, rows, isIgnored, linked);
  const gone = rows.filter(
    (r) => isEmpty && r.ids.length === 0 && r.theirs !== undefined && !root.isOwned(r.rel),
  );
  // Those the user deleted from the sync repo folder as well should go.
  for (const r of gone) r.verdict = lexists(join(state.repo, r.repoPath)) ? 'keep' : 'delete';
  const kept = gone.filter((r) => r.verdict === 'keep');
  const isLeftOut = (r: SyncedRow): boolean => (isPull ? dropped.has(r) : isIgnored(r));
  const counted = isEmpty
    ? []
    : rows
        .filter((r) => r.verdict !== 'hold' && !isLeftOut(r) && !missing.has(r))
        .filter((r) => !isMerged(state, r));
  const notes = decideSkills(
    root,
    state,
    counted.filter((r) => !root.isOwned(r.rel)),
  );
  if (state.isBeforePull === true) leaveOld(root, state, rows);
  leaveMerged(state, rows);
  const keptRules = keepTheirRules(rows, new Set(hidden.values()));

  const pick = (...verdicts: Verdict[]): string[] =>
    rows.filter((r) => verdicts.includes(r.verdict)).map((r) => r.rel);
  const copy = new Set(pick('copy', 'replace'));
  const copyDirs = new Set([...copy].flatMap(parentsOf));
  // A repo file where this machine now has a folder, or the other way round, cannot stay.
  const isInTheWay = (rel: string): boolean =>
    copyDirs.has(rel) || parentsOf(rel).some((dir) => copy.has(dir));
  const inTheWay = pick('keep').filter(isInTheWay);
  const unclear = new Set(rows.filter((r) => r.isUndecided).map((r) => r.rel));
  const plan = {
    rows,
    copy: [...copy],
    remove: [
      ...inGit.filter((rel) => root.isExcluded(rel) && !isWithin(rel, linked)),
      ...pick('delete'),
      ...inTheWay,
    ],
    replaced: [
      ...pick('replace'),
      ...rows
        .filter((r) => !isEmpty && r.verdict === 'delete' && r.theirs !== r.base)
        .map((r) => r.rel),
      ...inTheWay,
    ],
    left: pick('leave'),
    // Something that is neither a file nor a link is `keep` too, and not in the sync repo.
    kept: pick('keep').filter((rel) => state.theirs.has(repoPathOf(root, rel)) && !isInTheWay(rel)),
    held: pick('hold'),
    emptied: kept.some((r) => r.mine !== undefined || (r.linked && !isRule(r))) ? kept.length : 0,
    unchecked,
    undecided: pick('leave', 'keep').filter((rel) => unclear.has(rel) && !isInTheWay(rel)),
    ...notes,
    unsent: [...notes.unsent, ...keptRules, ...blocked.map((r) => r.rel)],
    // What nomad syncs by itself is named there.
    hidden: notSent.filter((r) => !root.isOwned(r.rel)).map((r) => r.rel),
    freed: lost.isSure ? freed : [],
    lostRules: [...lost.rules.keys()]
      .filter((rule) => freed.some((r) => isBeside(relOnDisk(root, r), rule)))
      .map((rule) => join(root.local, rule)),
    ignored: new Set(rows.filter(isLeftOut).map((r) => r.rel)),
    linked,
  };
  return { plan, asked };
}

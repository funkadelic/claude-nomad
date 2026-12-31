/**
 * What `nomad pull --take-synced` does with a project's `.planning` and root file: every file that
 * differs from the synced one takes the synced version, edited here or not. Private files stay.
 */

import { existsSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';

import { backupBase } from '../../core/config.ts';
import { backupRepoWrite } from '../../core/utils.fs.ts';
import { die, log } from '../../core/utils.ts';
import { inGitForm } from '../remap.head.ts';
import { parentsOf } from '../remap.mirror.ts';
import { listFiles } from '../remap.size.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { pastBlobs } from '../synced-history.ts';
import { planKept } from '../synced-private.ts';
import { fileCount, nameList } from '../synced-report.ts';
import { hasRealFolder, repoPathOf, type SyncedRoot } from '../synced-roots.ts';
import { idsOnDisk, type SyncedState } from '../synced-state.ts';
import { cutFiles } from '../synced-unfinished.ts';
import { eachExtrasTarget, loadValidatedExtras, planningRoot, type ExtrasTarget } from './core.ts';
import { finderOf } from './planning-private.ts';
import { isFile, isLink, pairsOf, rootOf, toPairs, wereSynced, type Pair } from './replaced.ts';
import { leadsTo } from './root-file.ts';
import { idHere, otherInRepo, restoreUntouched, type Untouched } from './untouched.ts';

/** What the flag does with one extra. All paths are local. */
export type Taking = {
  files: Untouched[];
  /** Files that may be private, and `.gitignore` files that hide one. No step of the pull changes them. */
  stay: ReadonlySet<string>;
  /** Those of them that the sync repo has another version of, or deleted. */
  kept: string[];
  /** Files where the synced version is a link that cannot be put here, or where a folder is here. */
  stuck: string[];
};

const isRules = (path: string): boolean => basename(path).toLowerCase() === '.gitignore';

/** Whether an extra is `.claude`, or the synced copy itself, which the flag leaves alone. */
const isLeftOut = (state: SyncedState, { dirname }: ExtrasTarget, root: SyncedRoot): boolean =>
  dirname === '.claude' || leadsTo(root.local, join(state.repo, root.repo));

/**
 * The files and links here that are not as upstream has them. One where upstream has a folder has no id
 * in `theirs`, like a deleted one, as it has to go first. Nothing below a link is looked at.
 */
function differing(state: SyncedState, target: ExtrasTarget): Untouched[] {
  const isRootFile = target.dirname !== '.planning';
  const root = rootOf(target);
  if (isLeftOut(state, target, root)) return [];
  const pairs = pairsOf(state, target);
  const folders = toPairs(state, root, [...new Set(pairs.flatMap((p) => parentsOf(p.rel)))]);
  // The pull itself replaces a root file that is a broken link.
  const isHere = ({ abs }: Pair): boolean =>
    isFile(abs) || (isLink(abs) && (!isRootFile || existsSync(abs)));
  const here = [...pairs, ...folders]
    .filter((p) => (p.rel === '') === isRootFile && !p.isBelowLink && isHere(p))
    .map((p) => ({ ...p, seen: idHere(state, p) }))
    // One that cannot be read stays. Its backup stops the pull with the reason.
    .filter((p) => p.seen !== '');
  const ids = idsOnDisk(
    state,
    here.map(({ abs, repoPath, theirs }) => ({ abs, repoPath, wanted: [theirs] })),
  );
  return here.filter((p, i) => !ids[i].includes(p.theirs)).map((p) => ({ ...p, base: p.seen }));
}

/** The private files of a project's `.planning`, and the rules files that stay for them. */
type Private = { hidden: string[]; rules: string[] };

/** Find what is private in a project's `.planning`. Stops when git cannot say. */
function privateIn(state: SyncedState, root: SyncedRoot, files: Pair[]): Private {
  // A link or a file in its place stops the pull later.
  if (!hasRealFolder(root)) return { hidden: [], rules: [] };
  const isGoneRule = (rel: string): boolean =>
    isRules(rel) && !state.theirs.has(repoPathOf(root, inGitForm(rel)));
  // The pull can delete a rule that upstream no longer has.
  const { files: hidden, ignores, isSure } = planKept(root, state, isGoneRule);
  if (!isSure) {
    die(
      `could not tell which files in ${escapeUnsafe(root.local)} are private, so nothing in it was replaced. Check that git works in ${escapeUnsafe(state.repo)}, then try again.`,
    );
  }
  const rules = listFiles(root.local, root.isExcluded).filter(isRules);
  const changing = files.filter(({ rel }) => isRules(rel)).length + rules.filter(isGoneRule).length;
  // A rule can move from one to another, and a stop in between would show what it hides.
  const isMoving = hidden.size > 0 && changing > 1;
  const at = (rel: string): string => join(root.local, rel);
  return { hidden: [...hidden].map(at), rules: (isMoving ? rules : [...ignores.keys()]).map(at) };
}

/**
 * Those of the hidden `files` that every pull replaces: cut off by an earlier one, a link, spelled
 * differently, or synced before and a link or folder upstream. If one stayed, the next push could send it.
 */
function replacedAnyway(state: SyncedState, target: ExtrasTarget, files: Pair[]): Set<Pair> {
  if (files.length === 0) return new Set();
  const root = planningRoot(target.logical, target.localRoot);
  const cut = cutFiles(root, state);
  const names = new Set(listFiles(root.local));
  const reshaped = files.filter((p) => p.theirs === '' || state.links.has(p.repoPath));
  const synced = wereSynced(state, reshaped);
  return new Set(
    files.filter(
      ({ rel, abs }) => cut.has(rel) || !names.has(rel) || isLink(abs) || synced.has(abs),
    ),
  );
}

/**
 * What the flag does with one extra. Nothing without the flag.
 *
 * @param coming - Files that the pull updates or removes anyway, see `pullable`.
 */
export function takeable(state: SyncedState, target: ExtrasTarget, coming: Pair[]): Taking {
  const none = { files: [], stay: new Set<string>(), kept: [], stuck: [] };
  if (state.takeSynced !== true) return none;
  const root = rootOf(target);
  if (isLeftOut(state, target, root)) return none;
  const isRootFile = target.dirname !== '.planning';
  // No pull takes a root file that is a link: what it leads to is not synced. Native Windows can
  // have any link in the sync repo as a file with its target.
  const isStuck = ({ repoPath }: Pair): boolean =>
    state.links.has(repoPath) && (isRootFile || !isLink(join(state.repo, repoPath)));
  const known = new Set(coming.map(({ abs }) => abs));
  const found = differing(state, target).filter(({ abs }) => !known.has(abs));
  const { hidden, rules } = isRootFile ? { hidden: [], rules: [] } : privateIn(state, root, found);
  const [isHidden, isRule] = [hidden, rules].map((paths) => finderOf(new Set(paths)));
  const anyway = replacedAnyway(
    state,
    target,
    found.filter(({ abs }) => isHidden(abs) && !isRule(abs)),
  );
  const isKept = (p: Pair): boolean => isRule(p.abs) || (isHidden(p.abs) && !anyway.has(p));
  const kept = found.filter(isKept).map(({ abs }) => abs);
  const isFolder = isRootFile && state.theirs.has(root.repo) && hasRealFolder(root);
  return {
    files: found.filter((p) => !isStuck(p) && !isKept(p)),
    stay: new Set([...kept, ...rules]),
    kept: [...kept, ...rules.filter((path) => wasDeleted(state, root, path))],
    stuck: [
      ...found.filter((p) => isStuck(p) && !isKept(p)).map(({ abs }) => abs),
      ...(isFolder ? [root.local] : []),
    ],
  };
}

/** Whether the sync repo had the file at a local path once and no longer has it. */
export function wasDeleted(state: SyncedState, root: SyncedRoot, path: string): boolean {
  const repoPath = repoPathOf(root, inGitForm(relative(root.local, path)));
  const past = pastBlobs(state, dirname(root.repo));
  return past.has(repoPath) && !state.theirs.has(repoPath);
}

/**
 * Put the upstream version of every file back in the sync repo folder where a stopped push left
 * another, also of one that is missing here. Saves the folder first. Call it before the first comparison.
 */
export function undoStoppedPush(state: SyncedState, ts: string): void {
  const v = loadValidatedExtras({});
  if (v === null) return;
  for (const target of eachExtrasTarget(v, { unmapped: 0, skipped: 0 })) {
    const root = rootOf(target);
    if (isLeftOut(state, target, root)) continue;
    const files = pairsOf(state, target).map((p) => ({ ...p, base: '', seen: '' }));
    const wrong = [...otherInRepo(state, files)].map(({ repoPath }) => repoPath);
    if (wrong.length === 0) continue;
    backupRepoWrite(join(state.repo, root.repo), ts, state.repo);
    restoreUntouched(state, files);
    log(
      `put the synced version of ${fileCount(wrong.length)} back in the sync repo folder, where a stopped push or an edit left another: ${nameList(wrong)}. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
    );
  }
}

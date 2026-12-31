/**
 * What `nomad pull --take-synced` does with a project's `.planning` and root file: every file that
 * differs from the synced one takes the synced version, edited here or not. Private files stay.
 */

import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';

import { backupBase } from '../../core/config.ts';
import { backupRepoWrite } from '../../core/utils.fs.ts';
import { die, log, warn } from '../../core/utils.ts';
import { inGitForm } from '../remap.head.ts';
import { parentsOf } from '../remap.mirror.ts';
import { listFiles } from '../remap.size.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { pastBlobs } from '../synced-history.ts';
import { planKept } from '../synced-private.ts';
import { fileCount, nameList } from '../synced-report.ts';
import { recordKey, repoPathOf, treeFiles } from '../synced-roots.ts';
import { idsOnDisk, type SyncedState } from '../synced-state.ts';
import {
  eachExtrasTarget,
  loadValidatedExtras,
  planningRoot,
  type ExtrasTarget,
  type ValidatedExtras,
} from './core.ts';
import { finderOf, unsharedPlanning } from './planning-private.ts';
import { attempt, isFile, isLink, pairsOf, rootOf, toPairs, type Pair } from './replaced.ts';
import { leadsTo } from './root-file.ts';
import { idHere, isGone, otherInRepo, restoreUntouched, type Untouched } from './untouched.ts';

/**
 * What the flag replaces in one extra, and the local paths it leaves alone: `kept` as they may be
 * private, `links` as the synced version is a link that cannot be put here.
 */
export type Taking = { files: Untouched[]; kept: string[]; links: string[] };

const isRules = ({ repoPath }: Pair): boolean => basename(repoPath).toLowerCase() === '.gitignore';

/**
 * The files here that are not as upstream has them. One where upstream has a folder has no id in
 * `theirs`, like a deleted one, as it has to go first. Nothing below a link is looked at.
 */
function differing(state: SyncedState, target: ExtrasTarget): Untouched[] {
  const isRootFile = target.dirname !== '.planning';
  const root = rootOf(target);
  if (target.dirname === '.claude' || leadsTo(root.local, join(state.repo, root.repo))) return [];
  const pairs = pairsOf(state, target);
  const folders = toPairs(state, root, [...new Set(pairs.flatMap((p) => parentsOf(p.rel)))]);
  // The pull itself replaces a root file that is a broken link, and any link in `.planning`.
  const isHere = ({ abs }: Pair): boolean =>
    isFile(abs) || (isRootFile && isLink(abs) && existsSync(abs));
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

/** Which files of a project's `.planning` may be private, or hide one that is. Stops when git cannot say. */
function privateIn(state: SyncedState, target: ExtrasTarget, files: Pair[]): (p: Pair) => boolean {
  const root = planningRoot(target.logical, target.localRoot);
  const { files: hidden, ignores, isSure } = planKept(root, state, () => false);
  if (!isSure) {
    die(
      `could not tell which files in ${escapeUnsafe(root.local)} are private, so nothing in it was replaced. Check that git works in ${escapeUnsafe(state.repo)}, then try again.`,
    );
  }
  const isPrivate = finderOf(
    new Set([...hidden, ...ignores.keys()].map((rel) => join(root.local, rel))),
  );
  // A rule can move from one to another, and a stop in between would show what it hides.
  const isMoving = hidden.size > 0 && files.filter(isRules).length > 1;
  return (p) => isPrivate(p.abs) || (isMoving && isRules(p));
}

/** What the flag does with one extra. Nothing without the flag. */
export function takeable(state: SyncedState, target: ExtrasTarget): Taking {
  if (state.takeSynced !== true) return { files: [], kept: [], links: [] };
  const isRootFile = target.dirname !== '.planning';
  // No pull takes a root file that is a link: what it leads to is not synced. Native Windows can
  // have any link in the sync repo as a file with its target.
  const isStuck = ({ repoPath }: Pair): boolean =>
    state.links.has(repoPath) && (isRootFile || !isLink(join(state.repo, repoPath)));
  const found = differing(state, target);
  const files = found.filter((p) => !isStuck(p));
  const isKept = files.length === 0 || isRootFile ? () => false : privateIn(state, target, files);
  return {
    files: files.filter((p) => !isKept(p)),
    kept: files.filter(isKept).map(({ abs }) => abs),
    links: found.filter(isStuck).map(({ abs }) => abs),
  };
}

/**
 * Put the upstream version of the files to take back into the sync repo folder, where a stopped push
 * left the ones from here. Saves the folder first. Call it before the first comparison.
 */
export function undoStoppedPush(state: SyncedState, ts: string): void {
  const v = loadValidatedExtras({});
  if (v === null) return;
  for (const target of eachExtrasTarget(v, { unmapped: 0, skipped: 0 })) {
    const files = differing(state, target).filter((p) => !isGone(p));
    const wrong = [...otherInRepo(state, files)].map(({ repoPath }) => repoPath);
    if (wrong.length === 0) continue;
    backupRepoWrite(join(state.repo, rootOf(target).repo), ts, state.repo);
    restoreUntouched(state, files);
    log(
      `put the synced version of ${fileCount(wrong.length)} back in the sync repo folder, where a stopped push or an edit left another: ${nameList(wrong)}. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'repo'))}`,
    );
  }
}

/**
 * Name every file the flag replaced.
 *
 * @param ts - The pull's backup timestamp. Absent for a dry run.
 */
export function reportTaken(files: Pair[], ts?: string): void {
  if (files.length === 0) return;
  const what = `${fileCount(files.length)} with the synced version`;
  log(
    ts === undefined
      ? `would replace ${what}, after saving a copy of yours:`
      : `replaced ${what}. Copies of yours are in ${escapeUnsafe(join(backupBase(), ts, 'extras'))}:`,
  );
  for (const { abs } of files) log(`  ${escapeUnsafe(abs)}`);
}

/**
 * Without the flag: warn about files that differ and that nomad has no record of, as those may just be
 * old. A sync says nothing here.
 *
 * @param files - Files that differ, relative to the extra.
 * @param backup - Folder with the copies. Absent for a dry run.
 * @returns The other files.
 */
export function warnUnrecorded(
  target: ExtrasTarget,
  files: string[],
  state: SyncedState,
  backup?: string,
): string[] {
  if (state.takeSynced !== false || state.commit === '' || target.dirname === '.claude')
    return files;
  const root = rootOf(target);
  const isRecorded = (rel: string): boolean =>
    state.record?.[recordKey({ repoPath: repoPathOf(root, rel), abs: join(root.local, rel) })] !==
    undefined;
  const unknown = files.filter((rel) => !isRecorded(rel));
  if (unknown.length === 0) return files;
  const [differ, them] = unknown.length === 1 ? ['differs', 'it'] : ['differ', 'them'];
  const copy = backup === undefined ? '' : `, and a copy is in ${escapeUnsafe(backup)}/`;
  warn(
    `${fileCount(unknown.length)} of project ${escapeUnsafe(target.logical)} ${differ} from the synced version, and nomad has no record of the last sync for ${them}. What you have here may simply be old. ` +
      `The next pull step keeps your version${copy}. To get the synced version instead, run \`nomad pull --take-synced\`. Only if yours is the right one, run \`nomad push\``,
  );
  for (const rel of unknown) warn(`  ${escapeUnsafe(join(root.local, rel))}`);
  return files.filter(isRecorded);
}

/** Warn about the files the flag leaves alone. */
export function reportNotTaken({ kept, links }: Taking, dryRun: boolean): void {
  const verb = dryRun ? 'would not replace' : 'did not replace';
  if (kept.length > 0) {
    warn(
      `${verb} ${fileCount(kept.length)} in .planning: ${nameList(kept)}. ` +
        'A .gitignore there hides such a file, so it may be private, or the file is a .gitignore that is needed to hide one. ' +
        'The sync repo has a file with the same name, so your next push sends yours. To prevent that and get the synced version, move the private files out of .planning, then run `nomad pull --take-synced` again',
    );
  }
  if (links.length > 0) {
    warn(
      `${verb} ${fileCount(links.length)}: ${nameList(links)}. The synced version is a link, which this pull cannot put here. Your next push sends your version in its place`,
    );
  }
}

/** The files of one extra here that the sync repo had once and no longer has, but not private ones. */
function deletedElsewhere(state: SyncedState, target: ExtrasTarget): string[] {
  const root = rootOf(target);
  const at = (rel: string): string => join(root.local, rel);
  const past = pastBlobs(state, `shared/extras/${target.logical}`);
  const isThere = finderOf(new Set(treeFiles(root, state).map(at)));
  const files = listFiles(root.local, root.isExcluded).filter(
    (rel) => past.has(repoPathOf(root, inGitForm(rel))) && !isThere(at(rel)),
  );
  const hidden =
    files.length > 0 && target.dirname === '.planning'
      ? unsharedPlanning(root, state)
      : new Set<string>();
  return files.filter((rel) => !hidden.has(rel)).map(at);
}

/**
 * Name the files that stay although another machine deleted them. Without the flag it says nothing.
 *
 * @param gone - Local paths that the pull this previews removes.
 */
export function reportLeft(
  v: ValidatedExtras,
  state: SyncedState,
  gone: ReadonlySet<string> = new Set(),
): void {
  if (state.takeSynced !== true) return;
  const targets = [...eachExtrasTarget(v, { unmapped: 0, skipped: 0 })];
  const left = targets
    .filter(({ dirname }) => dirname !== '.claude')
    .flatMap((t) => attempt(() => deletedElsewhere(state, t), []))
    .filter((path) => !gone.has(path));
  if (left.length === 0) return;
  warn(
    `${fileCount(left.length)} here ${left.length === 1 ? 'is' : 'are'} no longer in the sync repo, probably because another machine deleted ${left.length === 1 ? 'it' : 'them'}: ${nameList(left)}. What you have here stays, and your next push sends it again. Delete what you do not need before you push`,
  );
}

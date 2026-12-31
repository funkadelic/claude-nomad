/** What a pull says about `--take-synced`: what it replaced and left alone, and when to use it. */

import { join } from 'node:path';

import { backupBase } from '../../core/config.ts';
import { log, warn } from '../../core/utils.ts';
import { listFiles } from '../remap.size.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { fileCount, nameList } from '../synced-report.ts';
import { recordKey, repoPathOf, treeFiles } from '../synced-roots.ts';
import type { SyncedState } from '../synced-state.ts';
import { eachExtrasTarget, type ExtrasTarget, type ValidatedExtras } from './core.ts';
import { finderOf, unsharedPlanning } from './planning-private.ts';
import { attempt, rootOf, type Pair } from './replaced.ts';
import { takeable, wasDeleted, type Taking } from './take.ts';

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
  // Only those the flag would replace, so not private ones. All of them when git cannot say.
  const takes = attempt(
    () => takeable({ ...state, takeSynced: true }, target, []).files,
    undefined,
  );
  const isTaken = (rel: string): boolean => takes?.some((p) => p.rel === rel) !== false;
  const unknown = files.filter((rel) => !isRecorded(rel) && isTaken(rel));
  if (unknown.length === 0) return files;
  const [differ, them] = unknown.length === 1 ? ['differs', 'it'] : ['differ', 'them'];
  const copy = backup === undefined ? '' : `, and a copy is in ${escapeUnsafe(backup)}/`;
  warn(
    `${fileCount(unknown.length)} of project ${escapeUnsafe(target.logical)} ${differ} from the synced version, and nomad has no record of the last sync for ${them}. What you have here may simply be old. ` +
      `The next pull step keeps your version${copy}. To get the synced version instead, run \`nomad pull --take-synced\`. Only if yours is the right one, run \`nomad push\``,
  );
  for (const rel of unknown) warn(`  ${escapeUnsafe(join(root.local, rel))}`);
  return files.filter((rel) => !unknown.includes(rel));
}

/** Warn about the files the flag leaves alone. */
export function reportNotTaken({ kept, stuck }: Taking, dryRun: boolean): void {
  const verb = dryRun ? 'would not change' : 'did not change';
  if (kept.length > 0) {
    warn(
      `${verb} ${fileCount(kept.length)} in .planning: ${nameList(kept)}. ` +
        'A .gitignore there hides such a file, so it may be private, or the file is a .gitignore that is needed to hide one. ' +
        'Your next push may send such a file, as the sync repo has or had one with that name. To prevent that and get the synced version, move the private files out of .planning, then run `nomad pull --take-synced` again',
    );
  }
  if (stuck.length > 0) {
    warn(
      `${verb} ${fileCount(stuck.length)}: ${nameList(stuck)}. The synced version is a link, or there is a folder here, and this pull cannot replace that. Your next push sends what you have here in its place`,
    );
  }
}

/** The files of one extra here that the sync repo had once and no longer has, but not private ones. */
function deletedElsewhere(state: SyncedState, target: ExtrasTarget): string[] {
  const root = rootOf(target);
  const at = (rel: string): string => join(root.local, rel);
  const isThere = finderOf(new Set(treeFiles(root, state).map(at)));
  const files = listFiles(root.local, root.isExcluded).filter(
    (rel) => wasDeleted(state, root, at(rel)) && !isThere(at(rel)),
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
 * @param named - Local paths that need no word here: private ones, and those a preview has named.
 */
export function reportLeft(
  v: ValidatedExtras,
  state: SyncedState,
  named: ReadonlySet<string>,
): void {
  if (state.takeSynced !== true) return;
  const targets = [...eachExtrasTarget(v, { unmapped: 0, skipped: 0 })];
  const left = targets
    .filter(({ dirname }) => dirname !== '.claude')
    .flatMap((t) => attempt(() => deletedElsewhere(state, t), []))
    .filter((path) => !named.has(path));
  if (left.length === 0) return;
  warn(
    `${fileCount(left.length)} here ${left.length === 1 ? 'is' : 'are'} no longer in the sync repo, probably because another machine deleted ${left.length === 1 ? 'it' : 'them'}: ${nameList(left)}. What you have here stays, and your next push sends it again. Delete what you do not need before you push`,
  );
}

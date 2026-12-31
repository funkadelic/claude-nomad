/**
 * Finds the `.planning` and root files that nobody edited here while another machine changed or
 * deleted them. A pull brings the synced version of these, and a push leaves it alone.
 */

import { chmodSync, constants, copyFileSync, lstatSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';

import { lexists } from '../../core/fs-presence.ts';
import { backupExtrasWrite, renameAtomicRetry } from '../../core/utils.fs.ts';
import { errorText } from '../../core/error-text.ts';
import { gitOrFatal, warn } from '../../core/utils.ts';
import { copyLink, temporaryFor } from './collision.ts';
import type { ExtrasTarget } from './core.ts';
import { deletePlanningTarget, isNoFolder } from './planning-deletes.ts';
import {
  attempt,
  compare,
  gonePairs,
  isFile,
  isKnown,
  isLink,
  pairsOf,
  type Pair,
} from './replaced.ts';
import { leadsTo } from './root-file.ts';
import { TMP_SUFFIX } from '../remap.mirror.ts';
import { obstruction } from '../remap.selective.ts';
import { contentOf } from '../synced-decide.ts';
import { standingOf, type Standing } from '../synced-history.ts';
import { fileCount, nameList, pullAgain, reportFromOthers, reportStuck } from '../synced-report.ts';
import { patchRecord, recordProblem } from '../synced-record.ts';
import { recordKey } from '../synced-roots.ts';
import { BATCH, idsOnDisk, type SyncedState } from '../synced-state.ts';

/** A file that is here as last synced, with that version's id in `base`. */
export type Untouched = Pair & {
  base: string;
  /** Git id of the bytes here when it was looked at, to notice a later edit without asking git. */
  seen: string;
};

/** Most times one step writes the record. */
const MAX_WRITES = 20;

/** Whether the file was deleted from the sync repo. */
export const isGone = (p: Pair): boolean => p.theirs === '';

/** Git id of the bytes at a path, empty for no file or one that cannot be read. */
export const idHere = (state: SyncedState, { abs, repoPath }: Pair): string =>
  attempt(() => idsOnDisk(state, [{ abs, repoPath, wanted: [] }])[0].join(''), '');

/**
 * The files of one extra that another machine changed or deleted, and that are here as last synced.
 * Those that went back to an earlier version in the sync repo go into `state.older` instead.
 */
export function untouchedFiles(state: SyncedState, target: ExtrasTarget): Untouched[] {
  if (target.dirname === '.claude') return [];
  const folder = `shared/extras/${target.logical}`;
  const local = join(target.localRoot, target.dirname);
  if (leadsTo(local, join(state.repo, folder, target.dirname))) return [];
  const changed = pairsOf(state, target).filter((p) => !isKnown(state, p));
  // A root file that is gone from the sync repo stays here.
  const gone = target.dirname === '.planning' ? gonePairs(state, target) : [];
  const files = [...changed, ...gone]
    // Another version of it could send files that are private here.
    .filter((p) => basename(p.repoPath).toLowerCase() !== '.gitignore')
    // `String`, as the record is a file that can be damaged.
    .map((p) => ({ ...p, base: String(state.record?.[recordKey(p)]?.hash) }))
    .filter((p) => contentOf(p.base) !== undefined && isFile(p.abs))
    .map((p) => ({ ...p, seen: idHere(state, p) }));
  const here = compare(state, files, (p) => p.base);
  const same = files.filter((p) => p.seen !== '' && here.get(p) === 'same');
  if (same.length === 0) return [];
  const versions = new Map(
    same.map((p) => [p.repoPath, { mine: contentOf(p.base)!, theirs: contentOf(p.theirs) }]),
  );
  const standing = attempt(
    () => standingOf(state.repo, versions, folder),
    new Map<string, Standing>(),
  );
  for (const p of same) if (standing.get(p.repoPath) === 'old') state.older.add(p.abs);
  return same.filter((p) => standing.get(p.repoPath) === 'new');
}

/** Those of `files` whose copy in the sync repo is not the upstream version, as after a stopped push. */
export function otherInRepo(state: SyncedState, files: Untouched[]): Set<Untouched> {
  const at = (p: Pair): string => join(state.repo, p.repoPath);
  // Below a link or a file there is nothing of ours.
  const isBlocked = (p: Pair): boolean =>
    ![undefined, at(p)].includes(obstruction(join(state.repo, 'shared'), at(p)));
  const [blocked, open] = [true, false].map((is) => files.filter((p) => isBlocked(p) === is));
  const wanted = open.map((p) => ({ abs: at(p), repoPath: p.repoPath, wanted: [p.theirs] }));
  const ids = attempt(() => idsOnDisk(state, wanted), []);
  const isUpstream = (p: Pair, own: string[] = ['?']): boolean =>
    isGone(p) ? own.length === 0 : own.includes(p.theirs);
  return new Set([
    ...blocked.filter((p) => !isGone(p)),
    ...open.filter((p, i) => !isUpstream(p, ids[i])),
  ]);
}

/**
 * Those of `files` that a pull brings. It keeps a root file here when the synced one is a link, and
 * any file when git could only write that link as a file with its target, as on native Windows.
 */
export function coming(state: SyncedState, files: Untouched[]): Untouched[] {
  const other = otherInRepo(state, files);
  const isKept = (p: Pair): boolean =>
    state.links.has(p.repoPath) && (p.rel === '' || isFile(join(state.repo, p.repoPath)));
  return files.filter((p) => !other.has(p) && !isKept(p));
}

/** Those of `files` that a pull changes with `applyUntouched`. The copy step brings links. */
export function pullable(state: SyncedState, files: Untouched[]): Untouched[] {
  const extraOf = (p: Pair): string => join(state.repo, p.repoPath.slice(0, -p.rel.length - 1));
  return coming(state, files).filter((p) =>
    isGone(p) ? !isNoFolder(extraOf(p)) : isFile(join(state.repo, p.repoPath)),
  );
}

/** File mode for the new version: the one here, with the exec bit another machine changed. */
function modeOf(state: SyncedState, { abs, base, theirs }: Untouched): number {
  // A link has no mode of its own.
  const mode = isFile(abs) ? lstatSync(abs).mode & 0o777 : 0o644;
  const [was, is] = [base, theirs].map((id) => id.startsWith('100755'));
  if (!state.modes || was === is) return mode;
  return is ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
}

/** Put the synced version of one file here. Returns `false` when it was edited in the meantime. */
function update(state: SyncedState, p: Untouched, backUp: () => void): boolean {
  // The pull of a root file removes this name first; it does not look for others in the project.
  const tmp = p.rel === '' ? `${p.abs}${TMP_SUFFIX}` : temporaryFor(p.abs);
  try {
    const src = join(state.repo, p.repoPath);
    if (isLink(src)) copyLink(src, tmp);
    else {
      // Never through a link that has this name.
      copyFileSync(src, tmp, constants.COPYFILE_EXCL);
      chmodSync(tmp, modeOf(state, p));
    }
    backUp();
    if (idHere(state, p) !== p.seen) return false;
    renameAtomicRetry(tmp, p.abs);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** Remove one file here. Returns `false` when it was edited in the meantime. */
function remove(state: SyncedState, p: Untouched, backUp: () => void, root: string): boolean {
  backUp();
  if (idHere(state, p) !== p.seen) return false;
  deletePlanningTarget(p.abs, root);
  return true;
}

/** `reportFromOthers` for `files`. */
export function reportUntouched(files: Pair[], ts?: string): void {
  const [updated, removed] = [false, true].map((is) =>
    files.filter((p) => isGone(p) === is).map(({ abs }) => abs),
  );
  reportFromOthers(updated, removed, ts);
}

/** Bring one file here, and note it in the record of `state`. Returns `false` when it was edited. */
function apply(
  state: SyncedState,
  { localRoot, dirname }: ExtrasTarget,
  p: Untouched,
  ts: string,
): boolean {
  const backUp = (): void => backupExtrasWrite(p.abs, ts, localRoot);
  const isDone = isGone(p)
    ? remove(state, p, backUp, join(localRoot, dirname))
    : update(state, p, backUp);
  if (!isDone) return false;
  state.record![recordKey(p)] = isGone(p) ? undefined : { size: 0, mtime: 0, hash: p.theirs };
  return true;
}

/** Warn about files that stay as they are here because of an error, or an edit made meanwhile. */
function reportKept(failed: string[], why: string, edited: string[], again: string): void {
  reportStuck(failed, why, again);
  if (edited.length > 0) {
    warn(
      `kept ${fileCount(edited.length)} that changed here during the pull: ${nameList(edited)}. Push to send your version`,
    );
  }
}

/**
 * Give this machine the synced version of `files`, each backed up and compared once more first. One
 * that fails stays as it is, and the pull goes on.
 *
 * @param report - Names the files that are done.
 * @returns Local paths of the files that stay. They have been named.
 */
export function applyUntouched(
  state: SyncedState,
  target: ExtrasTarget,
  files: Untouched[],
  ts: string,
  report: (done: Untouched[], ts: string) => void = reportUntouched,
): string[] {
  if (files.length === 0) return [];
  state.record ??= {};
  const done: Untouched[] = [];
  const [edited, failed]: string[][] = [[], []];
  let why = '';
  // No entry for a file in work: if nomad is stopped then, an old copy put back must not look untouched.
  const save = (busy: Untouched[]): boolean =>
    patchRecord(
      Object.fromEntries(
        files.map((p) => [
          recordKey(p),
          busy.includes(p) ? undefined : state.record![recordKey(p)],
        ]),
      ),
    );
  const size = Math.ceil(files.length / MAX_WRITES);
  for (let i = 0; i < files.length; i += size) {
    const batch = files.slice(i, i + size);
    const isSaved = save(batch);
    if (!isSaved) why = recordProblem();
    for (const p of batch) {
      try {
        if (!isSaved) failed.push(p.abs);
        else if (apply(state, target, p, ts)) done.push(p);
        else if (lexists(p.abs)) edited.push(p.abs);
      } catch (err) {
        why = errorText(err);
        failed.push(p.abs);
      }
    }
  }
  save([]);
  report(done, ts);
  reportKept(failed, why, edited, pullAgain(state));
  return [...failed, ...edited];
}

/** Put the upstream version of `files` back where a stopped push left another in the sync repo. */
export function restoreUntouched(state: SyncedState, files: Untouched[]): void {
  const wrong = [...otherInRepo(state, files)];
  for (const p of wrong.filter(isGone)) rmSync(join(state.repo, p.repoPath), { force: true });
  const paths = wrong.filter((p) => !isGone(p)).map((p) => `:(literal)${p.repoPath}`);
  for (let i = 0; i < paths.length; i += BATCH) {
    const args = ['restore', '--source=@{u}', '--worktree', '--', ...paths.slice(i, i + BATCH)];
    gitOrFatal(['-c', 'core.longpaths=true', ...args], 'git restore', state.repo);
  }
}

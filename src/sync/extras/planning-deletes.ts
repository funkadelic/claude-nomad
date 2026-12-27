/**
 * Propagates upstream `.planning` deletions into the host-side project tree.
 * `remap.ts` runs this after its extras copy loop, on the pull side only.
 */

import {
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
} from 'node:fs';
import { dirname, join, sep } from 'node:path';

import { eachExtrasTarget, type ExtrasTarget, type ValidatedExtras } from './core.ts';
import { planningDeleteTargets } from './planning-diff.ts';
import { finderOf } from './planning-private.ts';
import { lexists } from '../../core/fs-presence.ts';
import { backupExtrasWrite } from '../../core/utils.fs.ts';
import {
  forwardGitStderr,
  gitCaptureBuffer,
  gitCaptureRaw,
  NomadFatal,
  warn,
} from '../../core/utils.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { patchRecord, recordProblem } from '../synced-record.ts';
import { reportFromOthers, reportStuck } from '../synced-report.ts';
import { recordKey } from '../synced-roots.ts';

/**
 * Remove now-empty parent directories of `target` up to but not including
 * `planningRoot`. Stops at the first non-empty directory. Silently ignores
 * ENOENT (a sibling delete already removed it).
 */
function pruneEmptyAncestors(target: string, planningRoot: string): void {
  let dir = dirname(target);
  while (dir !== planningRoot && dir.startsWith(planningRoot + sep)) {
    try {
      // Not one that got a file in the meantime.
      rmdirSync(dir);
    } catch {
      break;
    }
    dir = dirname(dir);
  }
}

/**
 * Real path of `dir`, or `undefined` when it does not exist. Lets the delete
 * pass's symlink guard tolerate a missing parent or planning root.
 */
function tryRealpath(dir: string): string | undefined {
  try {
    return realpathSync(dir);
  } catch {
    /* c8 ignore next */
    return undefined; // ENOENT: path does not exist
  }
}

/**
 * Whether `parentReal` is `rootReal` or a strict subdirectory of it. Guards
 * `rmSync` against deleting through an intermediate symlink.
 */
function isInsidePlanningRoot(parentReal: string, rootReal: string): boolean {
  return parentReal === rootReal || parentReal.startsWith(rootReal + sep);
}

/**
 * Delete one resolved target after the safety checks pass, then prune empty
 * ancestors up to `planningRoot`.
 */
export function deletePlanningTarget(target: string, planningRoot: string): void {
  // Verify the parent's real path is inside the planning root,
  // guarding against deletion through an intermediate symlink.
  const parentReal = tryRealpath(dirname(target));
  if (parentReal === undefined) return; // parent gone; target already missing
  const rootReal = tryRealpath(planningRoot);
  /* c8 ignore start */
  // Unreachable: planningRoot is an ancestor of dirname(target), so a defined
  // parentReal implies a defined rootReal. Kept as defense-in-depth.
  if (rootReal === undefined) return; // planning root gone; nothing to do
  /* c8 ignore stop */
  if (!isInsidePlanningRoot(parentReal, rootReal)) return;

  rmSync(target, { recursive: true, force: true });
  pruneEmptyAncestors(target, planningRoot);
}

/**
 * Whether the host file at `target` differs from the pre-rebase repo blob at
 * `repoRel`, i.e. a delete-vs-edit conflict that keeps the local copy. Fails
 * safe: a missing local file is `false`, an unreadable one `true`, so an
 * ambiguous read never deletes. Compares bytes, never mtime. A link that leads nowhere is compared by
 * its target, as git stores it.
 */
function localDivergesFromPreDelete(
  target: string,
  pre: string,
  repoRel: string,
  repo: string,
): boolean {
  if (!lexists(target)) return false; // local file gone; nothing to keep
  try {
    const preBlob = gitCaptureBuffer(['show', `${pre}:${repoRel}`], repo);
    const own = existsSync(target) ? readFileSync(target) : Buffer.from(readlinkSync(target));
    return !own.equals(preBlob);
  } catch {
    // The local path changed type (EISDIR) or is unreadable, or the pre blob is
    // missing. Treat as diverged so a delete never proceeds on uncertainty.
    return true;
  }
}

/**
 * The git argv for one logical's `.planning` upstream-deletion diff. Shared by
 * the wet delete pass and the read-only preview so both read the same set.
 */
function planningDiffArgs(pre: string, post: string, logical: string): string[] {
  return ['diff', '--name-status', '-z', pre, post, '--', `shared/extras/${logical}/.planning/`];
}

/**
 * Whether the synced `.planning` at `path` is a file or a link. Its files then count as not deleted,
 * as the pull can stop there and would leave nothing in their place.
 */
export const isNoFolder = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isDirectory() === false;

/** One upstream-deleted `.planning` file: host path, host-relative, and repo-relative forms. */
type DeletePair = { target: string; relToLocal: string; repoRel: string };

/**
 * Map one target's raw `git diff --name-status -z` output to the host paths a
 * pull would delete, each paired with its host-relative and repo-relative
 * (forward-slash, for `git show`) forms. Shared by the wet delete pass and the
 * preview so the two never drift on path derivation.
 */
function deletePairsFor(t: ExtrasTarget, raw: string, repo: string): DeletePair[] {
  if (isNoFolder(join(repo, 'shared', 'extras', t.logical, t.dirname))) return [];
  return (
    planningDeleteTargets({ raw, logical: t.logical, localRoot: t.localRoot })
      .map((target) => {
        const relToLocal = target.slice(t.localRoot.length + sep.length);
        return {
          target,
          relToLocal,
          repoRel: `shared/extras/${t.logical}/${relToLocal.split(sep).join('/')}`,
        };
      })
      // Still in the repo when a folder took the file's place, or when a case-insensitive disk
      // finds a renamed file by its old name.
      .filter(({ repoRel }) => !existsSync(join(repo, repoRel)))
  );
}

/**
 * The user-facing WARN naming a `.planning` file kept on a delete-vs-edit
 * conflict. Shared by the wet pull and `pull --dry-run`; `dryRun` rewords the
 * backup clause, since a preview writes no backup.
 */
function keptDeleteWarnLine(logical: string, relToLocal: string, dryRun = false): string {
  const backup = dryRun ? 'will be backed up when you pull' : 'is backed up';
  return (
    `keeping locally-edited ${escapeUnsafe(relToLocal)} in ${logical}: deleted upstream but ` +
    `changed locally (push to reconcile; your copy ${backup})`
  );
}

/** Whether the project's `.planning` is itself a symlink (or a win32 junction). */
function isLinkedRoot(planningRoot: string): boolean {
  try {
    return lstatSync(planningRoot).isSymbolicLink();
  } catch {
    return false; // missing or unreachable: the per-file checks find nothing to delete
  }
}

/**
 * The WARN lines for a symlinked `.planning`, whose files a pull never deletes:
 * the backup would hold only the link. Counts the files still present; empty
 * when none.
 * Shared by the wet pull and the preview.
 */
function linkedRootWarnLines(planningRoot: string, pairs: DeletePair[]): string[] {
  const count = pairs.filter(({ target }) => existsSync(target)).length;
  if (count === 0) return [];
  const [files, them] = count === 1 ? ['1 file', 'it'] : [`${count} files`, 'them'];
  return [
    `keeping ${files} deleted upstream in ${escapeUnsafe(planningRoot)}: the folder is a symlink, ` +
      `and nomad does not delete through one (delete ${them} yourself if you no longer want ${them})`,
  ];
}

/**
 * What `propagatePlanningDeletes` would do: the files it would delete, and the WARN lines for those
 * it would keep. A git failure yields nothing rather than throwing.
 *
 * @param named - Host paths the pull has removed by then (`applyUntouched`), and private ones.
 */
export function keptDeletePreview(
  v: ValidatedExtras,
  prePostHeads: { pre: string; post: string },
  repo: string,
  dryRun: boolean,
  named: ReadonlySet<string>,
): { kept: string[]; removed: string[] } {
  const kept: string[] = [];
  const removed: string[] = [];
  const isNamed = finderOf(named);
  for (const t of eachExtrasTarget(v, { unmapped: 0, skipped: 0 })) {
    if (t.dirname !== '.planning') continue;
    let raw: string;
    try {
      raw = gitCaptureRaw(planningDiffArgs(prePostHeads.pre, prePostHeads.post, t.logical), repo);
    } catch {
      continue; // tolerant preview: a git failure surfaces nothing rather than throwing
    }
    const pairs = deletePairsFor(t, raw, repo).filter(({ target }) => !isNamed(target));
    const planningRoot = join(t.localRoot, t.dirname);
    if (isLinkedRoot(planningRoot)) {
      kept.push(...linkedRootWarnLines(planningRoot, pairs));
      continue;
    }
    for (const { target, relToLocal, repoRel } of pairs) {
      if (localDivergesFromPreDelete(target, prePostHeads.pre, repoRel, repo)) {
        kept.push(keptDeleteWarnLine(t.logical, relToLocal, dryRun));
      } else if (lexists(target)) removed.push(target);
    }
  }
  return { kept, removed };
}

/**
 * Apply one project's non-empty delete set: back up, then delete each file the host has not edited.
 * Without a record that can be changed nothing is deleted; the next pull does it.
 */
function applyPlanningDeletes(
  t: ExtrasTarget,
  pairs: DeletePair[],
  ts: string,
  pre: string,
  repo: string,
): void {
  const planningRoot = join(t.localRoot, t.dirname);
  if (isLinkedRoot(planningRoot)) {
    for (const line of linkedRootWarnLines(planningRoot, pairs)) warn(line);
    return;
  }

  // Snapshot the host-side .planning tree before any delete so locally-
  // diverged edits can be recovered. The overlay took one already if the repo
  // still has the folder, and may since have put a link or folder over a file.
  if (!existsSync(join(repo, 'shared', 'extras', t.logical, t.dirname))) {
    backupExtrasWrite(planningRoot, ts, t.localRoot);
  }

  // A pull that could not read the sync repo records nothing at its end, and with an old entry a file
  // that is put back later would look untouched.
  const keys = pairs.map((p) => recordKey({ repoPath: p.repoRel, abs: p.target }));
  const isSaved = patchRecord(Object.fromEntries(keys.map((key) => [key, undefined])));
  const [removed, stuck]: string[][] = [[], []];
  for (const { target, relToLocal, repoRel } of pairs) {
    // Delete-vs-edit conflict: keep a file the host edited locally since the
    // last sync. The dry-run preview emits the same WARN via
    // keptDeletePreview; the wet pull emits it here.
    if (localDivergesFromPreDelete(target, pre, repoRel, repo)) {
      warn(keptDeleteWarnLine(t.logical, relToLocal));
      continue;
    }
    if (!lexists(target)) continue;
    if (!isSaved) {
      stuck.push(target);
      continue;
    }
    deletePlanningTarget(target, planningRoot);
    if (!lexists(target)) removed.push(target);
  }
  reportFromOthers([], removed, ts);
  reportStuck(stuck, recordProblem());
}

/**
 * Remove host-side `.planning` files deleted upstream, per the
 * `git diff --name-status -z <pre> <post>` D set, snapshotting before the
 * first deletion. A file edited locally since the last sync is KEPT with a
 * WARN (push to reconcile); unmodified files are deleted. Nothing is deleted
 * when the project's `.planning` is a symlink.
 *
 * @param named - Host paths that stay: private ones, and those the pull has named (`applyUntouched`).
 */
export function propagatePlanningDeletes(
  v: ValidatedExtras,
  ts: string,
  prePostHeads: { pre: string; post: string },
  repo: string,
  named: ReadonlySet<string> = new Set(),
): void {
  const isNamed = finderOf(named);
  for (const t of eachExtrasTarget(v, { unmapped: 0, skipped: 0 })) {
    if (t.dirname !== '.planning') continue;
    let raw: string;
    try {
      raw = gitCaptureRaw(planningDiffArgs(prePostHeads.pre, prePostHeads.post, t.logical), repo);
    } catch (err) {
      const e = err as Error & { stderr?: Buffer };
      /* c8 ignore start -- stderr is always piped to a Buffer here; guard is defensive */
      if (e.stderr) forwardGitStderr(e.stderr);
      /* c8 ignore stop */
      throw new NomadFatal(
        `git diff failed while propagating .planning deletes for ${t.logical}; ` +
          `run nomad pull --force-remote to recover`,
      );
    }
    const pairs = deletePairsFor(t, raw, repo).filter(({ target }) => !isNamed(target));
    if (pairs.length > 0) applyPlanningDeletes(t, pairs, ts, prePostHeads.pre, repo);
  }
}

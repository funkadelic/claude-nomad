import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { isDeniedName, repoHome } from '../../core/config.ts';
import {
  blockedLinks,
  claudeExtraRoot,
  copyExtrasFileSkipDiverged,
  copyExtrasFiltered,
  copyExtrasFilteredPreserving,
  copyExtrasOverlayFiltered,
  copyExtrasOverlaySkipDiverged,
  eachExtrasTarget,
  extrasDenySet,
  extrasRootExcluder,
  isSyncedCopy,
  loadValidatedExtras,
  planningRoot,
  type ExtrasCounts,
  type ExtrasTarget,
  type ValidatedExtras,
} from './core.ts';
import { isTemporary } from './collision.ts';
import { listDivergingModified } from './diff.ts';
import { propagatePlanningDeletes } from './planning-deletes.ts';
import { finderOf, keptPlanning, privatePlanning } from './planning-private.ts';
import { attempt, isKnown, pairsOf, replacedExtras, wereSynced } from './replaced.ts';
import { assertNotLost, leadsTo, replaceWhole, strayRootCopies } from './root-file.ts';
import { takeable, type Taking } from './take.ts';
import { reportLeft, reportTaken } from './take-report.ts';
import {
  applyUntouched,
  coming,
  isGone,
  pullable,
  restoreUntouched,
  untouchedFiles,
  type Untouched,
} from './untouched.ts';
import { lexists } from '../../core/fs-presence.ts';
import { backupExtrasWrite, backupRepoWrite } from '../../core/utils.fs.ts';
import { warn } from '../../core/utils.ts';
import { parentsOf, TMP_SUFFIX } from '../remap.mirror.ts';
import { obstruction } from '../remap.selective.ts';
import { listFiles } from '../remap.size.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { isLiveLink, keepUpstream, pushFiles } from '../synced-apply.ts';
import { patchRecord, recordApplied, recordProblem } from '../synced-record.ts';
import {
  folderKey,
  hasRealFolder,
  isOwnLink,
  pullRoot,
  recordKey,
  repoPathOf,
  upstreamFiles,
  type SyncedRoot,
} from '../synced-roots.ts';
import { keepPrivate } from '../synced-private.ts';
import { readForPull, readSynced, type SyncedState } from '../synced-state.ts';
import { pullAgain } from '../synced-report.ts';
import { cutFiles, startPlanning } from '../synced-unfinished.ts';
import { namingUnsent } from '../synced-unsent.ts';

export { keptDeletePreview } from './planning-deletes.ts';

/** Detail lists returned by an extras op: items copied (wet) and would-copy (dry). */
type ExtrasDetail = ExtrasCounts & { done: string[]; would: string[] };

/**
 * Shared copy loop for `remapExtrasPush` / `remapExtrasPull`. Walks every
 * surviving extras target (counts mutated via `eachExtrasTarget`; skips are
 * counted silently, no per-skip log line), resolves src/dst through the
 * side-specific `paths(...)`, and lets `apply` handle it. The loop logs
 * nothing per item, as the detail arrays carry that to the tree renderer; `apply` may warn.
 *
 * @param v - validated path-map plus its extras block.
 * @param dryRun - when `true`, items go to `would` instead of `done`.
 * @param paths - resolves `{ src, dst }` for one target (side-specific).
 * @param apply - backs up and copies one target, or only plans it under a dry
 *   run. Returns `false` when there was nothing to copy, which keeps it off the list.
 * @returns the counts plus the done/would detail lists.
 */
function runExtrasOp(
  v: ValidatedExtras,
  dryRun: boolean,
  paths: (t: ExtrasTarget) => { src: string; dst: string },
  apply: (src: string, dst: string, target: ExtrasTarget) => boolean,
): ExtrasDetail {
  const counts: ExtrasCounts = { unmapped: 0, skipped: 0 };
  const items: string[] = [];
  for (const t of eachExtrasTarget(v, counts)) {
    const { src, dst } = paths(t);
    if (apply(src, dst, t)) items.push(`${t.logical}/${t.dirname}`);
  }
  return { ...counts, done: dryRun ? [] : items, would: dryRun ? items : [] };
}

/** Push one project's `.claude`. Returns `false` when this machine has no real folder to send. */
function pushClaude(root: SyncedRoot, synced: SyncedState, ts: string, dryRun: boolean): boolean {
  const isThere = lstatSync(root.local, { throwIfNoEntry: false }) !== undefined;
  if (isThere && isSyncedCopy(root, synced.repo)) {
    // Stops at a link in place of a folder above the copy.
    upstreamFiles(root, synced);
    return true;
  }
  if (hasRealFolder(root)) {
    if (!dryRun) backupRepoWrite(join(synced.repo, root.repo), ts, synced.repo);
    pushFiles(root, synced, ts, dryRun);
    return true;
  }
  if (isLiveLink(root, synced)) {
    // A pull leaves `~/.claude` itself a link; see `isLinkedHome`.
    const next = root.isOwned('skills') ? '' : '. `nomad pull` turns it into a real folder';
    warn(
      `${escapeUnsafe(root.local)} is a link to the sync repo's own copy, so push ${dryRun ? 'would send' : 'sends'} what changed there as it is, without comparing it with other machines${next}`,
    );
  } else if (isThere) {
    warn(
      `${escapeUnsafe(root.local)} is a link or a file, not a real folder, so push ${dryRun ? 'would send' : 'sent'} nothing from it. Put the real folder there, then push again.`,
    );
  }
  keepUpstream(root, synced, ts, dryRun);
  return false;
}

/**
 * Cut-off files of a project's `.planning`, which push names and leaves out.
 *
 * @param left - Repo paths left out already: a file as last synced can be the start of a newer one.
 */
function cutIn(
  { dirname, logical, localRoot }: ExtrasTarget,
  synced: SyncedState,
  left: ReadonlySet<string>,
): Set<string> {
  if (dirname !== '.planning') return new Set();
  const root = planningRoot(logical, localRoot);
  const cut = cutFiles(root, synced, true);
  const paths = [...cut].map((rel) => repoPathOf(root, rel)).filter((path) => !left.has(path));
  synced.undecided = [...new Set([...synced.undecided, ...paths])];
  return cut;
}

/**
 * What the push of `.planning` leaves out, by path relative to it: `left`, temporary files, and a
 * folder with nothing else in it, as the sync repo can have a file in its place.
 */
function leftOut(src: string, left: string[]): (rel: string) => boolean {
  const files = new Set(left);
  if (files.size === 0) return isTemporary;
  const needed = new Set(
    listFiles(src)
      .filter((rel) => !files.has(rel))
      .flatMap(parentsOf),
  );
  const folders = new Set(left.flatMap(parentsOf).filter((dir) => !needed.has(dir)));
  return (rel) => files.has(rel) || folders.has(rel) || isTemporary(rel);
}

/**
 * Push: copy whitelisted extras directories under each project's localRoot
 * into the repo at `shared/extras/<logical>/<dirname>/`. Returns
 * `{ unmapped, skipped, pushed, wouldPush }` with intentionally asymmetric
 * count granularity (see `eachExtrasTarget`): `unmapped` per-project, `skipped`
 * per-dirname; both feed the summary row. `pushed` / `wouldPush` hold
 * `<logical>/<dirname>` strings copied (wet) or that would copy under
 * `opts.dryRun` so cmdPush can render a grouped tree. Skips are counted
 * silently; the only per-item lines are warnings about a `.claude` that is a link or a file. Legacy
 * `path-map.json` without an `extras` key returns empty arrays and zero counts
 * cleanly.
 *
 * Copy semantics per extra type:
 * - `.planning`: filtered overlay (`copyExtrasOverlayFiltered`; no `rmSync`).
 *   A repo-side file absent locally survives the push; local edits still
 *   propagate (overlay overwrites). The deny-set filter strips
 *   ALWAYS_NEVER_SYNC basenames at the copy layer (defense-in-depth before
 *   the allow-list gate), preventing secret residue from accumulating in the
 *   repo working tree between push invocations. Private files are left out too
 *   (`privatePlanning`). Push-side delete detection is
 *   DEFERRED (per-host last-synced manifest, backlog candidate). A link where
 *   the repo has a file or folder is named and left out (`blockedLinks`). The
 *   allow-list gate (`enforceAllowList`) remains the security boundary.
 * - `.claude`: `pushFiles` sends what changed or was deleted here and keeps what another
 *   machine synced. Never-sync names are left out and removed from the repo folder.
 * - Root files (`CLAUDE.md`): replaced in the repo. Stops when the file is a link to its own copy
 *   there and that is lost (`assertNotLost`).
 *
 * A `.planning` or root file that another machine changed or deleted and nobody edited here is left
 * as it is in the sync repo (`untouchedFiles`). Other versions that another machine may have changed
 * are noted as replaced (`replacedExtras`).
 *
 * What is a link to its own synced copy, or in a project folder that is one, is not copied.
 *
 * @param ts - backup timestamp namespace.
 * @param opts.dryRun - when `true`, collect `wouldPush` without mutating.
 * @param opts.synced - State to share with the other push steps; read here when absent.
 */
export function remapExtrasPush(
  ts: string,
  opts: { dryRun?: boolean; synced?: SyncedState } = {},
): ExtrasCounts & { pushed: string[]; wouldPush: string[] } {
  const dryRun = opts.dryRun === true;
  const v = loadValidatedExtras({ missingMsg: 'no path-map.json; skipping extras push' });
  if (v === null) return { unmapped: 0, skipped: 0, pushed: [], wouldPush: [] };

  const repo = repoHome();
  const repoExtras = join(repo, 'shared', 'extras');
  const synced = opts.synced ?? readSynced(repo);
  for (const { logical, localRoot, dirname } of eachExtrasTarget(v, { unmapped: 0, skipped: 0 })) {
    if (dirname === '.claude' || dirname === '.planning') continue;
    assertNotLost(join(localRoot, dirname), `shared/extras/${logical}/${dirname}`);
  }
  if (!dryRun) {
    mkdirSync(repoExtras, { recursive: true });
    for (const path of strayRootCopies(v.map).map((p) => join(repo, p))) {
      // Not through a link in a folder above it, which can lead out of the sync repo.
      const isReached = [undefined, path].includes(obstruction(repo, path));
      if (isReached) rmSync(path, { recursive: true, force: true });
    }
  }

  const stays = new Set<string>();
  const { unmapped, skipped, done, would } = runExtrasOp(
    v,
    dryRun,
    ({ localRoot, logical, dirname }) => ({
      src: join(localRoot, dirname),
      dst: join(repoExtras, logical, dirname),
    }),
    (src, dst, target) => {
      const { dirname, logical, localRoot } = target;
      if (dirname === '.claude') {
        return pushClaude(claudeExtraRoot(logical, localRoot, v.map), synced, ts, dryRun);
      }
      if (!existsSync(src)) return false;
      // An edit to the synced copy itself is already there.
      if (leadsTo(src, dst)) return true;
      const left = untouchedFiles(synced, target);
      const leftPaths = new Set(left.map(({ repoPath }) => repoPath));
      // The pull of a sync has brought most of these here.
      const pulled = new Set(synced.isPulledFirst ? coming(synced, left) : []);
      for (const p of left.filter((p) => !pulled.has(p))) {
        stays.add(p.repoPath);
        synced.spare.add(p.abs);
      }
      const cut = cutIn(target, synced, leftPaths);
      const isSent = (path: string): boolean => !synced.undecided.includes(path);
      // The map can list an extra twice.
      const replaced = replacedExtras(synced, target, leftPaths).filter(isSent);
      synced.replaced = [...new Set([...synced.replaced, ...replaced])];
      const deny = extrasDenySet(dirname);
      const hidden =
        dirname === '.planning'
          ? privatePlanning(planningRoot(logical, localRoot), repo)
          : new Set<string>();
      const isLeftOut = leftOut(src, [...left.map(({ rel }) => rel), ...cut, ...hidden]);
      const isSkipped = (rel: string): boolean =>
        isLeftOut(rel) || isOwnLink(join(src, rel), join(dst, rel));
      if (dryRun) {
        const isLeft = (name: string, path: string): boolean =>
          isDeniedName(deny, name) || isSkipped(relative(src, path));
        if (dirname === '.planning') blockedLinks(src, dst, isLeft);
        return true;
      }
      backupRepoWrite(dst, ts, repo);
      restoreUntouched(synced, left);
      if (dirname === '.planning') {
        if (!isLeftOut('')) copyExtrasOverlayFiltered(src, dst, deny, isSkipped);
      } else if (left.length === 0) {
        replaceWhole(dst, (tmp) => copyExtrasFiltered(src, tmp, deny));
      }
      return true;
    },
  );
  synced.left += stays.size;
  return { unmapped, skipped, pushed: done, wouldPush: would };
}

/**
 * Take the record entries of the files that the copy of a pull brings out of the record. If nomad is
 * stopped before it has new ones, an old version that the user puts back must not look untouched.
 *
 * @param kept - Relative paths the copy leaves alone.
 * @returns Whether the copy can run. Warns when not, as the record cannot be changed.
 */
function forgetOutdated(
  synced: SyncedState,
  target: ExtrasTarget,
  kept: ReadonlySet<string>,
): boolean {
  const old = pairsOf(synced, target)
    .filter((p) => !kept.has(p.rel) && !isKnown(synced, p))
    .map(recordKey)
    .filter((key) => synced.record?.[key] !== undefined);
  if (old.length === 0 || patchRecord(Object.fromEntries(old.map((key) => [key, undefined])))) {
    return true;
  }
  warn(
    `did not copy synced changes into ${escapeUnsafe(join(target.localRoot, target.dirname))}: ${escapeUnsafe(recordProblem())}. Check the free disk space and the permissions, then run ${pullAgain(synced)} again`,
  );
  return false;
}

/** Whether `root` is `~/.claude` and that is a link, which a pull must not replace. Warns when so. */
function isLinkedHome(root: SyncedRoot): boolean {
  const isLink = lstatSync(root.local, { throwIfNoEntry: false })?.isSymbolicLink() === true;
  if (!isLink || !root.isOwned('skills')) return false;
  warn(
    `${escapeUnsafe(root.local)} is a link, so pull copies nothing from ${escapeUnsafe(root.repo)} into it. Skills, shared folders and settings.json still update`,
  );
  return true;
}

/**
 * Whether a pull keeps the `.planning` file `file`, as the sync repo never had its content or git
 * cannot tell. Warns when so.
 *
 * @param repoFile - The link or folder the sync repo has in its place.
 */
function keepsUnsent(synced: SyncedState, repoFile: string, file: string): boolean {
  const repoPath = relative(synced.repo, repoFile).split(sep).join('/');
  if (wereSynced(synced, [{ repoPath, abs: file }]).size > 0) return false;
  const [kind, next] = lstatSync(repoFile).isSymbolicLink()
    ? ['link', 'Otherwise your next push replaces the link with this file']
    : ['folder', '`nomad push` stops until you do'];
  warn(
    `kept ${escapeUnsafe(file)}: it has changes that were never synced, and the synced version is now a ${kind}. To take that version, move your file aside and run ${pullAgain(synced)} again. ${next}`,
  );
  return true;
}

/** Paths in `src` whose place in `dst` is private, in whatever spelling the disk has. */
function stayingIn(src: string, dst: string, { stay }: Taking): string[] {
  if (stay.size === 0) return [];
  const isPrivate = finderOf(stay);
  const paths = new Set(listFiles(src).flatMap((rel) => [rel, ...parentsOf(rel)]));
  return [...paths].filter((rel) => isPrivate(join(dst, rel)));
}

/**
 * Copy one project's `.planning` here, after its backup. Returns `false` when it copies nothing.
 *
 * @param updates - Files nobody edited here, which take the synced version.
 * @param taking - What `--take-synced` does here.
 */
function pullPlanning(
  src: string,
  dst: string,
  target: ExtrasTarget,
  synced: SyncedState,
  updates: Untouched[],
  taking: Taking,
  ts: string,
): boolean {
  const planning = planningRoot(target.logical, target.localRoot);
  startPlanning(planning, synced);
  // A pull that was killed can have left some. The backup above has them.
  for (const rel of listFiles(dst).filter(isTemporary)) {
    attempt(() => rmSync(join(dst, rel)), undefined);
  }
  // divergedSet is the both-sides-modified set (local dst vs repo src);
  // those files are preserved local rather than overwritten.
  const diverged = existsSync(dst) ? listDivergingModified(dst, src) : [];
  if (diverged === null) {
    // Without the comparison any local file may be an edit: copy nothing.
    warn(
      `did not copy synced changes into ${escapeUnsafe(dst)}: could not compare it with your copy. Run ${pullAgain(synced)} again; if this repeats, check that git works`,
    );
    return false;
  }
  const isKept = (repoFile: string, file: string): boolean => keepsUnsent(synced, repoFile, file);
  // What an earlier pull cut off is no edit. `updates` have their own step.
  const cut = cutFiles(planning, synced);
  const [folders, files] = [true, false].map((is) => taking.files.filter((p) => isGone(p) === is));
  const own = [...updates, ...files].map(({ rel }) => rel);
  const stay = new Set([...files.map(({ rel }) => rel), ...stayingIn(src, dst, taking)]);
  const kept = new Set([...diverged.filter((rel) => !cut.has(rel)), ...own, ...stay]);
  if (!forgetOutdated(synced, target, kept)) return false;
  // First, as a folder comes in their place.
  applyUntouched(synced, target, folders, ts, reportTaken);
  copyExtrasOverlaySkipDiverged(src, dst, extrasDenySet(target.dirname), kept, isKept, stay);
  applyUntouched(synced, target, updates, ts);
  applyUntouched(synced, target, files, ts, reportTaken);
  synced.steps.set(folderKey(planning), 'done');
  return true;
}

/** `pullPlanning` for a project's root file. */
function pullRootFile(
  src: string,
  dst: string,
  target: ExtrasTarget,
  synced: SyncedState,
  updates: Untouched[],
  taking: Taking,
  ts: string,
): boolean {
  applyUntouched(synced, target, updates, ts);
  applyUntouched(synced, target, taking.files, ts, reportTaken);
  // Not once more: an edit saved in between would be in no backup.
  if (updates.length + taking.files.length > 0) return true;
  if (!lexists(dst) && !forgetOutdated(synced, target, new Set())) return false;
  copyExtrasFileSkipDiverged(src, dst);
  return true;
}

/**
 * Pull: copy whitelisted extras from `shared/extras/<logical>/<dirname>/`
 * back into each project's localRoot on this host. Returns
 * `{ unmapped, skipped, pulled, wouldPull }` with the same asymmetric count
 * granularity as `remapExtrasPush`; `pulled` / `wouldPull` hold
 * `<logical>/<dirname>` strings for the grouped tree. Skips are counted
 * silently and per-item log lines are dropped; counts are unchanged. Uses
 * `backupExtrasWrite` (not `backupBeforeWrite`) because
 * `<localRoot>/<dirname>` lives outside `CLAUDE_HOME` and the standard helper's
 * relative-path guard would no-op and lose prior content. Legacy
 * `path-map.json` without an `extras` key is a clean no-op.
 *
 * A `.planning` or root file that is here exactly as last synced takes the synced version, or goes
 * when another machine deleted it from `.planning` (`untouchedFiles`). The rest is about the others.
 *
 * `.planning` extras use an overlay-then-delete-propagation model:
 * `copyExtrasOverlaySkipDiverged` (no upfront rmSync; deny-set filtered) keeps
 * local-only files alive and skips any file whose local copy diverges from the
 * repo copy (content hash differs) so a local hand-edit wins on conflict, but
 * for one an earlier pull left cut off, which gets the repo copy, and
 * the optional `prePostHeads` pair drives a targeted delete pass based on
 * `git diff --name-status -z <pre> <post>`. The delete pass is symmetric with
 * the modify path: a file deleted upstream but edited locally since the last
 * sync is KEPT (a delete-vs-edit conflict the user pushes to reconcile), not
 * removed. Without `prePostHeads` (fresh clone / unborn HEAD), only the overlay
 * runs and nothing is deleted.
 *
 * @param ts - backup timestamp namespace.
 * @param opts.dryRun - when `true`, collect `wouldPull` without mutating; no
 *   overlay, no git diff, no deletes.
 * @param opts.synced - State to share with the other pull steps; read here when absent.
 * @param opts.prePostHeads - pre/post-rebase REPO_HOME HEADs captured by
 *   `cmdPull`; drives the upstream-deletion propagation for `.planning` extras.
 *   When absent, the delete pass is skipped entirely.
 */
export function remapExtrasPull(
  ts: string,
  opts: {
    dryRun?: boolean;
    prePostHeads?: { pre: string; post: string };
    synced?: SyncedState;
  } = {},
): ExtrasCounts & { pulled: string[]; wouldPull: string[] } {
  const dryRun = opts.dryRun === true;
  const { prePostHeads } = opts;
  const v = loadValidatedExtras({
    missingMsg: 'no path-map.json; skipping extras remap',
  });
  if (v === null) return { unmapped: 0, skipped: 0, pulled: [], wouldPull: [] };

  const repo = repoHome();
  const synced = opts.synced ?? readForPull(repo);
  // Before the copy, which can bring another `.gitignore`.
  const named = new Set(dryRun || prePostHeads === undefined ? [] : keptPlanning(synced));
  const { unmapped, skipped, done, would } = runExtrasOp(
    v,
    dryRun,
    ({ localRoot, logical, dirname }) => ({
      src: join(repo, 'shared', 'extras', logical, dirname),
      dst: join(localRoot, dirname),
    }),
    // Pull routing per extra type:
    //   `.claude`: copyExtrasFilteredPreserving preserves host-local deny-set
    //     files (e.g. settings.local.json) while mirror-pruning synced entries,
    //     and keeps what a local .gitignore hides (keepPrivate).
    //   `.planning`: copyExtrasOverlaySkipDiverged (no rmSync; deny-set filtered)
    //     keeps local-only files AND skips any file whose local copy diverges
    //     from the repo copy (content hash differs), so a local hand-edit wins
    //     on conflict (but not a file an earlier pull cut off); the delete pass
    //     below still propagates
    //     upstream removals via the git-diff D set. The filter is defense-in-
    //     depth against a repo poisoned out-of-band.
    //   All others (a single root-level file, e.g. CLAUDE.md):
    //     copyExtrasFileSkipDiverged keeps a locally-edited file rather than
    //     clobbering it, so the divergence WARN's keep-local promise holds for
    //     every extra, not just `.planning`.
    (src, dst, target) => {
      const { dirname, logical, localRoot } = target;
      // A pull that was killed can have left this. In `.planning` its own step removes them.
      const isRootFile = dirname !== '.claude' && dirname !== '.planning';
      if (isRootFile && !dryRun) attempt(() => rmSync(`${dst}${TMP_SUFFIX}`), undefined);
      const untouched = dryRun ? [] : pullable(synced, untouchedFiles(synced, target));
      // Before the first change, which can be to a `.gitignore`.
      const taking = takeable(synced, target, untouched);
      for (const path of taking.stay) named.add(path);
      // First, as the sync repo can have a folder in a file's place, or the other way round.
      const stay = applyUntouched(synced, target, untouched.filter(isGone), ts);
      for (const path of stay) named.add(path);
      if (!existsSync(src)) return false;
      const updates = untouched.filter((p) => !isGone(p));
      const root = dirname === '.claude' ? claudeExtraRoot(logical, localRoot, v.map) : undefined;
      if (root !== undefined && isLinkedHome(root)) return false;
      const isSame = root === undefined ? leadsTo(dst, src) : isSyncedCopy(root, repo);
      // A linked root file is not left out: it gets a real file in its place.
      if (dryRun || (isSame && dirname !== 'CLAUDE.md')) return true;
      const isRootExcluded = (name: string): boolean =>
        root?.isOwned(name) === true || extrasRootExcluder(dirname)(name);
      // Snapshot the host-side dst BEFORE the copy step touches it. Anchor on
      // localRoot so the backup tree mirrors the project layout.
      backupExtrasWrite(dst, ts, localRoot, isRootExcluded);
      if (root !== undefined) {
        const keep = keepPrivate(pullRoot(root), synced);
        const copy = (): void =>
          copyExtrasFilteredPreserving(src, dst, extrasDenySet(dirname), isRootExcluded, keep);
        recordApplied(root, synced, () => namingUnsent(root, synced, ts, copy));
        return true;
      }
      if (dirname === '.planning') {
        return pullPlanning(src, dst, target, synced, updates, taking, ts);
      }
      return pullRootFile(src, dst, target, synced, updates, taking, ts);
    },
  );

  // Delete-propagation pass for .planning: run the git-diff D set against
  // each target's localRoot to remove files deleted upstream. Skipped
  // entirely on dryRun (zero-mutation contract) and when prePostHeads is
  // absent (fresh clone / no pre-state). The backup inside
  // propagatePlanningDeletes guarantees a snapshot exists before any delete
  // even when the overlay was skipped (src absent).
  if (!dryRun && prePostHeads !== undefined) {
    propagatePlanningDeletes(v, ts, prePostHeads, repo, named);
  }
  if (!dryRun) reportLeft(v, synced, named);

  return { unmapped, skipped, pulled: done, wouldPull: would };
}

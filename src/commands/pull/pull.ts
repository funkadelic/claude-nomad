import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { assertNoAutostashConflict } from '../autostash-guard.ts';
import { backupBase, HOST, repoHome, type PathMap } from '../../core/config.ts';
import { dropHiddenCopies, dropLeftCopies } from '../../sync/synced-clean.ts';
import {
  assertTracked,
  emptyRemote,
  readForPull,
  type SyncedState,
} from '../../sync/synced-state.ts';
import { notingPull } from '../../sync/synced-note.ts';
import { divergenceCheckExtras } from '../../sync/extras/extras.ts';
import { undoStoppedPush } from '../../sync/extras/take.ts';
import {
  buildMirrorSection,
  describeSkippedMirrorDiscard,
  namesAlreadyReported,
  plansAgainst,
  planSharedReconcileBeforePull,
  reconcileSharedLinksBeforePull,
} from './win32.ts';
import { heldFiles, type LocalFile } from '../local-copies.ts';
import { heldPlanning, readList } from '../held-files.ts';
import { releaseOwn } from '../held-own.ts';
import { dropOldTemps } from '../old-temps.ts';
import { dropPrivateStaged } from '../private-staged.ts';
import { followRebase, putBackTaken, renewHere } from '../taken-back.ts';
import { warnBeforePull } from '../unsent-commits.ts';
import { checkAtStart, finishPull, rebaseHolding } from '../held-rebase.ts';
import { isSystemError } from '../push/copy-step.ts';
import { pullWithCollisionRunbook } from './collision.ts';
import { buildWetPullSections } from './wet-sections.ts';
import { renderTree, type DoctorSection } from '../../render/output-tree.ts';
import { computePreview } from '../../render/preview.ts';
import {
  classifyWedgeWithProbe,
  cleanRepoForceRemoteMessage,
  unmergedIndexRunbookText,
  wedgeMarkerRunbookText,
} from './wedge.ts';
import { recoverForceRemote } from './recovery.ts';
import { recoverUnmergedIndex } from './recovery.unmerged.ts';
import { errorText } from '../../core/error-text.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { die, fail, gitCaptureRaw, log, NomadFatal, warn } from '../../core/utils.ts';
import { discardEmptyBackupDir, ensureClaudeHome, freshBackupTs } from '../../core/utils.fs.ts';
import { acquireLock, releaseLock } from '../../core/utils.lockfile.ts';
import { readPathMap } from '../../core/utils.json.ts';

// Re-exported so `isDroppedSummaryHeader` in `src/commands/sync.ts` can
// string-match against the exact same literal instead of duplicating it.
export { PULL_SUMMARY_HEADER } from './wet-sections.ts';

/**
 * Capture one REPO_HOME HEAD SHA. Returns the trimmed SHA, or `undefined` when
 * the repo has no commits yet (unborn HEAD / fresh clone). Swallows the error
 * so the caller can treat `undefined` as "no pre-state" and skip the delete
 * pass entirely (overlay-only is the safe default for a first-ever pull).
 *
 * @param repo - Absolute path to REPO_HOME for the git invocation.
 * @returns Trimmed HEAD SHA, or `undefined` on unborn-HEAD / git error.
 */
function captureHead(repo: string): string | undefined {
  try {
    return gitCaptureRaw(['rev-parse', 'HEAD'], repo).trim();
  } catch {
    return undefined;
  }
}

/**
 * Capture the pre/post-rebase HEAD pair for `.planning` delete-propagation.
 * Calls the provided `rebase` thunk (which runs `git pull --rebase`) between
 * the two captures so both HEADs are taken with the caller's git invocation
 * in between. Returns `{ pre, post }` when both succeed, or `undefined` when
 * either capture yields no SHA (fresh clone / unborn HEAD).
 *
 * Extracting this helper keeps `cmdPull`'s cognitive complexity within the
 * sonarjs/cognitive-complexity limit of 15.
 *
 * @param repo - Absolute path to REPO_HOME.
 * @param rebase - Thunk that runs the actual `git pull --rebase --autostash`.
 * @returns `{ pre, post }` pair, or `undefined` on missing HEAD.
 */
function capturePrePostHeads(
  repo: string,
  rebase: () => void,
): { pre: string; post: string } | undefined {
  const pre = captureHead(repo);
  rebase();
  const post = captureHead(repo);
  if (pre === undefined || post === undefined) return undefined;
  return { pre, post };
}

/**
 * Handle the wedge state detected in `REPO_HOME`. Dispatches all three
 * `WedgeState` values returned by `classifyWedgeWithProbe`:
 *
 * - `'rebase'` / `'merge'`: under `--force-remote`, delegates to
 *   `recoverForceRemote` (abort + safety-diff + park + reset --hard), the
 *   only branch that returns `true`. Without `--force-remote`, dies with an
 *   actionable message.
 * - `'unmerged-index'`: under `--force-remote`, delegates to
 *   `recoverUnmergedIndex` (saves staged versions that are not on disk, then
 *   reset --mixed HEAD + autostash surface only;
 *   deliberately not recoverForceRemote, which is scoped to rebase/merge
 *   wedges) and returns `false`, because that recovery preserves the working
 *   tree, so no shared-config discard is warranted. That call repairs the
 *   index and then dies if any formerly-unmerged file is still dirty, so
 *   conflict markers are never carried through into the pull. Without
 *   `--force-remote`, dies with the non-destructive manual-recovery runbook.
 * - `null`: no-op (not wedged), returning `false`. Under `--force-remote`,
 *   also emits a platform-agnostic info line via `cleanRepoForceRemoteMessage`
 *   so the flag is never a silent no-op: the wording honors the `IndexProbe`
 *   that produced `null`, asserting the repo is clean only when the probe
 *   actually verified that, not when it merely could not determine wedge
 *   state (git absent, non-git dir, or a stuck index lock).
 *
 * Called inside the `cmdPull` try block so any `NomadFatal` thrown propagates
 * to the existing catch and the lock is released in `finally`.
 *
 * @param repo        Absolute path to `REPO_HOME`.
 * @param forceRemote Whether `--force-remote` was passed.
 * @param ts          Backup timestamp of this run.
 * @returns `true` only when `recoverForceRemote` actually ran (a genuine
 *   `git reset --hard origin/main` discard); `false` on every other path,
 *   including a clean repo and an unmerged-index recovery. `runPullCore`
 *   uses this to decide whether the win32 pre-pull mirror should be skipped:
 *   only a real discard warrants skipping it.
 */
function handleWedge(repo: string, forceRemote: boolean, ts: string): boolean {
  const { state: wedge, probe } = classifyWedgeWithProbe(repo);
  if (wedge === null) {
    if (forceRemote) log(cleanRepoForceRemoteMessage(probe));
    return false;
  }
  if (wedge === 'unmerged-index') {
    if (forceRemote) {
      recoverUnmergedIndex(repo, ts);
      return false;
    }
    return die(unmergedIndexRunbookText('nomad pull'), { code: EXIT.CONFLICT });
  }
  // wedge is 'rebase' or 'merge': NonNullable<WedgeMode> contract satisfied.
  if (forceRemote) {
    recoverForceRemote(wedge, repo, ts);
    return true;
  }
  const state = wedge === 'rebase' ? 'mid-rebase' : 'mid-merge';
  return die(wedgeMarkerRunbookText(state), { code: EXIT.CONFLICT });
}

/**
 * Stop before anything changes when nothing has been pushed yet: going on would
 * replace the user's own files with the empty scaffold.
 */
function assertSomethingToPull(repo: string): void {
  if (emptyRemote(repo) === undefined) return;
  die(
    'nothing has been pushed to your sync repo yet, so there is nothing to pull. Run `nomad push` first. Your files were not changed.',
  );
}

/**
 * Discriminated result returned by `runPullCore`. The `dry` tag carries
 * nothing extra (the dry-run branch renders its own preview tree inline via
 * `computePreview`, matching standalone `cmdPull --dry-run` output). The
 * `wet` tag carries the built (not-yet-rendered) grouped-tree sections plus
 * the summary counts a composing caller needs without re-deriving them:
 * `localOnly` (retained-but-unpushed local-only session files),
 * `divergedKeptLocal` (both-sides-modified extras files the pull kept local
 * on conflict), `divergedReplaced` (files whose copy here it replaced or
 * removed, also those nobody edited here), `incomingChanges` (whether the rebase actually moved
 * `REPO_HOME`'s HEAD, i.e. `pre !== post`, or `true` when the pre-rebase HEAD
 * could not be captured at all, an unborn HEAD on a fresh clone), and four
 * fields a composing caller's own summary needs without inspecting
 * `sections`: `settingsLabel` (the `regenerateSettings` override-source tag),
 * `settingsBlocked` (the keys that stopped the settings.json write, empty when
 * it was written), `unmapped` (the combined session+extras unmapped count), and
 * `extrasSkipped` (extras dirnames the whitelist declined). A composing
 * caller (`nomad sync`) needs `incomingChanges` rather than inspecting
 * `sections` for synced rows: the pull overlay always re-copies every mapped
 * session/extras dir regardless of whether upstream actually changed, so a
 * `Sessions`/`Extras` row with items does NOT imply a real change, while the
 * rebase HEAD delta does.
 */
export type PullCoreResult =
  | { tag: 'dry'; keptFolders: SyncedState['keptFolders'] }
  | {
      tag: 'wet';
      sections: DoctorSection[];
      localOnly: number;
      divergedKeptLocal: number;
      divergedReplaced: number;
      incomingChanges: boolean;
      settingsLabel: string;
      settingsBlocked: string[];
      unmapped: number;
      extrasSkipped: number;
      /** Local folders kept for private files, where the sync repo has a link or a file. */
      keptFolders: SyncedState['keptFolders'];
    };

/** The flags of `nomad pull`. */
type PullOpts = { dryRun?: boolean; forceRemote?: boolean; takeSynced?: boolean };

/** `isAlone`: whether no push follows in the same run, as in a sync. */
type PullCoreOpts = PullOpts & { compose?: boolean; isAlone?: boolean };

/**
 * Lock-free core of `nomad pull`: takes a backup timestamp, runs
 * `git pull --rebase --autostash` in `REPO_HOME`, re-probes for a
 * conflicted autostash pop (`assertNoAutostashConflict`; the pull call
 * itself exits 0 even when that pop conflicts, so the re-probe is the only
 * signal), then applies the side-effecting sync steps in order:
 *   1. `divergenceCheckExtras` (read-only WARN naming local files that
 *      diverge from origin; fires in BOTH wet and dry modes)
 *   2. `applySharedLinks` (symlink shared/* into ~/.claude/)
 *   3. `regenerateSettings` (deep-merge base + host-override into settings.json)
 *   4. `remapPull` (copy repo-side session transcripts into host-encoded dirs)
 *   5. `remapExtrasPull` (copy `shared/extras/<logical>/<dirname>/` back
 *      into each project's localRoot; SKIPPED under dryRun)
 *
 * Assumes the caller already holds the process-wide lock: this function never
 * acquires or releases the lock itself, so it can run standalone (wrapped
 * by `cmdPull`) or as one half of a composing command (e.g. a future
 * `nomad sync`) that holds the lock across both the pull and push halves.
 * It also never catches a fatal error internally; any thrown fault propagates
 * to the caller, whose `try`/`finally` is responsible for releasing the lock.
 * It re-words two kinds of failure rather than merely forward them: a win32 collision
 * between a copy the pre-pull mirror made and a file the incoming update adds (see
 * `pullWithCollisionRunbook`), and a system error such as `EACCES` (see `isSystemError`).
 *
 * WET output is built (not rendered) as a doctor-style grouped tree
 * (`buildWetPullSections`): `Settings` / `Sessions` / `Extras` / `Pull summary`
 * sections meant to render with tree connector glyphs under a
 * `pull on host=... (backup=<ts>)` header. The Settings row names the
 * regenerated settings.json plus its override-source label; pulled sessions
 * and extras list one row each; the per-project "not in path-map" skips
 * collapse to a single count row. There is no Links group (`applySharedLinks`
 * stays silent by design). The standalone `cmdPull` wrapper renders these
 * sections immediately via `renderTree` so its own output is unchanged from
 * before this refactor.
 *
 * `opts.dryRun` (default `false`): when `true`, `git pull --rebase` still
 * runs (so concurrent invocations cannot race and the user sees the same
 * network round-trip as a real pull), and updates the list of held private
 * files in the repo's git folder, which later pushes use. `divergenceCheckExtras` still fires
 * (read-only by design). Then `computePreview` runs in place of the four
 * mutating steps and renders the full preview tree via `renderTree` directly
 * (the dry-run path is not deferred to the caller; only the wet path returns
 * sections for caller-controlled rendering). The per-run backup directory
 * under `~/.cache/claude-nomad/backup/<ts>/` is not created up front; under
 * dryRun only `dropHiddenCopies`, `dropLeftCopies` and `pullSaving` write there, and only to save
 * a copy.
 *
 * `opts.forceRemote` (default `false`): when `true` and the repo is wedged
 * mid-rebase or mid-merge, routes to `recoverForceRemote` instead of dying.
 * Recovery aborts the in-progress operation, safety-diffs stranded and dirty
 * tracked changes against `origin/main`, refuses (listing paths) if any
 * touch synced config, otherwise parks stranded commits on
 * `nomad/stranded-<ts>` and resets hard to `origin/main`, then falls through
 * to the normal pull. Cannot combine with `--dry-run`. The flag itself does
 * not suppress the win32 pre-pull mirror: only an actual `recoverForceRemote`
 * discard does (see `handleWedge`'s `recovered` return value below). On a
 * clean repo, or a repo recovered from an unmerged-index wedge, the mirror
 * still runs, so an unpublished host edit survives.
 *
 * `opts.compose` (default `false`): when `true`, a composing caller owns the
 * header, so the `pull on host=... (backup=<ts>)` line is suppressed. The
 * suppression applies in BOTH modes, though only the wet composing caller
 * (`runSyncWet`) sets it today. `nomad sync --dry-run` DOES call this function (it delegates
 * its whole pull half here so the preview is post-fetch and runs the wedge
 * and extras-divergence checks), but without `compose`: the dry path renders
 * its own preview tree inline, so there is nothing for a caller to compose
 * and the `pulling on host=...` header labels it. Every
 * side effect and the returned sections are unchanged; standalone `cmdPull`
 * never sets it, so its output is byte-identical.
 *
 * `opts.takeSynced`: whether the `.planning` files and root files that differ take the synced version
 * after a backup (`src/sync/extras/take.ts`). Left out by `nomad sync`, which must not suggest the flag.
 *
 * @param opts.dryRun - Preview mode; see above.
 * @param opts.forceRemote - Wedge recovery mode; see above.
 * @param opts.compose - Composing-caller header suppression; see above.
 * @param opts.takeSynced - See above.
 * @param opts.isAlone - Whether to warn about a push that did not go out; `nomad sync` sends it itself.
 * @returns A `PullCoreResult` tagged `dry` or `wet` (see `PullCoreResult`).
 */
export function runPullCore(opts: PullCoreOpts = {}): PullCoreResult {
  const backup = backupBase();
  // Collision-resistant ts: nowTimestamp() is second-resolution, so two
  // pulls in the same wall-clock second would share `ts` and the second's
  // backupBeforeWrite calls (cpSync force:false) would silently no-op.
  const ts = freshBackupTs(backup);
  const atEnd: { own: LocalFile[] } = { own: [] };
  try {
    return runPullWithBackupTs(ts, opts, atEnd);
  } catch (err) {
    if (!isSystemError(err)) throw err;
    return die(
      `could not finish the pull: ${escapeUnsafe(errorText(err))}. Fix the cause, such as the permissions of that file or folder, then run \`nomad pull\` again.`,
    );
  } finally {
    releaseOwn(repoHome(), atEnd.own);
    // In a `finally` because the throwing pull is the case that actually
    // strands one: the dir is created before the first destructive step, so a
    // failure between there and the first snapshot leaves it behind empty.
    discardEmptyBackupDir(join(backup, ts));
  }
}

/**
 * What the sync repo has after the rebase. For `--take-synced`, the files a stopped push left there
 * make way for the upstream versions first.
 */
function readAfterRebase(repo: string, opts: PullOpts, ts: string): SyncedState {
  const synced = { ...readForPull(repo), takeSynced: opts.takeSynced };
  if (opts.takeSynced !== true) return synced;
  if (synced.isFailed) die('the pull stopped before it replaced any of your files.');
  if (opts.dryRun !== true) undoStoppedPush(synced, ts);
  return synced;
}

/**
 * The pull itself, with this run's backup timestamp already resolved by
 * {@link runPullCore}. Split out so the empty-backup-dir cleanup can sit in a
 * `finally` around the whole body without indenting it.
 *
 * @param ts - This run's backup timestamp namespace.
 * @param opts - See {@link runPullCore}.
 * @param atEnd - Gets the files for `releaseOwn`.
 * @returns A `PullCoreResult` tagged `dry` or `wet`.
 */
function runPullWithBackupTs(
  ts: string,
  opts: PullCoreOpts,
  atEnd: { own: LocalFile[] },
): PullCoreResult {
  const dryRun = opts.dryRun === true;
  const forceRemote = opts.forceRemote === true;
  const compose = opts.compose === true;
  // Resolve roots once per function entry (mirrors the convention used by
  // every other command/extras/remap module in this codebase).
  const repo = repoHome();
  const backup = backupBase();
  // Only a check. First, so that a stop here leaves the sync repo, stuck or not, as it is.
  ensureClaudeHome(true);
  // Preflight: handle repo stuck mid-rebase or mid-merge. With
  // --force-remote, handleWedge delegates to recoverForceRemote (aborts,
  // safety-diffs, parks stranded commits, resets to origin/main). Without
  // it, handleWedge dies fatally (via die()), which propagates to the
  // caller's catch/finally. No backup dir or git pull runs before this check.
  // `recovered` is `true` only when recoverForceRemote actually ran (a
  // genuine discard); a clean repo or an unmerged-index recovery both leave
  // it `false`, since neither one discards a host's unpublished shared-config
  // edit.
  const recovered = handleWedge(repo, forceRemote, ts);
  assertSomethingToPull(repo);
  assertTracked(repo);
  if (!dryRun) {
    // Fail-fast: create backup root BEFORE any mutation. If mkdir fails
    // (out of disk, permission denied), die() throws fatally, which
    // propagates to the caller's catch/finally. Skipped under dryRun, where
    // only the steps around the rebase may write a backup, and an empty dir would pollute the cache.
    const backupRoot = join(backup, ts);
    try {
      mkdirSync(backupRoot, { recursive: true });
    } catch (err) {
      die(`could not create backup dir: ${(err as Error).message}`);
    }
  }
  // WET header becomes the tree header (no `pulling` prefix). The dry-run
  // header phrasing is LEFT byte-identical so the readable diff path does
  // not regress. A composing caller prints its own single header instead.
  if (!compose) {
    log(
      dryRun
        ? `pulling on host=${HOST} (backup=${ts}; dry-run)`
        : `pull on host=${HOST} (backup=${ts})`,
    );
  }
  // Before anything here is copied into the sync repo.
  putBackTaken(repo);
  checkAtStart(repo, false);
  // win32-only: reconcile the host-side copies into shared/ BEFORE the rebase,
  // so the autostash carries an unpublished local edit exactly the way a posix
  // symlink already does. Both directions: an edit or addition is staged in, and
  // a file the user deleted is removed, so the overlay later in this same pull
  // cannot put it back. Must run after handleWedge (never write into a wedged
  // repo) and after the backup root exists, so the repo-side snapshots it takes
  // have somewhere to land. See reconcileSharedLinksBeforePull.
  //
  // The paths it reports back are the copies THIS run added to the repo working
  // tree, which is what lets the rebase below tell a name collision against
  // nomad's own copy apart from any other reason a pull can fail. `events` is
  // the typed record of what the mirror captured, threaded into the wet
  // `Symlinks` section built just before this function returns; it must be
  // captured here (before the rebase) rather than rebuilt inside
  // `buildWetPullSections` (after the rebase), so the mirror runs once.
  //
  // Gated on `recovered`, not on `forceRemote` itself: the flag alone no
  // longer suppresses the mirror, only an actual `recoverForceRemote` discard
  // does, so a clean repo or an unmerged-index recovery under
  // `--force-remote` both still run the mirror. When the mirror IS skipped
  // for that reason, the discard it would have prevented is made visible
  // separately below, since this gate itself has no way to describe what it
  // didn't do.
  const {
    mirrored,
    events: mirrorEvents,
    namesDerived,
    derivedSharedDirs,
  } = !dryRun && !recovered
    ? reconcileSharedLinksBeforePull(repo, ts)
    : { mirrored: [], events: [], namesDerived: false, derivedSharedDirs: undefined };
  // A dry run applies nothing, but its preview has to describe the same repo
  // state the wet step above acts on, and the rebase below moves that state.
  // Both plans are read-only and empty on darwin and linux, so a posix host
  // pays nothing for computing them here.
  const sharedPlans = dryRun ? planSharedReconcileBeforePull(repo, ts) : undefined;
  // This and dropLeftCopies below also remove copies from the sync repo on a dry run, since
  // its rebase is real too. Those in `.planning` stay then.
  const left = dropHiddenCopies(repo, ts, { dryRun });
  // Capture the pre/post-rebase REPO_HOME HEADs and run git pull --rebase
  // --autostash between them. capturePrePostHeads handles the unborn-HEAD
  // case (fresh clone, no commits) by returning undefined; when undefined
  // the delete pass in remapExtrasPull is skipped (overlay only, safe).
  // When pre === post (already up to date) the diff is empty and nothing
  // is deleted (benign no-op).
  const rebase = (): void => {
    atEnd.own = rebaseHolding(repo, left, () => {
      pullWithCollisionRunbook(repo, mirrored, ts);
      // Re-probe immediately after the pull returns: git pull --rebase
      // --autostash exits 0 even when the autostash POP itself conflicts, so a
      // non-throwing gitOrFatal call above does not by itself mean the repo is
      // clean. This must fire before applySharedLinks (inside
      // buildWetPullSections below) ever runs, on BOTH the wet and dry-run
      // paths (dry-run still runs the real pull, so it can leave the repo just
      // as wedged). Deliberately not folded into handleWedge: that helper's
      // --force-remote recovery dispatch must not run at this seam.
      assertNoAutostashConflict(repo, 'nomad pull');
    });
  };
  const prePostHeads = capturePrePostHeads(repo, () => notingPull(repo, dryRun, rebase));
  dropLeftCopies(repo, [...left, ...heldPlanning(repo, dryRun)], ts);
  dropOldTemps(repo, ts, { dryRun });
  dropPrivateStaged(repo, ts, dryRun);
  // After the rebase, as only that tells whether a push whose answer was lost arrived.
  warnBeforePull(repo, opts);
  // Read path-map.json for sharedDirs/symlink threading. Falls back to a
  // no-sharedDirs map when the file is absent (fresh-clone before init).
  // A parse failure dies fatally, which propagates to the caller's
  // catch/finally.
  const mapPath = join(repo, 'path-map.json');
  const map: PathMap = existsSync(mapPath) ? readPathMap(mapPath) : { projects: {} };
  // Read-only pre-pull check: fires in BOTH wet and dry modes.
  // Runs AFTER the rebase (so origin content is fetched) and BEFORE any
  // mutation (so local state is intact for byte-level comparison). The
  // function itself silently skips when no `extras` key is declared. Only the
  // dry-run gets prePostHeads for the delete-vs-edit keep-local preview; the
  // wet pull emits that WARN from remapExtrasPull, so passing heads here too
  // would double it. The return value counts the files the pull keeps here
  // although they differ, and those it replaces or removes, carried into the wet result.
  // What the sync repo has now, for every step that must keep private files.
  const synced = readAfterRebase(repo, opts, ts);
  const diverged = divergenceCheckExtras(ts, dryRun ? prePostHeads : undefined, dryRun, synced);
  if (dryRun) {
    // Else `renewHere` does, so that after a stop until then the next push names what it is not sure of.
    followRebase(repo, prePostHeads?.pre);
    // computePreview renders the full tree including the Summary row with
    // verb='pull'; no separate emitSummary call (it would duplicate the row).
    // dryRun deliberately omits remapExtrasPull to preserve the
    // zero-mutation contract; users still see the divergence WARN above.
    //
    // The closing 'dry-run complete' line is deliberately NOT emitted here.
    // It belongs to the command entry point, the same way the wet path returns
    // sections for cmdPull to render: a composing caller (cmdSync) continues
    // with its own output afterwards, and a 'complete' line mid-stream reads
    // as if the command had ended.
    computePreview(ts, map, 'pull', plansAgainst(sharedPlans, map), prePostHeads, synced);
    return { tag: 'dry', keptFolders: synced.keptFolders };
  }
  // Not before the rebase: if the pull stopped there, a push could take the empty folder for a
  // `.claude` whose files were all deleted here.
  ensureClaudeHome(false);
  // The discard the warning below names does not happen here; it happens a
  // few lines down, inside `buildWetPullSections`'s call to
  // `applySharedLinks`, which backs up and then overwrites every shared name
  // whose repo-side target exists. On a normal pull that overwrite is a
  // content no-op, since the mirror staged the same bytes moments earlier;
  // on a recovered pull it is a real content change, and nothing in the
  // output told the user that before this warning existed. Gated on
  // `recovered && !dryRun` (the flag alone is not enough, for the same
  // reason the mirror gate above isn't): `--force-remote` cannot combine
  // with `--dry-run`, so the `!dryRun` half is unreachable in practice, but
  // the gate must not depend on that.
  //
  // Computed here, AFTER the rebase and the post-rebase `map` read just
  // above, rather than back where `recovered` was first learned. This
  // function re-reads `path-map.json` from disk itself, so calling it here
  // is what makes it observe the exact repo state `applySharedLinks` is
  // about to act on: `recoverForceRemote` fetches once before its own reset,
  // and the `git pull --rebase` a few lines up fetches again, so a push
  // landing between those two fetches can change which shared names exist or
  // which `sharedDirs` entries are valid. Computing the tally before that
  // second fetch would describe a repo state the apply step never acts on;
  // computing it here keeps the two in lockstep.
  const discardedMirror = recovered && !dryRun ? describeSkippedMirrorDiscard(repo, ts) : undefined;
  // The apply below derives its own name list from the POST-rebase map (the
  // only repo state it can act on); `namesDerived` only tells it whether the
  // pre-rebase reconcile already emitted this pull's sharedDirs rejection
  // WARNs. False on darwin/linux, where that reconcile never runs, so the
  // apply's derivation stays audible there, and cleared whenever the rebase
  // moved `sharedDirs` out from under those WARNs, so an entry the fetch
  // delivered is still reported rather than silently dropped.
  const held = heldFiles(repo, readList(repo));
  const { sections, localOnly, settingsLabel, settingsBlocked, unmapped, extrasSkipped } =
    buildWetPullSections(
      ts,
      map,
      prePostHeads,
      namesAlreadyReported(namesDerived, derivedSharedDirs, map),
      mirrorEvents.filter((e) => e.kind === 'mirror').map((e) => e.name),
      synced,
    );
  finishPull(repo, held, ts);
  renewHere(repo, synced, prePostHeads?.pre);
  // An unborn/uncapturable pre-rebase HEAD (fresh clone) is treated as
  // "changes present" so a first-ever pull is never collapsed to a no-op;
  // otherwise the signal is the rebase's own HEAD delta, not the sections
  // (the overlay always re-copies mapped dirs, so a synced row alone does
  // not mean anything actually changed upstream).
  const incomingChanges =
    prePostHeads === undefined ? true : prePostHeads.pre !== prePostHeads.post;
  // Spliced at the head so the wet tree reads in the order the pull executes
  // and matches the preview tree, which already puts Symlinks first. Empty on
  // darwin, linux, and whenever nothing was mirrored (and nothing was
  // discarded), so renderTree drops it and posix output stays byte-identical.
  return {
    tag: 'wet',
    sections: [buildMirrorSection(mirrorEvents, discardedMirror), ...sections],
    localOnly,
    divergedKeptLocal: diverged.keptLocal,
    divergedReplaced: diverged.replaced,
    incomingChanges,
    settingsLabel,
    settingsBlocked,
    unmapped,
    extrasSkipped,
    keptFolders: synced.keptFolders,
  };
}

/**
 * `nomad pull` command. Acquires the push/pull lock, delegates the entire
 * pull side effect chain to `runPullCore`, renders the wet result's sections
 * (the dry-run path already rendered its own preview tree inside
 * `runPullCore`), and releases the lock. Output and exit codes are unchanged
 * from before the `runPullCore` extraction.
 *
 * The WET-path Pull summary row (including the warn glyph case) renders to STDOUT as
 * part of the grouped tree via `renderTree`, not to stderr via `warn` as in the
 * pre-tree behavior. The dry-run path still routes its summary through
 * `emitSummary` (stderr). This wet-stdout/dry-stderr stream split is
 * intentional (the dry-run output is left byte-identical) and not a regression.
 *
 * Any `NomadFatal` thrown by `runPullCore` is caught here so the `finally`
 * block releases the lock before exit (a raw `process.exit()` would skip
 * `finally` and leak the lock, see `NomadFatal` JSDoc). Non-fatal errors
 * rethrow.
 */
export function cmdPull(opts: PullOpts = {}): void {
  // Resolve roots once per command invocation to avoid a time-of-check/
  // time-of-use race: resolving twice could observe a different filesystem
  // state between the check and the use.
  const repo = repoHome();
  if (!existsSync(repo)) die(`repo not cloned at ${repo}`);
  // Fire the init-hint FATAL BEFORE acquireLock so an
  // unscaffolded repo never creates a lock file. Keyed off the same signal
  // regenerateSettings uses (shared/settings.base.json), so the two entry
  // points share one phrasing instead of diverging on edits.
  if (!existsSync(join(repo, 'shared', 'settings.base.json'))) {
    die("repo not initialized; run 'nomad init' to scaffold");
  }
  const handle = acquireLock('pull');
  if (handle === null) process.exit(EXIT.SUCCESS);
  try {
    const result = runPullCore({ ...opts, isAlone: true });
    if (result.tag === 'wet') renderTree(result.sections);
    // Scoped to ~/.claude/ rather than a blanket "no mutation": the dry path
    // has already rebased REPO_HOME by this point (that is what makes the
    // preview post-fetch), so the sync repo's git state can have changed.
    else log('dry-run complete; nothing applied to ~/.claude/');
  } catch (err) {
    // Catch fatal errors here so the finally block runs and releases the
    // lock. Throwing through process.exit() would skip finally.
    if (err instanceof NomadFatal) {
      fail(err.message);
      if (opts.takeSynced === true) {
        warn('to take the synced versions, use `nomad pull --take-synced` for the next pull too');
      }
      process.exitCode = err.code;
    } else {
      throw err;
    }
  } finally {
    releaseLock(handle);
  }
}

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { allSharedLinks, backupBase, HOST, manifestPath, repoHome } from '../../core/config.ts';
import { copyStep } from './copy-step.ts';
import { updateHomeCopies } from './home-copy.ts';
import { computeConfigHash, type Manifest, readManifest } from './manifest.ts';
import { heldPlanning, type PushStatus, readPushStatus, reportHeld } from '../held-files.ts';
import { dropHeldCopies } from '../held-clash.ts';
import { forgetHeld, type LocalFile } from '../local-copies.ts';
import { releaseOwn } from '../held-own.ts';
import { checkAtStart, rebaseHolding } from '../held-rebase.ts';
import { assertPushPrivate } from './privacy-gate.ts';
import { loadSelectionForPush } from './selection.ts';
import { enforceAllowList } from './allowlist.ts';
import { dropDeleted } from './deleted-here.ts';
import { dropUndeclared } from './undeclared.ts';
import { buildNoScanSections, type PushState, renderNoScanTree } from './sections.ts';
import { reportSettingsAheadDrift, stripGsdHooksFromBase } from './settings.ts';
import { assertNoneAtRisk } from './kept-folders.ts';
import { guardGitlinks, guardResolutionModeConflicts } from './guards.ts';
import { commitAndPush, runDryRunPreview } from './steps.ts';
import { unsentLeak } from './gitleaks.unsent.ts';
import { leakBlockedFatal } from './recovery/recovery.ts';
import type { DoctorSection } from '../../render/output-tree.ts';
import { forgetMissingSessions } from '../../sync/forget-missing.ts';
import { remapExtrasPush } from '../../sync/extras/extras.ts';
import { syncSharedLinksPush } from '../../sync/links.mirror.ts';
import { syncSkillsPush } from '../../sync/skills-sync.ts';
import { unsentCommits } from '../../sync/synced-history.ts';
import { reportPush } from '../../sync/synced-report.ts';
import { assertTracked, readSynced } from '../../sync/synced-state.ts';
import { assertPushTarget, hasArrivedElsewhere } from './push-target.ts';
import { dropHiddenCopies, dropLeftCopies } from '../../sync/synced-clean.ts';
import { recordSynced } from '../../sync/synced-record.ts';
import { assertNotWedged, probeGitleaks, rebaseBeforePush } from './checks.ts';
import { dropOldTemps } from '../old-temps.ts';
import { dropPrivateFirst, dropPrivateLast } from '../private-staged.ts';
import { reportUnsent } from '../private-unsent.ts';
import { savingStaged } from '../save-replaced.ts';
import { forgetTaken, mergedSince, putBackTaken, restoreMerged } from '../taken-back.ts';
import { reportTakenBack, takeBackUnsent, takenBackStatus } from '../unsent-commits.ts';
import { remapPush } from '../../sync/remap.ts';
import { shQuotePrintable } from '../../sync/resume.ts';
import { withSpinner } from '../../render/spinner.ts';
import { gitProbe } from '../../core/git-probe.ts';
import { die, fail, gitCaptureRaw, log, NomadFatal, warn } from '../../core/utils.ts';
import { freshBackupTs } from '../../core/utils.fs.ts';
import { acquireLock, releaseLock } from '../../core/utils.lockfile.ts';
import { EXIT } from '../../core/exit-codes.ts';

export { reportSettingsAheadDrift } from './settings.ts';

/**
 * Discriminated result returned by `runPushCore`, describing what happened
 * without the caller needing to re-derive it: `nothing` for the real-push
 * "nothing to commit" early return, `dry` for either dry-run preview path
 * (with or without a `path-map.json`), and `pushed` for a completed
 * `commitAndPush`. A composing caller (e.g. `nomad sync`) can use the tag
 * alone to decide whether anything changed. Without `opts.compose`, the push
 * tree still renders inside `commitAndPush`/`runDryRunPreview`/
 * `renderNoScanTree` exactly as before this extraction (see those functions'
 * JSDoc for the render detail) and `sections` is absent. Under
 * `opts.compose`, the `nothing` and `pushed` arms carry the built (unrendered)
 * push tree sections so the composing caller owns the single merged render;
 * `sections` is empty on the resolved-leak path (already rendered inline, see
 * `commitAndPush`).
 *
 * `aheadOfOrigin` is set on every compose-mode `nothing` arm (the
 * empty-status early return and the gsd-only staged-drop no-op): `true`
 * when the sync repo's HEAD carries commits its upstream lacks (e.g. one
 * made by hand), so a composing caller must not
 * report the run as fully in sync even though there was nothing to commit.
 *
 * `globalConfigCount` (changed shared-config file count) and `collisions`
 * (push remap collision count, always `0` on the success path since a real
 * collision throws instead of returning) are set alongside `sections` on
 * every compose-mode `nothing`/`pushed` arm so a composing caller
 * (`nomad sync`) can build its own summary row without re-deriving the counts
 * from `st`.
 *
 * `isUpstreamNew` is set under `opts.isBeforePull`: whether the push took in commits of other
 * machines, which the pull after it then no longer sees as new.
 */
export type PushCoreResult =
  | {
      tag: 'nothing';
      sections?: DoctorSection[];
      aheadOfOrigin?: boolean;
      globalConfigCount?: number;
      collisions?: number;
      isUpstreamNew?: boolean;
    }
  | { tag: 'dry' }
  | {
      tag: 'pushed';
      sections?: DoctorSection[];
      globalConfigCount?: number;
      collisions?: number;
      isUpstreamNew?: boolean;
    };

/**
 * Best-effort probe for committed-but-unpushed state: count the commits the
 * sync repo's HEAD has that its upstream lacks. Any git failure (no upstream
 * configured, detached HEAD) yields `false` so callers preserve the
 * pre-probe behavior. Never prints anything: output is captured, and a
 * failure is swallowed.
 *
 * @param repo - Resolved repo root path for this invocation.
 * @returns `true` when at least one local commit is missing from upstream.
 */
function aheadOfUpstream(repo: string): boolean {
  try {
    const raw = gitCaptureRaw(['rev-list', '--count', '@{u}..HEAD'], repo);
    return Number.parseInt(raw.trim(), 10) > 0;
  } catch {
    return false;
  }
}

/**
 * Whether there are commits that this push leaves (`takeBackUnsent`), as {@link aheadOfUpstream}. Not
 * when git pushes to a fork that has them all.
 * Throws when one has a secret: nomad then says to send them with git, which scans nothing.
 */
function isUnsentClean(repo: string): boolean {
  if (!aheadOfUpstream(repo) || hasArrivedElsewhere(repo)) return false;
  const reason = unsentLeak(repo);
  if (reason !== null) throw leakBlockedFatal(reason);
  return true;
}

/**
 * Warn a standalone push that found nothing new but sits on commits that were made by hand, or that
 * another place it pushes to refuses. Not sent here.
 * @param repo - Resolved repo root path for the ahead-of-upstream probe.
 */
function warnIfUnsent(repo: string): void {
  if (!isUnsentClean(repo)) return;
  const git = `git -C ${shQuotePrintable(repo)}`;
  if (unsentCommits(repo).isOwn) {
    return warn(
      `the sync repo has commits of nomad that did not go out, as git pushes to another place than it pulls from and that place does not take them. Run \`${git} push --dry-run\` to see why. Once git pushes to where it pulls from, \`nomad push\` sends them`,
    );
  }
  warn(
    `the sync repo has commits that its remote branch does not have, and this push did not send them, as you may have made one by hand. Review them with \`${git} log "@{u}.."\`, then send them with \`${git} push\` and run \`nomad push\` again so nomad records what was sent`,
  );
}

/**
 * Handle the real-push empty-status early return. Standalone push logs
 * `nothing to commit` and renders the no-scan tree inline; a composing caller
 * (`compose`) gets the built sections back unrendered instead, plus the
 * `aheadOfOrigin` probe result so a clean worktree sitting on unpushed
 * commits is never reported as fully in sync, plus `globalConfigCount`/
 * `collisions` read off `st` (an empty status means nothing changed, so both
 * are `0` here in practice). Standalone push warns about unsent commits
 * instead (`warnIfUnsent`). Extracted from
 * `runPushCore` to keep it under the sonarjs cognitive-complexity threshold.
 *
 * @param st - The collected push state.
 * @param compose - Composing-caller render mode (see `runPushCore`).
 * @param repo - Resolved repo root path for the ahead-of-upstream probe.
 * @returns The `nothing`-tagged result, with `sections`/`aheadOfOrigin`/
 *   `globalConfigCount`/`collisions` only under `compose`.
 */
function emptyStatusResult(st: PushState, compose: boolean, repo: string): PushCoreResult {
  if (compose) {
    return {
      tag: 'nothing',
      sections: buildNoScanSections(st),
      aheadOfOrigin: isUnsentClean(repo),
      globalConfigCount: st.globalConfig.length,
      collisions: st.remap.collisions,
    };
  }
  log('nothing to commit');
  renderNoScanTree(st);
  warnIfUnsent(repo);
  return { tag: 'nothing' };
}

/**
 * Map `commitAndPush`'s object return onto a `PushCoreResult`: under
 * `compose` the arm carries the built sections so the composing caller owns
 * the render; otherwise the tag alone (standalone push already rendered).
 * The compose-mode `nothing` arm (the gsd-only staged-drop no-op) runs the
 * same ahead-of-upstream probe as the empty-status arm, so no `nothing`
 * result a composing caller sees can hide unpushed commits. Both compose-mode
 * arms also carry `globalConfigCount`/`collisions` read off `st`, which
 * `commitAndPush` has already mutated in place (`st.globalConfig`) by the
 * time this runs.
 *
 * @param outcome - `commitAndPush`'s outcome.
 * @param sections - The built push tree sections `commitAndPush` returned.
 * @param compose - Composing-caller render mode (see `runPushCore`).
 * @param repo - Resolved repo root path for the ahead-of-upstream probe.
 * @param st - The collected push state (already mutated by `commitAndPush`).
 * @returns The `nothing`- or `pushed`-tagged result.
 */
function toPushCoreResult(
  outcome: 'pushed' | 'nothing',
  sections: DoctorSection[],
  compose: boolean,
  repo: string,
  st: PushState,
): PushCoreResult {
  if (!compose) {
    if (outcome === 'nothing') warnIfUnsent(repo);
    return { tag: outcome };
  }
  const globalConfigCount = st.globalConfig.length;
  const collisions = st.remap.collisions;
  if (outcome === 'nothing') {
    return {
      tag: 'nothing',
      sections,
      aheadOfOrigin: isUnsentClean(repo),
      globalConfigCount,
      collisions,
    };
  }
  return { tag: 'pushed', sections, globalConfigCount, collisions };
}

/**
 * Lock-free core of `nomad push`: runs the pre-push safety checks in the
 * order from CONTEXT.md, stages, and pushes:
 *   1. `probeGitleaks` (fail fast if the secret scanner isn't on PATH)
 *      then `assertPushPrivate` (refuse a repo GitHub says is not private),
 *      `assertNotWedged`, and `assertTracked` (refuse when git keeps no copy
 *      of the remote branch) with `assertPushTarget` (refuse when git sends to
 *      another branch or address, with files nomad does not compare with)
 *   2. `rebaseBeforePush` (surface remote conflicts against committed state,
 *      not against in-flight `remapPush` copies), then both again, the second
 *      only if it did not ask the remote before. In between, `dropPrivateFirst`
 *      unstages the new files that an ignore rule here hides; what the user
 *      staged, and any last copy, is saved to the backup folder first
 *   3. `remapPush` (copy host-encoded session dirs into shared logical names)
 *   4. `remapExtrasPush` (copy whitelisted per-project extras under
 *      `shared/extras/<logical>/<dirname>/`, between `remapPush` and the
 *      gitlink walk so produced paths reach both the walk and the allow-list).
 *      After the skills and shared files, `dropPrivateLast` does the same as
 *      `dropPrivateFirst` by the rules that are in the sync repo folder now
 *      In between, `takeBackUnsent` undoes the commits an earlier push could not send, files kept.
 *      `dropUndeclared` then takes out the files whose project or folder left path-map.json, and
 *      `dropDeleted` those that were never sent and are deleted here
 *   5. `findGitlinks` walk of `shared/` (refuse to push nested .git entries)
 *   6. allow-list enforcement on the resulting `git status` (runtime
 *      `shared/extras/<logical>/` prefix per declared logical added)
 *   7. `stageAll` (all but held files) -> `unsentLeak` on commits not sent yet -> `scanPushVerdict` on staged tree -> `git commit` -> `git push`
 *
 * Assumes the caller already holds the process-wide lock: this function never
 * acquires or releases the lock itself, so it can run standalone (wrapped by
 * `cmdPush`) or as one half of a composing command (e.g. a future
 * `nomad sync`) that holds the lock across both the pull and push halves. It
 * also never catches a fatal error internally; any thrown fault propagates to
 * the caller, whose `try`/`finally` is responsible for releasing the lock.
 * `copyStep` only rewraps a copy step's filesystem error as a `NomadFatal`.
 *
 * Output is a doctor-style grouped tree: a `push on host=...` header, then
 * `Sessions` / `Extras` / `Leak scan` / `Summary` sections rendered with
 * connector glyphs. Pushed sessions and extras list one row each; the
 * per-project "not in path-map" skips collapse to one count row. The Leak
 * scan section shows a clean-scan row, or on a leak a one-line verdict row
 * plus the full recovery block printed BELOW the rendered tree.
 *
 * The WET-path Summary row (including the warn case) renders to STDOUT as
 * part of the grouped tree via `renderTree`, not to stderr via `warn` as in
 * the pre-tree behavior. The dry-run preview likewise renders via
 * `renderTree` (push has no dry-run stderr-summary path; `cmdPull`'s dry-run
 * does, see its JSDoc for the intentional wet-stdout/dry-pull-stderr stream
 * split).
 *
 * The gitleaks scan runs AFTER staging so it sees what would actually be
 * pushed, but BEFORE commit so a detection unwinds cleanly without leaving a
 * commit to amend or revert. A real-push leak re-raises the recovery body as
 * a fatal error AFTER the tree renders so the recovery block follows the
 * tree; that fault propagates to the caller unhandled (see above).
 *
 * `opts.dryRun` (default `false`): when `true`, the network round-trip
 * (`rebaseBeforePush`) still runs so users see what a real push would see,
 * and `remapPush` / `remapExtrasPush` run with `dryRun: true` (no copies
 * into `shared/`). The rebase also updates the list of held private files in the repo's git folder,
 * which later pushes use. The `git add` / `git commit` / `git push` steps are
 * skipped. Instead, `previewPushLeaks` runs a READ-ONLY gitleaks leak
 * preview against a temp copy of the would-be-staged sessions, extras, AND
 * user skills (no `REPO_HOME/shared` mutation), returning a structured verdict
 * whose `verdictRow` lands in the Leak scan section and whose `recovery` (if
 * any) prints below the tree; `process.exitCode = 1` is set on findings.
 *
 * Dry-run skills leak parity: `previewPushLeaks` stages the user skill files a
 * real push would send into its throwaway tree and scans them, so a secret in a
 * skill file is caught by `nomad push --dry-run` without any `shared/skills/`
 * mutation. `syncSkillsPush` only counts under `dryRun`, so the dry-run "Global
 * config" section still does NOT list pending skills edits (a presentation gap,
 * not a scan gap).
 *
 * The dry-run preview runs REGARDLESS of `REPO_HOME` `git status`: in dry-run
 * nothing is copied into `shared/`, so an empty status is the normal case for
 * the headline target (a clean repo with new mapped sessions). `previewPushLeaks`
 * stages its own temp tree from the path-map, so the empty-status
 * `'nothing to commit'` early return is REAL-PUSH-ONLY. A dry-run with NO
 * path-map renders the no-scan tree and returns without dying (a real push with
 * a non-empty status and no map still dies on the allow-list check). The
 * allow-list still classifies a non-empty `git status` (dry or wet) so a
 * pre-existing violation surfaces; an empty status has nothing to classify.
 * Mirrors `cmdPull`'s `dryRun` contract.
 *
 * `opts.compose` (default `false`, wet-only; a dry-run never sets it): when
 * `true`, a composing caller (`nomad sync`) owns the render. The
 * `push on host=...` header and the `nothing to commit` log are suppressed,
 * the clean/pushed paths render nothing here, and the returned `nothing`/
 * `pushed` arms carry the built sections instead (see `PushCoreResult`). The
 * leak path still renders its tree inline before the recovery flow (see
 * `commitAndPush`), so the safety pipeline's output is never suppressed.
 *
 * @param opts.dryRun - Preview mode; see above.
 * @param opts.redactAll - Non-interactive leak resolution: redact every finding.
 * @param opts.allowAll - Non-interactive leak resolution: allow every finding.
 * @param opts.allowRule - Non-interactive leak resolution: allow one rule.
 * @param opts.fullScan - When `true`, ignore the per-host manifest and rescan
 *   all mapped transcripts.
 * @param opts.compose - Composing-caller render mode; see above.
 * @param opts.privacyChecked - The caller already ran `assertPushPrivate`.
 * @param opts.targetChecked - What the caller's `assertPushTarget` returned.
 * @param opts.isPulledFirst - A dry run for a sync, whose real run pulls before it pushes.
 * @param opts.isBeforePull - The push of a sync that runs before its pull half, see `assertNoneAtRisk`.
 * @returns A `PushCoreResult` tagged `nothing`, `dry`, or `pushed`.
 */
export async function runPushCore(
  opts: {
    dryRun?: boolean;
    redactAll?: boolean;
    allowAll?: boolean;
    allowRule?: string;
    fullScan?: boolean;
    compose?: boolean;
    privacyChecked?: boolean;
    targetChecked?: boolean;
    isPulledFirst?: boolean;
    isBeforePull?: boolean;
  } = {},
): Promise<PushCoreResult> {
  const atEnd: AtEnd = {
    report: () => undefined,
    own: [],
    isUpstreamNew: false,
    isRecorded: false,
  };
  try {
    const result = await pushSteps(opts, atEnd);
    if (result.tag === 'dry') return result;
    forgetTaken(repoHome(), atEnd.isRecorded);
    if (opts.isBeforePull !== true) return result;
    return { ...result, isUpstreamNew: atEnd.isUpstreamNew };
  } finally {
    releaseOwn(repoHome(), atEnd.own);
    atEnd.report();
  }
}

/** What is left to do when a push ends, also when it fails. */
type AtEnd = {
  /** Name dropped staged versions, see `savingStaged`. */
  report: () => void;
  /** See `releaseOwn`. */
  own: LocalFile[];
  /** Whether the rebase brought commits of other machines. */
  isUpstreamNew: boolean;
  /** Whether what it sent is recorded. If not, the next one still needs what `noteHere` noted. */
  isRecorded: boolean;
};

/** Name the private files this push holds, and leave nothing that would send one later. */
function settleHeld(
  repo: string,
  held: PushStatus,
  own: LocalFile[],
  manifest: Manifest,
  dryRun: boolean,
): void {
  reportHeld(repo, held, dryRun, own);
  forgetHeld(repo, held.entries, manifest);
  if (!dryRun) dropHeldCopies(repo, held);
}

/** Whether the upstream branch has commits that were not here in `before`. */
const hasNew = (repo: string, before: string | null): boolean =>
  gitProbe(['rev-list', '-n', '1', `${before?.trim() ?? 'HEAD'}..@{u}`], repo) !== '';

/** Whether a path is one that `isTemp` finds, or in one of `lists`. */
const anyOf = (
  isTemp: (path: string) => boolean,
  ...lists: Iterable<string>[]
): ((path: string) => boolean) => {
  const all = new Set(lists.flatMap((paths) => [...paths]));
  return (path) => isTemp(path) || all.has(path);
};

/** What the allow-list lets through. A dry run still sees the files that a real push has taken out. */
const passing = (
  sent: string[],
  taken: ReadonlySet<string>,
  dryRun: boolean,
): ReadonlySet<string> => new Set([...sent, ...(dryRun ? taken : [])]);

/**
 * The steps of {@link runPushCore}.
 *
 * @param atEnd - What to do once they are over.
 */
async function pushSteps(
  opts: NonNullable<Parameters<typeof runPushCore>[0]>,
  atEnd: AtEnd,
): Promise<PushCoreResult> {
  const dryRun = opts.dryRun === true;
  const redactAll = opts.redactAll === true;
  const allowAll = opts.allowAll === true;
  const allowRule = opts.allowRule;
  const fullScan = opts.fullScan === true;
  const compose = opts.compose === true;
  // Resolution-mode mutual-exclusion guard lives HERE, not in `cmdPush`, so the
  // `cmdSync` compose seam (which calls `runPushCore` directly, bypassing
  // `cmdPush`) cannot forward a conflicting flag combination past the check.
  // Runs before any mutation.
  guardResolutionModeConflicts(dryRun, redactAll, allowAll, allowRule);
  // Standalone push renders inline; a composing caller renders the returned
  // sections itself.
  const render = !compose;
  // Resolve roots once per function entry (mirrors the convention used by
  // every other command/extras/remap module in this codebase).
  const repo = repoHome();
  const backup = backupBase();
  if (!compose) {
    console.log(dryRun ? `push on host=${HOST} (dry-run)` : `push on host=${HOST}`);
  }
  // Non-mutating ahead-drift check: inform before the pipeline mutates anything.
  // Best-effort: a missing or malformed settings.json is silently skipped.
  reportSettingsAheadDrift(repo);
  // Probe at top of flow: fail fast if gitleaks is missing, before any mutation.
  // Capture the version string for the manifest's scanner-version trigger.
  const scannerVersion = probeGitleaks();
  if (opts.privacyChecked !== true) assertPushPrivate(repo, dryRun);
  // Before anything reads the map or a .gitignore: they may hold conflict markers.
  assertNotWedged(repo);
  assertTracked(repo);
  const isTargetKnown = assertPushTarget(repo, false, opts.targetChecked);
  putBackTaken(repo);
  checkAtStart(repo, true);
  // Compute the config identity hash and read the prior manifest. A missing or
  // malformed manifest is treated as a cold start (full rescan). Load the
  // path-map now so the same instance drives both selection and allow-list
  // enforcement; a missing map sets map=null (handled below).
  const configHash = computeConfigHash();
  const old = readManifest(manifestPath());
  const mapPath = join(repo, 'path-map.json');
  // Nothing is copied yet, so the message for a dry run is right.
  const { map, selection, deleted, lost, newManifest, isLinked } = copyStep('sessions', true, () =>
    loadSelectionForPush(mapPath, old, scannerVersion, configHash, fullScan),
  );
  // Collision-resistant ts for the snapshots of repo-side state below.
  const ts = freshBackupTs(backup);
  const left = dropHiddenCopies(repo, ts, { dryRun, isPulledFirst: opts.isPulledFirst });
  // Rebase BEFORE any file is copied in (only old private copies are gone by
  // now, and dropLeftCopies removes the rest): surfaces remote conflicts against the user's
  // committed state, not against in-flight remapPush copies. Runs under dryRun too so the network
  // round-trip mirrors a real push.
  const before = gitProbe(['rev-parse', '--verify', '-q', 'HEAD'], repo);
  atEnd.own = withSpinner('Rebasing onto origin', () =>
    rebaseHolding(repo, left, () => rebaseBeforePush(repo, dryRun, ts), true),
  );
  atEnd.isUpstreamNew = hasNew(repo, before);
  dropLeftCopies(repo, [...left, ...heldPlanning(repo, dryRun)], ts);
  const isTemp = dropOldTemps(repo, ts, opts);
  const first = dropPrivateFirst(repo, ts, opts);
  // Before the copies below, so that only what the user staged can differ from the file on disk.
  atEnd.report = savingStaged(repo, ts, dryRun);
  // What the other machines have, and what was last in sync here. After the rebase, so it is
  // current, and before any copy, so a git failure stops the push with nothing written.
  assertTracked(repo, true);
  assertPushTarget(repo, true, isTargetKnown);
  assertNoneAtRisk(repo, map, opts.isBeforePull);
  const synced = readSynced(repo);
  synced.lostSessions = lost;
  synced.isPulledFirst = opts.isPulledFirst === true;
  synced.isBeforePull = opts.isBeforePull;
  const merged = mergedSince(repo, synced, before);
  synced.merged = new Set(merged.keys());
  // remapPush runs BEFORE the empty-status check: it produces the diffs status
  // observes, so swapping the order would short-circuit before anything is staged.
  // Wrapped in a spinner: the recursive cpSync session copy is the longest
  // blocking step in a push and otherwise shows no progress. The selection
  // drives which files are copied; unchanged files are left at their existing
  // inode so git's stat-cache stays valid.
  const remap = withSpinner('Syncing sessions', () =>
    copyStep('sessions', dryRun, () => remapPush(ts, { dryRun, selection, deleted, old, synced })),
  );
  // remapExtrasPush lands between remapPush and findGitlinks so the
  // produced `shared/extras/<logical>/<dirname>/` paths are visible to
  // both the gitlink walk and the downstream allow-list classification.
  // dryRun is forwarded so a preview push reports the same skipped count.
  const extras = withSpinner('Syncing extras', () =>
    copyStep('extras', dryRun, () => remapExtrasPush(ts, { dryRun, synced })),
  );
  // syncSkillsPush and syncSharedLinksPush run between remapExtrasPush and
  // guardGitlinks so the shared/skills and shared/<name> content they produce
  // is visible to both the gitlink walk and the downstream allow-list
  // classification. dryRun is forwarded: under dryRun, neither writes
  // anything (mirroring remapPush/remapExtrasPush), they only count what
  // reportPush announces. syncSharedLinksPush is a win32-only mirror (it
  // returns immediately on darwin/linux and when path-map.json is absent), so
  // it is safe to call unconditionally here.
  // stripGsdHooksFromBase is real-push-only and runs BEFORE the status snapshot (below) so a host
  // whose only outstanding change is a dirty base (gsd entries from an earlier
  // era) creates its own pending change and is not short-circuited by the
  // empty-status early return. The rewritten base is on PUSH_ALLOWED_STATIC so
  // no allow-list change is needed. Both calls are idempotent.
  copyStep('skills', dryRun, () => syncSkillsPush(ts, { synced, dryRun }));
  // Derive once here rather than let syncSharedLinksPush derive it
  // internally, so an invalid sharedDirs entry WARNs exactly once per push
  // instead of once per call site.
  const linkNames = map !== null ? allSharedLinks(map) : undefined;
  copyStep('shared config', dryRun, () => {
    // The sink keeps a dry run from printing a line per shared name, as the real push prints none.
    syncSharedLinksPush(map, ts, { linkNames, synced, dryRun, onPreview: () => undefined });
    if (dryRun) return;
    stripGsdHooksFromBase(repo, backup);
    // Last, as these copies follow what the steps above left in shared/.
    updateHomeCopies(map, synced, ts);
  });
  restoreMerged(repo, merged, dryRun);
  const back = takeBackUnsent(repo, isTemp, dryRun, synced);
  const base = back?.base;
  const would = { ...remap, selection };
  const last = dropPrivateLast(repo, ts, { ...opts, base }, first, would);
  const unsent = reportUnsent(repo, would, opts);
  const undeclared = dropUndeclared(repo, map, ts, { dryRun, base }, last);
  const isOut = anyOf(isTemp, last, undeclared.taken);
  const gone = dropDeleted(repo, ts, { dryRun, base }, synced, isOut);
  const st: PushState = { dryRun, remap, extras, globalConfig: [], merged };
  guardGitlinks(repo);
  // Untrimmed: `sh` would .trim() the leading status-space and shift parsePorcelainZ's offsets.
  // Lists each untracked file (issue #111): the allow-list runs on this snapshot BEFORE
  // `git add -A`. Without it, a fresh host whose entire `shared/extras/`
  // subtree is untracked yields a single collapsed `?? shared/extras/`
  // record that the `shared/extras/<logical>/<dirname>/` child prefix cannot
  // match, so the first extras push is rejected. Expanding to per-file paths
  // lets the existing allow-list accept them while keeping the gate order.
  const found = readPushStatus(repo);
  const status = takenBackStatus(repo, base) + found.status;
  const taken = new Set(
    [last, unsent.paths, undeclared.taken, gone, found.paths, back?.undone ?? []].flatMap(
      (paths) => [...paths],
    ),
  );
  reportTakenBack(repo, back, taken);
  settleHeld(repo, found, [...atEnd.own, ...unsent.files, ...synced.freed], newManifest, dryRun);
  // REAL-PUSH-ONLY early return: a dry-run copies nothing into shared/, so an
  // empty status is the normal headline case (clean repo, new mapped
  // sessions) and must still reach the dry-run preview below.
  if (dryRun) reportPush(synced, true);
  else if (!status) {
    recordSynced(map);
    // The new manifest, which does without them, is only saved after a push.
    forgetMissingSessions(lost > 0 ? undefined : isLinked);
    // Nothing new went out, so nothing was replaced or sent.
    reportPush({ ...synced, replaced: [], resent: [], older: new Set() });
    // Only where a commit that this push did not take back has them.
    remap.reportReplaced?.(false);
    return emptyStatusResult(st, compose, repo);
  }
  const preview = (): void =>
    runDryRunPreview(st, map, repo, {
      selection,
      synced,
      withheld: remap.withheld,
      linked: remap.linked,
      taken,
      base,
    });
  // A dry-run with no map cannot enforce nor scan: render the no-scan tree and
  // return without dying. A real push with a non-empty status still dies.
  if (map === null) {
    if (dryRun) {
      preview();
      return { tag: 'dry' };
    }
    return die('path-map.json missing, cannot enforce push allow-list');
  }
  // Classify only a non-empty status; an empty status (dry-run on a clean
  // repo) has nothing to gate.
  if (status) enforceAllowList(status, map, dryRun, passing(undeclared.sent, taken, dryRun));
  // dryRun skips git add / commit / push: run the read-only leak preview,
  // which prints any recovery below the rendered tree. The manifest is never
  // written on a dry-run.
  if (dryRun) {
    preview();
    return { tag: 'dry' };
  }
  // commitAndPush reports whether it actually committed and pushed: the
  // gsd-only staged payload short-circuits inside it as a no-op, and a
  // composing caller (nomad sync) must not label that run 'pushed'. Under
  // compose (render === false) it returns the built sections unrendered so
  // the composing caller owns the single merged render.
  const { outcome, sections } = await commitAndPush(
    st,
    ts,
    map,
    { redactAll, allowAll, allowRule },
    repo,
    newManifest,
    render,
  );
  // If nomad is stopped before this write, or it fails, the old record stays, and a change undone
  // here before the next sync can be taken for another machine's.
  const isNoted = recordSynced(map, outcome === 'pushed' ? { synced } : {});
  atEnd.isRecorded = [outcome === 'pushed', isNoted, st.isSettled].every(Boolean);
  // Only now is it true: a leak or a refused push ends the command before this.
  reportPush(synced);
  remap.reportReplaced?.(outcome === 'pushed');
  return toPushCoreResult(outcome, sections, compose, repo, st);
}

/**
 * `nomad push` command. Acquires the lock, delegates the entire push side
 * effect chain to `runPushCore`, and releases the lock. Output and exit
 * codes are unchanged from before the `runPushCore` extraction; the wrapper
 * discards `runPushCore`'s return tag since standalone push has already
 * produced every side effect (rendering included) by the time it returns.
 *
 * Any `NomadFatal` thrown by `runPushCore` is caught here so `finally`
 * releases the lock; a real-push leak re-raises the recovery body as a
 * `NomadFatal` AFTER the tree renders (inside `runPushCore`) so the recovery
 * block follows the tree.
 */
export async function cmdPush(
  opts: {
    dryRun?: boolean;
    redactAll?: boolean;
    allowAll?: boolean;
    allowRule?: string;
    /** When `true`, ignore the per-host manifest and rescan all mapped transcripts. */
    fullScan?: boolean;
  } = {},
): Promise<void> {
  // Defense-in-depth: guard resolution-mode conflicts here too, BEFORE the repo
  // check and lock acquisition, so a conflicting flag combination is reported
  // even when the repo is missing or another push holds the lock (in which case
  // `runPushCore`, which carries the same guard for the `cmdSync` compose seam,
  // is never reached). The guard is pure and idempotent, so running it twice on
  // the standalone path is harmless.
  guardResolutionModeConflicts(
    opts.dryRun === true,
    opts.redactAll === true,
    opts.allowAll === true,
    opts.allowRule,
  );
  // Resolve roots once per command invocation (TOCTOU mitigation).
  const repo = repoHome();
  if (!existsSync(repo)) die(`repo not cloned at ${repo}`);
  const handle = acquireLock('push');
  if (handle === null) process.exit(EXIT.SUCCESS);
  try {
    await runPushCore(opts);
  } catch (err) {
    if (err instanceof NomadFatal) {
      fail(err.message);
      process.exitCode = err.code;
    } else {
      throw err;
    }
  } finally {
    releaseLock(handle);
  }
}

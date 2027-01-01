import { rmSync } from 'node:fs';

import { errorText } from '../../core/error-text.ts';
import { HOST, manifestPath, type PathMap } from '../../core/config.ts';
import { type Manifest, writeManifest } from './manifest.ts';
import { deletedPathsZ, isGsdDropped, parsePorcelainZ } from './allowlist.ts';
import { leakBlockedFatal, resolveLeakFindings } from './recovery/recovery.ts';
import {
  buildNoScanSections,
  buildPushTreeSections,
  type PushState,
  renderNoScanTree,
  renderPushTree,
} from './sections.ts';
import { type DoctorSection, renderTree } from '../../render/output-tree.ts';
import { collectGlobalConfigChanges } from './global-config.ts';
import { previewUnsentLeak, unsentLeak } from './gitleaks.unsent.ts';
import { scanPushVerdict, withUnsentLeak } from './leak-verdict.ts';
import { previewPushLeaks, type PreviewOpts } from './preview.ts';
import { readPushStatus, stageAll } from '../held-files.ts';
import { attempt, notingStaged } from '../save-staged.ts';
import { headResolves } from './first-push.ts';
import { assertStagedUnderCap } from './size-gate.ts';
import type { Rewrites } from '../../sync/remap.base.ts';
import { shQuotePrintable } from '../../sync/resume.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';
import { pushSubject } from '../../sync/synced-history.ts';
import { withSpinner } from '../../render/spinner.ts';
import { fail, gitCaptureRaw, gitOrFatal, log, NomadFatal, warn } from '../../core/utils.ts';
import { forgetTaken, noteHere, type Merged } from '../taken-back.ts';

/**
 * Say which deleted gsd files a push leaves in the repo, and how to remove them
 * by hand. Without it the repo stays dirty and no nomad command says why.
 */
function warnKeptGsdFiles(repo: string, status: string): void {
  const kept = [...deletedPathsZ(status)].filter((p) => isGsdDropped(p));
  if (kept.length === 0) return;
  const git = `git -C ${shQuotePrintable(repo)}`;
  const paths = kept.map((p) => shQuotePrintable(p)).join(' ');
  const names = kept.map((p) => escapeUnsafe(p)).join(', ');
  warn(
    `nomad does not push changes to gsd's own files, so these deleted ones stay in your sync repo: ${names}. ` +
      `To remove them there, run \`${git} commit -m 'chore: remove gsd files' -- ${paths}\`, then \`${git} push\`. ` +
      `To put them back, run \`${git} checkout -- ${paths}\`.`,
  );
}

/**
 * Unstage every gsd-owned path (`isGsdDropped`, the predicate `enforceAllowList`
 * skips them with), removals included: gsd manages these files on each host.
 *
 * @param repo - Sync repo root.
 * @param opts.report - Also warn about deleted gsd files that stay in the repo.
 * @returns `true` when nothing else is staged, so there is nothing to commit.
 */
function unstageGsdDropped(repo: string, opts: { report?: boolean } = {}): boolean {
  const { status } = readPushStatus(repo);
  if (opts.report === true) warnKeptGsdFiles(repo, status);
  const staged = parsePorcelainZ(status);
  const toDrop = staged.filter((p) => isGsdDropped(p));
  if (toDrop.length > 0) {
    // Before the first commit nothing is in HEAD to restore from; just unstage.
    const unstage = headResolves(repo)
      ? ['restore', '--staged', '--', ...toDrop]
      : ['rm', '--cached', '-q', '-f', '--', ...toDrop];
    const what = `git ${unstage.slice(0, 2).join(' ')}`;
    notingStaged(repo, () => gitOrFatal(unstage, what, repo));
  }
  return staged.length === toDrop.length;
}

/**
 * Go back to the commit `before`, and keep the files of the later ones staged.
 *
 * @param refusal - Why the push failed, which the user must see also when this fails.
 */
function takeBackCommit(repo: string, before: string, refusal: unknown): void {
  try {
    gitOrFatal(['reset', '-q', '--soft', before], 'git reset', repo);
    // The ones before that have the secret.
    forgetTaken(repo, true);
  } catch (err) {
    throw new NomadFatal(
      `${errorText(refusal)}. nomad could not take back its commit either: ${errorText(err)}. ` +
        'Before you push again, run `nomad pull`, wait 5 minutes, then run `nomad push --redact-all`',
    );
  }
}

/**
 * Commit what is staged and push it.
 *
 * @param merged - See `mergedSince`.
 * @param isRedacted - Whether Redact changed session files. The commit can then have another machine's
 *   session without its secret, which the next push would undo, and find the secret again. So when git
 *   refuses the push, the commit is taken back and its files stay staged.
 */
function commitAndSend(repo: string, isRedacted: boolean, merged: Merged | undefined): void {
  // Not HEAD~1 later: a hook can add a commit. The first commit has nothing before it, and no other
  // machine's files either.
  const before = isRedacted
    ? attempt(() => gitCaptureRaw(['rev-parse', '--verify', '-q', 'HEAD'], repo).trim())
    : undefined;
  // One step, so that after the reset the list says again who staged each file.
  notingStaged(repo, () => {
    gitOrFatal(['commit', '-m', pushSubject()], 'git commit', repo);
    // Without it, the next push goes by the commit itself.
    attempt(() => noteHere(repo, merged));
    try {
      withSpinner('Pushing', () => gitOrFatal(['push'], 'git push', repo));
    } catch (err) {
      if (before !== undefined) takeBackCommit(repo, before, err);
      throw new NomadFatal(
        `${errorText(err)}. See what git says above, fix the cause, then run \`nomad push\` again`,
      );
    }
  });
}

/** Remove the manifest after a push that could not be recorded, and say what that means. */
function forgetManifest(err: unknown): void {
  const path = manifestPath();
  let next =
    'The next push checks every session again, and may keep or name more files than it needs to.';
  try {
    rmSync(path, { force: true });
  } catch {
    next = `Delete ${escapeUnsafe(path)} before you push again, or that push may not see every change.`;
  }
  warn(
    `the push went out, but nomad could not record it: ${escapeUnsafe(errorText(err))}. ${next}`,
  );
}

/** The non-interactive resolution modes of a push. */
type Resolution = { redactAll: boolean; allowAll: boolean; allowRule: string | undefined };

/**
 * What `commitAndPush` does. `recovery.rewrites` collects what Redact changed, and is empty again once the push
 * went out.
 */
async function sendStaged(
  st: PushState,
  ts: string,
  map: PathMap,
  recovery: Resolution & { rewrites: Rewrites },
  repo: string,
  newManifest: Manifest,
  render: boolean,
): Promise<{ outcome: 'pushed' | 'nothing'; sections: DoctorSection[] }> {
  const { rewrites } = recovery;
  stageAll(repo);
  // gsd reinstalls these per host, so they must never enter the shared commit.
  // If the gsd payload was the only staged change, the index is now empty and a
  // commit would fail with "nothing to commit". This is the pure issue #294 case
  // (a host whose sole pending change is gsd's per-host reinstall): render the
  // no-scan tree and return a clean no-op push instead of dying.
  if (unstageGsdDropped(repo, { report: true })) {
    const sections = buildNoScanSections(st);
    if (render) {
      log('nothing to commit');
      renderTree(sections);
    }
    return { outcome: 'nothing', sections };
  }
  // Collect staged shared-config changes AFTER staging so the index reflects
  // the full staged tree. Assigned onto st so renderPushTree sees the section.
  st.globalConfig = collectGlobalConfigChanges(repo, HOST, { staged: true, map });
  // `git push` sends every commit that is ahead, also those made by hand. Before any question.
  const unsent = withSpinner('Checking commits that were not sent', () => unsentLeak(repo));
  if (unsent !== null) throw leakBlockedFatal(unsent);
  let verdict = withSpinner('Scanning for secrets', () => scanPushVerdict(repo));
  const hadLeak = verdict.leak;
  if (verdict.leak) {
    // A composing caller has not printed any push context yet, so name the
    // flow the detached inline trees below belong to.
    if (!render) log('push (leak recovery)');
    // Unconditional regardless of `render`: the interactive recovery menu /
    // recovery body needs the tree already visible before it prints.
    renderPushTree(st, verdict);
    verdict = await resolveLeakFindings(verdict, ts, map, recovery);
    // Backstop: every recovery path is expected to throw on an unresolved
    // leak, but the value being guarded here is the entire reason the push
    // pipeline exists, so it is re-asserted at the one place that matters,
    // the statement before `git commit`, rather than trusted on the strength
    // of that expectation alone.
    if (verdict.leak) throw leakBlockedFatal(verdict.recovery);
  }
  // The scan and recovery both stage again, held files left out, and that takes in gsd files.
  // Recovery can also drop the only session there was to push.
  if (unstageGsdDropped(repo)) {
    if (render) log('nothing to commit');
    return { outcome: 'nothing', sections: [] };
  }
  // After recovery too: Redact can copy session files back into the index.
  assertStagedUnderCap(repo);
  commitAndSend(repo, rewrites.size > 0, st.merged);
  const redacted = new Map(rewrites);
  rewrites.clear();
  // Persist the manifest only after the push succeeds so a failed or aborted
  // push never marks unscanned files as scanned. The push has already landed
  // remotely, so a failure here only warns. The old manifest goes: it would take a file put back to
  // its earlier version for unchanged. Without one, the next push scans, names and keeps more.
  try {
    st.remap.settle?.(newManifest, redacted);
    writeManifest(manifestPath(), newManifest);
    st.isSettled = true;
  } catch (err) {
    forgetManifest(err);
  }
  if (hadLeak) {
    // Already rendered the leak tree inline above; render the resolved
    // (post-recovery) tree inline too, unconditionally, so the recovery
    // block still follows it. Return no sections: a composing caller must
    // not render this tree a second time.
    renderPushTree(st, verdict);
    return { outcome: 'pushed', sections: [] };
  }
  const sections = buildPushTreeSections(st, verdict);
  if (render) renderTree(sections);
  return { outcome: 'pushed', sections };
}

/**
 * Staged-tree leak gate + commit/push. Stages everything but held files, scans, and
 * on a leak renders the ✗ tree row then delegates to `resolveLeakFindings`
 * (TTY interactive menu or non-TTY FATAL throw). On a clean
 * scan commits, pushes, and renders the `✓ no leaks` row.
 *
 * `render` controls whether this function prints anything for the
 * clean/pushed paths: `true` (standalone `cmdPush`) renders exactly as before
 * this compose-mode extraction. `false` (a composing caller, e.g. `nomad
 * sync`) suppresses the `nothing to commit` log and both push-tree renders on
 * the clean paths, returning the built sections instead so the caller renders
 * its own merged tree. The leak path is the one exception: it always renders
 * the pre-recovery tree inline (before `resolveLeakFindings`) AND the final
 * post-recovery tree inline, regardless of `render`, because the interactive
 * recovery menu / recovery body needs the tree already visible; the returned
 * `sections` is empty on that path so a composing caller never double-renders.
 * Under `render: false` the leak path additionally prints a one-line
 * `push (leak recovery)` context header first, so the inline push trees are
 * attributable inside the composing caller's transcript (which otherwise
 * prints its own header only later).
 *
 * @param st - Push state for the tree render.
 * @param ts - Backup timestamp passed to the recovery flow.
 * @param map - Parsed path-map for session path resolution.
 * @param resolution - Non-interactive resolution modes (redactAll/allowAll/allowRule).
 * @param repo - Resolved repo root path for this invocation.
 * @param newManifest - The manifest to persist after a successful push.
 * @param render - Whether to render inline (see above).
 * @returns `{ outcome, sections }`: `outcome` is `'pushed'` after a completed
 *   commit/push, `'nothing'` when the gsd payload was the only staged change
 *   and the no-op early return fired (so a composing caller never reports a
 *   push that did not happen); `sections` are the built tree sections for a
 *   composing caller to render (empty on the leak path, already rendered inline).
 */
export async function commitAndPush(
  st: PushState,
  ts: string,
  map: PathMap,
  resolution: Resolution,
  repo: string,
  newManifest: Manifest,
  render: boolean,
): Promise<{ outcome: 'pushed' | 'nothing'; sections: DoctorSection[] }> {
  const rewrites: Rewrites = new Map();
  try {
    return await sendStaged(st, ts, map, { ...resolution, rewrites }, repo, newManifest, render);
  } finally {
    // The push stopped, and the next one must not take an old copy without its secret for a change.
    if (rewrites.size > 0) st.remap.recordRedacted?.(rewrites, ts);
  }
}

/**
 * Render the dry-run leak-scan tree. With `map === null` (a dry-run with no
 * `path-map.json`) there is nothing to stage, so it renders the no-scan tree
 * with the `noMapHint` row and returns. Otherwise it runs `previewPushLeaks`
 * (which stages its OWN temp
 * tree from the map, independent of `REPO_HOME` status, and sets
 * `process.exitCode` to `EXIT.LEAK_BLOCKED` (5) on a leak OR an unscannable
 * staged tree, the scan ran but produced no parseable report, both failing
 * closed like a real push; only a scan that could not run at all, gitleaks or
 * git missing or a staging failure, exits `1`), renders the push tree with the verdict row in the
 * Leak scan
 * section, and prints the recovery body BELOW the tree via `fail` (stderr) when
 * one is present.
 *
 * Extracted from `cmdPush` so the command body and this helper each stay under
 * the sonarjs cognitive-complexity threshold.
 *
 * @param st - The collected push state for the tree render.
 * @param map - The parsed path-map, or `null` when a dry-run has no map.
 * @param repo - Resolved repo root path for collecting global-config changes.
 * @param opts - What push already worked out, so the preview scans the same delta a
 *   real push would. `selection` is `undefined` on a full rescan.
 */
export function runDryRunPreview(
  st: PushState,
  map: PathMap | null,
  repo: string,
  opts: PreviewOpts,
): void {
  // Dry-run stages nothing, so diff the working tree against the last commit a real push would keep.
  const held = new Set(readPushStatus(repo).paths);
  st.globalConfig = collectGlobalConfigChanges(repo, HOST, {
    staged: false,
    map,
    base: opts.base,
  }).filter(({ path }) => !held.has(path) && opts.taken?.has(path) !== true);
  if (map === null) {
    renderNoScanTree(st, { noMapHint: true });
    return;
  }
  const verdict = withSpinner('Scanning for secrets', () =>
    withUnsentLeak(previewPushLeaks(map, opts), previewUnsentLeak(repo)),
  );
  renderPushTree(st, verdict);
  if (verdict.recovery !== null) fail(verdict.recovery);
}

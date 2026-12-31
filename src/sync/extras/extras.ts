import { existsSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import {
  backupBase,
  deniedSegmentFor,
  isClaudeExtraName,
  repoHome,
  type PathMap,
} from '../../core/config.ts';
import { listDivergingModified } from './diff.ts';
import {
  claudeExtraRoot,
  eachExtrasTarget,
  loadValidatedExtras,
  planningRoot,
  type ExtrasCounts,
  type ExtrasTarget,
  type ValidatedExtras,
} from './core.ts';
import { warn } from '../../core/utils.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { findPrivate, previewPrivate } from '../synced-private.ts';
import { fileCount, reportFromOthers, reportOlder } from '../synced-report.ts';
import { pullRoot, repoPathOf } from '../synced-roots.ts';
import { readForPull, type SyncedState } from '../synced-state.ts';
import { cutFiles } from '../synced-unfinished.ts';
import { finderOf, keptPlanning } from './planning-private.ts';
import { updatedFiles } from '../synced-unsent.ts';
import type { Pair } from './replaced.ts';
import { takeable, type Taking } from './take.ts';
import { reportLeft, reportNotTaken, reportTaken, warnUnrecorded } from './take-report.ts';
import { isGone, pullable, reportUntouched, untouchedFiles } from './untouched.ts';
import { encodePath } from '../../core/utils.json.ts';

// Re-export `copyExtras` so import sites that pull it from this module's public
// surface (`src/commands/push/preview.ts`) keep working unchanged.
export { copyExtras } from './core.ts';

// The two public remap ops live in the sibling module to hold the soft
// line-cap; re-exported here so `./extras.ts` stays the public surface.
export { remapExtrasPull, remapExtrasPush } from './remap.ts';
import { keptDeletePreview } from './remap.ts';

/** File counts by what the pull does: keeps its diverged copy, or replaces or removes it. */
export type DivergenceCounts = { keptLocal: number; replaced: number };

/**
 * Diverged files the pull actually overwrites. The `.claude` pull preserves
 * deny-set names and skips root `worktrees/`, so those are dropped here.
 */
function pullOverwritten(logical: string, dirname: string, modified: string[]): string[] {
  if (!isClaudeExtraName(dirname)) return modified;
  const repoRel = (f: string) => `shared/extras/${logical}/${dirname}/${f.split(sep).join('/')}`;
  return modified.filter((f) => deniedSegmentFor(repoRel(f)) === null);
}

/** Files of a `.claude` folder the pull leaves alone although the sync repo has another version. */
function keptHere(t: ExtrasTarget, map: PathMap, synced: SyncedState): (file: string) => boolean {
  if (!isClaudeExtraName(t.dirname)) return () => false;
  const root = claudeExtraRoot(t.logical, t.localRoot, map);
  const { files } = previewPrivate(pullRoot(root), synced);
  return (file) => root.isOwned(file) || files.has(file);
}

/**
 * Both-sides-modified files the pull overwrites or keeps; none when the comparison
 * cannot run, since the pull then leaves the folder alone (the wet pull says so itself).
 */
function divergingFor(
  local: string,
  repoEntry: string,
  logical: string,
  dirname: string,
  dryRun: boolean,
): string[] {
  const found = listDivergingModified(local, repoEntry);
  if (found !== null) return pullOverwritten(logical, dirname, found);
  // Only the `.planning` copy depends on this comparison.
  if (dryRun && dirname === '.planning') {
    warn(
      `pull would not copy synced changes into ${escapeUnsafe(local)}: could not compare it with your copy`,
    );
  }
  return [];
}

/** The files of one extra that a pull changes although nobody edited them here. */
function comingFor(
  t: ExtrasTarget,
  map: PathMap,
  synced: SyncedState,
  differing: string[],
): Pair[] {
  const isDiffering = (p: { rel: string }): boolean => differing.includes(p.rel);
  if (!isClaudeExtraName(t.dirname)) {
    return pullable(synced, untouchedFiles(synced, t)).filter((p) => isGone(p) || isDiffering(p));
  }
  if (differing.length === 0) return [];
  const isKept = keptHere(t, map, synced);
  return updatedFiles(claudeExtraRoot(t.logical, t.localRoot, map), synced)
    .filter((r) => isDiffering(r) && !isKept(r.rel))
    .map((r) => ({ ...r, theirs: String(r.theirs), isBelowLink: false }));
}

/**
 * What a pull does with the files of one extra: it takes the `coming` ones and replaces the `cut` ones,
 * and `modified` differ too. `taking` is what `--take-synced` does with the others.
 */
function compareExtra(
  t: ExtrasTarget,
  map: PathMap,
  synced: SyncedState,
  dryRun: boolean,
): { coming: Pair[]; cut: string[]; modified: string[]; taking: Taking } {
  const local = join(t.localRoot, t.dirname);
  const repoEntry = join(repoHome(), 'shared', 'extras', t.logical, t.dirname);
  if (!existsSync(local)) {
    return { coming: [], cut: [], modified: [], taking: takeable(synced, t, []) };
  }
  const differing = existsSync(repoEntry)
    ? divergingFor(local, repoEntry, t.logical, t.dirname, dryRun)
    : [];
  const coming = comingFor(t, map, synced, differing);
  const taking = takeable(synced, t, coming);
  // Those are named on their own.
  const named = new Set([
    ...[...coming, ...taking.files].map((p) => p.abs),
    ...taking.kept,
    ...taking.stuck,
  ]);
  const isKept = keptHere(t, map, synced);
  const others = withoutPrivate(t, differing, synced).filter(
    (file) => !isKept(file) && !named.has(join(local, file)),
  );
  const cut = cutAmong(t, others, synced);
  return { coming, cut, modified: others.filter((file) => !cut.includes(file)), taking };
}

/**
 * Build the user-facing WARN line for one diverging extra. Phrases the entry
 * as a "folder"/"file" with grammar that agrees with the diverging-file count
 * (singular vs plural), and names the backup path the next pull step writes to.
 * `.planning` and root files keep the local copy on divergence; the `.claude`
 * extra pull overwrites synced files, so its line says so and tells the user
 * to push first. The backup snapshot is taken either way. A preview
 * writes no backup, and the real pull picks its own timestamp, so the preview
 * wording names no path.
 */
function divergenceWarnLine(o: {
  dirname: string;
  logical: string;
  isDir: boolean;
  count: number;
  projectBackupRoot: string;
  dryRun: boolean;
}): string {
  const kind = o.isDir ? 'folder' : 'file';
  const name = o.isDir ? `${o.dirname}/` : o.dirname;
  const one = o.count === 1;
  const fileCount = one ? '1 file' : `${o.count} files`;
  const yours = one ? 'your current file' : 'your current files';
  const verb = one ? 'is' : 'are';
  const backup = o.dryRun
    ? 'will be backed up when you pull'
    : `${verb} backed up to ${o.projectBackupRoot}/`;
  const outcome = isClaudeExtraName(o.dirname)
    ? 'will replace your local copy with the synced one (push first to keep your edits;'
    : 'will keep your local copy (push to reconcile;';
  return `local ${kind} ${name} in repo ${o.logical} differs from the synced copy in ${fileCount}; the next pull step ${outcome} ${yours} ${backup})`;
}

/** `modified` without private `.planning` files, of which only a dry run can still find an old copy. */
function withoutPrivate(t: ExtrasTarget, modified: string[], synced: SyncedState): string[] {
  if (t.dirname !== '.planning' || modified.length === 0) return modified;
  const root = planningRoot(t.logical, t.localRoot);
  const { files, isSure } = findPrivate(root, synced);
  const isPrivate = finderOf(new Set([...files].map((file) => join(root.local, file))));
  return modified.filter(
    (file) =>
      !isSure || !isPrivate(join(root.local, file)) || synced.theirs.has(repoPathOf(root, file)),
  );
}

/** Those of `modified` that an earlier pull cut off in a `.planning` folder. A pull replaces them. */
function cutAmong(t: ExtrasTarget, modified: string[], synced: SyncedState): string[] {
  if (t.dirname !== '.planning') return [];
  const cut = cutFiles(planningRoot(t.logical, t.localRoot), synced);
  return modified.filter((file) => cut.has(file));
}

/** Name the files of one extra that differ and what the pull does with them, if there are any. */
function reportModified(
  target: ExtrasTarget,
  modified: string[],
  synced: SyncedState,
  projectBackupRoot: string,
  dryRun: boolean,
): void {
  const { logical, localRoot, dirname } = target;
  const local = join(localRoot, dirname);
  for (const f of modified) synced.announced.add(join(local, f));
  const recorded = warnUnrecorded(target, modified, synced, dryRun ? undefined : projectBackupRoot);
  if (recorded.length === 0) return;
  warn(
    divergenceWarnLine({
      dirname,
      logical,
      isDir: statSync(local).isDirectory(),
      count: recorded.length,
      projectBackupRoot,
      dryRun,
    }),
  );
  for (const f of recorded) warn(`  ${escapeUnsafe(f)}`);
}

/** Say that the pull replaces the cut-off `.planning` files `cut`, if there are any. */
function warnCut(logical: string, cut: string[], backup: string, dryRun: boolean): void {
  if (cut.length === 0) return;
  const [are, them] = cut.length === 1 ? ['is', 'it'] : ['are', 'them'];
  const saved = dryRun
    ? 'the pull saves a copy first'
    : `your version is backed up to ${escapeUnsafe(backup)}/`;
  warn(
    `${fileCount(cut.length)} in .planning/ of repo ${escapeUnsafe(logical)} ${are} cut off, probably by an earlier pull that did not finish; the next pull step will replace ${them} with the synced copy (${saved})`,
  );
  for (const file of cut) warn(`  ${escapeUnsafe(file)}`);
}

/**
 * Say which other files than the `named` ones are gone from the sync repo, and whether a pull removes
 * them. `nomad diff` has no `prePostHeads` and cannot tell. The pull after a dry run no longer sees those
 * deletions, so with `--take-synced` this says that the files stay.
 */
function previewGone(
  v: ValidatedExtras,
  synced: SyncedState,
  prePostHeads: { pre: string; post: string } | undefined,
  dryRun: boolean,
  named: ReadonlySet<string>,
): void {
  // The real pull says it at its end.
  if (synced.takeSynced === true && dryRun) reportLeft(v, synced, named);
  if (synced.takeSynced === true || prePostHeads === undefined) return;
  const known = new Set([...named, ...keptPlanning(synced)]);
  const { kept, removed } = keptDeletePreview(v, prePostHeads, repoHome(), dryRun, known);
  reportFromOthers([], removed);
  for (const line of kept) warn(line);
}

/**
 * Read-only pre-pull check: compare local `<localRoot>/<dirname>/` against
 * the just-pulled `shared/extras/<logical>/<dirname>/` and emit a WARN per
 * diverging file plus a count summary. Runs AFTER `git pull --rebase` and
 * BEFORE `remapExtrasPull` (so local state is intact for comparison).
 * Non-blocking per the inherited LWW model; the WARN names the per-project
 * `~/.cache/claude-nomad/backup/<ts>/extras/<encoded-localRoot>/` path that
 * `remapExtrasPull` will write to (the `<encoded-localRoot>` namespace mirrors
 * `backupExtrasWrite`, so same-relative-path projects do not collide). Silent
 * skip on missing path-map, no `extras` key, missing/`'TBD'` host path,
 * non-whitelisted dirname, or either side absent.
 *
 * When `prePostHeads` is supplied (the `pull --dry-run` path, which has rebased
 * and captured the pre/post HEADs), the check also previews delete-vs-edit
 * keep-local cases: a `.planning` file deleted upstream but edited locally is
 * kept by the real pull, so the same WARN is surfaced here. Offline `nomad diff`
 * omits `prePostHeads` (it cannot foresee an upstream deletion without a fetch),
 * and the WET pull emits that WARN from `remapExtrasPull` itself, so passing the
 * heads only for `--dry-run` avoids a double WARN.
 *
 * @param ts - Backup timestamp namespace used to phrase the per-project backup
 *   path in the WARN line.
 * @param prePostHeads - Pre/post-rebase HEADs from the `--dry-run` path;
 *   `undefined` for the WET pull and offline `nomad diff`.
 * @param dryRun - `true` for `pull --dry-run` and `nomad diff`, which write no
 *   backup, so the WARN does not name a backup path.
 * @param synced - State to share with the other pull steps; read here when absent.
 * @returns How many files across all extras the pull keeps local although they differ, and how many
 *   it replaces with the repo copy or, in `.planning`, removes. The second includes files that only
 *   another machine changed or deleted. Callers that only need the WARN output may ignore it.
 */
export function divergenceCheckExtras(
  ts: string,
  prePostHeads?: { pre: string; post: string },
  dryRun = false,
  synced: SyncedState = readForPull(repoHome()),
): DivergenceCounts {
  const total: DivergenceCounts = { keptLocal: 0, replaced: 0 };
  const v = loadValidatedExtras({});
  if (v === null) return total;

  const counts: ExtrasCounts = { unmapped: 0, skipped: 0 };
  const backupRoot = join(backupBase(), ts, 'extras');
  const named = new Set<string>();
  for (const target of eachExtrasTarget(v, counts)) {
    const { logical, localRoot, dirname } = target;
    // Only both-sides-modified (M) files are kept-local-on-conflict by the pull.
    // Repo-only (A) files are added by the pull and local-only (D) files survive
    // regardless, so neither is a conflict; counting them would over-state the
    // keep-local reassurance (the honest-count goal).
    const { coming, cut, modified, taking } = compareExtra(target, v.map, synced, dryRun);
    total.replaced += coming.length + cut.length + taking.files.length;
    // The real pull names them once it has them.
    if (dryRun) {
      reportUntouched(coming);
      reportTaken(taking.files);
    }
    reportNotTaken(taking, dryRun);
    for (const { abs } of [...coming, ...taking.files]) named.add(abs);
    for (const path of taking.stay) named.add(path);
    for (const path of named) synced.older.delete(path);
    const projectBackupRoot = join(backupRoot, encodePath(localRoot));
    warnCut(logical, cut, projectBackupRoot, dryRun);
    if (isClaudeExtraName(dirname)) total.replaced += modified.length;
    else total.keptLocal += modified.length;
    reportModified(target, modified, synced, projectBackupRoot, dryRun);
  }

  reportOlder(synced);

  previewGone(v, synced, prePostHeads, dryRun, named);
  return total;
}

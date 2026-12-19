import { existsSync, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { repoHome } from '../../core/config.ts';
import {
  claudeExtraRoot,
  copyExtrasFileSkipDiverged,
  copyExtrasFiltered,
  copyExtrasFilteredPreserving,
  copyExtrasOverlayFiltered,
  copyExtrasOverlaySkipDiverged,
  eachExtrasTarget,
  extrasDenySet,
  extrasRootExcluder,
  loadValidatedExtras,
  type ExtrasCounts,
  type ExtrasTarget,
  type ValidatedExtras,
} from './core.ts';
import { listDivergingModified } from './diff.ts';
import { propagatePlanningDeletes } from './planning-deletes.ts';
import { backupExtrasWrite, backupRepoWrite } from '../../core/utils.fs.ts';
import { warn } from '../../core/utils.ts';
import { escapeUnsafe } from '../settings-classify.ts';
import { pushFiles } from '../synced-apply.ts';
import { readSynced, type SyncedState } from '../synced-state.ts';

export { keptDeletePreview } from './planning-deletes.ts';

/** Detail lists returned by an extras op: items copied (wet) and would-copy (dry). */
type ExtrasDetail = ExtrasCounts & { done: string[]; would: string[] };

/**
 * Shared copy loop for `remapExtrasPush` / `remapExtrasPull`. Walks every
 * surviving extras target (counts mutated via `eachExtrasTarget`; skips are
 * counted silently, no per-skip log line), resolves src/dst through the
 * side-specific `paths(...)`, and either records the would-copy item under
 * `dryRun` or backs up + copies and records the done item. Returns
 * `{ unmapped, skipped, done, would }`; the public wrappers rename
 * `done`/`would` to push/pull-specific field names. No per-item log lines: the
 * detail arrays carry that information to the tree renderer.
 *
 * @param v - validated path-map plus its extras block.
 * @param dryRun - when `true`, collect `would` without mutating.
 * @param paths - resolves `{ src, dst }` for one target (side-specific).
 * @param backup - snapshots the dst before clobber (side-specific).
 * @param copy - copies one target, receiving it so it can pick a per-extra copy. Returns
 *   `false` when it left the target alone, which then is not listed. Push sends only changes
 *   for `.claude` (`pushFiles`), overlays `.planning` (`copyExtrasOverlayFiltered`; repo-only
 *   files survive) and replaces a root file (`copyExtrasFiltered`). Pull routes `.claude`
 *   through `copyExtrasFilteredPreserving` (keeps host-local deny-set files already on disk
 *   at any depth while mirror-pruning synced files absent from src), `.planning` through
 *   `copyExtrasOverlaySkipDiverged` (local-only and diverged files survive; the git-diff
 *   delete pass in `remapExtrasPull` propagates upstream deletions separately), and a root
 *   file through `copyExtrasFileSkipDiverged` so a local edit is kept.
 * @returns the counts plus the done/would detail lists.
 */
function runExtrasOp(
  v: ValidatedExtras,
  dryRun: boolean,
  paths: (t: ExtrasTarget) => { src: string; dst: string },
  backup: (dst: string, localRoot: string, dirname: string) => void,
  copy: (src: string, dst: string, target: ExtrasTarget) => boolean,
): ExtrasDetail {
  const counts: ExtrasCounts = { unmapped: 0, skipped: 0 };
  const done: string[] = [];
  const would: string[] = [];
  for (const t of eachExtrasTarget(v, counts)) {
    const { src, dst } = paths(t);
    if (!existsSync(src)) continue;
    const item = `${t.logical}/${t.dirname}`;
    if (dryRun) {
      would.push(item);
      continue;
    }
    backup(dst, t.localRoot, t.dirname);
    if (copy(src, dst, t)) done.push(item);
  }
  return { ...counts, done, would };
}

/** Push one project's `.claude`. Returns `false`, with a warning, when it is not a real folder. */
function pushClaude(logical: string, localRoot: string, synced: SyncedState): boolean {
  const root = claudeExtraRoot(logical, localRoot);
  if (!lstatSync(root.local).isDirectory()) {
    warn(
      `${escapeUnsafe(root.local)} is a link or a file, not a real folder, so push left its synced copy alone. Put the real folder there, then push again.`,
    );
    return false;
  }
  pushFiles(root, synced);
  return true;
}

/**
 * Push: copy whitelisted extras directories under each project's localRoot
 * into the repo at `shared/extras/<logical>/<dirname>/`. Returns
 * `{ unmapped, skipped, pushed, wouldPush }` with intentionally asymmetric
 * count granularity (see `eachExtrasTarget`): `unmapped` per-project, `skipped`
 * per-dirname; both feed the summary row. `pushed` / `wouldPush` hold
 * `<logical>/<dirname>` strings copied (wet) or that would copy under
 * `opts.dryRun` so cmdPush can render a grouped tree. Skips are counted
 * silently and per-item log lines are dropped; counts are unchanged. Legacy
 * `path-map.json` without an `extras` key returns empty arrays and zero counts
 * cleanly.
 *
 * Copy semantics per extra type:
 * - `.planning`: filtered overlay (`copyExtrasOverlayFiltered`; no `rmSync`).
 *   A repo-side file absent locally survives the push; local edits still
 *   propagate (overlay overwrites). The deny-set filter strips
 *   ALWAYS_NEVER_SYNC basenames at the copy layer (defense-in-depth before
 *   the allow-list gate), preventing secret residue from accumulating in the
 *   repo working tree between push invocations. Push-side delete detection is
 *   DEFERRED (per-host last-synced manifest, backlog candidate). The
 *   allow-list gate (`enforceAllowList`) remains the security boundary.
 * - `.claude`: `pushFiles` sends what changed or was deleted here and keeps what another
 *   machine synced. Never-sync names are left out and removed from the repo folder.
 * - Root files (`CLAUDE.md`): `copyExtrasFiltered` replaces the repo copy.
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
  if (!dryRun) mkdirSync(repoExtras, { recursive: true });

  const { unmapped, skipped, done, would } = runExtrasOp(
    v,
    dryRun,
    ({ localRoot, logical, dirname }) => ({
      src: join(localRoot, dirname),
      dst: join(repoExtras, logical, dirname),
    }),
    (dst) => backupRepoWrite(dst, ts, repo),
    (src, dst, { dirname, logical, localRoot }) => {
      if (dirname === '.claude') return pushClaude(logical, localRoot, synced);
      if (dirname === '.planning') copyExtrasOverlayFiltered(src, dst, extrasDenySet(dirname));
      else copyExtrasFiltered(src, dst, extrasDenySet(dirname), extrasRootExcluder(dirname));
      return true;
    },
  );
  return { unmapped, skipped, pushed: done, wouldPush: would };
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
 * `path-map.json` without an `extras` key, or a missing `shared/extras/`, both
 * produce a clean no-op.
 *
 * `.planning` extras use an overlay-then-delete-propagation model:
 * `copyExtrasOverlaySkipDiverged` (no upfront rmSync; deny-set filtered) keeps
 * local-only files alive and skips any file whose local copy diverges from the
 * repo copy (content hash differs) so a local hand-edit wins on conflict, and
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
 * @param opts.prePostHeads - pre/post-rebase REPO_HOME HEADs captured by
 *   `cmdPull`; drives the upstream-deletion propagation for `.planning` extras.
 *   When absent, the delete pass is skipped entirely.
 */
export function remapExtrasPull(
  ts: string,
  opts: { dryRun?: boolean; prePostHeads?: { pre: string; post: string } } = {},
): ExtrasCounts & { pulled: string[]; wouldPull: string[] } {
  const dryRun = opts.dryRun === true;
  const { prePostHeads } = opts;
  const v = loadValidatedExtras({
    requireRepoExtras: true,
    missingMsg: 'no path-map or repo extras dir; skipping extras remap',
  });
  if (v === null) return { unmapped: 0, skipped: 0, pulled: [], wouldPull: [] };

  const repo = repoHome();
  const { unmapped, skipped, done, would } = runExtrasOp(
    v,
    dryRun,
    ({ localRoot, logical, dirname }) => ({
      src: join(repo, 'shared', 'extras', logical, dirname),
      dst: join(localRoot, dirname),
    }),
    // Snapshot the host-side dst BEFORE the copy step touches it. Anchor on
    // localRoot so the backup tree mirrors the project layout.
    (dst, localRoot, dirname) => backupExtrasWrite(dst, ts, localRoot, extrasRootExcluder(dirname)),
    // Pull routing per extra type:
    //   `.claude`: copyExtrasFilteredPreserving preserves host-local deny-set
    //     files (e.g. settings.local.json) while mirror-pruning synced entries.
    //   `.planning`: copyExtrasOverlaySkipDiverged (no rmSync; deny-set filtered)
    //     keeps local-only files AND skips any file whose local copy diverges
    //     from the repo copy (content hash differs), so a local hand-edit wins
    //     on conflict; the delete pass below still propagates
    //     upstream removals via the git-diff D set. The filter is defense-in-
    //     depth against a repo poisoned out-of-band.
    //   All others (a single root-level file, e.g. CLAUDE.md):
    //     copyExtrasFileSkipDiverged keeps a locally-edited file rather than
    //     clobbering it, so the divergence WARN's keep-local promise holds for
    //     every extra, not just `.planning`.
    (src, dst, { dirname }) => {
      if (dirname === '.claude') {
        copyExtrasFilteredPreserving(src, dst, extrasDenySet(dirname), extrasRootExcluder(dirname));
        return true;
      }
      if (dirname === '.planning') {
        // divergedSet is the both-sides-modified set (local dst vs repo src);
        // those files are preserved local rather than overwritten.
        const diverged = existsSync(dst) ? listDivergingModified(dst, src) : [];
        if (diverged === null) {
          // Without the comparison any local file may be an edit: copy nothing.
          warn(
            `did not copy synced changes into ${escapeUnsafe(dst)}: could not compare it with your copy. Run nomad pull again; if this repeats, check that git works`,
          );
          return false;
        }
        copyExtrasOverlaySkipDiverged(src, dst, extrasDenySet(dirname), new Set(diverged));
        return true;
      }
      copyExtrasFileSkipDiverged(src, dst);
      return true;
    },
  );

  // Delete-propagation pass for .planning: run the git-diff D set against
  // each target's localRoot to remove files deleted upstream. Skipped
  // entirely on dryRun (zero-mutation contract) and when prePostHeads is
  // absent (fresh clone / no pre-state). The backup inside
  // propagatePlanningDeletes guarantees a snapshot exists before any delete
  // even when the overlay was skipped (src absent).
  if (!dryRun && prePostHeads !== undefined) {
    propagatePlanningDeletes(v, ts, prePostHeads, repo);
  }

  return { unmapped, skipped, pulled: done, wouldPull: would };
}

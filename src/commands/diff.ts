import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { backupBase, repoHome, type PathMap } from '../core/config.ts';
import { divergenceCheckExtras } from '../sync/extras/extras.ts';
import { assertTracked, readForPull } from '../sync/synced-state.ts';
import { computePreview } from '../render/preview.ts';
import { die, fail, NomadFatal } from '../core/utils.ts';
import { ensureClaudeHome, freshBackupTs } from '../core/utils.fs.ts';
import { readPathMap } from '../core/utils.json.ts';

/**
 * `nomad diff` command. Offline-safe, read-only preview surface that runs
 * the same `computePreview` orchestration as `pull --dry-run` but WITHOUT
 * acquiring the pull/push lockfile and WITHOUT running `git pull --rebase`.
 *
 * Intent: answer "what would be applied from local repo state right now"
 * (offline-safe). For "what will the next real pull do" (with the network
 * round-trip), use `pull --dry-run` instead.
 *
 * Does NOT create the per-run backup directory under
 * `~/.cache/claude-nomad/backup/<ts>/`: cmdDiff writes nothing, and an empty
 * dir would pollute the cache. The `ts` value is still computed for log
 * lines (so the preview output is consistent with `pull --dry-run`).
 *
 * Errors:
 *   - REPO_HOME missing surfaces as the canonical `repo not cloned at <path>`
 *     FATAL, matching cmdPull / cmdPush.
 *   - computePreview is tolerant of partial scaffold; cmdDiff inherits the
 *     same tolerance.
 *   - Any NomadFatal escapes into the local catch which writes the FATAL
 *     line to stderr and sets `process.exitCode = 1`. Non-NomadFatal errors
 *     rethrow.
 */
export function cmdDiff(): void {
  try {
    const repo = repoHome();
    if (!existsSync(repo)) die(`repo not cloned at ${repo}`);
    // The pull this previews would stop too.
    assertTracked(repo);
    ensureClaudeHome(true);
    const ts = freshBackupTs(backupBase());
    // Preview log lines reference `ts` so output stays consistent with
    // pull --dry-run; the backup root itself is intentionally NOT created.
    // Read the map tolerantly (offline-safe: fall back to no-sharedDirs when
    // path-map.json is absent from a partially-scaffolded repo).
    const mapPath = join(repo, 'path-map.json');
    const map: PathMap = existsSync(mapPath) ? readPathMap(mapPath) : { projects: {} };
    // Read-only pre-preview divergence WARN, mirroring cmdPull (which fires it
    // before computePreview in both wet and dry). This closes the honest-preview
    // gap: diff previously never surfaced the Gap B divergence, so it disagreed with
    // pull --dry-run. divergenceCheckExtras uses git diff --no-index (local, no
    // network) and writes nothing, so cmdDiff's offline/lockless/no-backup-dir
    // contract holds. A malformed path-map raises NomadFatal into the catch
    // below (fail + exitCode 1), matching computePreview's tolerance boundary.
    const synced = { ...readForPull(repo), takeSynced: false };
    divergenceCheckExtras(ts, undefined, true, synced);
    // computePreview renders the full tree including the Summary row; no
    // separate emitSummary call needed (it would print a duplicate).
    computePreview(ts, map, 'diff', undefined, undefined, synced);
  } catch (err) {
    if (err instanceof NomadFatal) {
      fail(err.message);
      process.exitCode = err.code;
      return;
    }
    throw err;
  }
}

/**
 * The Redact action for the push-time recovery menu. `applyRedact` resolves a
 * finding's local transcript, refuses live sessions, re-scans the local
 * subtree (main transcript plus every file under `<sid>/`) WITHOUT `--redact`
 * to recover real secret values, and rewrites each dirty file in place, here and
 * in the staged tree.
 *
 * Split from `commands/push/recovery/actions.ts` to keep both modules under
 * the ~220-line cap; also depended on by `commands/push/recovery/redact-all.ts`
 * for the `--redact-all` batch path. Depends only on lower-level helpers (no
 * import of either caller), so the dependency direction stays acyclic:
 * actions/redact-all -> redact.
 */

import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { claudeHome, HOST, repoHome } from '../../../core/config.ts';
import { assertSafeLogical } from '../../../core/config.sharedDirs.guard.ts';
import { noteRewrite, type Rewrites } from '../../../sync/remap.base.ts';
import { obstruction } from '../../../sync/remap.selective.ts';
import { applyRedactions } from '../../redact/core.ts';
import { resolveLiveTranscript } from '../../redact/redact.ts';
import {
  applySubtreeRedactions,
  type DirtyFile,
  isSubtreeActive,
  listSubtreeFiles,
} from '../../redact/subtree.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import { encodePath } from '../../../core/utils.json.ts';
import { log, warn } from '../../../core/utils.ts';
import { withRedactProgress } from './progress.ts';
import { sessionIdFromFinding } from './seams.ts';

/**
 * Resolve the staged `shared/projects/<logical>` destination dir for a local
 * transcript path, or null when no mapped host entry matches. Validates every
 * logical key via `assertSafeLogical` as it walks (a poisoned `..`/separator
 * key fails closed with NomadFatal before any caller mutates local state).
 *
 * @param localPath Absolute path to the live `<sid>.jsonl` transcript.
 * @param map Parsed path-map.
 * @param claude Resolved Claude home path for this invocation.
 * @param repo Resolved repo home path for this invocation.
 * @returns The staged project dir, or null when the path maps to no host.
 */
function resolveStagedDir(
  localPath: string,
  map: PathMap,
  claude: string,
  repo: string,
): string | null {
  for (const [logical, hostMap] of Object.entries(map.projects)) {
    assertSafeLogical(logical);
    const abs = hostMap[HOST];
    if (abs === undefined) continue;
    if (localPath.startsWith(join(claude, 'projects', encodePath(abs)) + sep)) {
      return join(repo, 'shared', 'projects', logical);
    }
  }
  return null;
}

/**
 * Deterministic redactability preflight for one finding: NO scan, NO mutation.
 * Mirrors the refusal gates in `applyRedact` that do not require scanning or
 * writing, reusing the same primitives (`resolveLiveTranscript`, the subtree
 * mtime helpers, and the traversal-guarded `resolveStagedDir`): missing session
 * id, unlocatable transcript, an active (recently modified) session subtree,
 * and an unmapped staged destination. Returns a human-readable refusal reason
 * when the finding could not be redacted, or null when it would proceed.
 *
 * Used by `redactAllFindings` to make `--redact-all` all-or-nothing: if any
 * session is refused for one of these reasons, the batch aborts before mutating
 * any local transcript, instead of scrubbing some sessions and then aborting
 * later on the caller's re-scan. The scan-dependent refusals (gitleaks failure,
 * nothing-to-redact) remain in `applyRedact`; they cannot be known without
 * scanning and are caught by the post-redaction re-scan.
 *
 * @param f Finding to preflight (used for session-id extraction).
 * @param map Parsed path-map for staged-tree path resolution.
 * @param nowMs Injectable clock for the live-session mtime check.
 * @returns A refusal reason string, or null when the finding can be redacted.
 */
export function preflightRedactable(f: Finding, map: PathMap, nowMs: () => number): string | null {
  const sid = sessionIdFromFinding(f);
  if (sid === null) return 'a finding has no resolvable session id (not a session transcript)';
  const localPath = resolveLiveTranscript(sid);
  if (localPath === null) return `session ${sid}: local transcript not found`;
  const sessionDir = join(dirname(localPath), sid);
  const subtreeFiles = listSubtreeFiles(sessionDir);
  if (isSubtreeActive(localPath, subtreeFiles, nowMs())) {
    return `session ${sid}: looks active (modified within the last 5 minutes)`;
  }
  if (resolveStagedDir(localPath, map, claudeHome(), repoHome()) === null) {
    return `session ${sid}: not mapped to a staged copy`;
  }
  return null;
}

/** Whether every file was scanned and at least one secret was found to rewrite. */
function redacted(r: { total: number; failed: string[] } | null): boolean {
  return r?.failed.length === 0 && r.total > 0;
}

/**
 * Make the same redactions in the staged copies. They are edited, not replaced by the local files:
 * push keeps another machine's newer version of a file in place, and leaves out files that are too
 * large or were dropped.
 */
function redactStaged(dirty: readonly DirtyFile[], localDir: string, stagedDir: string): void {
  for (const { path, findings } of dirty) {
    const staged = join(stagedDir, relative(localDir, path));
    if (obstruction(stagedDir, staged) !== undefined) continue;
    if (!lstatSync(staged, { throwIfNoEntry: false })?.isFile()) continue;
    writeFileSync(staged, applyRedactions(readFileSync(staged, 'utf8'), findings), 'utf8');
  }
}

/**
 * Apply the Redact action for one finding. Resolves the local transcript,
 * checks the live-session guard across the WHOLE subtree (main + every file
 * under `<sid>/`), re-scans each file in the subtree without `--redact` to
 * obtain real secret values, backs up, rewrites each dirty file in place, then
 * redacts the staged copies of those files. Returns true on success, false when the session is active,
 * unresolvable, or the whole subtree scan finds nothing to redact.
 *
 * Redaction scope equals staging scope: `copyDirJsonlOnly` in `remap.ts`
 * stages every file under `<sid>/` (no extension filter on subdirectories),
 * and `applyRedact` scans and redacts that same set via `listSubtreeFiles`.
 * A secret in `tool-results/*.txt` (or any other subtree file) is therefore
 * caught and scrubbed in both copies.
 *
 * The trigger finding `f` provides session-id extraction, but its `Match`
 * field comes from a `--redact` scan and is masked. The local re-scan (via
 * `scan`) runs WITHOUT `--redact` so `applyRedactions` receives the real
 * secret values.
 *
 * Path-traversal defense: each logical key is validated via `assertSafeLogical`
 * before any filesystem join, mirroring the guard in `remap.ts`.
 *
 * @param f Trigger finding (used for session-id extraction).
 * @param ts Backup timestamp for `backupBeforeWrite`.
 * @param map Parsed path-map for staged-tree path resolution.
 * @param nowMs Injectable clock for the live-session mtime check.
 * @param scan Injectable scan function for local re-scan (default: `scanFile`).
 * @param rewrites Collects the local files that were rewritten.
 * @returns True when the redaction was applied; false when refused or failed.
 */
export function applyRedact(
  f: Finding,
  ts: string,
  map: PathMap,
  nowMs: () => number,
  scan: ScanFn = scanFile,
  rewrites: Rewrites = new Map(),
): boolean {
  /** Emit a refusal message and return false. */
  const refuse = (msg: string): false => {
    log(msg);
    return false;
  };

  // Resolve both roots once at entry so the checks and the mutation
  // below observe the same filesystem state: resolving twice could see a
  // different state between the check and the use.
  const claude = claudeHome();
  const repo = repoHome();

  const sid = sessionIdFromFinding(f);
  if (sid === null) {
    return refuse(
      `could not locate the local transcript for this finding; choose Skip or Drop session.`,
    );
  }
  const localPath = resolveLiveTranscript(sid);
  if (localPath === null) {
    return refuse(
      `could not locate the local transcript for session ${sid}; choose Skip or Drop session.`,
    );
  }

  // Derive the session dir (lives alongside the main jsonl) and enumerate the
  // whole subtree so guard and redaction scopes match the push staging scope.
  const sessionDir = join(dirname(localPath), sid);
  const subtreeFiles = listSubtreeFiles(sessionDir);

  // Live-session guard: key on newest mtime across the whole subtree.
  if (isSubtreeActive(localPath, subtreeFiles, nowMs())) {
    return refuse(
      `session ${sid} looks active (modified within the last 5 minutes); refusing to redact, no changes made.\n` +
        `  End the session and choose Redact again, or choose Drop session (holds this session back` +
        ` from the push, local copy kept) or Skip.`,
    );
  }

  // Preflight the staged destination BEFORE mutating any local file. Resolving
  // the mapping first means an unmapped session or a poisoned logical key
  // (assertSafeLogical throws) fails closed without having rewritten local
  // transcripts. resolveStagedDir validates every logical key as it walks.
  const stagedProjectDir = resolveStagedDir(localPath, map, claude, repo);
  if (stagedProjectDir === null) {
    return refuse(
      `could not map the local transcript for session ${sid} to a staged copy; choose Drop session or Skip.`,
    );
  }

  // Scan and redact main + the whole subtree behind one progress line. mainFindings
  // comes from the first counted scan (null means it failed); subtree files are
  // scanned inside the shared helper. No rule filter in the recovery path.
  const stagedDir = relative(repo, stagedProjectDir);
  const outcome = withRedactProgress(
    scan,
    subtreeFiles.length + 1,
    (counted, later) => {
      const mainFindings = counted(localPath, { stagedRel: join(stagedDir, `${sid}.jsonl`) });
      if (mainFindings === null) return null;
      const result = applySubtreeRedactions(localPath, mainFindings, subtreeFiles, {
        ts,
        scan: counted,
        dryRun: false,
        stagedDir,
        note: (msg) => later(() => warn(msg)),
        onRewrite: (path, before, after) => noteRewrite(rewrites, path, before, after),
      });
      if (redacted(result)) redactStaged(result.dirty, dirname(localPath), stagedProjectDir);
      return result;
    },
    redacted,
  );
  if (outcome === null) {
    return refuse(`re-scan of the transcript failed; choose Skip or Drop session.`);
  }
  if (outcome.failed.length > 0) {
    return refuse(`re-scan of the session failed; choose Skip or Drop session.`);
  }
  if (outcome.total === 0) {
    return refuse(
      `nothing to redact in the local transcript for session ${sid}; choose Skip or Drop session.`,
    );
  }

  return true;
}

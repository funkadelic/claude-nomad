import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase, claudeHome, HOST, repoHome, type PathMap } from '../../core/config.ts';
import { copiesIn, listPlaces, NEXT_PUSH, recheckSession } from './copies.ts';
import { applyRedactions, isEachLocated } from './core.ts';
import { scanOnce } from './hidden.ts';
import { hiddenNote } from './outgoing.ts';
import {
  applySubtreeRedactions,
  type DirtyFile,
  isSubtreeActive,
  listSubtreeFiles,
} from './subtree.ts';
import { warnIfSessionPushed } from '../pushed-history.ts';
import { isSystemError } from '../push/copy-step.ts';
import { type ScanFn, scanFile } from '../push/gitleaks.scan.ts';
import { thenPush } from '../push/source-file.ts';
import { assertSafeLogical } from '../../core/config.sharedDirs.guard.ts';
import { errorText } from '../../core/error-text.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { freshBackupTs } from '../../core/utils.fs.ts';
import { encodePath, readJson } from '../../core/utils.json.ts';
import { die, fail, log, NomadFatal, warn } from '../../core/utils.ts';
import { acquireLock, releaseLock } from '../../core/utils.lockfile.ts';

/**
 * Resolve a session id to the live local transcript path on this host via
 * `path-map.json`. Returns the absolute path when it exists on disk, or `null`
 * when the path-map is absent, the session is unmapped on this host, or the
 * local file is already gone. Mirrors `resolveLiveTranscript` from
 * `commands.drop-session.scrub-hint.ts`.
 *
 * @param id Already-validated session id.
 * @returns Absolute live transcript path, or null when unresolvable.
 */
export function resolveLiveTranscript(id: string): string | null {
  return resolveLiveSession(id)?.path ?? null;
}

/** Why a transcript is not redacted: a backup of a link has only the link. `null` when it can be. */
export function linkBlocker(path: string): string | null {
  return lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()
    ? `${path} is a link. Replace it with the file it points to first`
    : null;
}

/** Whether `nomad redact` can work on a session: its transcript is on this machine and no link. */
export function canRedact(id: string): boolean {
  const path = resolveLiveTranscript(id);
  return path !== null && linkBlocker(path) === null;
}

/** True when `logical` passes `assertSafeLogical`. */
function isSafeLogical(logical: string): boolean {
  try {
    assertSafeLogical(logical);
    return true;
  } catch {
    return false;
  }
}

/**
 * `resolveLiveTranscript` plus the logical project name the transcript is
 * staged under, so a re-scan can stage at the same path as push.
 *
 * @param id Already-validated session id.
 */
function resolveLiveSession(id: string): { path: string; logical: string } | null {
  try {
    const mapPath = join(repoHome(), 'path-map.json');
    if (!existsSync(mapPath)) return null;
    const projects = readJson<PathMap>(mapPath).projects;
    const claude = claudeHome();
    for (const [logical, hostMap] of Object.entries(projects)) {
      // A bad key skips only its own entry, so key order cannot hide a valid session.
      if (!isSafeLogical(logical)) continue;
      const abs = hostMap[HOST];
      if (abs === undefined) continue;
      const live = join(claude, 'projects', encodePath(abs), `${id}.jsonl`);
      if (existsSync(live)) return { path: live, logical };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The session to redact.
 *
 * @throws {NomadFatal} When its transcript is not on this machine, or is a link.
 */
function redactableSession(id: string): { path: string; logical: string } {
  const live = resolveLiveSession(id);
  if (live === null) {
    throw new NomadFatal(`could not resolve local transcript for session ${id} on this host`);
  }
  const blocker = linkBlocker(live.path);
  if (blocker !== null) {
    throw new NomadFatal(`did not redact session ${id}: ${escapeUnsafe(blocker)}`);
  }
  return live;
}

/** Options for the `nomad redact` subcommand. */
export type RedactOpts = {
  /** Session id (validated against `[A-Za-z0-9_-]+`, length 1..128). */
  id: string;
  /** Limit redaction to findings of this gitleaks rule id only. */
  rule?: string;
  /** When true, print the plan and write nothing. */
  dryRun?: boolean;
  /**
   * Findings to redact. When provided (push-time recovery flow), used directly
   * after applying the optional `rule` filter. When omitted (standalone
   * `nomad redact`), `cmdRedact` scans the local transcript with `scanFile`
   * (the staged-scan mechanism) and uses the resulting findings. A scan error (git or
   * gitleaks absent or crashed) is reported as a distinct failure, not silently treated
   * as "no findings".
   */
  findings?: readonly {
    StartLine: number;
    Match: string;
    RuleID: string;
  }[];
};

/**
 * Return findings filtered by `rule`. Uses `rawFindings` when provided
 * (push-time recovery path), else calls `scan`; returns null on scan failure.
 */
function resolveRedactFindings(
  localPath: string,
  rawFindings: RedactOpts['findings'],
  rule: string | undefined,
  scan: ScanFn,
  stagedRel: string,
): readonly { StartLine: number; Match: string; RuleID: string }[] | null {
  const source = rawFindings ?? scan(localPath, { stagedRel });
  if (source === null) return null;
  return source.filter((f) => rule === undefined || f.RuleID === rule);
}

/** The findings of `files`, one line each. */
const listFindings = (files: readonly DirtyFile[]): string =>
  files.map((e) => listPlaces(e.path, e.findings)).join('\n');

/** Refuse to redact a session when a copy is in the way, see {@link hiddenNote}. A dry run reports it later. */
function assertNoneHidden(id: string, note: string, dryRun: boolean): void {
  if (note !== '' && !dryRun) {
    throw new NomadFatal(`did not redact session ${id}, so nothing was changed: ${note}`);
  }
}

/** What a dry run would do, and the files where a secret can be left. */
function reportDryRun(
  id: string,
  total: number,
  dirty: readonly DirtyFile[],
  files: readonly string[],
  note: string,
): void {
  if (note !== '') {
    warn(`nomad would not redact session ${id}: ${note}`);
    return;
  }
  log(`dry-run: would redact ${total} finding(s) in session ${id}\n${listFindings(dirty)}`);
  const targets = dirty.flatMap((e) => e.findings);
  const unsure = files.filter((path) => {
    const own = dirty.find((e) => e.path === path)?.findings ?? [];
    const text = readFileSync(path, 'utf8');
    return !isEachLocated(text, own) || copiesIn(applyRedactions(text, own), targets).length > 0;
  });
  if (unsure.length === 0) return;
  warn(
    `nomad may not be able to remove every secret from ${unsure.map(escapeUnsafe).join(', ')}. ` +
      'It can be encoded there, or be a copy that gitleaks does not see',
  );
}

/**
 * Say what a redaction came to, from a new scan of each file. Fails when a secret is still there or
 * a file could not be scanned.
 */
function reportResult(
  id: string,
  total: number,
  stagedDir: string,
  { left, unchecked }: ReturnType<typeof recheckSession>,
  saved: string,
): void {
  if (left.length === 0 && unchecked.length === 0) {
    log(`redacted ${total} finding(s) in session ${id}; the originals are in ${saved}`);
    return;
  }
  process.exitCode = EXIT.GENERIC_FAILURE;
  if (left.length > 0) {
    const count = left.reduce((n, e) => n + e.findings.length, 0);
    fail(
      `could not remove every secret from session ${id}. ${count} left:\n${listFindings(left)}\n` +
        `  Remove them yourself${thenPush(stagedDir)}. nomad cannot replace an encoded secret, or a copy that ` +
        `gitleaks does not see. ${NEXT_PUSH} The originals are in ${saved}`,
    );
  }
  if (unchecked.length > 0) {
    fail(
      `could not scan ${unchecked.map(escapeUnsafe).join(', ')} again after redacting, so a secret may still be there. ` +
        `Wait 5 minutes, then run nomad redact ${id} again. The originals are in ${saved}`,
    );
  }
}

/**
 * Report an expected failure and set the exit code; anything else is thrown again.
 *
 * @param saved The backup folder, once files can have been changed.
 */
function reportError(id: string, err: unknown, saved: string | undefined): void {
  process.exitCode = EXIT.GENERIC_FAILURE;
  if (err instanceof NomadFatal) {
    fail(err.message);
    return;
  }
  /* c8 ignore next */
  if (!isSystemError(err)) throw err;
  const originals =
    saved === undefined ? '' : `. Files that were already changed have their originals in ${saved}`;
  fail(
    `could not redact session ${id}, so it can still hold a secret: ${escapeUnsafe(errorText(err))}${originals}`,
  );
}

/** Whether a session changed in the last minutes; says so, and sets the exit code. */
function refuseActive(
  id: string,
  localPath: string,
  subtreeFiles: string[],
  nowMs: () => number,
): boolean {
  if (!isSubtreeActive(localPath, subtreeFiles, nowMs())) return false;
  log(
    `session ${id} was modified recently and may be active.\n` +
      '  Refusing to rewrite a potentially live transcript.\n' +
      '  To proceed: wait for the session to end, then re-run nomad redact.\n' +
      `  Or drop from the staged tree: nomad drop-session ${id}\n` +
      '  Or skip this finding during nomad push.',
  );
  process.exitCode = EXIT.GENERIC_FAILURE;
  return true;
}

/**
 * Non-interactive redaction of a session transcript. Rewrites the main
 * `<id>.jsonl` and every file under `<id>/` (subagents/, tool-results/, etc.)
 * after backing each up. Refuses live sessions (mtime guard evaluated across
 * the whole subtree). Subtree files are always scanned; `opts.findings` drives
 * only the main file (push-time recovery path). Refuses, and changes nothing,
 * while the session or the next push has a copy that gitleaks does not see.
 * Exits with an error unless a new scan shows that every secret that was to go
 * is gone.
 *
 * @param opts Session id, optional rule filter, optional dry-run, optional pre-supplied findings.
 * @param nowMs Injectable clock (default: `Date.now`).
 * @param scanReal Injectable scan function (default: `scanFile`).
 */
export function cmdRedact(
  opts: RedactOpts,
  nowMs: () => number = Date.now,
  scanReal: ScanFn = scanFile,
): void {
  const { id, rule, dryRun = false, findings: rawFindings } = opts;
  const { look, scan } = scanOnce(scanReal);

  if (id.length === 0 || id.length > 128 || !/^[A-Za-z0-9_-]+$/.test(id)) {
    fail(`invalid session id: ${id}`);
    process.exit(EXIT.USAGE);
  }
  // Resolve roots once per command invocation to avoid a time-of-check/
  // time-of-use race: resolving twice could observe a different filesystem
  // state between the check and the use.
  const repo = repoHome();
  const backup = backupBase();
  if (!existsSync(repo)) die(`repo not cloned at ${repo}`);

  const handle = acquireLock('redact');
  if (handle === null) process.exit(EXIT.SUCCESS);
  let saved: string | undefined;
  try {
    const live = redactableSession(id);
    const localPath = live.path;
    const ruleClause = rule === undefined ? '' : ` for rule ${rule}`;
    const stagedDir = join('shared', 'projects', live.logical);

    // Live-session guard: evaluate across the whole subtree (main + all files under <id>/).
    const sessionDir = join(dirname(localPath), id);
    const subtreeFiles = listSubtreeFiles(sessionDir);
    if (refuseActive(id, localPath, subtreeFiles, nowMs)) return;

    const files = [localPath, ...subtreeFiles];
    const note = hiddenNote(id, files, stagedDir, look, rule);
    assertNoneHidden(id, note, dryRun);
    // Looking for copies takes a while, and what was written since was not looked at.
    if (refuseActive(id, localPath, subtreeFiles, nowMs)) return;

    const mainRel = join(stagedDir, `${id}.jsonl`);
    const mainFindings = resolveRedactFindings(localPath, rawFindings, rule, scan, mainRel);
    if (mainFindings === null) {
      fail(
        `gitleaks scan failed for session ${id} (check that git and gitleaks work, unless a message above says why)`,
      );
      process.exitCode = EXIT.GENERIC_FAILURE;
      return;
    }

    const ts = freshBackupTs(backup);
    saved = escapeUnsafe(join(backup, ts));
    const {
      total: totalCount,
      dirty,
      failed,
      changed,
    } = applySubtreeRedactions(localPath, mainFindings, subtreeFiles, {
      rule,
      ts,
      scan,
      dryRun,
      stagedDir,
    });

    if (failed.length > 0) {
      fail(
        `gitleaks scan failed for ${failed.length} file(s) in session ${id}; nothing was rewritten:\n` +
          failed.map((path) => `  ${escapeUnsafe(path)}`).join('\n'),
      );
      process.exitCode = EXIT.GENERIC_FAILURE;
      return;
    }

    if (rule !== undefined) log(`only rule ${rule}; secrets of other rules are not touched`);
    if (totalCount === 0) {
      log(`no findings${ruleClause} in session ${id}`);
      return;
    }

    if (dryRun) {
      reportDryRun(id, totalCount, dirty, files, note);
      return;
    }

    if (changed.length > 0) {
      fail(`${changed.length} file(s) in session ${id} still hold a secret (backup: ${ts})`);
      process.exitCode = EXIT.GENERIC_FAILURE;
      return;
    }

    const result = recheckSession(localPath, subtreeFiles, dirty, { scan, stagedDir });
    reportResult(id, totalCount, stagedDir, result, saved);
    // Redacting the local copy does not rewrite commits already on the remote;
    // warn when this session was published by an earlier push.
    warnIfSessionPushed(id, repo);
  } catch (err) {
    reportError(id, err, dryRun ? undefined : saved);
  } finally {
    releaseLock(handle);
  }
}

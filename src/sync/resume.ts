import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { claudeHome, repoHome, HOST, type PathMap } from '../core/config.ts';
import { hasUnsafeChar } from '../core/escape-unsafe.ts';
import { fail } from '../core/utils.ts';
import { readJson, validatePathMapShape } from '../core/utils.json.ts';
import { EXIT } from '../core/exit-codes.ts';

type TranscriptLine = { type?: string; cwd?: string };

/**
 * Read-only sidecar that resolves a session ID to a host-local
 * `cd <abspath> && claude --resume <id>` line, printed to stdout for `eval`.
 *
 * Flow: locate `<id>.jsonl` under `~/.claude/projects/<encoded>/`, extract
 * the first non-file-history-snapshot line's `cwd`, reverse-lookup the
 * logical project name in `path-map.json`, then look up the current host's
 * abspath for that logical project.
 *
 * Does NOT acquire the nomad lock (read-only paths stay race-tolerant) and
 * does NOT mutate any `.jsonl` byte (preserves the transcript byte-equality
 * invariant validated in the end-to-end sync phase). All errors go to stderr
 * prefixed with the red `✗` fail glyph; success goes to stdout as a bare
 * shell line (no glyph) so `eval "$(...)"` works.
 *
 * Error paths exit directly via `process.exit(EXIT.GENERIC_FAILURE)` rather than throwing
 * `NomadFatal` like the mutating commands do. That is intentional and safe ONLY
 * because this command is lockless and read-only: there is no lock to release
 * in a `finally`, so the `NomadFatal` + top-level-catch contract that protects
 * `pull`/`push`/`redact` buys nothing here. If any locked or mutating step is
 * ever added to this command, switch these to `die()`/`NomadFatal` so the lock
 * releases on every exit path.
 */
export function resumeCmd(sessionId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId) || sessionId.length > 128) {
    fail(`invalid session id: ${sessionId}`);
    process.exit(EXIT.GENERIC_FAILURE);
  }

  const projectsRoot = join(claudeHome(), 'projects');
  if (!existsSync(projectsRoot)) {
    fail(`${projectsRoot} does not exist`);
    process.exit(EXIT.GENERIC_FAILURE);
  }

  const jsonlPath = findTranscriptPath(projectsRoot, sessionId);
  if (jsonlPath === null) {
    fail(`session ${sessionId} not found in any ~/.claude/projects/<encoded>/`);
    process.exit(EXIT.GENERIC_FAILURE);
  }
  const recordedCwd = extractRecordedCwd(jsonlPath);
  if (recordedCwd === null) {
    fail(`no cwd field found in ${jsonlPath}`);
    process.exit(EXIT.GENERIC_FAILURE);
  }
  const mapPath = join(repoHome(), 'path-map.json');
  if (!existsSync(mapPath)) {
    fail('path-map.json missing');
    process.exit(EXIT.GENERIC_FAILURE);
  }
  const map = readJson<unknown>(mapPath);
  const schemaError = validatePathMapShape(map);
  if (schemaError !== null) {
    fail(schemaError);
    process.exit(EXIT.GENERIC_FAILURE);
  }
  const hit = lookupLocalPath(map as PathMap, recordedCwd);
  if (hit === null) {
    fail(`cwd ${recordedCwd} from session ${sessionId} not found in path-map.json`);
    process.exit(EXIT.GENERIC_FAILURE);
  }
  if (hit.localPath === undefined) {
    fail(`session ${sessionId} not mapped on this host; add the logical to path-map.json`);
    process.exit(EXIT.GENERIC_FAILURE);
  }

  // Single-quote both interpolations so paths with spaces (or any shell
  // metachar in sessionId) survive `eval` and the cd ends up at the
  // intended directory rather than splitting on whitespace. Success line
  // has NO glyph prefix; meant to be `eval`'d by the user.
  console.log(`cd ${shQuotePrintable(hit.localPath)} && claude --resume ${shQuote(sessionId)}`);
}

/** Walks `<projectsRoot>/<dir>/<sessionId>.jsonl` and returns the first existing path, or null. */
function findTranscriptPath(projectsRoot: string, sessionId: string): string | null {
  for (const dir of readdirSync(projectsRoot)) {
    const candidate = join(projectsRoot, dir, `${sessionId}.jsonl`);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Returns the first non-file-history-snapshot line's `cwd` from the transcript, or null. */
function extractRecordedCwd(jsonlPath: string): string | null {
  for (const line of readFileSync(jsonlPath, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line) as TranscriptLine;
      if (obj.type === 'file-history-snapshot') continue;
      if (typeof obj.cwd === 'string' && obj.cwd.length > 0) return obj.cwd;
    } catch {
      // Skip non-JSON or partial lines; transcripts can be appended mid-write.
    }
  }
  return null;
}

/**
 * Reverse-lookups the logical project from `recordedCwd`. Matches when
 * `recordedCwd` equals a mapped abspath OR is a descendant of one (a session
 * started inside a subdirectory of a mapped project still resolves). The
 * descendant test uses `startsWith(${root}/)` so `/orig/foo` does not match
 * the project mapped at `/orig/foo-other`. Returns `{ logical, localPath }`
 * (localPath undefined when host missing or 'TBD') or null on no match.
 */
function lookupLocalPath(
  map: PathMap,
  recordedCwd: string,
): { logical: string; localPath: string | undefined } | null {
  for (const [logical, hosts] of Object.entries(map.projects)) {
    const isUnderMappedPath = Object.values(hosts).some(
      (p) => recordedCwd === p || recordedCwd.startsWith(`${p}/`),
    );
    if (isUnderMappedPath) {
      const localPath = hosts[HOST];
      return { logical, localPath: localPath === 'TBD' ? undefined : localPath };
    }
  }
  return null;
}

/**
 * POSIX single-quote escape: wraps `s` in `'...'` and rewrites each interior
 * `'` as `'\''`. Safe for `eval` and `bash -c`. Used to keep shell
 * metacharacters in the resume output from being interpreted by the user's
 * shell when they pipe the output through `eval`.
 */
function shQuote(s: string): string {
  const escaped = s.replaceAll("'", String.raw`'\''`);
  return `'${escaped}'`;
}

/**
 * `shQuote` for a command the user reads and copies from the terminal: a path
 * with unsafe characters comes out as bash/zsh `$'...'` with octal bytes, which
 * prints safely and still names the same file.
 */
export function shQuotePrintable(s: string): string {
  if (!hasUnsafeChar(s)) return shQuote(s);
  const octal = (c: string): string =>
    [...Buffer.from(c)].map((b) => `\\${b.toString(8).padStart(3, '0')}`).join('');
  const body = [...s].map((c) => (hasUnsafeChar(c) || c === '\\' || c === "'" ? octal(c) : c));
  return `$'${body.join('')}'`;
}

/**
 * Quote `s` for a command shown on native Windows. A plain name gets double
 * quotes, which cmd, PowerShell and Git Bash all accept; a name one of them
 * would expand or misprint falls back to `shQuotePrintable` (Git Bash only).
 */
export function quoteForWindows(s: string): string {
  return hasUnsafeChar(s) || /["$`%!\\]/.test(s) ? shQuotePrintable(s) : `"${s}"`;
}

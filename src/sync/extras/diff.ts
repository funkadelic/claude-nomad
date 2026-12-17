import { execFileSync } from 'node:child_process';
import { relative } from 'node:path';

import { warn } from '../../core/utils.ts';

/**
 * Wall-clock ceiling (ms) for the `git diff --no-index` invocation below.
 * Matches the `PROBE_TIMEOUT_MS` convention other doctor-adjacent subprocess
 * probes use (`commands/doctor/checks/deps.ts`, `.crlf.ts`, `.longpaths.ts`):
 * a local, no-network diff over a config-sized tree should return
 * near-instantly, so a hang here (a wedged git process, a pathological
 * filesystem) is bounded rather than left to block the doctor run or the
 * dry-run preview indefinitely.
 */
const NAME_STATUS_DIFF_TIMEOUT_MS = 3_000;

/**
 * Ceiling (ms) for the comparison pull uses to decide which `.planning` files to keep.
 * It is longer than the doctor one because pull leaves the folder unchanged when it runs
 * out, and a large folder must not time out on every pull.
 */
const PULL_DIFF_TIMEOUT_MS = 60_000;

/** Output ceiling for the diff: one line per differing file must fit for large folders. */
const DIFF_MAX_BUFFER_BYTES = 256 * 1024 * 1024;

/** Folder pairs whose pull comparison already failed in this run, so it is not retried. */
const failedPairs = new Set<string>();

/** One parsed `--name-status` record: the status letter and the whole path. */
type DiffEntry = { status: string; path: string };

/**
 * Split raw `git diff --no-index -z --name-status` stdout into `{ status,
 * path }` entries. `-z` NUL-terminates every field instead of the default
 * tab/newline format, which matters on win32: a path containing a literal
 * backslash (every native Windows path) triggers git's C-style quoting in
 * the default format, wrapping the whole path in double quotes and doubling
 * each backslash, which corrupts any downstream string-prefix comparison
 * against the same path built via `node:path`. `-z` disables that quoting
 * entirely and returns the verbatim path, so parsing is platform-uniform.
 * `--no-renames` (set by the caller) guarantees every record is exactly one
 * status field followed by one path field, so a simple pairwise walk over
 * the NUL-split fields is sufficient. Shared by `listDivergingFiles` (which
 * labels each entry) and `listDivergingModified` (which keeps the
 * modified-both-sides subset).
 *
 * @param stdout - The captured stdout of the diff invocation.
 * @returns One entry per record, status letter split from path.
 */
function parseNameStatus(stdout: string): DiffEntry[] {
  const fields = stdout.split('\0').filter((f) => f.length > 0);
  const entries: DiffEntry[] = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    entries.push({ status: fields[i], path: fields[i + 1] });
  }
  return entries;
}

/**
 * Map one parsed `--name-status` entry to its display string. Status `D` means
 * the file exists in the local (`a`) side only -> `(local only)`; `A` means the
 * repo (`b`) side only -> `(repo only)`; any other status (M and the
 * rename/copy/type-change letters) returns the plain path with no suffix. Never
 * emits `/dev/null`.
 *
 * @param entry - A single parsed name-status entry.
 * @returns The real path, suffixed with a side indicator for one-sided files.
 */
function labelEntry(entry: DiffEntry): string {
  if (entry.status === 'D') return `${entry.path} (local only)`;
  if (entry.status === 'A') return `${entry.path} (repo only)`;
  return entry.path;
}

/**
 * Split raw `git diff --no-index --name-status` stdout into labelled lines.
 *
 * @param stdout - The captured stdout of the diff invocation.
 * @returns Real diverging paths, one-sided files carrying a side indicator.
 */
function parseDiffOutput(stdout: string): string[] {
  return parseNameStatus(stdout).map(labelEntry);
}

/**
 * Keep only the modified-both-sides (status `M`) entries and return their paths
 * RELATIVE to `a`, unlabelled. One-sided files (status `A`/`D`) and
 * rename/copy/type-change entries are excluded, since the guard only preserves a
 * file that exists on BOTH sides with diverging content. The name-status path
 * for an `M` entry is prefixed with the `a` argument as passed to git, so
 * `relative(a, path)` yields the clean root-relative path the copy filter matches
 * against `relative(src, srcEntry)`.
 *
 * @param stdout - The captured stdout of the diff invocation.
 * @param a - The first (local) path passed to git; used to relativize M paths.
 * @returns Root-relative paths of both-sides-modified files, no side suffix.
 */
function parseModifiedPaths(stdout: string, a: string): string[] {
  return parseNameStatus(stdout)
    .filter((entry) => entry.status === 'M')
    .map((entry) => relative(a, entry.path));
}

/**
 * Run `git diff --no-index -z --name-status a b` and pass its stdout to
 * `parse`. The name-status flag is used (not the bare name flag) because in
 * `--no-index` mode the bare name flag prints the NEW-side name of each pair,
 * so a file present on one side only collapses to `/dev/null`. Exit 0 =
 * identical, exit 1 = differences exist (read names from `e.stdout`, not an
 * error). Missing-git (ENOENT) and other git failures each surface a WARN
 * instead of collapsing to a silent empty list, so the operator can tell "no
 * diff" (silent) apart from a skipped check (the loud-doctor contract).
 * Argv-array `execFileSync` (no shell) so paths cannot inject. `--no-renames`
 * keeps every record on the expected status/path 2-field shape, so a rename
 * is reported as a plain add/delete pair rather than a 3-field rename record
 * the parser would mangle. `-z` disables git's path quoting (see
 * `parseNameStatus`) so a win32 path with backslashes round-trips verbatim.
 *
 * @param a - First path to compare (the local side, named in WARN messages).
 * @param b - Second path to compare (the repo side).
 * @param parse - Turns the captured stdout into the caller's result shape.
 * @param timeoutMs - Wall-clock ceiling for the git call.
 * @returns The parsed diverging paths, `[]` when identical, or `null` when the
 *   check could not run (after its WARN).
 */
function runNameStatusDiff(
  a: string,
  b: string,
  parse: (stdout: string) => string[],
  timeoutMs: number,
): string[] | null {
  try {
    const stdout = execFileSync(
      'git',
      ['diff', '--no-index', '--no-renames', '-z', '--name-status', a, b],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        maxBuffer: DIFF_MAX_BUFFER_BYTES,
      },
    ).toString();
    return parse(stdout);
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { status?: number; stdout?: Buffer };
    if (e.status === 1 && e.stdout !== undefined) {
      return parse(e.stdout.toString());
    }
    if (e.code === 'ENOENT') {
      warn(`git not on PATH; divergence check skipped for ${a}`);
      return null;
    }
    warn(`divergence check failed for ${a}: ${e.message ?? String(err)}`);
    return null;
  }
}

/**
 * List files that differ between two paths. A local-only file (status `D`) is
 * returned as `<path> (local only)`, a repo-only file (status `A`) as
 * `<path> (repo only)`, and a content modification (status `M`) as the plain
 * path. No returned line is ever `/dev/null`.
 *
 * @param a - First path to compare (the local side, named in WARN messages).
 * @param b - Second path to compare (the repo side).
 * @returns Real diverging paths with side indicators, or `[]` when identical
 *   or skipped.
 */
export function listDivergingFiles(a: string, b: string): string[] {
  return runNameStatusDiff(a, b, parseDiffOutput, NAME_STATUS_DIFF_TIMEOUT_MS) ?? [];
}

/**
 * List the both-sides-modified (status `M`) files as paths RELATIVE to `a`,
 * unlabelled. This is the diverged-conflict set the `.planning` pull guard
 * (`copyExtrasOverlaySkipDiverged`) consumes: a file present on both sides whose
 * content hash differs is kept local rather than overwritten. Files present on
 * only one side (status `A`/`D`) are excluded, since they are not a both-sides
 * conflict. Divergence is content-level (git compares bytes), never mtime, so a
 * git-checkout mtime rewrite cannot manufacture a false conflict. Only pull and its
 * previews use it, so it gets `PULL_DIFF_TIMEOUT_MS`.
 *
 * @param a - Local path (compared first; returned paths are relative to it).
 * @param b - Repo path (compared second).
 * @returns Root-relative paths of both-sides-modified files, `[]` when
 *   identical, or `null` when the check could not run: the caller must then
 *   overwrite nothing, since any local file may be an edit.
 */
export function listDivergingModified(a: string, b: string): string[] | null {
  // Pull compares the same folders twice; a failure already cost up to a minute and a WARN.
  const key = `${a}\0${b}`;
  if (failedPairs.has(key)) return null;
  const found = runNameStatusDiff(
    a,
    b,
    (stdout) => parseModifiedPaths(stdout, a),
    PULL_DIFF_TIMEOUT_MS,
  );
  if (found === null) failedPairs.add(key);
  return found;
}

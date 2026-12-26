import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Minimal finding shape consumed by `applyRedactions`. */
export type RedactFinding = {
  StartLine: number;
  Match: string;
  RuleID: string;
  /** Secret inside `Match`. Only a nonempty `Secret` found exactly once in `Match` narrows the replacement; otherwise the whole `Match` (key name and quotes included) is replaced. */
  Secret?: string;
  /** For a copy that nomad found, how it is encoded. */
  Encoding?: string;
};

/** The secret of a finding, or all of the matched text when the report has no secret. */
export const secretOf = ({
  Secret = '',
  Match,
}: Pick<RedactFinding, 'Secret' | 'Match'>): string => (Secret === '' ? Match : Secret);

/** Whether a finding can be a Git commit hash: the Sourcegraph rule takes any of them for a token. */
export const isMaybeCommit = (f: RedactFinding): boolean =>
  f.RuleID === 'sourcegraph-access-token' && /^[0-9a-f]{40}$/.test(secretOf(f));

/** A half-open byte interval `[start, end)` derived from a `Match` value. */
type MatchInterval = {
  start: number;
  end: number;
  ruleId: string;
};

/**
 * Locate every occurrence of each finding's `Match` value in `content` using
 * `indexOf`. Findings with an empty `Match` are skipped. Each occurrence is
 * recorded as a separate interval, also one that overlaps another. Offsets are
 * value-derived, not column-derived, so they are always correct regardless of
 * gitleaks column alignment. When a finding's
 * `Secret` occurs exactly once inside its `Match`, the interval covers only that
 * secret. For a possible Git commit hash the secret alone is located.
 *
 * @param content Full file content as a single string.
 * @param findings Array of finding descriptors.
 * @returns Array of `{start, end, ruleId}` intervals (unmerged, unsorted).
 */
export function collectMatchIntervals(
  content: string,
  findings: readonly RedactFinding[],
): MatchInterval[] {
  const intervals: MatchInterval[] = [];
  for (const f of findings) {
    // A copy of a possible commit hash is not looked for later, so find it whatever follows it.
    const match = isMaybeCommit(f) ? secretOf(f) : f.Match;
    if (match === '') continue;
    // Narrow to the secret: a whole generic-api-key Match spans the closing
    // quote, and replacing it breaks the JSON line it sits in. A secret that
    // occurs more than once in the Match is ambiguous, so the whole Match goes.
    const secret = f.Secret ?? '';
    const inner = secret === '' ? -1 : match.indexOf(secret);
    const unique = inner !== -1 && !match.includes(secret, inner + 1);
    const off = unique ? inner : 0;
    const len = unique ? secret.length : match.length;
    let pos = content.indexOf(match);
    while (pos !== -1) {
      intervals.push({ start: pos + off, end: pos + off + len, ruleId: f.RuleID });
      pos = content.indexOf(match, pos + 1);
    }
  }
  return intervals;
}

/**
 * Whether `content` has every finding as reported, so that `applyRedactions` replaces them all. An
 * encoded secret is reported decoded: it is not there, or fewer times than it was found.
 *
 * @param content Full file content as a single string.
 * @param findings Array of finding descriptors.
 */
export function isEachLocated(content: string, findings: readonly RedactFinding[]): boolean {
  const times = new Map<string, number>();
  for (const { Match, Secret = '' } of findings) {
    if (Match === '' || !content.includes(Match)) return false;
    const secret = Secret === '' ? Match : Secret;
    times.set(secret, (times.get(secret) ?? 0) + 1);
  }
  return [...times].every(([secret, n]) => content.split(secret).length > n);
}

/**
 * Sort and merge a list of (possibly overlapping or adjacent) intervals into a
 * minimal list of non-overlapping spans. Sort order is start ascending, then
 * end descending so that a longer interval at the same start position wins its
 * `ruleId`. Overlapping or adjacent intervals are folded into one span that
 * extends to the maximum end seen, keeping the first span's `ruleId`.
 *
 * @param intervals Unmerged intervals from `collectMatchIntervals`.
 * @returns Sorted, merged, non-overlapping intervals.
 */
export function mergeIntervals(intervals: MatchInterval[]): MatchInterval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || b.end - a.end);
  let last = { ...sorted[0] };
  const merged: MatchInterval[] = [last];
  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur.start <= last.end) {
      if (cur.end > last.end) last.end = cur.end;
    } else {
      last = { ...cur };
      merged.push(last);
    }
  }
  return merged;
}

/**
 * Apply all findings for one file in memory. Collects every occurrence of each
 * finding's `Match` value (for a possible Git commit hash, of the secret alone)
 * via `indexOf`, merges overlapping and adjacent spans
 * into non-overlapping intervals, then replaces each interval right-to-left so
 * earlier offsets remain valid. Findings with an empty `Match` are silently
 * skipped. Returns `content` unchanged when there are no findings or no
 * occurrences are found.
 *
 * The replacement token is `[REDACTED:<ruleId>]`. The line breaks of what it
 * replaces stay, so no later line moves: `.gitleaksignore` entries are tied to
 * line numbers. They follow the token, so text after a secret keeps its line and
 * an old entry for the first line cannot hide it. Only in a transcript does that
 * text move up to the token, as a record must stay on one line.
 * Right-to-left replacement guarantees that overlapping matches (e.g.
 * two findings whose `Match` values share a middle span) are replaced by a
 * single token covering the full union, leaving no fragment. Pure, no I/O.
 *
 * @param content Full file content as a single string.
 * @param findings Array of finding descriptors.
 * @param isTranscript Whether `content` has one JSON record per line.
 * @returns Redacted file content.
 */
export function applyRedactions(
  content: string,
  findings: readonly RedactFinding[],
  isTranscript = false,
): string {
  const raw = collectMatchIntervals(content, findings);
  if (raw.length === 0) return content;
  const merged = mergeIntervals(raw);
  let result = content;
  for (let i = merged.length - 1; i >= 0; i--) {
    const { start, end, ruleId } = merged[i];
    const breaks = result.slice(start, end).replace(/[^\r\n]/g, '');
    const isRecord =
      isTranscript && result.charAt(result.slice(0, start).lastIndexOf('\n') + 1) === '{';
    // A match that ends with a line break has nothing left on its last line.
    const isRestMoved = isRecord && breaks !== '' && result[end - 1] !== '\n';
    const at = isRestMoved ? end + result.slice(end).search(/\r?\n|$/) : end;
    result =
      result.slice(0, start) +
      `[REDACTED:${ruleId}]` +
      result.slice(end, at) +
      breaks +
      result.slice(at);
  }
  return result;
}

/**
 * Format a gitleaks fingerprint for appending to `.gitleaksignore`. Strips any
 * embedded `\r` or `\n` characters (a newline in a fingerprint must not inject
 * extra ignore lines) and appends exactly one trailing newline. Pure.
 *
 * @param fingerprint Raw fingerprint string from `Finding.Fingerprint`.
 * @returns Sanitized fingerprint with a single trailing newline.
 */
export function formatFingerprint(fingerprint: string): string {
  return fingerprint.replace(/[\r\n]/g, '') + '\n';
}

/**
 * True if the file mtime is within `thresholdMs` of `nowMs` (heuristic for a
 * live session that Claude Code may still be writing). Pure, injectable for
 * tests.
 *
 * @param mtimeMs File modification time in milliseconds.
 * @param nowMs Current epoch time in milliseconds.
 * @param thresholdMs Threshold window in milliseconds (default 5 minutes).
 * @returns True when the file was modified within the threshold.
 */
export function isRecentlyModified(
  mtimeMs: number,
  nowMs: number,
  thresholdMs = 5 * 60 * 1000,
): boolean {
  return nowMs - mtimeMs < thresholdMs;
}

/**
 * Return true when `fingerprint` is a well-formed gitleaks fingerprint that is
 * safe to append to `.gitleaksignore`. Rejects: empty or whitespace-only
 * values, values containing `\r` or `\n` (newline-injection guard), and
 * over-length values (cap at 512 characters). Accepts any non-blank text within
 * the length limit that contains no `\r` or `\n` anywhere, which covers the
 * `file:rule:line` opaque shape that gitleaks fingerprints carry. Returns a
 * boolean, never throws.
 *
 * @param fingerprint Candidate fingerprint string.
 * @returns True when the fingerprint is valid and safe to append.
 */
export function isValidFingerprint(fingerprint: string): boolean {
  // Test the RAW value for CR/LF: trim() would strip a trailing newline and let
  // it slip past, so the non-blank check uses trim() while the newline guard
  // runs against the untrimmed value.
  return (
    fingerprint.trim().length > 0 && fingerprint.length <= 512 && /^[^\r\n]+$/.test(fingerprint)
  );
}

/** Start of the comment line that ties an entry to the text that was allowed. */
export const ALLOW_COMMENT = '# nomad-allow ';

/** The comment line for `entry`. gitleaks and older nomads skip it. */
export const allowComment = (hash: string, entry: string): string =>
  `${ALLOW_COMMENT}${hash} ${entry}`;

/** The parts of a finding that an allow entry is made from. */
export type Allowed = { Fingerprint: string; TextHash?: string };

/**
 * Append an entry for each allowed finding to `.gitleaksignore`, below its {@link allowComment}
 * line. Lines that are already there are not added again, and nothing else in the file changes. A
 * finding with an empty fingerprint is skipped. An entry without a text hash counts only for text
 * that is already in the sync repo.
 *
 * @param allowed Findings to allow.
 * @param repo Repo root resolved once by the calling command.
 */
export function appendGitleaksIgnore(allowed: readonly Allowed[], repo: string): void {
  const ignPath = join(repo, '.gitleaksignore');
  // Read atomically: attempt the read and treat any failure (missing file) as
  // empty, rather than an existsSync check-then-read that races on the file.
  let raw: string;
  try {
    raw = readFileSync(ignPath, 'utf8');
  } catch {
    raw = '';
  }
  // A hand-edited or Windows-written file leaves a trailing \r on every line,
  // which would never match the sanitized fingerprint and re-append it each call.
  const existing = new Set(raw.split(/\r?\n/));
  const missing = new Set<string>();
  for (const { Fingerprint, TextHash } of allowed) {
    const entry = formatFingerprint(Fingerprint).trim();
    if (entry === '') continue;
    const comment = TextHash === undefined ? [] : [allowComment(TextHash, entry)];
    for (const line of [...comment, entry]) if (!existing.has(line)) missing.add(line);
  }
  if (missing.size === 0) return;
  // Without this a file that lacks a final newline would fuse two entries onto one line.
  const prefix = raw.length > 0 && !raw.endsWith('\n') ? '\n' : '';
  appendFileSync(ignPath, prefix + [...missing].map(formatFingerprint).join(''), 'utf8');
}

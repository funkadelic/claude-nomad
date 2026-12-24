/**
 * Finds copies of a redacted secret that gitleaks does not report, such as the value of an API key
 * without the key name next to it.
 */

import { readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { repoHome } from '../../core/config.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { textsFrom, textsInGit, withoutAllowed } from '../push/allow-entries.ts';
import type { Finding, ScanFn } from '../push/gitleaks.scan.ts';
import { isMaybeCommit, type RedactFinding, secretOf } from './core.ts';
import { type DirtyFile, findLeft } from './subtree.ts';

/** Shorter values also turn up as ordinary text. */
const MIN_LENGTH = 8;

/** How many lines a message names for one file. */
const MAX_LISTED = 10;

/** What to know before the next push when a copy is left. */
export const NEXT_PUSH =
  'The next push sends any copy that gitleaks does not see, if it is still there.';

/** One line for each finding: its file, line and rule, never the secret. */
export function listPlaces(path: string, findings: readonly RedactFinding[]): string {
  const name = escapeUnsafe(path);
  const rows = findings
    .slice(0, MAX_LISTED)
    .map((f) => `  ${name}  line ${f.StartLine} [${escapeUnsafe(f.RuleID)}]`);
  const more = findings.length - rows.length;
  return [...rows, ...(more > 0 ? [`  ${name}  and ${more} more`] : [])].join('\n');
}

/**
 * A value as it can stand in a file: as reported, and with one level of JSON escapes more or less.
 * None when it is too short, not counting escapes.
 */
function formsOf(value: string): Set<string> {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1)]);
  try {
    forms.add(String(JSON.parse(`"${value}"`)));
  } catch {
    // Not a value with JSON escapes.
  }
  return [...forms].some((form) => form.length < MIN_LENGTH) ? new Set() : forms;
}

/** The numbers of the lines on which `form` starts, each once. */
function linesWith(text: string, form: string): Set<number> {
  const lines = new Set<number>();
  let line = 1;
  let from = 0;
  for (let at = text.indexOf(form); at !== -1; at = text.indexOf(form, at + 1)) {
    line += text.slice(from, at).split('\n').length - 1;
    from = at;
    lines.add(line);
  }
  return lines;
}

/**
 * Find the values of `targets` in a text, apart from what nomad put in place of a secret. Possible
 * Git commit hashes are not looked for.
 *
 * @param text Redacted text.
 * @param targets The findings that were to go.
 * @returns One finding for each value and line.
 */
export function copiesIn(text: string, targets: readonly RedactFinding[]): RedactFinding[] {
  const plain = text.replace(/\[REDACTED:[^\]\r\n]*\]/g, (token) => '\0'.repeat(token.length));
  const byValue = new Map(targets.filter((f) => !isMaybeCommit(f)).map((f) => [secretOf(f), f]));
  return [...byValue].flatMap(([value, f]) => {
    const lines = new Set([...formsOf(value)].flatMap((form) => [...linesWith(plain, form)]));
    return [...lines].sort((a, b) => a - b).map((StartLine) => ({ ...f, StartLine }));
  });
}

/**
 * {@link copiesIn} for a file, without the lines where an allow entry covers the same rule.
 *
 * @param bytes The content of the redacted file.
 * @param stagedRel Repo path push stages it at.
 * @param targets The findings that were to go.
 */
export function copiesLeft(
  bytes: Buffer,
  stagedRel: string,
  targets: readonly RedactFinding[],
): RedactFinding[] {
  const file = stagedRel.replaceAll('\\', '/');
  const found = copiesIn(bytes.toString(), targets).map((f): Finding => ({
    ...f,
    File: file,
    EndLine: f.StartLine,
    StartColumn: 1,
    EndColumn: 1,
    Fingerprint: `${file}:${f.RuleID}:${f.StartLine}`,
  }));
  const repo = repoHome();
  return withoutAllowed(
    found,
    repo,
    textsFrom(() => bytes),
    textsInGit(repo, 'HEAD'),
  );
}

/**
 * Look for what was redacted in every file of a session: with a new scan of each redacted file, and
 * by its value in all of them, except possible Git commit hashes.
 *
 * @param mainPath Absolute path to the main transcript.
 * @param subtreeFiles The session's other files.
 * @param dirty The files that were redacted, with what was to go.
 * @param opts Scan seam and staged dir, as for `applySubtreeRedactions`.
 * @returns `left`: the files that still hold a secret. `unchecked`: those that could not be checked.
 */
export function recheckSession(
  mainPath: string,
  subtreeFiles: readonly string[],
  dirty: readonly DirtyFile[],
  { scan, stagedDir }: { scan: ScanFn; stagedDir: string },
): { left: DirtyFile[]; unchecked: string[] } {
  const targets = dirty.flatMap((e) => e.findings);
  const left: DirtyFile[] = [];
  const unchecked: string[] = [];
  for (const path of [mainPath, ...subtreeFiles]) {
    const stagedRel = join(stagedDir, relative(dirname(mainPath), path));
    const own = dirty.find((e) => e.path === path);
    const found = own === undefined ? [] : findLeft(path, stagedRel, own.findings, scan);
    try {
      if (found === null) throw new Error('scan failed');
      const isNew = (copy: RedactFinding): boolean =>
        !found.some((f) => f.StartLine === copy.StartLine && secretOf(f) === secretOf(copy));
      const findings = [
        ...found,
        ...copiesLeft(readFileSync(path), stagedRel, targets).filter(isNew),
      ];
      if (findings.length > 0) left.push({ path, findings });
    } catch {
      unchecked.push(path);
    }
  }
  return { left, unchecked };
}

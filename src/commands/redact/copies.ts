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
  const rows = findings.slice(0, MAX_LISTED).map(({ StartLine, RuleID, Encoding }) => {
    const as = Encoding === undefined ? '' : ` in ${Encoding}`;
    return `  ${name}  line ${StartLine} [${escapeUnsafe(RuleID)}]${as}`;
  });
  const more = findings.length - rows.length;
  return [...rows, ...(more > 0 ? [`  ${name}  and ${more} more`] : [])].join('\n');
}

/** The plain forms of a value: as reported, and with one level of JSON escapes more or less. */
export function plainForms(value: string): Set<string> {
  const forms = new Set([value, JSON.stringify(value).slice(1, -1)]);
  try {
    forms.add(String(JSON.parse(`"${value}"`)));
  } catch {
    // Not a value with JSON escapes.
  }
  return forms;
}

/**
 * The part of the base64 text of `value` that is the same whatever stands around it, for each of the
 * three places where it can start.
 */
function base64Of(value: string): string[] {
  return [0, 1, 2].flatMap((shift) => {
    const bytes = Buffer.concat([Buffer.alloc(shift), Buffer.from(value)]);
    const text = bytes.toString('base64');
    const part = text.slice(Math.ceil((shift * 8) / 6), Math.floor((bytes.length * 8) / 6));
    return [part, part.replaceAll('+', '-').replaceAll('/', '_')];
  });
}

type Encoding = 'base64' | 'hex' | undefined;

/**
 * A value as it can stand in a file: plain, or in base64 or hex. None when it is too short, not
 * counting escapes. The base64 part of the shortest value has 10 characters, too many to match other
 * text by chance.
 */
function formsOf(value: string): Map<string, Encoding> {
  const forms = [...plainForms(value)];
  if (forms.some((form) => form.length < MIN_LENGTH)) return new Map();
  const hex = forms.map((form) => Buffer.from(form).toString('hex'));
  return new Map<string, Encoding>([
    ...forms.flatMap(base64Of).map((form) => [form, 'base64'] as const),
    ...[...hex, ...hex.map((form) => form.toUpperCase())].map((form) => [form, 'hex'] as const),
    ...forms.map((form) => [form, undefined] as const),
  ]);
}

/** Copies of one value on one line in one encoding, and how many there are. */
export type Hit = RedactFinding & { times: number };

/**
 * Find the values of `targets` in a text, apart from what nomad put in place of a secret. Possible
 * Git commit hashes are not looked for.
 *
 * @param text The text.
 * @param targets The findings whose values to look for.
 */
export function hitsIn(text: string, targets: readonly RedactFinding[]): Hit[] {
  const byForm = new Map<string, { f: RedactFinding; Encoding: Encoding }[]>();
  const byValue = new Map(targets.filter((f) => !isMaybeCommit(f)).map((f) => [secretOf(f), f]));
  for (const [value, f] of byValue) {
    for (const [form, Encoding] of formsOf(value)) {
      byForm.set(form, [...(byForm.get(form) ?? []), { f, Encoding }]);
    }
  }
  if (byForm.size === 0) return [];
  const plain = text.replace(/\[REDACTED:[^\]\r\n]*\]/g, (token) => '\0'.repeat(token.length));
  // One pass for all forms, as there can be many. Their starts only: a pattern can get too large.
  const starts = new Set([...byForm.keys()].map((form) => form.slice(0, 32)));
  const code = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`;
  const anyStart = new RegExp(
    [...starts].map((form) => form.replace(/[^A-Za-z0-9]/g, code)).join('|'),
    'g',
  );
  const hits = new Map<string, Hit>();
  let line = 1;
  let from = 0;
  for (let m = anyStart.exec(plain); m !== null; m = anyStart.exec(plain)) {
    const at = m.index;
    anyStart.lastIndex = at + 1;
    line += plain.slice(from, at).split('\n').length - 1;
    from = at;
    for (const [form, uses] of byForm) {
      if (!plain.startsWith(form, at)) continue;
      for (const { f, Encoding } of uses) {
        const key = `${line}\0${Encoding}\0${secretOf(f)}`;
        const times = (hits.get(key)?.times ?? 0) + 1;
        hits.set(key, { ...f, StartLine: line, Encoding, times });
      }
    }
  }
  return [...hits.values()];
}

/**
 * The plain {@link hitsIn}, one for each value and line, for a look at files that were redacted.
 * Encoded copies are looked for before that, see `hidden.ts`.
 *
 * @param text Redacted text.
 * @param targets The findings that were to go.
 */
export function copiesIn(text: string, targets: readonly RedactFinding[]): RedactFinding[] {
  const hits = hitsIn(text, targets).filter((hit) => hit.Encoding === undefined);
  return [...new Set(targets.map(secretOf))].flatMap((value) =>
    hits.filter((hit) => secretOf(hit) === value),
  );
}

/** `found` without the lines where an allow entry covers the same rule. */
export function notAllowed<T extends RedactFinding>(
  found: readonly T[],
  bytes: Buffer,
  stagedRel: string,
): T[] {
  const file = stagedRel.replaceAll('\\', '/');
  const asFindings = found.map((f): Finding & T => ({
    ...f,
    File: file,
    EndLine: f.StartLine,
    StartColumn: 1,
    EndColumn: 1,
    Fingerprint: `${file}:${f.RuleID}:${f.StartLine}`,
  }));
  const repo = repoHome();
  return withoutAllowed(
    asFindings,
    repo,
    textsFrom(() => bytes),
    textsInGit(repo, 'HEAD'),
  ) as (Finding & T)[];
}

/**
 * {@link copiesIn} for a file, without what is {@link notAllowed}.
 *
 * @param bytes The content of the redacted file.
 * @param stagedRel Repo path push stages it at.
 * @param targets The findings that were to go.
 */
export const copiesLeft = (
  bytes: Buffer,
  stagedRel: string,
  targets: readonly RedactFinding[],
): RedactFinding[] => notAllowed(copiesIn(bytes.toString(), targets), bytes, stagedRel);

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

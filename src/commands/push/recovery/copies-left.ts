/** Says where a secret that Redact was to remove is still in the push, and stops the push for it. */

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import { gitCaptureRaw, NomadFatal, warn } from '../../../core/utils.ts';
import { copiesLeft, listPlaces, NEXT_PUSH } from '../../redact/copies.ts';
import { type RedactFinding, secretOf } from '../../redact/core.ts';
import { textsInGit } from '../allow-entries.ts';
import { isGsdDropped } from '../allowlist.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { attempt } from '../../save-staged.ts';
import { fileToEdit, thenPush } from '../source-file.ts';

/** Wrap `scan` so that `values` collects each secret it reports, once for each rule. */
export const notingScan =
  (scan: ScanFn, values: Map<string, Finding>): ScanFn =>
  (path, opts) => {
    const found = scan(path, opts);
    for (const f of found ?? []) values.set(`${f.RuleID}\0${secretOf(f)}`, f);
    return found;
  };

/** A staged file with copies, and the lines they are on. */
type Copies = { name: string; found: RedactFinding[] };

/** The regular files that the push changes, as repo paths. */
export function stagedNames(repo: string): string[] {
  const args = ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=d', '-z'];
  return gitCaptureRaw(args, repo)
    .split('\0')
    .filter((name) => name !== '' && !isGsdDropped(name) && lstatSync(join(repo, name)).isFile());
}

/**
 * The copies in the staged files: in what git stored, which is what a push sends, and in the file on
 * disk where a Git filter makes the two differ.
 *
 * @throws When git cannot list or read them.
 */
function stagedCopies(repo: string, targets: readonly RedactFinding[]): Copies[] {
  const names = stagedNames(repo);
  const byName = new Map<string, RedactFinding[]>();
  const check = (name: string, stored?: Buffer): void => {
    const onDisk = copiesLeft(readFileSync(join(repo, name)), name, targets);
    const inGit = stored === undefined ? [] : copiesLeft(stored, name, targets);
    const lines = new Set(inGit.map((f) => f.StartLine));
    byName.set(name, [...inGit, ...onDisk.filter((f) => !lines.has(f.StartLine))]);
  };
  textsInGit(repo, ':0')(names, check);
  for (const name of names.filter((n) => !byName.has(n))) {
    // Only such a name is left out when git works.
    if (!/[\r\n]/.test(name)) throw new Error('git could not read a staged file');
    check(name);
  }
  return names
    .map((name) => ({ name, found: byName.get(name)! }))
    .filter(({ found }) => found.length > 0);
}

/** The lines to edit for the copies in one staged file: in this machine's own file if it has them. */
function placesToEdit(
  repo: string,
  map: PathMap,
  { name, found }: Copies,
  targets: readonly RedactFinding[],
): string {
  const staged = join(repo, name);
  const { path } = fileToEdit({ File: name }, map);
  const bytes = attempt(() => readFileSync(path));
  if (bytes === undefined) return listPlaces(staged, found);
  if (bytes.equals(readFileSync(staged))) return listPlaces(path, found);
  const own = copiesLeft(bytes, name, targets);
  return own.length > 0 ? listPlaces(path, own) : listPlaces(staged, found);
}

/**
 * What to say about the staged files that still have a secret Redact was to remove. The values are not
 * kept, so the next push does not look for them.
 *
 * @param repo - Sync repo root.
 * @param map - Parsed `path-map.json`.
 * @param targets - What the scans for Redact found.
 * @returns The text, or `null` when there is nothing to say.
 */
function copiesNote(repo: string, map: PathMap, targets: readonly RedactFinding[]): string | null {
  if (targets.length === 0) return null;
  let copies: Copies[];
  let rows: string[];
  try {
    copies = stagedCopies(repo, targets);
    rows = copies.map((file) => placesToEdit(repo, map, file, targets));
  } catch {
    return (
      'nomad could not check the files for other copies of the secrets it redacted. ' +
      `Search for them yourself before you push again. ${NEXT_PUSH}`
    );
  }
  if (copies.length === 0) return null;
  const { name } = copies.find((c) => c.name.startsWith('shared/projects/')) ?? copies[0];
  return (
    `a secret that was to be redacted is still here:\n${rows.join('\n')}\n` +
    `Remove it there yourself${thenPush(name)}. ${NEXT_PUSH}`
  );
}

/**
 * Refuse the push when a staged file still has a secret that Redact was to remove. Call it once
 * gitleaks finds nothing more.
 *
 * @throws {NomadFatal} When there is a copy, or the files cannot be checked.
 */
export function assertNoCopies(...args: Parameters<typeof copiesNote>): void {
  const note = copiesNote(...args);
  if (note !== null) {
    throw new NomadFatal(`nothing was pushed: ${note}`, { code: EXIT.LEAK_BLOCKED });
  }
}

/** `err`, which stopped a push after Redact, with the copies that are left added to its message. */
export function withCopies(err: unknown, ...args: Parameters<typeof copiesNote>): unknown {
  const note = copiesNote(...args);
  if (note === null) return err;
  if (err instanceof NomadFatal && err.code !== EXIT.SUCCESS) {
    return new NomadFatal(`${err.message}\n\nAlso, ${note}`, { code: err.code });
  }
  warn(note);
  return err;
}

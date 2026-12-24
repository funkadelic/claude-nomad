/** Says where a secret that Redact was to remove is still in the push, and stops the push for it. */

import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import { gitCaptureRaw, NomadFatal, warn } from '../../../core/utils.ts';
import { copiesLeft, listPlaces, NEXT_PUSH } from '../../redact/copies.ts';
import type { RedactFinding } from '../../redact/core.ts';
import { secretOf } from '../../redact/subtree.ts';
import { isGsdDropped } from '../allowlist.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { fileToEdit, thenPush } from '../source-file.ts';

/** Wrap `scan` so that `values` collects each secret it reports, once. */
export const notingScan =
  (scan: ScanFn, values: Map<string, Finding>): ScanFn =>
  (path, opts) => {
    const found = scan(path, opts);
    for (const f of found ?? []) values.set(secretOf(f), f);
    return found;
  };

/** The copies in the staged files, by repo path. */
function stagedCopies(
  repo: string,
  targets: readonly RedactFinding[],
): [string, RedactFinding[]][] {
  const args = ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=d', '-z'];
  return gitCaptureRaw(args, repo)
    .split('\0')
    .filter((name) => name !== '' && !isGsdDropped(name) && lstatSync(join(repo, name)).isFile())
    .map((name): [string, RedactFinding[]] => [name, copiesLeft(join(repo, name), name, targets)])
    .filter(([, found]) => found.length > 0);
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
  let copies: [string, RedactFinding[]][];
  try {
    copies = stagedCopies(repo, targets);
  } catch {
    return (
      'nomad could not check the files for other copies of the secrets it redacted. ' +
      `Search for them yourself before you push again. ${NEXT_PUSH}`
    );
  }
  if (copies.length === 0) return null;
  const rows = copies.map(([name, found]) =>
    listPlaces(fileToEdit({ File: name }, map).path, found),
  );
  const [first] = copies.find(([name]) => name.startsWith('shared/projects/')) ?? copies[0];
  return (
    `a secret that was to be redacted is still here:\n${rows.join('\n')}\n` +
    `Remove it there yourself${thenPush(first)}. ${NEXT_PUSH}`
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

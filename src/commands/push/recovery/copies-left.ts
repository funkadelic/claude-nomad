/** Stops a push once when a secret that Redact removed is still in it, unseen by gitleaks. */

import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { gitCaptureRaw, NomadFatal } from '../../../core/utils.ts';
import { copiesLeft } from '../../redact/copies.ts';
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
function stagedCopies(repo: string, targets: readonly RedactFinding[]): [string, RedactFinding][] {
  const args = ['diff', '--cached', '--no-renames', '--name-only', '--diff-filter=d', '-z'];
  return gitCaptureRaw(args, repo)
    .split('\0')
    .filter((name) => name !== '' && !isGsdDropped(name) && lstatSync(join(repo, name)).isFile())
    .flatMap((name) =>
      copiesLeft(join(repo, name), name, targets).map((f): [string, RedactFinding] => [name, f]),
    );
}

/**
 * Refuse the push when a staged file still has a secret that Redact was to remove. Call it once
 * gitleaks finds nothing more. The values are not kept, so the next push does not stop on them.
 *
 * @param repo - Sync repo root.
 * @param map - Parsed `path-map.json`.
 * @param targets - What the scans for Redact found.
 * @throws {NomadFatal} When there is a copy, or the files cannot be checked.
 */
export function assertNoCopies(
  repo: string,
  map: PathMap,
  targets: readonly RedactFinding[],
): void {
  if (targets.length === 0) return;
  let copies: [string, RedactFinding][];
  try {
    copies = stagedCopies(repo, targets);
  } catch {
    throw new NomadFatal(
      'nothing was pushed: nomad could not check the files for other copies of the secrets it redacted. ' +
        'Search for them yourself, then push again; the next push does not check this.',
    );
  }
  if (copies.length === 0) return;
  const rows = copies.map(([name, f]) => {
    const { path } = fileToEdit({ File: name }, map);
    return `  ${escapeUnsafe(path)}  line ${f.StartLine} [${f.RuleID}]`;
  });
  const [first] = copies.find(([name]) => name.startsWith('shared/projects/')) ?? copies[0];
  throw new NomadFatal(
    'nothing was pushed: nomad redacted what gitleaks found, but the same secret is also here, where gitleaks does not see it:\n' +
      `${rows.join('\n')}\n` +
      `Remove it there yourself${thenPush(first)}. The next push does not stop on these copies.`,
    { code: EXIT.LEAK_BLOCKED },
  );
}

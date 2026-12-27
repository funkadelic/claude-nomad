/** Shows how git stores a file that a filter or encoding in `.gitattributes` changes on the way in. */

import { execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { die } from '../../core/utils.ts';
import { transformedPaths } from '../push/gitleaks.filtered.ts';
import { removeScratch, repoExecOpts } from '../push/gitleaks.stage.ts';

/**
 * Reads files as a push would send them. The sync repo gets no new objects.
 *
 * @param repo Sync repo root.
 * @param names Repo paths to ask about.
 * @returns A function that gives the text git stores for one of `names` with the content `bytes`, or
 *   `undefined` when git stores it as it is. Different line endings do not count.
 * @throws {NomadFatal} When git fails, also for the returned function.
 */
export function storedForms(
  repo: string,
  names: readonly string[],
): (name: string, bytes: Buffer) => string | undefined {
  const opts = repoExecOpts(repo);
  const orDie = <T>(what: string, read: () => T): T => {
    try {
      return read();
    } catch {
      return die(
        `git could not tell how it stores ${what}, so nothing was changed. Check .gitattributes in the sync repo, then try again`,
      );
    }
  };
  const changed = new Set(
    orDie('the files', () =>
      transformedPaths(
        repo,
        names.map((name) => Buffer.from(name)),
      ),
    ),
  );
  return (name, bytes) => {
    if (!changed.has(name)) return undefined;
    return orDie(escapeUnsafe(name), () => {
      const dir = mkdtempSync(join(tmpdir(), 'nomad-stored-'));
      try {
        const env = { ...opts.env, GIT_OBJECT_DIRECTORY: dir };
        const args = ['hash-object', '-w', '--stdin', `--path=${name}`];
        const stdio: ['pipe', 'pipe', 'pipe'] = ['pipe', 'pipe', 'pipe'];
        const id = String(execFileSync('git', args, { ...opts, env, stdio, input: bytes })).trim();
        const read = { ...opts, env, maxBuffer: Infinity };
        return String(execFileSync('git', ['cat-file', 'blob', id], read));
      } finally {
        removeScratch(dir);
      }
    });
  };
}

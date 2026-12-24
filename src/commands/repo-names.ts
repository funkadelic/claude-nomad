/** Reads commits and file names from the sync repo, without guessing at what it cannot read. */

import { isUtf8 } from 'node:buffer';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { escapeUnsafe } from '../core/escape-unsafe.ts';
import { gitProbe } from '../core/git-probe.ts';
import { die, gitCaptureBuffer, gitCaptureRaw } from '../core/utils.ts';

/** Where git keeps one of its own files. */
export const gitPath = (repo: string, name: string): string =>
  resolve(repo, gitCaptureRaw(['rev-parse', '--git-path', name], repo).replace(/\n$/, ''));

/** One of git's own files as text, `null` if there is none. */
function gitFile(repo: string, name: string): string | null {
  try {
    return readFileSync(gitPath(repo, name), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Commits that `ref` stands for, none if it does not exist. `FETCH_HEAD` stands for each commit the
 * last fetch marked for merging.
 *
 * @throws When git has a note of what it set aside, or of where a rebase began, but not the commit.
 */
export function commitsOf(repo: string, ref: string): string[] {
  if (ref === 'FETCH_HEAD') {
    const lines = (gitFile(repo, ref) ?? '').split('\n').filter(Boolean);
    return lines.map((line) => line.split('\t')).flatMap(([id, not]) => (not === '' ? id : []));
  }
  // A repo that keeps its refs in a table does not find the notes of a rebase by name.
  const isNote = ref.startsWith('rebase-') || ref.endsWith('_AUTOSTASH');
  const note = isNote ? gitFile(repo, ref) : null;
  const id = gitProbe(['rev-parse', '--verify', '-q', `${note?.trim() ?? ref}^{commit}`], repo);
  if (id !== null) return [id.trim()];
  return note === null
    ? []
    : die(`git cannot find the commit that ${escapeUnsafe(gitPath(repo, ref))} names`);
}

/** Lets git on native Windows read and write paths over 260 characters. */
export const LONG_PATHS = ['-c', 'core.longpaths=true'];

/** NUL-separated output of git, one character per byte, so that no two names read the same. */
export const listBytes = (repo: string, args: string[], env?: NodeJS.ProcessEnv): string[] =>
  gitCaptureBuffer([...LONG_PATHS, ...args], repo, env)
    .toString('latin1')
    .split('\0')
    .filter(Boolean);

/** The bytes of a name from {@link listBytes}. */
export const bytes = (name: string): Buffer => Buffer.from(name, 'latin1');

/** A name as text. Stops at one that is not UTF-8, which as text could be the name of another file. */
export function textOf(path: string): string {
  const text = bytes(path).toString();
  return isUtf8(bytes(path)) ? text : die(`the name of ${escapeUnsafe(text)} is not valid UTF-8`);
}

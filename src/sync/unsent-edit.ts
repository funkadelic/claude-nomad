/** Keeps a local file a pull would replace with a link or a folder when that would lose an edit. */

import { lstatSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';

import { warn } from '../core/utils.ts';
import { blobsHere } from './remap.theirs.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { blobsEver } from './synced-history.ts';

/** Whether the sync repo never had the content of `file` at `path`, or git cannot tell. */
function isUnsent(repo: string, path: string, file: string): boolean {
  try {
    const past = blobsEver(repo, '@{u}', [path], dirname(path));
    // Read last, as a session can still grow while git looks up the history.
    const blob = blobsHere(repo, [file]).get(file);
    return !past.some(([, old]) => old === blob);
  } catch {
    return true;
  }
}

/**
 * Whether a pull keeps the local `file`, as it has changes that were never synced. Warns when so.
 *
 * @param repoFile - The link or folder the sync repo has in its place.
 */
export function keepsUnsent(repo: string, repoFile: string, file: string): boolean {
  const path = relative(repo, repoFile).split(sep).join('/');
  if (!isUnsent(repo, path, file)) return false;
  const kind = lstatSync(repoFile).isSymbolicLink() ? 'link' : 'folder';
  // Push does not put a `.planning` file over a folder.
  const next =
    kind === 'folder' && path.startsWith('shared/extras/')
      ? '`nomad push` stops until you do'
      : `Otherwise your next push replaces the ${kind} with this file`;
  warn(
    `kept ${escapeUnsafe(file)}: it has changes that were never synced, and the synced version is now a ${kind}. To take that version, move your file aside and run \`nomad pull\` again. ${next}`,
  );
  return true;
}

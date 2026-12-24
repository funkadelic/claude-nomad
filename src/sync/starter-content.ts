import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { gitCaptureRaw, warn } from '../core/utils.ts';
import { orStop, type SyncedState } from './synced-state.ts';

/** Opening of the placeholder `nomad init` writes to `shared/CLAUDE.md`. */
const STARTER_CLAUDE_MD = /^<!-- claude-nomad shared CLAUDE\.md;[^>\n]*-->\s*$/;

/** Whether a directory holds nothing, or only an empty `.gitkeep`. */
function isStarterDir(path: string): boolean {
  const entries = readdirSync(path);
  if (entries.length === 0) return true;
  return entries.length === 1 && entries[0] === '.gitkeep' && isEmptyFile(join(path, '.gitkeep'));
}

/** Whether `path` is a regular file with no bytes in it. */
function isEmptyFile(path: string): boolean {
  const stat = lstatSync(path);
  return stat.isFile() && stat.size === 0;
}

/**
 * Whether `path` still holds only what `nomad init` put there, so it carries
 * nothing of the user's: the one-line `CLAUDE.md` placeholder, or a directory
 * with just its `.gitkeep`. `false` for anything else, unreadable or missing
 * paths and symlinks included.
 *
 * @param path - A `shared/<name>` or `~/.claude/<name>` path.
 */
export function isStarterContent(path: string): boolean {
  try {
    const stat = lstatSync(path);
    if (stat.isDirectory()) return isStarterDir(path);
    return stat.isFile() && STARTER_CLAUDE_MD.test(readFileSync(path, 'utf8'));
  } catch {
    return false;
  }
}

/** Whether upstream has nothing in `shared/<name>`, or only what `nomad init` put there. */
export function isStarterUpstream(name: string, state: SyncedState): boolean {
  const path = `shared/${name}`;
  return [...state.theirs].every(([file, id]) => {
    if (file !== path && !file.startsWith(`${path}/`)) return true;
    if (file !== path && file !== `${path}/.gitkeep`) return false;
    const show = ['cat-file', 'blob', id.split(' ')[1]];
    const text = orStop(state.repo, () => gitCaptureRaw(show, state.repo));
    return file === path ? STARTER_CLAUDE_MD.test(text) : text === '';
  });
}

/** Whether a real file or directory, not a symlink, is at `path`; `false` when unreadable. */
function isRealEntry(path: string): boolean {
  try {
    return !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether `local` is the user's own content while `shared` is still untouched
 * starter content, so a pull leaves `local` alone.
 */
export function holdsOwnFiles(local: string, shared: string): boolean {
  return isStarterContent(shared) && isRealEntry(local) && !isStarterContent(local);
}

/**
 * Whether a pull would swap the user's own files at `local` for the untouched
 * starter content at `shared`. Warns and says how to share them when it would.
 *
 * @param name - The shared name, for the message.
 * @param local - `~/.claude/<name>`.
 * @param shared - The sync repo's `shared/<name>`.
 */
export function keepsOwnFiles(name: string, local: string, shared: string): boolean {
  if (!holdsOwnFiles(local, shared)) return false;
  // On Windows `nomad push` copies local files into the repo by itself.
  const how =
    process.platform === 'win32'
      ? 'run `nomad push`'
      : `run \`nomad adopt ${name}\`, then \`nomad push\``;
  warn(
    `keeping your own ${local}: the synced copy is still the empty one from \`nomad init\`. ` +
      `To share yours, ${how}.`,
  );
  return true;
}

import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { warn } from '../core/utils.ts';

/** Opening of the placeholder `nomad init` writes to `shared/CLAUDE.md`. */
const STARTER_CLAUDE_MD = /^<!-- claude-nomad shared CLAUDE\.md;[^\n]*-->\s*$/;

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

/** Whether a real file or directory, not a symlink, is at `path`; `false` when unreadable. */
function isRealEntry(path: string): boolean {
  try {
    return !lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Whether a pull would swap the user's own files at `local` for the untouched
 * starter content at `shared`. Warns and says how to share them when it would.
 * Always `false` on Windows: the pull has already copied local files into the
 * repo, so a folder that is empty there was emptied by another host.
 *
 * @param name - The shared name, for the message.
 * @param local - `~/.claude/<name>`.
 * @param shared - The sync repo's `shared/<name>`.
 */
export function keepsOwnFiles(name: string, local: string, shared: string): boolean {
  if (process.platform === 'win32') return false;
  if (!isStarterContent(shared) || !isRealEntry(local) || isStarterContent(local)) return false;
  warn(
    `keeping your own ${local}: the synced copy is still the empty one from \`nomad init\`. ` +
      `To share yours, run \`nomad adopt ${name}\`, then \`nomad push\`.`,
  );
  return true;
}

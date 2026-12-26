/** Finds nomad's own files in the sync repo's git folder, which is never pushed. */

import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { gitCaptureRaw } from './utils.ts';

/** Path of `name` in the `info` folder of git's own folder, also when `repo` is a linked work tree. */
export function gitInfoPath(repo: string, name: string, env?: NodeJS.ProcessEnv): string {
  const git = join(repo, '.git');
  // Only in a linked work tree is `.git` a file.
  if (statSync(git, { throwIfNoEntry: false })?.isFile() !== true) return join(git, 'info', name);
  const path = gitCaptureRaw(['rev-parse', '--git-path', `info/${name}`], repo, env);
  return resolve(repo, path.replace(/\n$/, ''));
}

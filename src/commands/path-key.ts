/** What a sync repo on a disk that ignores case cannot tell apart. */

import { join } from 'node:path';

import { foldCase, isOneFile } from '../sync/remap.head.ts';
import { inGitForm } from './local-copies.ts';

/** Whether the disk of the sync repo ignores case: it then also finds `.git` as `.GIT`. */
const ignoresCase = (repo: string): boolean => isOneFile(join(repo, '.git'), join(repo, '.GIT'));

/** A function that gives two spellings of a repo path one key if the disk has one file for both. */
export const pathKey = (repo: string): ((path: string) => string) =>
  ignoresCase(repo) ? (path) => foldCase(inGitForm(path)) : inGitForm;

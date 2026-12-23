/** Forgets the files a pull is about to bring back, so that a pull that stops makes no deletions of them. */

import { join, relative, sep } from 'node:path';

import {
  claudeHome,
  manifestPath,
  repoHome,
  sharedBaselinePath,
  syncedRecordPath,
  type PathMap,
} from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { die } from '../core/utils.ts';
import { readManifest, writeManifest } from './manifest.ts';
import { looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { recordedRoots } from './synced-record.ts';

/** Where one entry's file is: its path here, the folder to look in, and its path in the sync repo. */
type Place = { abs: string; root: string; repoPath?: string };

/**
 * Drop from the manifest at `path` the entries of files that are missing here, unless the sync repo
 * folder lacks them too: a pull brings none of those, and the entry says they are old. Behind a
 * link counts as missing, as a pull can replace the link. Returns the dropped keys.
 */
function dropMissing(path: string, placeOf: (key: string) => Place | undefined): string[] {
  const manifest = readManifest(path);
  if (manifest === null) return [];
  const places = Object.keys(manifest.files).flatMap((key) => {
    const place = placeOf(key);
    return place === undefined ? [] : [{ key, ...place }];
  });
  const roots = [...new Set(places.map(({ root }) => root))];
  const here = new Set<string>();
  const unread = new Set<string>();
  for (const root of roots) {
    try {
      for (const rel of listFiles(root)) here.add(looseKey(join(root, rel)));
    } catch {
      // Nothing there counts as missing. The pull step for this folder says what is wrong.
      unread.add(root);
    }
  }
  const gone = places
    .filter(({ abs, root }) => !unread.has(root) && !here.has(looseKey(abs)))
    .filter(({ repoPath }) => repoPath === undefined || lexists(join(repoHome(), repoPath)))
    .map(({ key }) => key);
  if (gone.length === 0) return [];
  for (const key of gone) delete manifest.files[key];
  try {
    writeManifest(path, manifest);
  } catch (err) {
    die(
      `could not write ${escapeUnsafe(path)} (${escapeUnsafe(errorText(err))}). Check the free disk space and the permissions of that folder, then try again.`,
    );
  }
  return gone;
}

/** Forget the sessions missing here. Returns their paths, for `remapPull`. */
export function forgetMissingSessions(): string[] {
  const projects = join(claudeHome(), 'projects');
  return dropMissing(manifestPath(), (abs) => ({
    abs,
    root: join(projects, relative(projects, abs).split(sep)[0]),
  }));
}

/**
 * Call it before a pull changes any file here. Push deletes only what it has an entry for, so files
 * a stopped pull did not bring stay in the sync repo.
 *
 * @returns What `forgetMissingSessions` returns.
 */
export function forgetMissing(map: PathMap): string[] {
  const roots = recordedRoots(map).map(({ root }) => root);
  dropMissing(syncedRecordPath(), (key) => {
    const [repoPath, abs = ''] = key.split('\0');
    const root = roots.find((r) => repoPath === r.repo || repoPath.startsWith(`${r.repo}/`));
    // With a `/` at the end it is the folder's own entry.
    return root === undefined || repoPath.endsWith('/')
      ? undefined
      : { abs, root: root.local, repoPath };
  });
  // What native Windows had of the shared names; elsewhere there is no such file.
  dropMissing(sharedBaselinePath(), (key) => ({
    abs: join(claudeHome(), key),
    root: join(claudeHome(), key.split('/')[0]),
    repoPath: `shared/${key}`,
  }));
  return forgetMissingSessions();
}

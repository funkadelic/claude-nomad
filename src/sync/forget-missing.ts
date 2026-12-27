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
import { readManifest, writeManifest, type Manifest } from './manifest.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { recordedRoots } from './synced-record.ts';

/** Where one entry's file is: its path here, the folder to look in, and its path in the sync repo. */
type Place = { abs: string; root: string; repoPath?: string };

/**
 * Drop from the manifest at `path` the entries of files that are missing here, unless the sync repo
 * folder lacks them too: a pull brings none of those, and the entry says they are old. A file
 * below a linked folder counts as missing, as a pull can replace the link; a synced link itself does
 * not. Returns the dropped entries.
 */
function dropMissing(path: string, placeOf: (key: string) => Place | undefined): Manifest['files'] {
  const manifest = readManifest(path);
  if (manifest === null) return {};
  const places = Object.keys(manifest.files).flatMap((key) => {
    const place = placeOf(key);
    return place === undefined ? [] : [{ key, ...place }];
  });
  const roots = [...new Set(places.map(({ root }) => root))];
  const here = new Set<string>();
  const loose = new Map<string, string>();
  const unread = new Set<string>();
  for (const root of roots) {
    try {
      for (const file of listFiles(root).map((rel) => join(root, rel))) {
        here.add(file);
        loose.set(looseKey(file), file);
      }
    } catch {
      // Nothing there counts as missing. The pull step for this folder says what is wrong.
      unread.add(root);
    }
  }
  // The entry can spell a name differently than the disk, where both lead to one file.
  const isHere = (abs: string): boolean => {
    const other = loose.get(looseKey(abs));
    return here.has(abs) || (other !== undefined && isOneFile(abs, other));
  };
  const gone = places
    .filter(({ abs, root }) => !unread.has(root) && !isHere(abs))
    .filter(({ repoPath }) => repoPath === undefined || lexists(join(repoHome(), repoPath)))
    .map(({ key }) => key);
  if (gone.length === 0) return {};
  const dropped = Object.fromEntries(gone.map((key) => [key, manifest.files[key]]));
  for (const key of gone) delete manifest.files[key];
  try {
    writeManifest(path, manifest);
  } catch (err) {
    die(
      `could not write ${escapeUnsafe(path)} (${escapeUnsafe(errorText(err))}). Check the free disk space and the permissions of that folder, then try again.`,
    );
  }
  return dropped;
}

/**
 * Forget the sessions missing here. Returns their entries, for `remapPull`.
 *
 * @param isMeant - Which local paths to look at.
 */
export function forgetMissingSessions(
  isMeant: (abs: string) => boolean = () => true,
): Manifest['files'] {
  const projects = join(claudeHome(), 'projects');
  return dropMissing(manifestPath(), (abs) =>
    isMeant(abs) ? { abs, root: join(projects, relative(projects, abs).split(sep)[0]) } : undefined,
  );
}

/**
 * Call it before a pull changes any file here. Push deletes only what it has an entry for, so files
 * a stopped pull did not bring stay in the sync repo.
 *
 * @returns What `forgetMissingSessions` returns.
 */
export function forgetMissing(map: PathMap): Manifest['files'] {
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

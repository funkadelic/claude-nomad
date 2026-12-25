/**
 * Finds the `.planning` and root files, such as `CLAUDE.md`, whose version from another machine push
 * replaces, and records which versions this machine had. It decides nothing about what is sent.
 */

import { lstatSync } from 'node:fs';
import { join } from 'node:path';

import { lexists } from '../../core/fs-presence.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras, type ExtrasTarget } from './core.ts';
import type { ManifestEntry } from '../manifest.ts';
import { parentsOf } from '../remap.mirror.ts';
import { contentOf } from '../synced-decide.ts';
import { sentFromHere } from '../synced-history.ts';
import { recordKey, repoPathOf, syncedRoot, treeFiles } from '../synced-roots.ts';
import { idsOnDisk, type SyncedState } from '../synced-state.ts';

/** One upstream file of an extra, and the local path that goes with it. */
type Pair = { rel: string; repoPath: string; abs: string; theirs: string };

/** The upstream files of one extra, without names that never sync. */
function pairsOf(state: SyncedState, { logical, localRoot, dirname }: ExtrasTarget): Pair[] {
  const repo = `shared/extras/${logical}/${dirname}`;
  const root = syncedRoot(join(localRoot, dirname), repo, extrasDenySet(dirname));
  return treeFiles(root, state)
    .filter((rel) => !root.isExcluded(rel))
    .map((rel) => {
      const repoPath = repoPathOf(root, rel);
      return { rel, repoPath, abs: join(root.local, rel), theirs: state.theirs.get(repoPath)! };
    });
}

/** Those of `pairs` with a file or link here, and whether its content is the upstream one. */
function compare(state: SyncedState, pairs: Pair[]): Map<Pair, boolean> {
  const here = pairs.filter(({ abs }) => lexists(abs));
  const ids = idsOnDisk(
    state,
    here.map((p) => ({ ...p, wanted: [p.theirs] })),
  );
  const isSame = (p: Pair, own: string[]): boolean =>
    own.some((id) => contentOf(id) === contentOf(p.theirs));
  return new Map(here.flatMap((p, i) => (ids[i].length > 0 ? [[p, isSame(p, ids[i])]] : [])));
}

const isLink = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() === true;

/** Whether push leaves this `.planning` file out because of a link here, see `blockedLinks`. */
const isBlocked = (state: SyncedState, local: string, { rel, repoPath, abs }: Pair): boolean =>
  parentsOf(rel).some((dir) => isLink(join(local, dir))) ||
  (isLink(abs) && !isLink(join(state.repo, repoPath)));

/**
 * Repo paths whose upstream version the copy of `target` replaces although this machine never had
 * it. Call it before the copy, for an extra that is here and not a link to its own synced copy.
 * Without a record of a file, any version this machine did not send counts.
 */
export function replacedExtras(state: SyncedState, target: ExtrasTarget): string[] {
  const { logical, localRoot, dirname } = target;
  const pairs = pairsOf(state, target);
  const same = compare(state, pairs);
  // `.planning` is laid over what is there, but not over a file or link in place of the folder.
  const isGoing = (p: Pair): boolean =>
    dirname !== '.planning' || p.rel === ''
      ? same.get(p) !== true
      : same.get(p) === false && !isBlocked(state, join(localRoot, dirname), p);
  // `String`, as the record is a file that can be damaged.
  const isKnown = (p: Pair): boolean =>
    contentOf(String(state.record?.[recordKey(p)]?.hash)) === contentOf(p.theirs);
  const open = pairs.filter((p) => isGoing(p) && !isKnown(p));
  if (open.length === 0) return [];
  const paths = open.map(({ repoPath }) => repoPath);
  const sent = sentFromHere(state.repo, paths, `shared/extras/${logical}`);
  return open
    .filter(({ repoPath, theirs }) => !sent.has(`${repoPath} ${contentOf(theirs)}`))
    .map(({ repoPath }) => repoPath);
}

/**
 * Record entries for the `.planning` and root files: the upstream version where the file here is the
 * same, otherwise the one it was the same as before. So a version that a pull did not take is not
 * recorded.
 */
export function extrasEntries(state: SyncedState): Record<string, ManifestEntry> {
  const extras = loadValidatedExtras({});
  const targets = extras === null ? [] : [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })];
  const pairs = targets
    .filter(({ dirname }) => dirname !== '.claude')
    .flatMap((t) => pairsOf(state, t));
  const same = attemptCompare(state, pairs);
  return Object.fromEntries(
    pairs.flatMap((p): [string, ManifestEntry][] => {
      const key = recordKey(p);
      const entry = same.get(p) ? { size: 0, mtime: 0, hash: p.theirs } : state.record?.[key];
      return entry ? [[key, entry]] : [];
    }),
  );
}

/** `compare`, or nothing when a file cannot be read: that must not cost the rest of the record. */
function attemptCompare(state: SyncedState, pairs: Pair[]): Map<Pair, boolean> {
  try {
    return compare(state, pairs);
  } catch {
    return new Map();
  }
}

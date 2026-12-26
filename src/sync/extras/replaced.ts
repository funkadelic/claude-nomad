/**
 * Finds the `.planning` and root files, such as `CLAUDE.md`, whose version from another machine push
 * replaces, and records which versions this machine had. It decides nothing about what is sent, so
 * nothing here may stop a push or pull: what cannot be found out counts as another machine's.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { lexists } from '../../core/fs-presence.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras, type ExtrasTarget } from './core.ts';
import type { ManifestEntry } from '../manifest.ts';
import { parentsOf } from '../remap.mirror.ts';
import { contentOf } from '../synced-decide.ts';
import { blobsEver, sentFromHere } from '../synced-history.ts';
import { recordKey, repoPathOf, syncedRoot, treeFiles } from '../synced-roots.ts';
import { idsOnDisk, type SyncedState } from '../synced-state.ts';

/** One upstream file of an extra, and the local path that goes with it. */
type Pair = { rel: string; repoPath: string; abs: string; theirs: string; isBelowLink: boolean };

/** What is here: the upstream content, another file or link, one that cannot be read, or none. */
type Here = 'same' | 'other' | 'unread' | 'none';

/** `read`, or `fallback` when it fails. */
function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Whether a link is at `path`. One that cannot be looked up is none. */
const isLink = (path: string): boolean => attempt(() => lstatSync(path).isSymbolicLink(), false);

/** The upstream files of one extra, without names that never sync. */
function pairsOf(state: SyncedState, { logical, localRoot, dirname }: ExtrasTarget): Pair[] {
  const repo = `shared/extras/${logical}/${dirname}`;
  const root = syncedRoot(join(localRoot, dirname), repo, extrasDenySet(dirname));
  const links = new Map<string, boolean>();
  const isLinkedDir = (dir: string): boolean => {
    const known = links.get(dir) ?? isLink(join(root.local, dir));
    links.set(dir, known);
    return known;
  };
  return treeFiles(root, state)
    .filter((rel) => !root.isExcluded(rel))
    .map((rel) => {
      const repoPath = repoPathOf(root, rel);
      const abs = join(root.local, rel);
      const isBelowLink = parentsOf(rel).some(isLinkedDir);
      return { rel, repoPath, abs, theirs: state.theirs.get(repoPath)!, isBelowLink };
    });
}

/** Whether the record says that this machine had the upstream version. */
const isKnown = (state: SyncedState, p: Pair): boolean =>
  // `String`, as the record is a file that can be damaged.
  contentOf(String(state.record?.[recordKey(p)]?.hash)) === contentOf(p.theirs);

/** Compare what is here with the upstream versions. Nothing below a link is looked at. */
function compare(state: SyncedState, pairs: Pair[]): Map<Pair, Here> {
  const isSame = (p: Pair, ids: string[] = []): boolean =>
    ids.some((id) => contentOf(id) === contentOf(p.theirs));
  /** One file on its own, so that a failure costs only that one. Asks git nothing. */
  const look = (p: Pair): Here => {
    if (p.isBelowLink) return 'none';
    const ids = attempt(() => idsOnDisk(state, [{ ...p, wanted: [] }])[0], undefined);
    if (ids === undefined) return lexists(p.abs) ? 'unread' : 'none';
    if (ids.length === 0) return 'none';
    return isSame(p, ids) ? 'same' : 'other';
  };
  const here = new Map(pairs.map((p) => [p, look(p)]));
  // Git may store a file with other line endings than it has here.
  const others = pairs.filter((p) => here.get(p) === 'other');
  const wanted = others.map((p) => ({ ...p, wanted: [p.theirs] }));
  const ids = attempt(() => idsOnDisk(state, wanted), []);
  for (const [i, p] of others.entries()) if (isSame(p, ids[i])) here.set(p, 'same');
  return here;
}

/** The local paths of `files` with content that the sync repo once had. None when git cannot tell. */
export function wereSynced(
  state: SyncedState,
  files: { repoPath: string; abs: string }[],
): Set<string> {
  if (files.length === 0) return new Set();
  const paths = files.map(({ repoPath }) => repoPath);
  const past = attempt(() => blobsEver(state.repo, '@{u}', paths, 'shared/extras'), []);
  const found = files.filter(({ repoPath, abs }) => {
    const blobs = past.filter(([path]) => path === repoPath).map(([, blob]) => blob);
    const wanted = blobs.flatMap((blob) => [`100644 ${blob}`, `100755 ${blob}`]);
    const [ids] = attempt(() => idsOnDisk(state, [{ abs, repoPath, wanted }]), [[]]);
    return ids.some((id) => blobs.includes(contentOf(id)!));
  });
  return new Set(found.map(({ abs }) => abs));
}

/** Those of `pairs` that the pull of a sync brings before its push, so that nothing is replaced. */
function takenByPull(state: SyncedState, pairs: Pair[], isRootFile: boolean): Set<Pair> {
  const own = (p: Pair): string => join(state.repo, p.repoPath);
  if (isRootFile) {
    // The pull compares what a link leads to.
    const isEqual = (p: Pair): boolean => readFileSync(own(p)).equals(readFileSync(p.abs));
    return new Set(pairs.filter((p) => attempt(() => isEqual(p), false)));
  }
  // An upstream link takes the place of a link, and of a file without changes of its own.
  const [links, files] = [true, false].map((is) =>
    pairs.filter((p) => isLink(own(p)) && isLink(p.abs) === is),
  );
  const synced = wereSynced(state, files);
  return new Set([...links, ...files.filter((p) => synced.has(p.abs))]);
}

/**
 * Repo paths whose upstream version the copy of `target` replaces although this machine never had
 * it. Call it before the copy, for an extra that is here and not a link to its own synced copy.
 * Without a record of a file, any version this machine did not send counts.
 */
export function replacedExtras(state: SyncedState, target: ExtrasTarget): string[] {
  const isRootFile = target.dirname !== '.planning';
  const unknown = pairsOf(state, target).filter((p) => !isKnown(state, p));
  const here = compare(state, unknown);
  // `.planning` is laid over what is there, but not over a file or link in place of the folder.
  const isGoing = (p: Pair): boolean => {
    if (here.get(p) === 'same') return false;
    if (isRootFile || p.rel === '') return true;
    // Push leaves out a link where the sync repo has something else, see `blockedLinks`.
    return here.get(p) !== 'none' && (!isLink(p.abs) || isLink(join(state.repo, p.repoPath)));
  };
  const going = unknown.filter(isGoing);
  const taken = state.isPulledFirst ? takenByPull(state, going, isRootFile) : new Set<Pair>();
  const paths = going.filter((p) => !taken.has(p)).map(({ repoPath }) => repoPath);
  if (paths.length === 0) return [];
  const folder = `shared/extras/${target.logical}`;
  const sent = attempt(() => sentFromHere(state.repo, paths, folder), new Set<string>());
  return paths.filter((path) => !sent.has(path));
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
  const here = compare(
    state,
    pairs.filter((p) => !isKnown(state, p)),
  );
  return Object.fromEntries(
    pairs.flatMap((p): [string, ManifestEntry][] => {
      const key = recordKey(p);
      const isSame = here.get(p) === 'same';
      const entry = isSame ? { size: 0, mtime: 0, hash: p.theirs } : state.record?.[key];
      return entry ? [[key, entry]] : [];
    }),
  );
}

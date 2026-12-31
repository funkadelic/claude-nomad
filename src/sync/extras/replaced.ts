/**
 * Finds the `.planning` and root files, such as `CLAUDE.md`, whose version from another machine push
 * replaces, and records which versions this machine had. It decides nothing about what is sent, so
 * nothing here may stop a push or pull: what cannot be found out counts as another machine's.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { lexists } from '../../core/fs-presence.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras, type ExtrasTarget } from './core.ts';
import { finderOf, mayBeOneFile, unsharedPlanning } from './planning-private.ts';
import type { ManifestEntry } from '../manifest.ts';
import { looseKey } from '../remap.head.ts';
import { parentsOf } from '../remap.mirror.ts';
import { contentOf } from '../synced-decide.ts';
import { blobsEver, sentFromHere } from '../synced-history.ts';
import {
  isIn,
  recordKey,
  repoPathOf,
  syncedRoot,
  treeFiles,
  type SyncedRoot,
} from '../synced-roots.ts';
import { idsOnDisk, type SyncedState } from '../synced-state.ts';

/** One synced file of an extra, and the local path that goes with it. */
export type Pair = {
  rel: string;
  repoPath: string;
  abs: string;
  /** Its id in the upstream commit, or `''` when that no longer has it. */
  theirs: string;
  isBelowLink: boolean;
};

/** What is here: the upstream content, another file or link, one that cannot be read, or none. */
type Here = 'same' | 'other' | 'unread' | 'none';

/** `read`, or `fallback` when it fails. */
export function attempt<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** Whether a regular file is at `path`. One that cannot be looked up is none. */
export const isFile = (path: string): boolean => attempt(() => lstatSync(path).isFile(), false);

/** Whether a link is at `path`. One that cannot be looked up is none. */
export const isLink = (path: string): boolean =>
  attempt(() => lstatSync(path).isSymbolicLink(), false);

/** One extra as a synced folder. */
export const rootOf = ({ logical, localRoot, dirname }: ExtrasTarget): SyncedRoot =>
  syncedRoot(
    join(localRoot, dirname),
    `shared/extras/${logical}/${dirname}`,
    extrasDenySet(dirname),
  );

/** Pairs for `rels` in one extra, without names that never sync. */
export function toPairs(state: SyncedState, root: SyncedRoot, rels: string[]): Pair[] {
  const links = new Map<string, boolean>();
  const isLinkedDir = (dir: string): boolean => {
    const known = links.get(dir) ?? isLink(join(root.local, dir));
    links.set(dir, known);
    return known;
  };
  return rels
    .filter((rel) => !root.isExcluded(rel))
    .map((rel) => {
      const repoPath = repoPathOf(root, rel);
      const abs = join(root.local, rel);
      const isBelowLink = parentsOf(rel).some(isLinkedDir);
      return { rel, repoPath, abs, theirs: state.theirs.get(repoPath) ?? '', isBelowLink };
    });
}

/** The upstream files of one extra, without names that never sync. */
export function pairsOf(state: SyncedState, target: ExtrasTarget): Pair[] {
  const root = rootOf(target);
  return toPairs(state, root, treeFiles(root, state));
}

/**
 * The files of one extra that the record has and the upstream commit does not. One that is there in
 * another case or accent form was only renamed, if a disk here takes both names for one file. Without
 * the private ones: those stay here, and must not look untouched once they are shared again.
 */
export function gonePairs(state: SyncedState, target: ExtrasTarget): Pair[] {
  const root = rootOf(target);
  const upstream = Map.groupBy(treeFiles(root, state), looseKey);
  const isThere = (rel: string): boolean =>
    (upstream.get(looseKey(rel)) ?? []).some(
      (name) =>
        name === rel ||
        [root.local, join(state.repo, root.repo)].some((dir) =>
          mayBeOneFile(join(dir, rel), join(dir, name)),
        ),
    );
  const keys = Object.keys(state.record ?? {}).filter((key) => isIn(root, key));
  const rels = keys.flatMap((key) => {
    const rel = key
      .split('\0')[0]
      .slice(root.repo.length + 1)
      .replaceAll('/', sep);
    const abs = join(root.local, rel);
    // Anybody can edit the record, so its path counts only as nomad writes it, without `..`.
    const isPlain =
      (rel !== '' || target.dirname !== '.planning') && relative(root.local, abs) === rel;
    const isOwn = isPlain && key === recordKey({ repoPath: repoPathOf(root, rel), abs });
    return isOwn && !isThere(rel) ? [rel] : [];
  });
  if (rels.length === 0 || target.dirname !== '.planning') return toPairs(state, root, rels);
  // A folder that cannot be read tells nothing about what is private, so nothing in it goes.
  const hidden = attempt(() => unsharedPlanning(root, state), undefined);
  if (hidden === undefined) return [];
  const isHidden = finderOf(new Set([...hidden].map((rel) => join(root.local, rel))));
  return toPairs(state, root, rels).filter(({ abs }) => !isHidden(abs));
}

/** Whether the record says that this machine had the upstream version. */
export const isKnown = (state: SyncedState, p: Pair): boolean =>
  // `String`, as the record is a file that can be damaged.
  contentOf(String(state.record?.[recordKey(p)]?.hash)) === contentOf(p.theirs);

/**
 * Compare what is here with the upstream versions. Nothing below a link is looked at.
 *
 * @param idOf - The version to compare with instead.
 */
export function compare<T extends Pair>(
  state: SyncedState,
  pairs: T[],
  idOf: (p: T) => string = (p) => p.theirs,
): Map<T, Here> {
  const isSame = (p: T, ids: string[] = []): boolean =>
    ids.some((id) => contentOf(id) === contentOf(idOf(p)));
  /** One file on its own, so that a failure costs only that one. Asks git nothing. */
  const look = (p: T): Here => {
    if (p.isBelowLink) return 'none';
    const ids = attempt(() => idsOnDisk(state, [{ ...p, wanted: [] }])[0], undefined);
    if (ids === undefined) return lexists(p.abs) ? 'unread' : 'none';
    if (ids.length === 0) return 'none';
    return isSame(p, ids) ? 'same' : 'other';
  };
  const here = new Map(pairs.map((p) => [p, look(p)]));
  // Git may store a file with other line endings than it has here.
  const others = pairs.filter((p) => here.get(p) === 'other');
  const wanted = others.map((p) => ({ ...p, wanted: [idOf(p)] }));
  const ids = attempt(() => idsOnDisk(state, wanted), []);
  for (const [i, p] of others.entries()) if (isSame(p, ids[i])) here.set(p, 'same');
  return here;
}

/**
 * The local paths of `files` with content that the sync repo once had. None when git cannot tell.
 *
 * @param folder - See `blobsEver`.
 * @param more - More content that counts, as pairs of repo path and blob.
 */
export function wereSynced(
  state: SyncedState,
  files: { repoPath: string; abs: string }[],
  folder = 'shared/extras',
  more: [string, string][] = [],
): Set<string> {
  if (files.length === 0) return new Set();
  const paths = files.map(({ repoPath }) => repoPath);
  const ever = attempt(() => blobsEver(state.repo, '@{u}', paths, folder), []);
  const past = new Map<string, Set<string>>();
  for (const [path, blob] of [...ever, ...more]) {
    past.set(path, (past.get(path) ?? new Set()).add(blob));
  }
  const asked = files.map(({ repoPath, abs }) => {
    const blobs = [...(past.get(repoPath) ?? [])];
    return { abs, repoPath, wanted: blobs.flatMap((b) => [`100644 ${b}`, `100755 ${b}`]) };
  });
  // All at once, as each call can start git. One by one if a file cannot be read.
  const ids =
    attempt(() => idsOnDisk(state, asked), undefined) ??
    asked.map((file) => attempt(() => idsOnDisk(state, [file])[0], []));
  const isPast = (id: string, repoPath: string): boolean =>
    past.get(repoPath)?.has(contentOf(id)!) === true;
  const found = files.filter(({ repoPath }, i) => ids[i].some((id) => isPast(id, repoPath)));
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
 *
 * @param left - Repo paths that the copy leaves out.
 */
export function replacedExtras(
  state: SyncedState,
  target: ExtrasTarget,
  left: ReadonlySet<string> = new Set(),
): string[] {
  const isRootFile = target.dirname !== '.planning';
  const unknown = pairsOf(state, target).filter((p) => !isKnown(state, p) && !left.has(p.repoPath));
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

/** The extras of this machine whose record entries are kept here: all but `.claude`. */
function recordedTargets(): ExtrasTarget[] {
  const extras = loadValidatedExtras({});
  const targets = extras === null ? [] : [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })];
  return targets.filter(({ dirname }) => dirname !== '.claude');
}

/**
 * Record entries for the `.planning` and root files: the upstream version where the file here is the
 * same, otherwise the one it was the same as before. So a version that a pull did not take is not
 * recorded. A file that only the upstream commit lost keeps its entry too.
 */
export function extrasEntries(state: SyncedState): Record<string, ManifestEntry> {
  const files = recordedTargets();
  const pairs = files.flatMap((t) => pairsOf(state, t));
  const gone = files.flatMap((t) => gonePairs(state, t)).filter((p) => isFile(p.abs));
  const here = compare(
    state,
    pairs.filter((p) => !isKnown(state, p)),
  );
  return Object.fromEntries(
    [...pairs, ...gone].flatMap((p): [string, ManifestEntry][] => {
      const key = recordKey(p);
      const isSame = here.get(p) === 'same';
      const entry = isSame ? { size: 0, mtime: 0, hash: p.theirs } : state.record?.[key];
      return entry ? [[key, entry]] : [];
    }),
  );
}

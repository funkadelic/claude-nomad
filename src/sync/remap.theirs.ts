/**
 * Decides which session files push must not take from other machines without a word: files that
 * changed in the sync repo since this machine last had them.
 */

import { cpSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { lexists } from '../core/fs-presence.ts';
import { gitCaptureRaw } from '../core/utils.ts';
import { hashFile, knownFiles, type Manifest } from './manifest.ts';
import { isGrownEntry } from './remap.grown.ts';
import {
  checkoutTo,
  isOneFile,
  looseKey,
  upstreamReader,
  type MatchesUpstream,
} from './remap.head.ts';
import { linkToSend, obstruction, refreshTime } from './remap.selective.ts';
import { isOversize } from './remap.size.ts';
import { blobsEver } from './synced-history.ts';
import { orStop, type SyncedState } from './synced-state.ts';

/** The upstream commit as of this machine's last finished pull or push. */
export const SYNCED_REF = 'refs/nomad/synced';

/** What one push compares its session files with. */
export type Theirs = {
  repo: string;
  /** Git blobs of the upstream commit's session files, by repo path. */
  sessions: SyncedState['sessions'];
  /** Files of the manifest, by absolute local path. */
  record: Manifest['files'];
  /** Every folder that has files upstream. */
  folders: Set<string>;
  /** Upstream paths by a key that ignores how a name is spelled. */
  loose: Map<string, string>;
  matchesUpstream: MatchesUpstream;
  merged: SyncedState['merged'];
  /** Holds upstream copies of files whose copy in the sync repo folder is not the upstream one. */
  tmp?: string;
};

/** Every folder above a repo path, the nearest last. */
const foldersOf = (path: string): string[] =>
  path.split('/').map((_, i, names) => names.slice(0, i).join('/'));

/** Read what the other machines have. Call `closeTheirs` when done. */
export function openTheirs(
  { repo, sessions, merged }: SyncedState,
  old: Manifest | null = null,
): Theirs {
  const paths = [...sessions.keys()];
  return {
    repo,
    sessions,
    record: knownFiles(old),
    folders: new Set(paths.flatMap(foldersOf)),
    loose: new Map(paths.map((path) => [looseKey(path), path])),
    matchesUpstream: upstreamReader(repo),
    merged,
  };
}

/** Remove the temporary copies. */
export function closeTheirs({ tmp }: Theirs): void {
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
}

/** What push does with the files of one project that changed upstream. */
export type Judged = {
  /** Older local files that are not sent, by path in the project folder, with their git blob if known. */
  keep: Map<string, string | undefined>;
  /** Those of `keep` that are over the size cap. */
  tooBig: Set<string>;
  /** Those of `keep` that a pull leaves alone, with the repo path that is another kind here. */
  clashes: Map<string, string>;
  /** Repo paths of files deleted here that stay in the sync repo, by path in the project folder. */
  spared: Map<string, string>;
  /** Upstream versions that this machine's replace: repo path of each, and of the file that does. */
  replaced: Map<string, string>;
  /** Repo paths that must hold the upstream version after the push. */
  stay: Set<string>;
};

/** A local file, or one that is gone here, and the upstream files it would replace. */
type Open = { rel: string; src: string; path: string; theirs: string[] };

/** The upstream files a local file at `path` takes the place of: its own, or ones of another kind. */
function theirsAt({ repo, sessions, folders, loose }: Theirs, path: string): string[] {
  if (sessions.has(path)) return [path];
  if (folders.has(path)) return [...sessions.keys()].filter((p) => p.startsWith(`${path}/`));
  const above = foldersOf(path).filter((dir) => sessions.has(dir));
  if (above.length > 0) return above;
  // On a disk that ignores case, one file answers to both spellings.
  const other = loose.get(looseKey(path));
  return other !== undefined && isOneFile(join(repo, path), join(repo, other)) ? [other] : [];
}

/** Copy to the temp folder the upstream version of each path whose repo file is not that version. */
function loadTheirs(t: Theirs, paths: string[]): void {
  const same = t.matchesUpstream(t.repo, paths);
  const missing = paths.filter((path) => !same.has(path) && !isLoaded(t, path));
  if (missing.length === 0) return;
  t.tmp ??= mkdtempSync(join(tmpdir(), 'nomad-theirs-'));
  checkoutTo(t.repo, '@{u}', [...new Set(missing)], t.tmp);
}

/** Whether `path` is already in the temp folder. */
const isLoaded = ({ tmp }: Theirs, path: string): boolean =>
  tmp !== undefined && lstatSync(join(tmp, path), { throwIfNoEntry: false }) !== undefined;

/** A file with the upstream content of `path`. Load it first. */
const theirFile = (t: Theirs, path: string): string =>
  join(isLoaded(t, path) ? t.tmp! : t.repo, path);

/** Whether the upstream version of `path` is what was last in sync with `src`. */
function isBase(t: Theirs, src: string, path: string): boolean {
  // `?.` as the record is a file that can be damaged.
  const base = t.record[src];
  if (base?.blob !== undefined) return base.blob === t.sessions.get(path);
  // Written by an older nomad, which only recorded what this machine sent.
  const file = theirFile(t, path);
  return base !== undefined && lstatSync(file).isFile() && hashFile(file) === base.hash;
}

/**
 * Git blobs of files, by path.
 *
 * @param root - The project folder of local files: a link counts as the one push would send.
 */
export function blobsHere(repo: string, paths: string[], root?: string): Map<string, string> {
  const ask = (args: string[], input: string): string[] =>
    orStop(repo, () => gitCaptureRaw(['hash-object', ...args], repo, undefined, input)).split('\n');
  const blobs = new Map<string, string>();
  const files = paths.filter((src) => lstatSync(src).isFile());
  for (const src of paths.filter((path) => lstatSync(path).isSymbolicLink())) {
    const target = root === undefined ? readlinkSync(src) : linkToSend(src, root);
    blobs.set(src, ask(['--stdin'], target)[0]);
  }
  if (files.length === 0) return blobs;
  // Git reads a quoted line with escapes, so any name fits on one.
  const quote = (name: string): string => {
    const escaped = name.replaceAll(/["\\]/g, String.raw`\$&`).replaceAll('\n', String.raw`\n`);
    return `"${escaped}"\n`;
  };
  const ids = ask(['--stdin-paths'], files.map(quote).join(''));
  files.forEach((src, i) => blobs.set(src, ids[i]));
  return blobs;
}

/** Git blob of the sync repo's file at a repo path, or `undefined` when there is none. */
export function blobInRepo(repo: string, path: string): string | undefined {
  const file = join(repo, path);
  return lexists(file) ? blobsHere(repo, [file]).get(file) : undefined;
}

/**
 * Whether the local transcript `src` is still what was last in sync here, and another version took
 * its place at `path` since. `false` when git cannot tell, or upstream never had the local one.
 *
 * @param base - Git blob that was last in sync here, if known.
 */
export function isSuperseded(
  repo: string,
  path: string,
  src: string,
  base: string | undefined,
): boolean {
  if (base === undefined) return false;
  try {
    const before = statSync(src);
    if (blobsHere(repo, [src]).get(src) !== base) return false;
    const past = blobsEver(repo, '@{u}', [path], 'shared/projects');
    // Lines can come in while git reads.
    const { size, mtimeMs } = statSync(src);
    const isStill = size === before.size && mtimeMs === before.mtimeMs;
    return isStill && past.some(([, blob]) => blob === base);
  } catch {
    return false;
  }
}

/** What tells an old copy from a change made here. */
type Past = {
  /** Whether a pull may have brought `blob` since the last one that finished. */
  isRecent: (path: string, blob: string) => boolean;
  /** Whether the upstream branch ever had `blob` at `path`. */
  wasSynced: (path: string, blob: string) => boolean;
};

/** Look up the past of `paths`, each part on first use. */
function pastOf(repo: string, logical: string, paths: string[]): Past {
  const lookup = (range: () => string | undefined): Past['isRecent'] => {
    let known: Set<string> | undefined;
    return (path, blob) => {
      if (known === undefined) {
        const commits = range();
        const pairs = commits ? blobsEver(repo, commits, paths, `shared/projects/${logical}`) : [];
        known = new Set(pairs.map((pair) => pair.join(' ')));
      }
      return known.has(`${path} ${blob}`);
    };
  };
  return {
    // A new clone of the sync repo has no such commit; then no pull stopped in it either.
    isRecent: lookup(() => (isCommit(repo, SYNCED_REF) ? `${SYNCED_REF}..@{u}` : undefined)),
    wasSynced: lookup(() => '@{u}'),
  };
}

/** Whether `ref` names a commit the repo has. */
function isCommit(repo: string, ref: string): boolean {
  try {
    gitCaptureRaw(['rev-parse', '--verify', '-q', `${ref}^{commit}`], repo);
    return true;
  } catch {
    return false;
  }
}

/** Whether the local file is the one that was last in sync here, and not a change made here. */
function isOldCopy(t: Theirs, { src, path, theirs }: Open, blob: string, past: Past): boolean {
  const base = t.record[src];
  if (blob === base?.redacted) return true;
  if (base?.blob !== undefined) return blob === base.blob || past.isRecent(path, blob);
  if (past.wasSynced(path, blob)) return true;
  const { size } = lstatSync(src);
  if (size === base?.size && hashFile(src) === base.hash) return true;
  // No record can tell. A shorter transcript was cut here if it was longer at the last push.
  const isCut = size < (base?.size ?? 0);
  return !isCut && theirs[0] === path && isGrownEntry(src, theirFile(t, path));
}

/** Decide one local file whose upstream version came from another machine. */
function decide(t: Theirs, o: Open, blob: string, past: Past): 'keep' | 'replace' | 'send' {
  if (t.merged?.has(o.path) === true) return 'keep';
  const [first] = o.theirs;
  const isSamePlace = looseKey(first) === looseKey(o.path);
  if (isSamePlace && blob === t.sessions.get(first)) return 'send';
  if (isOldCopy(t, o, blob, past)) return 'keep';
  return isSamePlace && isGrownEntry(theirFile(t, first), o.src) ? 'send' : 'replace';
}

/**
 * The repo path at or above a local file that is another kind here (file, folder or link), if any.
 * A link here is none, as a pull replaces it.
 */
function clashOf(t: Theirs, { src, path, theirs: [first] }: Open): string | undefined {
  const place = path.startsWith(`${first}/`) ? first : path;
  const here = src.slice(0, src.length - (path.length - place.length));
  if (lstatSync(here).isSymbolicLink()) return undefined;
  const isSameKind =
    looseKey(first) === looseKey(path) && !lstatSync(theirFile(t, first)).isSymbolicLink();
  return isSameKind ? undefined : place;
}

/** The files of `rels` and `gone` whose upstream version is not what was last in sync here. */
function openFiles(
  t: Theirs,
  logical: string,
  localDir: string,
  { rels, gone }: { rels: string[]; gone: string[] },
): { changed: Open[]; deleted: Open[] } {
  const root = `shared/projects/${logical}/`;
  const srcOf = (o: Open, p: string): string =>
    looseKey(p) === looseKey(o.path) ? o.src : join(localDir, p.slice(root.length));
  const open = (rel: string): Open => {
    const path = root + rel.split(sep).join('/');
    return { rel, src: join(localDir, rel), path, theirs: theirsAt(t, path) };
  };
  const all = rels.map(open);
  const goneToo = gone.map(open).filter((o) => o.theirs[0] === o.path);
  const isInSync = (o: Open, p: string): boolean =>
    t.record[srcOf(o, p)]?.blob === t.sessions.get(p);
  loadTheirs(
    t,
    [...all, ...goneToo].flatMap((o) => o.theirs.filter((p) => !isInSync(o, p))),
  );
  const news = (open: Open[]): Open[] =>
    open
      .map((o) => ({ ...o, theirs: o.theirs.filter((p) => !isBase(t, srcOf(o, p), p)) }))
      .filter((o) => o.theirs.length > 0);
  return { changed: news(all), deleted: news(goneToo) };
}

/**
 * Compare one project's files with the upstream commit and with what was last in sync here (the
 * manifest). Upstream files that are still what was last in sync are not looked at.
 *
 * - A local file that is still what was last in sync, or over the size cap, is not sent.
 * - A local file with only lines added to the upstream version is sent.
 * - Any other is sent too, and the upstream version is reported as replaced.
 * - A file deleted here stays upstream.
 *
 * @param files.rels - Local files push looks at, relative to `localDir`.
 * @param files.gone - Files deleted here, relative to `localDir`.
 */
export function judgeProject(
  t: Theirs,
  logical: string,
  localDir: string,
  files: { rels: string[]; gone: string[] },
): Judged {
  const judged: Judged = {
    keep: new Map(),
    tooBig: new Set(),
    clashes: new Map(),
    spared: new Map(),
    replaced: new Map(),
    stay: new Set(),
  };
  if (t.sessions.size === 0) return judged;
  const { changed, deleted } = openFiles(t, logical, localDir, files);
  const [big, rest] = [true, false].map((is) => changed.filter((o) => isOversize(o.src) === is));
  for (const o of big) {
    judged.keep.set(o.rel, undefined);
    judged.tooBig.add(o.rel);
    for (const p of o.theirs) judged.stay.add(p);
  }
  const blobs = blobsHere(
    t.repo,
    rest.map((o) => o.src),
    localDir,
  );
  const past = pastOf(
    t.repo,
    logical,
    rest.map((o) => o.path),
  );
  for (const o of rest) {
    const blob = blobs.get(o.src)!;
    const verdict = decide(t, o, blob, past);
    if (verdict === 'send') continue;
    if (verdict === 'keep') {
      judged.keep.set(o.rel, blob);
      const clash = clashOf(t, o);
      if (clash !== undefined) judged.clashes.set(o.rel, clash);
      o.theirs.forEach((p) => judged.stay.add(p));
    } else o.theirs.forEach((p) => judged.replaced.set(p, o.path));
  }
  for (const { rel, path } of deleted.filter((o) => !judged.replaced.has(o.path))) {
    judged.spared.set(rel, path);
    judged.stay.add(path);
  }
  return judged;
}

/** Give the repo files that stay their upstream content, where a stopped push left another. */
export function putBack(t: Theirs, repoDst: string, { stay }: Judged): void {
  for (const path of [...stay].filter((p) => isLoaded(t, p))) {
    const dst = join(t.repo, path);
    rmSync(obstruction(repoDst, dst) ?? dst, { recursive: true, force: true });
    mkdirSync(dirname(dst), { recursive: true });
    cpSync(theirFile(t, path), dst, { verbatimSymlinks: true });
    refreshTime(dst);
  }
}

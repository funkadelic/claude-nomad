/**
 * Decides which session files push must not take from other machines without a word: files that
 * changed in the sync repo since this machine last had them.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { HOST, type PathMap } from '../core/config.ts';
import { gitCaptureRaw } from '../core/utils.ts';
import { hashFile, type Manifest } from './manifest.ts';
import { isGrownEntry } from './remap.grown.ts';
import { checkoutTo, looseKey, upstreamReader, type MatchesUpstream } from './remap.head.ts';
import { obstruction } from './remap.selective.ts';
import { isOversize } from './remap.size.ts';
import { blobsEver } from './synced-history.ts';
import { orStop, type SyncedState } from './synced-state.ts';

/** The upstream commit this machine's sessions were last pulled from, and its path-map.json then. */
const PULLED = 'refs/nomad/pulled';
const PULLED_MAP = 'refs/nomad/pulled-map';

/** Remember in the sync repo's own git data what a finished pull brought here. */
export function recordPulled(repo: string): void {
  // Without its own .git, git would write to a repo further up.
  if (!existsSync(join(repo, '.git'))) return;
  const git = (...args: string[]): string => gitCaptureRaw(args, repo).trim();
  try {
    git('update-ref', PULLED_MAP, git('hash-object', '-w', '--', 'path-map.json'));
    git('update-ref', PULLED, git('merge-base', 'HEAD', '@{u}'));
  } catch {
    // An older record or none only makes push take more files for another machine's.
  }
}

/** What changed upstream since the last pull. */
type Pulled = {
  /** Git blob each changed file had at that pull, by repo path. */
  since: Map<string, string>;
  projects: PathMap['projects'];
};

/** Read what `recordPulled` wrote; `undefined` without a usable record. */
function readPulled(repo: string): Pulled | undefined {
  try {
    const map = JSON.parse(gitCaptureRaw(['cat-file', 'blob', PULLED_MAP], repo)) as PathMap;
    const diff = ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-abbrev'];
    const out = gitCaptureRaw([...diff, PULLED, '@{u}', '--', 'shared/projects'], repo);
    // Two fields per change: `:<old mode> <new mode> <old blob> <new blob> <status>`, then the path.
    const fields = out.split('\0');
    const since = new Map<string, string>();
    for (let i = 0; i + 1 < fields.length; i += 2)
      since.set(fields[i + 1], fields[i].split(' ')[2]);
    return { since, projects: map.projects };
  } catch {
    return undefined;
  }
}

/** What one push compares its session files with. */
export type Theirs = {
  repo: string;
  map: PathMap;
  /** Git blobs of the upstream commit's session files, by repo path. */
  sessions: SyncedState['sessions'];
  /** Files of the last push's manifest, by absolute local path. */
  record: Manifest['files'];
  pulled: Pulled | undefined;
  /** Every folder that has files upstream. */
  folders: Set<string>;
  /** Upstream paths by a key that ignores how a name is spelled. */
  loose: Map<string, string>;
  matchesUpstream: MatchesUpstream;
  /** Holds upstream copies of files whose copy in the sync repo folder is not the upstream one. */
  tmp?: string;
};

/** Every folder above a repo path, the nearest last. */
const foldersOf = (path: string): string[] =>
  path.split('/').map((_, i, names) => names.slice(0, i).join('/'));

/** Read what the other machines have. Call `closeTheirs` when done. */
export function openTheirs(
  { repo, sessions }: SyncedState,
  map: PathMap,
  record: Manifest['files'] = {},
): Theirs {
  const paths = [...sessions.keys()];
  return {
    repo,
    map,
    sessions,
    record,
    pulled: paths.length === 0 ? undefined : readPulled(repo),
    folders: new Set(paths.flatMap(foldersOf)),
    loose: new Map(paths.map((path) => [looseKey(path), path])),
    matchesUpstream: upstreamReader(repo),
  };
}

/** Remove the temporary copies. */
export function closeTheirs({ tmp }: Theirs): void {
  if (tmp !== undefined) rmSync(tmp, { recursive: true, force: true });
}

/** What push does with the files of one project that changed upstream. */
export type Judged = {
  /** Local files that are not sent, relative to the project folder. */
  keep: Set<string>;
  /** Repo paths of files deleted here that stay in the sync repo, by path in the project folder. */
  spared: Map<string, string>;
  /** Repo paths of upstream versions that this machine's replace. */
  replaced: Set<string>;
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
  return other !== undefined && existsSync(join(repo, path)) ? [other] : [];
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

/** Whether the upstream version of `path` is the one this machine sent for `src` at its last push. */
function isOurs(t: Theirs, src: string, path: string): boolean {
  const sent = t.record[src];
  const file = theirFile(t, path);
  const st = lstatSync(file);
  // `?.` as the record is a file that can be damaged.
  return st.isFile() && st.size === sent?.size && hashFile(file) === sent.hash;
}

/** Git blobs of local files, by path. Links and other non-files are left out. */
function blobsHere(repo: string, open: Open[]): Map<string, string> {
  const files = open.map(({ src }) => src).filter((src) => lstatSync(src).isFile());
  if (files.length === 0) return new Map();
  // Git reads a quoted line with escapes, so any name fits on one.
  const quote = (name: string): string => {
    const escaped = name.replaceAll(/["\\]/g, String.raw`\$&`).replaceAll('\n', String.raw`\n`);
    return `"${escaped}"\n`;
  };
  const input = files.map(quote).join('');
  const out = orStop(repo, () => gitCaptureRaw(['hash-object', '--stdin-paths'], repo, undefined, input));
  const blobs = out.split('\n');
  return new Map(files.map((f, i) => [f, blobs[i]]));
}

/** Decide one local file whose upstream version came from another machine. */
function decide(
  t: Theirs,
  { src, path, theirs }: Open,
  blob: string | undefined,
  wasSynced: (path: string, blob: string) => boolean,
): 'keep' | 'replace' | 'send' {
  const [first] = theirs;
  const isFlip = first !== path && looseKey(first) !== looseKey(path);
  if (!isFlip && blob === t.sessions.get(first)) return 'send';
  // Smaller than at the last push, and not because a pull brought a smaller one: it was cut here.
  const isCut =
    lstatSync(src).size < (t.record[src]?.size ?? 0) && blob !== t.pulled?.since.get(first);
  const isStart = !isFlip && isGrownEntry(src, theirFile(t, first));
  if (!isCut && (isStart || (blob !== undefined && wasSynced(path, blob)))) return 'keep';
  return !isFlip && isGrownEntry(theirFile(t, first), src) ? 'send' : 'replace';
}

/** A lookup of which content the upstream branch ever had at `open` paths, read on first use. */
function historyOf(repo: string, open: Open[]): (path: string, blob: string) => boolean {
  let history: Set<string> | undefined;
  return (path, blob) => {
    const paths = open.map((o) => o.path);
    history ??= new Set(blobsEver(repo, paths, 'shared/projects').map((pair) => pair.join(' ')));
    return history.has(`${path} ${blob}`);
  };
}

/** The files of `rels` that would replace upstream ones this machine neither pulled nor sent. */
function openFiles(
  t: Theirs,
  logical: string,
  localDir: string,
  { rels, gone }: { rels: string[]; gone: string[] },
): { changed: Open[]; deleted: Open[] } {
  const root = `shared/projects/${logical}/`;
  const wasPulled = t.pulled?.projects?.[logical]?.[HOST] === t.map.projects[logical][HOST];
  const open = (rel: string): Open => {
    const path = root + rel.split(sep).join('/');
    const theirs = theirsAt(t, path).filter((p) => !wasPulled || t.pulled!.since.has(p));
    return { rel, src: join(localDir, rel), path, theirs };
  };
  const isOpen = ({ theirs }: Open): boolean => theirs.length > 0;
  const changed = rels.map(open).filter(isOpen);
  const deleted = gone.map(open).filter((o) => o.theirs[0] === o.path);
  loadTheirs(
    t,
    [...changed, ...deleted].flatMap((o) => o.theirs),
  );
  const srcOf = (o: Open, p: string): string =>
    looseKey(p) === looseKey(o.path) ? o.src : join(localDir, p.slice(root.length));
  const isNotOurs = (o: Open): Open => ({
    ...o,
    theirs: o.theirs.filter((p) => !isOurs(t, srcOf(o, p), p)),
  });
  return {
    changed: changed.map(isNotOurs).filter(isOpen),
    deleted: deleted.map(isNotOurs).filter(isOpen),
  };
}

/**
 * Compare one project's files with the upstream commit. Only files that changed there since this
 * machine last pulled or sent them are read.
 *
 * - A local file with content that was synced before, or that is only the beginning of the upstream
 *   version, is kept back. So is one over the size cap.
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
    keep: new Set(),
    spared: new Map(),
    replaced: new Set(),
    stay: new Set(),
  };
  if (t.sessions.size === 0) return judged;
  const { changed, deleted } = openFiles(t, logical, localDir, files);
  const blobs = blobsHere(t.repo, changed);
  const wasSynced = historyOf(t.repo, changed);
  for (const o of changed) {
    const verdict = isOversize(o.src) ? 'keep' : decide(t, o, blobs.get(o.src), wasSynced);
    if (verdict === 'send') continue;
    if (verdict === 'keep') judged.keep.add(o.rel);
    for (const p of o.theirs) judged[verdict === 'keep' ? 'stay' : 'replaced'].add(p);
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
  }
}

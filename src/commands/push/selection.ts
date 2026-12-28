import { existsSync, readlinkSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, sep } from 'node:path';

import { claudeHome, HOST, repoHome, type PathMap } from '../../core/config.ts';
import { lexists } from '../../core/fs-presence.ts';
import {
  buildManifest,
  diffManifest,
  enumerateSourceFiles,
  hashFile,
  knownFiles,
  type Manifest,
  type ManifestDiff,
  type ManifestEntry,
  shouldFullRescan,
} from './manifest.ts';
import { encodePath, readPathMap } from '../../core/utils.json.ts';
import { warn } from '../../core/utils.ts';
import { isBehind, isIgnoreFile, isOneFile, looseKey } from '../../sync/remap.head.ts';
import { ownLinks } from '../../sync/remap.linked.ts';
import { neverSent, staleCopies } from '../../sync/remap.own.ts';
import { linkToSend } from '../../sync/remap.selective.ts';
import { isDeadLink } from '../../sync/remap.size.ts';
import { nameList } from '../../sync/synced-report.ts';
import { orStop, wouldHold } from '../held-files.ts';
import { trackedFiles } from '../local-copies.ts';

/**
 * Whether to name the link `src` of the project folder `localDir`, which push does not follow: not
 * one in a circle, as push lists its files elsewhere, nor when the sync repo has the same link. At
 * the top, a name without an extension may be a folder, but push never sends a file like `x.lock`.
 */
function isWorthNaming(src: string, localDir: string, logical: string): boolean {
  if (!isDeadLink(src)) return false;
  const there = join(repoHome(), 'shared', 'projects', logical, relative(localDir, src));
  try {
    if (readlinkSync(there) === linkToSend(src, localDir)) return false;
  } catch {
    // No link there.
  }
  return dirname(src) !== localDir || ['', '.jsonl'].includes(extname(src)) || lexists(there);
}

/** Name the links push does not send because it cannot follow them. */
function reportDead(links: string[]): void {
  if (links.length === 0) return;
  warn(
    `push does not send ${links.length} session ${links.length === 1 ? 'link' : 'links'}: ${nameList(links)}. ` +
      'A link here leads nowhere, or to a folder that it is in. The sync repo keeps what it has in that place. ' +
      'Fix the link, or put back what it leads to. Or run `nomad pull`: if the sync repo has a file or folder in that place, it replaces the link here.',
  );
}

/**
 * Enumerate all source files across every project in the path-map that has a
 * local directory for this host. Returns a map from absolute source path to
 * current `{size, mtime}` metadata, matching the predicate used by
 * `copyDirJsonlOnly`. An absent or inaccessible project directory is silently
 * skipped.
 *
 * @param map - Parsed path-map, or `null` when `path-map.json` is absent.
 * @returns Map from absolute path to `{size, mtime}`, the project folders found with the name of each
 *   project, the links push cannot follow, and those to their own synced copy, whose files are not
 *   in the map.
 */
function buildCurrentMap(map: PathMap | null): {
  current: Record<string, { size: number; mtime: number }>;
  dirs: Map<string, string>;
  dead: string[];
  linked: string[];
} {
  const current: Record<string, { size: number; mtime: number }> = {};
  const dirs = new Map<string, string>();
  const dead: string[] = [];
  const linked: string[] = [];
  const unsent: string[] = [];
  if (map === null) return { current, dirs, dead, linked };
  const claude = claudeHome();
  for (const [logical, hostMap] of Object.entries(map.projects)) {
    const localPath = hostMap[HOST];
    if (!localPath) continue;
    // Session transcripts live at ~/.claude/projects/<encodePath(localPath)>/,
    // not at localPath itself. Mirror the same join that remapPush uses.
    const localDir = join(claude, 'projects', encodePath(localPath));
    if (!existsSync(localDir)) continue;
    dirs.set(localDir, logical);
    const deadHere: string[] = [];
    const files = enumerateSourceFiles(localDir, deadHere);
    const repoDst = join(repoHome(), 'shared', 'projects', logical);
    const own = ownLinks(localDir, repoDst).map((rel) => join(localDir, rel));
    linked.push(...own);
    for (const f of files.filter((path) => !isBehind(path, own))) {
      const st = statSync(f);
      current[f] = { size: st.size, mtime: st.mtimeMs };
    }
    dead.push(...deadHere);
    unsent.push(...deadHere.filter((src) => isWorthNaming(src, localDir, logical)));
  }
  reportDead(unsent);
  return { current, dirs, dead, linked };
}

/** Loose keys of the session files here for which git has two names, by local path. */
function twinKeys(dirs: Map<string, string>): Set<string> {
  const [seen, twins] = [new Set<string>(), new Set<string>()];
  const repo = repoHome();
  const tracked = orStop(repo, () => trackedFiles(repo));
  for (const [dir, logical] of dirs) {
    const above = `shared/projects/${logical}/`;
    for (const path of tracked) {
      if (!path.startsWith(above)) continue;
      const key = looseKey(join(dir, path.slice(above.length)));
      if (seen.has(key)) twins.add(key);
      seen.add(key);
    }
  }
  return twins;
}

/**
 * Compute the manifest-driven selection for the current push. Enumerates all
 * source files reachable from the path-map, determines whether a full rescan
 * is needed (cold start, scanner version change, config change, or
 * `--full-scan`), and returns the selection (changed and deleted file sets)
 * plus the new manifest ready to persist after a successful push.
 *
 * Changed files are hashed via a shared cache so the hash thunk called inside
 * `diffManifest` and the entry written into the manifest are computed at most
 * once per file. Unchanged files reuse the prior entry hash.
 *
 * @param map - Parsed path-map, or `null` when `path-map.json` is absent.
 * @param old - Previous manifest, or `null` on cold start.
 * @param scannerVersion - Current scanner version from `probeGitleaks()`.
 * @param configHash - Current config identity from `computeConfigHash()`.
 * @param fullScan - `true` when `--full-scan` was passed.
 * @returns `{ selection, deleted, newManifest, isLinked, unsent }` ready for remapPush and
 *   writeManifest. `isLinked` tells the files behind a link to their own synced copy. `unsent` lists
 *   files this push leaves out although no rule hides them (`neverSent`).
 *   `deleted` lists the paths `old` has and this machine no
 *   longer has, full rescan or not, but for those files, one only spelled in another case now, and each
 *   `.gitignore`;
 *   `undefined` when there is no `old`. When none of the recorded
 *   files is left in any project, `deleted` is empty and `lost` counts them: something other than
 *   the user may have removed them.
 */
function computePushSelection(
  map: PathMap | null,
  old: Manifest | null,
  scannerVersion: string,
  configHash: string,
  fullScan: boolean,
): {
  selection: ManifestDiff | undefined;
  deleted: string[] | undefined;
  lost: number;
  newManifest: Manifest;
  isLinked: (key: string) => boolean;
  unsent: ReturnType<typeof neverSent>['open'];
} {
  const { current, dirs, dead, linked } = buildCurrentMap(map);
  /** Whether the file is the synced copy itself. It gets no entry, so it never counts as deleted here. */
  const isLinked = (key: string): boolean => isBehind(key, linked);
  /**
   * Whether nobody can tell if a missing file was deleted: a dead link hides it, or it is a
   * `.gitignore`, which can be lost with its folder. Its files would be sent if that counted as deleted.
   */
  const isUnclear = (key: string): boolean =>
    !(key in current) &&
    (isIgnoreFile(key) || dead.some((link) => key === link || key.startsWith(`${link}${sep}`)));
  let twins: Set<string> | undefined;
  const loose = new Map(Object.keys(current).map((key) => [looseKey(key), key]));
  /** Whether the file is still here with another spelling, as a pull leaves it on a disk that ignores case. */
  const isRespelled = (key: string): boolean => {
    const other = loose.get(looseKey(key));
    if (other === undefined || !isOneFile(key, other)) return false;
    // With both names in git, the content here would replace that of the other file.
    twins ??= twinKeys(dirs);
    return !twins.has(looseKey(key));
  };
  const known = knownFiles(old);
  const projects = join(repoHome(), 'shared', 'projects');
  /** The name a local file has now. On a disk that ignores case, its copy can have another one. */
  const nameOf = (key: string): string => {
    const other = key in current ? key : loose.get(looseKey(key));
    return other !== undefined && isOneFile(key, other) ? other : '';
  };
  for (const key of staleCopies(repoHome(), projects, dirs, known, nameOf)) {
    known[key] = { ...known[key], size: -1 };
  }
  const fullRescan = shouldFullRescan(old, scannerVersion, configHash, fullScan);
  const { hidden, open } = neverSent(repoHome(), dirs, Object.keys(current), known);
  // The list keeps a held one private, so a new copy is safe there too, and push then names it.
  const held = new Set(
    wouldHold(
      repoHome(),
      open.map(({ path }) => path),
    ),
  );
  for (const { abs: key } of [...hidden, ...open.filter(({ path }) => held.has(path))]) {
    known[key] = { ...known[key], size: -1 };
  }
  const hashCache = new Map<string, string>();
  const cachedHash = (p: string): string => {
    const hit = hashCache.get(p);
    if (hit !== undefined) return hit;
    const h = hashFile(p);
    hashCache.set(p, h);
    return h;
  };
  // `delta` drives manifest hashing for both paths: on a full rescan every file
  // is (re)hashed, on an incremental push only the changed set is.
  const delta: ManifestDiff = fullRescan
    ? { changed: new Set(Object.keys(current)), deleted: [] }
    : diffManifest({ ...old!, files: known }, current, cachedHash);
  // Not `diffManifest`: it reads each entry, and a full rescan must survive a corrupt one.
  // Without a scanner version, only pulls wrote it.
  const gone = old?.scannerVersion
    ? Object.keys(old.files).filter(
        (k) => !(k in current) && !isUnclear(k) && !isRespelled(k) && !isLinked(k),
      )
    : undefined;
  const isAnyLeft = Object.keys(known).some((k) => k in current || isLinked(k));
  const deleted = isAnyLeft ? gone : gone && [];
  const lost = isAnyLeft
    ? 0
    : (gone ?? []).filter((k) => [...dirs.keys()].some((dir) => k.startsWith(`${dir}${sep}`)))
        .length;
  const files: Record<string, ManifestEntry> = {};
  for (const [key, meta] of Object.entries(current)) {
    const hash = delta.changed.has(key) ? cachedHash(key) : known[key].hash;
    files[key] = { size: meta.size, mtime: meta.mtime, hash, blob: known[key]?.blob };
  }
  // Each stays in its own list: deleting a file that was only pulled must not delete it elsewhere.
  const pulled: Record<string, ManifestEntry> = {};
  for (const key of Object.keys(known).filter(isUnclear)) {
    (Object.hasOwn(old!.files, key) ? files : pulled)[key] = known[key];
  }
  // A full rescan returns NO selection so remapPush and the dry-run preview copy
  // every project in full; `deleted` then says which repo files may go.
  return {
    selection: fullRescan ? undefined : { changed: delta.changed, deleted: deleted! },
    deleted,
    lost,
    newManifest: { ...buildManifest(files, scannerVersion, configHash), pulled },
    isLinked,
    // A changed one is sent, and a full rescan takes all for changed.
    unsent: open.filter(({ abs }) => !delta.changed.has(abs)),
  };
}

/**
 * Load the path-map and compute the push selection in one step. Tries to read
 * `path-map.json` at `mapPath`; an absent file yields `map = null` and an
 * undefined selection (cold start triggers a full rescan). A malformed JSON file
 * throws `NomadFatal` (caught by `cmdPush`'s try/finally so the lock releases).
 *
 * Extracted from `cmdPush` so the map-load ternary does not push `cmdPush`
 * over the cognitive-complexity-15 gate.
 *
 * @param mapPath - Absolute path to `path-map.json`.
 * @param old - Previous manifest, or `null` on cold start.
 * @param scannerVersion - Current scanner version from `probeGitleaks()`.
 * @param configHash - Current config identity from `computeConfigHash()`.
 * @param fullScan - `true` when `--full-scan` was passed.
 * @returns `{ map, selection, deleted, lost, newManifest, isLinked, unsent }` ready for remapPush
 *   and writeManifest; see `computePushSelection`.
 */
export function loadSelectionForPush(
  mapPath: string,
  old: Manifest | null,
  scannerVersion: string,
  configHash: string,
  fullScan: boolean,
): {
  map: PathMap | null;
  selection: ManifestDiff | undefined;
  deleted: string[] | undefined;
  lost: number;
  newManifest: Manifest;
  isLinked: (key: string) => boolean;
  unsent: ReturnType<typeof neverSent>['open'];
} {
  const map: PathMap | null = existsSync(mapPath) ? readPathMap(mapPath) : null;
  return { map, ...computePushSelection(map, old, scannerVersion, configHash, fullScan) };
}

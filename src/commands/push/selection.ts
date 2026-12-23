import { existsSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { claudeHome, HOST, type PathMap } from '../../core/config.ts';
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

/**
 * Enumerate all source files across every project in the path-map that has a
 * local directory for this host. Returns a map from absolute source path to
 * current `{size, mtime}` metadata, matching the predicate used by
 * `copyDirJsonlOnly`. An absent or inaccessible project directory is silently
 * skipped.
 *
 * @param map - Parsed path-map, or `null` when `path-map.json` is absent.
 * @returns Map from absolute path to `{size, mtime}`, and the project folders found.
 */
function buildCurrentMap(map: PathMap | null): {
  current: Record<string, { size: number; mtime: number }>;
  dirs: string[];
} {
  const current: Record<string, { size: number; mtime: number }> = {};
  const dirs: string[] = [];
  if (map === null) return { current, dirs };
  const claude = claudeHome();
  for (const [, hostMap] of Object.entries(map.projects)) {
    const localPath = hostMap[HOST];
    if (!localPath) continue;
    // Session transcripts live at ~/.claude/projects/<encodePath(localPath)>/,
    // not at localPath itself. Mirror the same join that remapPush uses.
    const localDir = join(claude, 'projects', encodePath(localPath));
    if (!existsSync(localDir)) continue;
    dirs.push(localDir);
    for (const f of enumerateSourceFiles(localDir)) {
      const st = statSync(f);
      current[f] = { size: st.size, mtime: st.mtimeMs };
    }
  }
  return { current, dirs };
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
 * @returns `{ selection, deleted, newManifest }` ready for remapPush and
 *   writeManifest. `deleted` lists the paths `old` has and this machine no
 *   longer has, full rescan or not; `undefined` when there is no `old`. When none of the recorded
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
} {
  const { current, dirs } = buildCurrentMap(map);
  const known = knownFiles(old);
  const fullRescan = shouldFullRescan(old, scannerVersion, configHash, fullScan);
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
    ? Object.keys(old.files).filter((k) => !(k in current))
    : undefined;
  const isAnyLeft = Object.keys(known).some((k) => k in current);
  const deleted = isAnyLeft ? gone : gone && [];
  const lost = isAnyLeft
    ? 0
    : (gone ?? []).filter((k) => dirs.some((dir) => k.startsWith(`${dir}${sep}`))).length;
  const files: Record<string, ManifestEntry> = {};
  for (const [key, meta] of Object.entries(current)) {
    const hash = delta.changed.has(key) ? cachedHash(key) : known[key].hash;
    files[key] = { size: meta.size, mtime: meta.mtime, hash, blob: known[key]?.blob };
  }
  // A full rescan returns NO selection so remapPush and the dry-run preview copy
  // every project in full; `deleted` then says which repo files may go.
  return {
    selection: fullRescan ? undefined : { changed: delta.changed, deleted: deleted! },
    deleted,
    lost,
    newManifest: buildManifest(files, scannerVersion, configHash),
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
 * @returns `{ map, selection, deleted, lost, newManifest }` ready for remapPush and
 *   writeManifest; see `computePushSelection` for `deleted`.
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
} {
  const map: PathMap | null = existsSync(mapPath) ? readPathMap(mapPath) : null;
  const { selection, deleted, lost, newManifest } = computePushSelection(
    map,
    old,
    scannerVersion,
    configHash,
    fullScan,
  );
  return { map, selection, deleted, lost, newManifest };
}

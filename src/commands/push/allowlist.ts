import {
  GSD_DROPPED_NAMES,
  GSD_PREFIX,
  isNeverSync,
  PUSH_ALLOWED_STATIC,
  sharedDirEntries,
  SUPPORTED_EXTRAS,
  type PathMap,
} from '../../core/config.ts';
import { assertSafeLogical, isValidSharedDir } from '../../core/config.sharedDirs.guard.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import { fail, NomadFatal } from '../../core/utils.ts';
import { strayRootCopies } from '../../sync/extras/root-file.ts';
import { strayCopyPaths } from '../../sync/remap.mirror.ts';
import { TMP_FILE } from '../../sync/remap.selective.ts';

/** Empty-dir placeholders `nomad init` writes outside the allow-listed paths. */
const SCAFFOLD_PLACEHOLDERS = new Set([
  'hosts/.gitkeep',
  'shared/agents/.gitkeep',
  'shared/hooks/.gitkeep',
]);

/**
 * Match `path` against an entry in the push allow-list. Exact match for
 * non-`/`-terminated entries; prefix match for `/`-terminated entries; and
 * a special case for `hosts/`: only `hosts/<name>.json` (single-level,
 * `.json` extension) is allowed, so arbitrary credentials like
 * `hosts/dell-wsl.key` are rejected even though they share the prefix.
 */
export function isAllowed(path: string, allowed: readonly string[]): boolean {
  if (SCAFFOLD_PLACEHOLDERS.has(path)) return true;
  for (const entry of allowed) {
    if (path === entry) return true;
    if (entry === 'hosts/') {
      if (/^hosts\/[^/]+\.json$/.test(path)) return true;
      continue;
    }
    if (entry.endsWith('/') && path.startsWith(entry)) return true;
  }
  return false;
}

/**
 * Exact gsd support files that sit directly inside `shared/hooks/` but are NOT
 * `gsd-`-prefixed (they are listed in gsd's `managed-hooks-registry.cjs`).
 * Matched only as `shared/hooks/<file>` (no deeper nesting).
 */
const GSD_HOOKS_SUPPORT_FILES = new Set(['managed-hooks-registry.cjs', 'package.json']);

/**
 * gsd's helper subtree under `shared/hooks/`. Matched only for paths nested
 * inside it (`shared/hooks/lib/...`), never a bare `shared/hooks/lib` file, so a
 * user file that happens to be named `lib` is not silently dropped from a push.
 */
const GSD_HOOKS_SUPPORT_DIR = 'lib';

/**
 * True when `path` is a gsd-owned asset under a `GSD_DROPPED_NAMES` directory
 * (`shared/hooks/` or `shared/agents/`). Returns true for:
 * - Any path whose immediate child basename starts with `GSD_PREFIX` (`gsd-`).
 * - Inside `shared/hooks/` only, gsd support infrastructure that is not
 *   gsd-prefixed: the exact files `managed-hooks-registry.cjs` and
 *   `package.json`, and anything nested under `lib/` (gsd's internal helper
 *   scripts). Derived from the live ground truth of a gsd-core 1.3.0 install,
 *   re-verified unchanged through 1.4.5.
 *
 * Paths matching this predicate are silently skipped by `enforceAllowList` --
 * they are not violations, because gsd reinstalls them per-host automatically
 * and nomad must not treat them as sync candidates.
 */
export function isGsdDropped(path: string): boolean {
  // path is like "shared/hooks/gsd-foo.js" or "shared/agents/gsd-bar.md"
  // segments: ["shared", "hooks", "gsd-foo.js"] (index 0, 1, 2)
  const segments = path.split('/');
  if (segments[0] !== 'shared' || segments.length < 3) return false;
  const dirName = segments[1];
  if (!(GSD_DROPPED_NAMES as readonly string[]).includes(dirName)) return false;
  const childName = segments[2]; // immediate child of shared/<droppedName>/
  if (childName.startsWith(GSD_PREFIX)) return true;
  if (dirName !== 'hooks') return false;
  // hooks-only, non-prefixed gsd support infrastructure: exact support files
  // sitting directly under shared/hooks/, or anything nested under lib/.
  if (segments.length === 3) return GSD_HOOKS_SUPPORT_FILES.has(childName);
  return childName === GSD_HOOKS_SUPPORT_DIR;
}

/**
 * Parse `git status --porcelain=v1 -z` (NUL-delimited) output into a flat
 * list of paths. Handles rename (`R`) and copy (`C`) records, which span
 * two NUL fields (`XY new\0old\0`): both halves are returned so the
 * allow-list can reject either side. `-z` avoids the quoting that LF
 * porcelain applies to paths containing spaces or specials, which would
 * otherwise cause parser misclassification.
 */
export function parsePorcelainZ(statusPorcelain: string): string[] {
  const records = statusPorcelain.split('\0');
  const paths: string[] = [];
  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (rec === undefined || rec === '') continue;
    // Each record starts with "XY " (2 status chars + 1 space). The path is
    // everything after byte 3. For R/C the NEXT record holds the old path.
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const newPath = rec.slice(3);
    paths.push(newPath);
    // Check BOTH XY positions: X is the index status, Y is the working-tree
    // status. Either can carry R (rename) or C (copy), and the old-path record
    // follows the new-path record in -z porcelain regardless of which column
    // detected the rename. Missing the Y-column case (e.g. ` R`) would skip
    // the consume and let the next iteration misread the old path as a new
    // record, smuggling unallowed sources past the allow-list.
    if (/[RC]/.test(xy)) {
      const oldPath = records[i + 1];
      if (oldPath !== undefined && oldPath !== '') paths.push(oldPath);
      i++; // consume the paired old-path record
    }
  }
  return paths;
}

/**
 * Paths that leave the repo with nothing taking their place: plain deletion
 * records and a rename's old path. A path that also shows up in any other
 * record (re-created, re-added, a copy source) is left out, so it stays gated.
 *
 * @param statusPorcelain - `git status --porcelain=v1 -z` output.
 */
export function deletedPathsZ(statusPorcelain: string): Set<string> {
  const deleted = new Set<string>();
  const live = new Set<string>();
  let oldPathOf: 'R' | 'C' | null = null;
  for (const rec of statusPorcelain.split('\0')) {
    if (oldPathOf !== null) {
      (oldPathOf === 'R' ? deleted : live).add(rec);
      oldPathOf = null;
      continue;
    }
    const xy = rec.slice(0, 2);
    // `DD` is unmerged, and a re-created unmerged path gets no `??` record.
    (xy === 'D ' || xy === ' D' ? deleted : live).add(rec.slice(3));
    if (xy.includes('R')) oldPathOf = 'R';
    else if (xy.includes('C')) oldPathOf = 'C';
  }
  for (const p of live) deleted.delete(p);
  return deleted;
}

/**
 * Build the push allow-list: `PUSH_ALLOWED_STATIC`, each project's sessions dir,
 * each whitelisted extra (exact name plus subtree, never the whole logical), and
 * each valid `sharedDirs` folder.
 * @param map - Parsed path-map.
 * @returns Entries matched by `isAllowed`.
 * @throws NomadFatal when a project or extras key is not a safe logical name.
 */
export function buildAllowList(map: PathMap): string[] {
  const extrasWhitelist: readonly string[] = SUPPORTED_EXTRAS;
  for (const l of [...Object.keys(map.projects), ...Object.keys(map.extras ?? {})]) {
    assertSafeLogical(l);
  }
  return [
    ...PUSH_ALLOWED_STATIC,
    ...Object.keys(map.projects).map((l) => `shared/projects/${l}/`),
    ...Object.entries(map.extras ?? {}).flatMap(([l, names]) =>
      names
        .filter((n) => extrasWhitelist.includes(n))
        .flatMap((n) => [`shared/extras/${l}/${n}`, `shared/extras/${l}/${n}/`]),
    ),
    // Predicate passed by reference, not wrapped in an arrow: `isValidSharedDir`
    // is a type guard, and an arrow returning its result is just a boolean, so
    // wrapping it would leave `d` as `unknown` and let a non-string reach the
    // template literal as "[object Object]".
    ...sharedDirEntries(map)
      .filter(isValidSharedDir)
      .map((d) => `shared/${d}/`),
  ];
}

/**
 * Reject any staged path that is off the `buildAllowList` list or in `NEVER_SYNC`.
 * A path that only leaves the repo (see `deletedPathsZ`) always passes, so a
 * newer deny rule or a dropped `path-map.json` entry cannot wedge every push.
 * Logs every violation, then throws `NomadFatal` so the caller releases the push lock.
 *
 * @param dryRun - Skip the temp copies of a stopped push, which a real push has removed by now.
 * @param passed - Files that push knows about: taken out by now in a real push, or sent on purpose.
 */
export function enforceAllowList(
  statusPorcelain: string,
  map: PathMap,
  dryRun = false,
  passed: ReadonlySet<string> = new Set(),
): void {
  const allowed = buildAllowList(map);
  const deleted = deletedPathsZ(statusPorcelain);
  const strays = dryRun
    ? [
        TMP_FILE,
        ...strayCopyPaths(map).map((name) => `shared/projects/${name}`),
        ...strayRootCopies(map),
      ]
    : [];
  const isStray = (p: string): boolean =>
    passed.has(p) || strays.some((s) => p === s || p.startsWith(`${s}/`));
  const neverSyncHits: string[] = [];
  const violations: string[] = [];
  for (const path of parsePorcelainZ(statusPorcelain)) {
    if (deleted.has(path) || isStray(path)) continue;
    if (isNeverSync(path)) {
      neverSyncHits.push(path);
    } else if (isGsdDropped(path)) {
      // gsd-owned asset under a GSD_DROPPED_NAMES dir: silently skip.
      // gsd reinstalls these per-host; they are not sync candidates.
    } else if (!isAllowed(path, allowed)) {
      violations.push(path);
    }
  }
  if (neverSyncHits.length === 0 && violations.length === 0) return;
  for (const p of neverSyncHits) {
    fail(`${escapeUnsafe(p)} is in NEVER_SYNC and must never be pushed`);
  }
  for (const p of violations) {
    fail(
      `to sync ${escapeUnsafe(p)}, move it into a shared/ folder listed in sharedDirs in path-map.json`,
    );
  }
  throw new NomadFatal('push allow-list violations');
}

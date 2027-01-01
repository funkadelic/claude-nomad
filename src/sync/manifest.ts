/**
 * Host-local manifest store behind the incremental push scan and the
 * shared-links baseline. Records per-file `{size, mtime, hash}` plus a
 * producer version and config identity, so a caller can tell which files
 * changed since the manifest was last written.
 *
 * Pure functions (`isChanged`, `diffManifest`, `shouldFullRescan`) use
 * injected `{size, mtime}` and lazy hash thunks so every branch reaches 100%
 * patch coverage without real filesystem or clock dependence (mirrors the
 * `prunableByAge(dirs, olderThanMs, nowMs)` seam in `core/utils.fs.ts`).
 */

import { createHash } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { writeJsonAtomic } from '../core/utils.fs.ts';
import { isAtOrAbove, isDeadLink } from './remap.size.ts';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Per-file record written into the manifest after a successful push. */
export type ManifestEntry = {
  size: number;
  mtime: number;
  hash: string;
  /** Synced files only: git's id of this machine's file, where a pull left it different from `hash`. */
  mine?: string;
  /**
   * Synced files only: a link had the sync repo's own copy in this file's place. A real folder put
   * there later may never have had the file, so its absence is no deletion.
   */
  linked?: true;
  /** Synced files only: a push wrote this entry after the pull that is still unfinished stopped. */
  settled?: boolean;
  /** The skills folder only: repo paths that git stored with other content than on disk. */
  filtered?: string[];
  /** Session files only: git blob of the version that was last in sync here. */
  blob?: string;
  /** Session files only: git blob of the local file after Redact changed nothing but its secrets. */
  redacted?: string;
  /**
   * Session files only: git blobs of the upstream version, and of its copy in the sync repo after
   * Redact changed nothing but its secrets.
   */
  theirs?: { from: string; to: string };
};

/**
 * A manifest as persisted under `~/.cache/claude-nomad/` (the push manifest,
 * `push-manifest-<HOST>.json`, and the shared-links baseline share this shape).
 * `schema` is the literal `1` (no enum, erasableSyntaxOnly). `files` is keyed
 * by absolute source path so detection is source-side and host-local.
 */
export type Manifest = {
  schema: 1;
  scannerVersion: string;
  configHash: string;
  files: Record<string, ManifestEntry>;
  /**
   * Push manifest only: files a pull brought and no push from here had yet. Apart from `files`, as
   * deleting one here must not delete it elsewhere.
   */
  pulled?: Record<string, ManifestEntry>;
  /**
   * Record of synced files only: folders a pull copies into, by `folderKey`, until one finishes. With
   * the commits those pulls brought, and whether no pull ever finished there.
   */
  unfinished?: Record<string, { commits: string[]; isFirst: boolean }>;
};

/** Every file of the manifest, by absolute local path, without entries that are damaged. */
export const knownFiles = (manifest: Manifest | null): Manifest['files'] =>
  Object.fromEntries(
    Object.entries({ ...manifest?.pulled, ...manifest?.files }).filter(
      ([, entry]: [string, unknown]) => typeof entry === 'object' && entry !== null,
    ),
  );

/**
 * Result of `diffManifest`: the set of source paths that changed or are new
 * (`changed`) and the paths present in the old manifest but absent from the
 * current source tree (`deleted`).
 */
export type ManifestDiff = { changed: Set<string>; deleted: string[] };

// ---------------------------------------------------------------------------
// Pure delta-detection core
// ---------------------------------------------------------------------------

/**
 * Return `true` when a source file should be re-copied and re-scanned.
 * Applies the size + mtime fast path first; hashes only when size matches
 * and mtime moved (tiebreak for false mtime bumps from cpSync / clock skew).
 *
 * The `hash` thunk is NEVER called when `prev.size !== cur.size` or when
 * `prev.size === cur.size && prev.mtime === cur.mtime`; callers rely on this
 * to avoid paying SHA-256 cost on unchanged files.
 *
 * @param prev - Previous manifest entry, or `undefined` for a new file.
 * @param cur - Current stat metadata for the source file.
 * @param hash - Lazy SHA-256 thunk; called only when size matches and mtime moved.
 * @returns `true` when the file should be re-scanned.
 */
export function isChanged(
  prev: ManifestEntry | undefined,
  cur: { size: number; mtime: number },
  hash: () => string,
): boolean {
  if (prev === undefined) return true;
  if (prev.size !== cur.size) return true;
  if (prev.mtime === cur.mtime) return false;
  return prev.hash !== hash();
}

/**
 * Compute the delta between an old manifest and the current source file set.
 * Returns `changed` (new or modified paths) and `deleted` (paths in old but
 * absent from current). When `old` is `null` (cold start) every key in
 * `current` is placed in `changed` with no hashing.
 *
 * `hashFor` is called only for entries where size matches the old record but
 * mtime moved; the cost is zero for a steady-state push with no size changes.
 *
 * @param old - Previous manifest, or `null` on cold start.
 * @param current - Map from absolute source path to current `{size, mtime}`.
 * @param hashFor - SHA-256 callback; called only when size matches and mtime moved.
 * @returns `{ changed: Set<string>, deleted: string[] }`.
 */
export function diffManifest(
  old: Manifest | null,
  current: Record<string, { size: number; mtime: number }>,
  hashFor: (absPath: string) => string,
): ManifestDiff {
  const changed = new Set<string>();
  const deleted: string[] = [];

  if (old === null) {
    for (const key of Object.keys(current)) {
      changed.add(key);
    }
    return { changed, deleted };
  }

  for (const [key, cur] of Object.entries(current)) {
    const prev = old.files[key];
    if (isChanged(prev, cur, () => hashFor(key))) {
      changed.add(key);
    }
  }

  for (const key of Object.keys(old.files)) {
    if (!(key in current)) {
      deleted.push(key);
    }
  }

  return { changed, deleted };
}

/**
 * Return `true` when the manifest requires a full rescan of all source files.
 * Triggers: explicit `forceFlag`, cold start (`old === null`), scanner version
 * change, or config identity change. All three config-change inputs
 * (`.gitleaks.toml`, `.gitleaks.overlay.toml`, `.gitleaksignore`) feed the
 * `configHash` parameter; a change to any of them forces one full rescan.
 *
 * @param old - Previous manifest, or `null` on cold start.
 * @param scannerVersion - Current producer version (the gitleaks version for push).
 * @param configHash - Current config identity (the gitleaks config hash for push).
 * @param forceFlag - `true` when `--full-scan` was passed explicitly.
 * @returns `true` when a full rescan is required.
 */
export function shouldFullRescan(
  old: Manifest | null,
  scannerVersion: string,
  configHash: string,
  forceFlag: boolean,
): boolean {
  if (forceFlag) return true;
  if (old === null) return true;
  if (old.scannerVersion !== scannerVersion) return true;
  if (old.configHash !== configHash) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Manifest I/O and source enumeration
// ---------------------------------------------------------------------------

/**
 * Compute the SHA-256 hex digest of a file's raw bytes, read in chunks. Used as
 * the tiebreak hash when a source file's size matches the manifest but its mtime moved.
 *
 * @param absPath - Absolute path to the file to hash.
 * @returns Lowercase hex SHA-256 digest (64 characters).
 */
export function hashFile(absPath: string): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  const fd = openSync(absPath, 'r');
  try {
    for (let n = readSync(fd, buf); n > 0; n = readSync(fd, buf)) hash.update(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/**
 * Recursively enumerate all regular files under `dir`, appending absolute
 * paths to `results`. Used internally by `enumerateSourceFiles` for subdir
 * traversal. All files under a subdirectory are tracked regardless of extension
 * (mirroring `copyDirJsonlOnly`'s unfiltered subdir copy).
 *
 * @param dead - Collects the links that cannot be followed, or not further as they form a circle.
 * @param above - Real paths of the folders walked to get here, so that links in a circle end.
 */
function enumerateDir(dir: string, results: string[], dead: string[], above: string[] = []): void {
  const real = realpathSync(dir);
  if (above.some((path) => isAtOrAbove(real, path))) {
    dead.push(dir);
    return;
  }
  for (const entry of readdirSync(dir)) {
    const fullPath = join(dir, entry);
    if (isDeadLink(fullPath)) {
      dead.push(fullPath);
    } else if (statSync(fullPath).isDirectory()) {
      enumerateDir(fullPath, results, dead, [...above, real]);
    } else {
      results.push(fullPath);
    }
  }
}

/**
 * Enumerate all source files that `copyDirJsonlOnly` would copy for a given
 * project directory, returning their absolute paths. The selection predicate matches
 * `copyDirJsonlOnly`'s cpSync filter (see `remap.ts`), except that files over the
 * per-file size cap are still listed here (the copy skips them):
 *   - Depth-0 `*.jsonl` files are included.
 *   - All files under any subdirectory are included regardless of extension
 *     (`subagents/*.jsonl`, `memory/*.md`, `tool-results/*.txt`, etc.).
 *   - Depth-0 non-`.jsonl` files (`.bak`, `.tmp`, editor backups) are excluded.
 *
 * This invariant is the manifest correctness guarantee: every file that would
 * be copied into the repo is tracked, so a secret in a nested `.md` cannot
 * skip the manifest and evade the scan.
 *
 * @param projectDir - Absolute path to a `~/.claude/projects/<encoded>/` dir.
 * @param dead - Collects the links that are not followed (`enumerateDir`), which are not listed.
 * @returns Sorted array of absolute source file paths.
 */
export function enumerateSourceFiles(projectDir: string, dead: string[] = []): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(projectDir)) {
    const fullPath = join(projectDir, entry);
    if (isDeadLink(fullPath)) {
      dead.push(fullPath);
    } else if (statSync(fullPath).isDirectory()) {
      enumerateDir(fullPath, results, dead);
    } else if (fullPath.endsWith('.jsonl')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Return `true` when `raw` matches the `Manifest` shape. A minimal structural
 * guard: checks `schema === 1`, `scannerVersion` and `configHash` are strings,
 * and `files` is a non-null object. Does not deep-validate `files` entries
 * (a cold-start null return is cheaper than a full walk on a corrupt manifest).
 */
function isManifestShape(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const m = raw as Record<string, unknown>;
  return (
    m.schema === 1 &&
    typeof m.scannerVersion === 'string' &&
    typeof m.configHash === 'string' &&
    m.files !== null &&
    typeof m.files === 'object' &&
    !Array.isArray(m.files)
  );
}

/**
 * Read and parse the manifest at `path`. Returns `null` when the file is
 * missing, contains malformed JSON, or does not match the `Manifest` shape.
 * A `null` return is treated as a cold start (full rescan). Mirrors the
 * tolerant-read pattern of `readGitleaksReport` in `commands/push/gitleaks.scan.ts`.
 *
 * @param path - Absolute path to the manifest JSON file.
 * @returns Parsed `Manifest` or `null` on any read/parse failure.
 */
export function readManifest(path: string): Manifest | null {
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isManifestShape(parsed)) return null;
    return parsed as Manifest;
  } catch {
    return null;
  }
}

/**
 * Atomically persist `manifest` to `path`, creating parent directories as
 * needed. Uses `writeJsonAtomic` (temp + fsync + rename + dir-fsync) so an
 * interrupted write never leaves a half-written manifest. Should be called
 * only after a push fully succeeds; do NOT call on dry-run or push failure.
 *
 * @param path - Absolute path to write the manifest JSON file.
 * @param manifest - The manifest to persist.
 */
export function writeManifest(path: string, manifest: Manifest): void {
  mkdirSync(dirname(path), { recursive: true });
  writeJsonAtomic(path, manifest);
}

/**
 * Construct a new `Manifest` from the given fields. `schema` is always `1`.
 *
 * @param files - Map from absolute source path to `ManifestEntry`.
 * @param scannerVersion - Producer version (the gitleaks version for push).
 * @param configHash - Config identity (the gitleaks config hash for push).
 * @returns A new `Manifest` ready to pass to `writeManifest`.
 */
export function buildManifest(
  files: Record<string, ManifestEntry>,
  scannerVersion: string,
  configHash: string,
): Manifest {
  return { schema: 1, scannerVersion, configHash, files };
}

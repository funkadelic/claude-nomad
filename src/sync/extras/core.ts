import {
  cpSync,
  existsSync,
  lstatSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';

import {
  allSharedLinks,
  ALWAYS_NEVER_SYNC,
  CLAUDE_EXTRA_NEVER_SYNC,
  CLAUDE_EXTRA_ROOT_NEVER_SYNC,
  claudeHome,
  home,
  HOST,
  isClaudeExtraName,
  isDeniedName,
  repoHome,
  SUPPORTED_EXTRAS,
  type PathMap,
} from '../../core/config.ts';
import {
  blockedLinks,
  copyExtrasFilteredPreservingBy,
  cpSyncGuarded,
  isRootExcludedEntry,
  stripCollidingDstSymlinks,
  type IsKept,
  type KeptPaths,
} from './collision.ts';
import { assertOneProjectEach, assertSafeLocalRoot, assertSafeLogical } from './guards.ts';
import { leadsTo, replaceWhole } from './root-file.ts';
import { lexists } from '../../core/fs-presence.ts';
import { log } from '../../core/utils.ts';
import { readPathMap } from '../../core/utils.json.ts';
import { looseKey } from '../remap.head.ts';
import { hasRealFolder, syncedRoot, type SyncedRoot } from '../synced-roots.ts';

export {
  blockedLinks,
  cpSyncGuarded,
  stripCollidingDstSymlinks,
  copyExtrasFilteredPreservingBy,
} from './collision.ts';

/** Parsed `path-map.json` plus its validated `extras` block. */
export type ValidatedExtras = { map: PathMap; extrasMap: Record<string, string[]> };

/** Skip counts: `unmapped` per-project (no host path / `'TBD'`), `skipped` per-dirname (not whitelisted). */
export type ExtrasCounts = { unmapped: number; skipped: number };

/**
 * Load and validate `path-map.json` for an extras op, owning the guard order
 * so the "FATAL before any filesystem mutation" contract holds for every
 * caller. Returns the parsed map plus its `extras` block, or `null` on a clean
 * early-exit (missing `path-map.json`, or an empty/absent `extras` key). THE VALIDATION PASS
 * runs here, up-front over the whole map (`assertSafeLogical` per logical,
 * `assertSafeLocalRoot` per mapped non-`'TBD'` path) so a clean entry ahead of
 * a poisoned one cannot let a `mkdirSync`/`cpSync` land before the FATAL fires.
 *
 * @param opts.missingMsg - `log()` line on the missing-prereq exit (omitted for
 *   the divergence check, which skips silently).
 */
export function loadValidatedExtras(opts: { missingMsg?: string }): ValidatedExtras | null {
  const mapPath = join(repoHome(), 'path-map.json');
  if (!existsSync(mapPath)) {
    if (opts.missingMsg !== undefined) log(opts.missingMsg);
    return null;
  }

  const map = readPathMap(mapPath);
  const extrasMap = map.extras ?? {};
  if (Object.keys(extrasMap).length === 0) return null;

  const roots: [string, string][] = [];
  for (const [logical, names] of Object.entries(extrasMap)) {
    assertSafeLogical(logical);
    const localRoot = map.projects[logical]?.[HOST];
    if (!localRoot || localRoot === 'TBD') continue;
    assertSafeLocalRoot(localRoot, logical);
    if (names.length > 0) roots.push([logical, localRoot]);
  }
  assertOneProjectEach(roots);
  return { map, extrasMap };
}

/** One yielded extras target: a (logical, host localRoot, dirname) triple. */
export type ExtrasTarget = { logical: string; localRoot: string; dirname: string };

/**
 * Yield every surviving `{ logical, localRoot, dirname }` extras target after
 * the per-project and per-dirname skip filters, mutating `counts` as it goes
 * (`unmapped++` for a project with no host path / `'TBD'`, then skip it;
 * `skipped++` for a dirname outside `SUPPORTED_EXTRAS`). Shared by push, pull,
 * and the divergence check so all three walk identical skip/count semantics;
 * the caller builds src/dst from the yielded triple.
 *
 * @param v - validated path-map plus its extras block.
 * @param counts - mutated in place as targets are skipped or yielded. Skips are
 *   counted silently (no per-skip log line); the caller's detail arrays and the
 *   collapsed count row carry that information to the tree renderer.
 */
export function* eachExtrasTarget(
  v: ValidatedExtras,
  counts: ExtrasCounts,
): Generator<ExtrasTarget> {
  const whitelist: readonly string[] = SUPPORTED_EXTRAS;
  for (const [logical, dirnames] of Object.entries(v.extrasMap)) {
    const localRoot = v.map.projects[logical]?.[HOST];
    if (!localRoot || localRoot === 'TBD') {
      counts.unmapped++;
      continue;
    }
    for (const dirname of dirnames) {
      if (!whitelist.includes(dirname)) {
        counts.skipped++;
        continue;
      }
      yield { logical, localRoot, dirname };
    }
  }
}

/**
 * Overlay (additive/overwrite) copy for `.planning`: calls `cpSync` with no
 * preceding `rmSync` and no prune pass, so dst-only files survive by design.
 * This is the pull-side copy for the `.planning` extra; deletion of files
 * removed from the upstream repo is driven separately by the git-diff D set
 * (plan 02), NOT by this function. Contrast with `copyExtras` (true mirror
 * via `rmSync` before copy) and `copyExtrasFilteredPreserving` (prune-but-
 * preserve-deny-set variant). Passes `verbatimSymlinks: true` to keep
 * relative symlink targets unrewritten across hosts (a symlink target must
 * survive as the original relative string, not get rewritten to an absolute
 * path into the source tree; see nodejs/node issue 41693).
 *
 * @param src - Source directory to copy from (repo side on pull).
 * @param dst - Destination path (host-side project dir); dst-only files
 *   survive unchanged after the overlay.
 */
export function copyExtrasOverlay(src: string, dst: string): void {
  stripCollidingDstSymlinks(src, dst, () => false);
  cpSync(src, dst, { recursive: true, force: true, verbatimSymlinks: true });
}

/**
 * Filtered overlay copy for `.planning` and the shared folders native Windows
 * captures before a pull: like `copyExtrasOverlay` but skips any non-root entry
 * whose basename is in `blockSet`, or that `skip` names. Applied on both the
 * push side (prevents ALWAYS_NEVER_SYNC files from entering the repo working
 * tree even before the allow-list gate fires) and the pull side (defense-in-
 * depth against a repo poisoned out-of-band). No preceding `rmSync`; dst-only
 * files survive by design. The root `src` entry is always kept (denylist
 * applies to contents, not the source dir itself). Passes `verbatimSymlinks:
 * true` to keep relative symlink targets unrewritten across hosts.
 *
 * If `cpSync` throws `EINVAL` (a file/directory type collision where a path
 * changed type upstream, e.g. directory `foo/` became file `foo`), it is
 * re-thrown as a `NomadFatal` naming the colliding path so the user gets an
 * actionable message instead of a raw stack trace.
 *
 * The destination ROOT is guarded before the copy, mirroring
 * `copyExtrasFilteredPreserving`: `stripCollidingDstSymlinks` only ever walks
 * CHILDREN, so a symlink or win32 junction AT `dst` itself is left in place and
 * `cpSync` traverses it, writing the copy outside the intended tree. Removing a
 * non-directory root lets `cpSync` recreate it as a plain directory instead.
 * Callers whose `dst` is repo-controlled (`shared/<name>` on the pull-side
 * mirror) depend on this: a poisoned revision could otherwise redirect a managed
 * directory to an arbitrary path.
 *
 * @param src - Source directory to copy from.
 * @param dst - Destination path; dst-only files survive unchanged.
 * @param blockSet - Basenames to exclude from the copy (see `extrasDenySet`).
 * @param skip - Files to leave alone in `dst`, by path relative to `src`. A link where `dst` has a
 *   file or folder is left out too (`blockedLinks`).
 * @param isPull - See `blockedLinks`.
 */
export function copyExtrasOverlayFiltered(
  src: string,
  dst: string,
  blockSet: Set<string>,
  skip: (rel: string) => boolean = () => false,
  isPull = false,
): void {
  const dstStat = lstatSync(dst, { throwIfNoEntry: false });
  if (dstStat !== undefined && !dstStat.isDirectory()) {
    rmSync(dst, { recursive: true, force: true });
  }
  const isSkipped = (name: string, srcPath: string): boolean =>
    isDeniedName(blockSet, name) || skip(relative(src, srcPath));
  const blocked = blockedLinks(src, dst, isSkipped, isPull);
  const isLeft = (name: string, srcPath: string): boolean =>
    isSkipped(name, srcPath) || blocked.has(relative(src, srcPath));
  stripCollidingDstSymlinks(src, dst, isLeft);
  cpSyncGuarded(
    src,
    dst,
    (srcEntry) => srcEntry === src || !isLeft(basename(srcEntry), srcEntry),
    'copyExtrasOverlayFiltered',
  );
}

/**
 * Divergence-skip preserving overlay copy for the `.planning` pull. Like
 * `copyExtrasOverlayFiltered` a filtered overlay (no `rmSync`, so dst-only
 * files survive), but with other guards. Links in `src` are copied. A local file where `src` has a
 * link or a folder is replaced, unless `isKept` says to keep it. And any entry
 * whose path relative to `src` is in `divergedSet` is SKIPPED, so a repo-tracked
 * file the host has locally edited (content hash differs) is NOT overwritten.
 * The local edit wins on conflict and the user pushes to reconcile. `divergedSet` holds
 * the both-sides-modified (status `M`) relative paths from
 * `listDivergingModified(dstLocal, srcRepo)`; because the skip is keyed on the
 * local-vs-repo content divergence (never on repo-supplied metadata), a crafted
 * repo file cannot force an overwrite of a diverged local file. The
 * `srcEntry === src` root-keep, the deny-set filter, `stripCollidingDstSymlinks`
 * hardening, `verbatimSymlinks: true`, and the EINVAL/ENOTEMPTY/ERR_FS_CP_*
 * type-collision try/catch are all preserved unchanged from
 * `copyExtrasOverlayFiltered`. `divergedSet` only ever holds file paths (M
 * entries), so it never skips a directory; only `isKept` can. No
 * mtime comparison anywhere (git checkout rewrites mtimes).
 *
 * @param src - Source directory to copy from (repo side on pull).
 * @param dst - Destination path; dst-only and diverged files survive unchanged.
 * @param blockSet - Basenames to exclude from the copy (see `extrasDenySet`).
 * @param divergedSet - Relative paths to skip (keep the local copy on conflict).
 * @param isKept - Whether to keep a local file where src has a link or a folder.
 */
export function copyExtrasOverlaySkipDiverged(
  src: string,
  dst: string,
  blockSet: Set<string>,
  divergedSet: Set<string>,
  isKept?: IsKept,
): void {
  stripCollidingDstSymlinks(src, dst, (name) => isDeniedName(blockSet, name));
  cpSyncGuarded(
    src,
    dst,
    (srcEntry) =>
      srcEntry === src ||
      (!isDeniedName(blockSet, basename(srcEntry)) && !divergedSet.has(relative(src, srcEntry))),
    'copyExtrasOverlaySkipDiverged',
    isKept,
  );
}

/**
 * Recursive mirror copy: `rmSync` then `cpSync` so dst-only entries are
 * removed (true mirror, not just overwrite). Passes `verbatimSymlinks: true`
 * to keep relative symlink targets unrewritten across hosts (see nodejs/node
 * issue 41693). Exported so the test file can call it directly;
 * `remapExtrasPush` and `remapExtrasPull` are the primary public API.
 */
export function copyExtras(src: string, dst: string): void {
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, { recursive: true, force: true, verbatimSymlinks: true });
}

/**
 * Overwrite-unless-diverged copy for a single-file extra (e.g. `CLAUDE.md`) on
 * pull. If `dst` already exists and its bytes differ from `src`, the local file
 * is kept (the host's edit wins on conflict, symmetric with the `.planning`
 * `copyExtrasOverlaySkipDiverged` guard) and nothing is overwritten; otherwise
 * `src` is copied over `dst` (a fresh file, or an identical one), unless both are
 * one file. An unreadable
 * or type-changed `dst` is treated as diverged so a local file is never
 * clobbered. Content comparison only, never mtime.
 *
 * @param src - Source file (repo side on pull); the caller guarantees it exists.
 * @param dst - Destination file; kept as-is when it exists and diverges.
 */
export function copyExtrasFileSkipDiverged(src: string, dst: string): void {
  // One file, as in a project folder that is a link to its synced folder.
  if (leadsTo(src, dst)) return;
  if (existsSync(dst)) {
    let dstBuf: Buffer;
    try {
      dstBuf = readFileSync(dst);
    } catch {
      /* c8 ignore next -- rare dst type-change/unreadable guard (e.g. dst became a directory) */
      return; // dst unreadable or wrong type; keep local rather than clobber
    }
    // src is guaranteed present and a file by the caller (runExtrasOp checks
    // existsSync(src)); a read failure here is a genuine repo defect and is
    // allowed to surface rather than be masked as a spurious keep-local.
    if (!readFileSync(src).equals(dstBuf)) return; // diverged; keep local
  }
  replaceWhole(dst, (tmp) => copyExtras(src, tmp));
}

/**
 * Denylist of path-segment names to exclude when copying a given extra. The
 * `.claude` extra mirrors `~/.claude/` semantics, so its subdirectory names
 * (`projects`, `shell-snapshots`, `statsig`, `telemetry`, `sessions`, `todos`,
 * ...) are exactly the ephemeral, host-local state that must not sync; it gets
 * `CLAUDE_EXTRA_NEVER_SYNC` (the full `NEVER_SYNC` set plus `projects`), and
 * `extrasRootExcluder` adds its root-only `worktrees`.
 * Content-style extras (`.planning`) keep the narrow `ALWAYS_NEVER_SYNC` subset
 * so legitimate names like `todos`/`plans` inside a synced `.planning/` tree are
 * not false-blocked by the broader `.claude` denylist. Mirrored by `blockSetFor` in
 * `config.never-sync.ts` so the copy filter and the push gate agree.
 *
 * The `.claude` comparison runs through `isClaudeExtraName` (case-insensitive,
 * trailing dot/whitespace normalized) rather than a raw `===`, matching
 * `blockSetFor` in `config.never-sync.ts` so neither side of the
 * boundary can be downgraded by a spelling variant.
 *
 * @param dirname - The extra's whitelisted name (e.g. `.claude`, `.planning`).
 * @returns The set of basenames to skip during the copy.
 */
export function extrasDenySet(dirname: string): Set<string> {
  return isClaudeExtraName(dirname) ? CLAUDE_EXTRA_NEVER_SYNC : ALWAYS_NEVER_SYNC;
}

/**
 * Root-only exclusion predicate for an extra: the `.claude` extra skips
 * `CLAUDE_EXTRA_ROOT_NEVER_SYNC` names at its top level; others skip nothing.
 * Mirrored by `deniedSegmentFor` so the copy filter and the push gate agree.
 *
 * @param dirname - The extra's whitelisted name.
 */
export function extrasRootExcluder(dirname: string): (name: string) => boolean {
  const claude = isClaudeExtraName(dirname);
  return (name) => claude && isDeniedName(CLAUDE_EXTRA_ROOT_NEVER_SYNC, name);
}

/** The copy step of a `.claude` pull. `root` is that folder, and `dst` it or a copy of it. */
export function copyClaudePull(root: SyncedRoot, src: string, dst: string, keep: KeptPaths): void {
  copyExtrasFilteredPreserving(src, dst, extrasDenySet('.claude'), claudeRootExcluder(root), keep);
}

/** Top-level names a `.claude` pull leaves alone: what nomad also syncs by itself, and `worktrees`. */
export const claudeRootExcluder =
  (root: SyncedRoot): ((name: string) => boolean) =>
  (name) =>
    root.isOwned(name) || extrasRootExcluder('.claude')(name);

/** Whether both paths lead to one folder on disk, however they are spelled or linked. */
function isSameFolder(a: string, b: string): boolean {
  const [x, y] = [a, b].map((p) => statSync(p, { bigint: true, throwIfNoEntry: false }));
  if (x === undefined || y === undefined) return false;
  // Some Windows drives have no file numbers and report 0.
  if (x.ino === 0n || y.ino === 0n) return realpathSync.native(a) === realpathSync.native(b);
  return x.ino === y.ino && x.dev === y.dev;
}

/**
 * Whether the project's `.claude` is `~/.claude`. A project's link to `~/.claude` is not, and a
 * folder that cannot be looked up is not either: the step that copies it says what is wrong.
 */
function isHomeClaude(localRoot: string): boolean {
  const local = join(localRoot, '.claude');
  try {
    const isReal = lstatSync(local, { throwIfNoEntry: false })?.isDirectory() === true;
    return isSameFolder(localRoot, home()) || (isReal && isSameFolder(local, claudeHome()));
  } catch {
    return false;
  }
}

/**
 * The names in `~/.claude` that nomad syncs by itself, as `looseKey`. A shared name that the sync
 * repo does not have is not one of them.
 */
function ownedNames(map: PathMap): Set<string> {
  const shared = allSharedLinks(map, { quiet: true }).filter((name) =>
    lexists(join(repoHome(), 'shared', name)),
  );
  return new Set(['skills', 'settings.json', ...shared].map(looseKey));
}

/** A project's `.planning` as a synced folder. */
export const planningRoot = (logical: string, localRoot: string): SyncedRoot =>
  syncedRoot(
    join(localRoot, '.planning'),
    `shared/extras/${logical}/.planning`,
    extrasDenySet('.planning'),
  );

/** The `.planning` folders of this machine's projects. */
export function planningRoots(): SyncedRoot[] {
  const extras = loadValidatedExtras({});
  if (extras === null) return [];
  return [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })]
    .filter(({ dirname }) => dirname === '.planning')
    .map(({ logical, localRoot }) => planningRoot(logical, localRoot));
}

/** A project's `.claude` as a synced folder. */
export function claudeExtraRoot(logical: string, localRoot: string, map: PathMap): SyncedRoot {
  const repo = `shared/extras/${logical}/.claude`;
  const local = join(localRoot, '.claude');
  const isHome = isHomeClaude(localRoot);
  const owned = isHome ? ownedNames(map) : new Set<string>();
  // A pull that was killed can leave the temporary copy of settings.json.
  const isRootDenied = (name: string): boolean =>
    extrasRootExcluder('.claude')(name) || (isHome && /^settings\.json\.tmp\.\d+$/.test(name));
  return {
    ...syncedRoot(local, repo, extrasDenySet('.claude'), isRootDenied),
    isOwned: (rel) => owned.has(looseKey(rel.split(sep)[0])),
    skills: 'skills',
  };
}

/**
 * Whether the project's `.claude` is the synced copy itself, as in a project folder that is a link to
 * its synced folder. A `.claude` that is only a link to it is not: a pull puts a real folder there.
 */
export function isSyncedCopy(root: SyncedRoot, repo: string): boolean {
  const own = join(repo, root.repo);
  return (
    leadsTo(dirname(root.local), dirname(own)) || (hasRealFolder(root) && leadsTo(root.local, own))
  );
}

/**
 * Filtered mirror copy into the sync repo, for root files and `nomad adopt`:
 * behaves like `copyExtras` but skips any non-root entry whose basename is in
 * `blockSet`. The root `src` entry is always kept (the denylist applies to
 * contents, not the source dir itself), so a source whose own basename collides
 * with a denied name is still mirrored rather than silently producing an empty
 * `dst`. Callers select `blockSet` via
 * `extrasDenySet(dirname)`. The unfiltered `copyExtras` is intentionally left
 * unchanged so callers wanting an exact byte-mirror keep it.
 *
 * Limitation: with `verbatimSymlinks: true` (load-bearing so relative symlink
 * targets are not rewritten across hosts), a
 * symlink is copied as a link without dereferencing, so the filter sees the
 * link's own basename, not its target. A benignly-named symlink pointing at a
 * denied file is copied verbatim (its target path, not its content); the push
 * `gitleaks` scan is the backstop for that residual case.
 *
 * Exported so the test file can call it directly and assert filter semantics.
 * `remapExtrasPush` is the primary public entry point.
 *
 * @param src - Source directory to copy from.
 * @param dst - Destination path (wiped then rebuilt, filtered).
 * @param blockSet - Basenames to exclude from the copy (see `extrasDenySet`).
 * @param isRootExcluded - Optional root-only predicate; a matching top-level
 *   entry is not copied, and since dst is wiped first a stale dst copy disappears.
 */
export function copyExtrasFiltered(
  src: string,
  dst: string,
  blockSet: Set<string>,
  isRootExcluded?: (name: string) => boolean,
): void {
  rmSync(dst, { recursive: true, force: true });
  cpSync(src, dst, {
    recursive: true,
    force: true,
    verbatimSymlinks: true,
    filter: (srcEntry) =>
      srcEntry === src ||
      (!isDeniedName(blockSet, basename(srcEntry)) &&
        !isRootExcludedEntry(src, srcEntry, isRootExcluded)),
  });
}

/**
 * Pull-only preserving copy: a `Set`-keyed wrapper over
 * `copyExtrasFilteredPreservingBy`. Existing dst entries whose basename is in
 * `blockSet` (host-local files push filtered out, e.g. `settings.local.json`)
 * survive at any depth; other dst entries absent from src are mirror-pruned,
 * then the filtered copy writes the synced files. Throws `NomadFatal` when
 * dst is a directory but src is not.
 *
 * @param src - Source directory to copy from (repo side on pull).
 * @param dst - Destination path (host-side project dir on pull).
 * @param blockSet - Basenames to preserve in dst and to exclude from the src
 *   copy (see `extrasDenySet`).
 * @param isRootExcluded - Optional root-only predicate; a matching top-level
 *   entry is left untouched in dst and never copied from src.
 * @param keep - Files in dst to neither remove nor write, at any depth.
 */
export function copyExtrasFilteredPreserving(
  src: string,
  dst: string,
  blockSet: Set<string>,
  isRootExcluded?: (name: string) => boolean,
  keep?: KeptPaths,
): void {
  copyExtrasFilteredPreservingBy(
    src,
    dst,
    (name) => isDeniedName(blockSet, name),
    undefined,
    isRootExcluded,
    keep,
  );
}

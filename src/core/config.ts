import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';

import { validateSharedDirEntry } from './config.sharedDirs.guard.ts';
import { warn } from './utils.ts';

/**
 * Resolved home directory. Reads `process.env.HOME` first (empty string falls
 * through) and falls back to Node's `os.homedir()` (`getpwuid_r()` on POSIX
 * when the env var is unset). Returns `""` only in pathological environments
 * (no env, no uid mapping); callers should verify it is non-empty at CLI
 * entry via `nomad.ts`.
 *
 * On win32, `USERPROFILE` is preferred over `HOME`: Git Bash (MSYS2) exports
 * an MSYS-style `HOME` (e.g. `/c/Users/name`) that Node's fs calls cannot
 * resolve, while `USERPROFILE` is always a native Windows path. A set-but-empty
 * `USERPROFILE` falls through to `HOME`, then to `homedir()`, same fallthrough
 * shape as the non-win32 path.
 *
 * The explicit `process.env.HOME`/`process.env.USERPROFILE` read is
 * load-bearing for worker threads: `process.env` mutations in a
 * `worker_threads` worker update only that isolate's copy, while
 * `os.homedir()` reads the real process environ and stays blind to them.
 * Tools that run tests in worker threads (Stryker's vitest runner forces
 * `pool: 'threads'`) need the env read for the tests' HOME/USERPROFILE swap
 * to take effect.
 *
 * Call-time resolver: resolved on each call, not at module load.
 */
export function home(): string {
  if (process.platform === 'win32') {
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    return process.env.USERPROFILE || process.env.HOME || homedir();
  }
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return process.env.HOME || homedir();
}

/**
 * Absolute path to the user's Claude Code config directory (`~/.claude`).
 * Resolved on each call so environment changes are reflected immediately.
 */
export function claudeHome(): string {
  return resolve(home(), '.claude');
}

/**
 * Absolute path to the local checkout of the private sync repo. Reads
 * `NOMAD_REPO` first, falls back to `~/claude-nomad`. A set-but-empty
 * `NOMAD_REPO` (e.g. `export NOMAD_REPO=` in a dotfile that clobbers the
 * variable) must also fall through to the default. `??` only triggers on
 * null/undefined, so `||` is used here to fall through on empty strings too.
 * Relative paths in `NOMAD_REPO` are resolved against the current working
 * directory at first use (downstream `existsSync` / `cpSync` / git invocations
 * accept either absolute or relative paths); we intentionally do NOT
 * `resolve()` here so developers can point the override at relative checkouts.
 *
 * Resolved on each call so mid-process `NOMAD_REPO` changes are reflected
 * without `vi.resetModules()`.
 */
export function repoHome(): string {
  // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
  return process.env.NOMAD_REPO || resolve(home(), 'claude-nomad');
}

/**
 * Host-local backup cache root (`~/.cache/claude-nomad/backup`). Single
 * source of truth for the backup root. Resolved on each call so environment
 * changes are reflected immediately.
 */
export function backupBase(): string {
  return join(home(), '.cache', 'claude-nomad', 'backup');
}

/**
 * Host-local crash-report root (`~/.cache/claude-nomad/crash`). Never synced:
 * the crash handler writes bounded, structurally-scrubbed error reports here
 * for the operator to inspect and optionally attach to a bug report. Mirrors
 * the `backupBase()` cache-dir convention (same `.cache/claude-nomad/` parent).
 * Resolved on each call so a mid-process HOME override is reflected
 * immediately, same call-time convention as `backupBase()`/`manifestPath()`
 * (load-bearing for Stryker's worker-thread test runner).
 */
export function crashDir(): string {
  return join(home(), '.cache', 'claude-nomad', 'crash');
}

/**
 * Per-host manifest path: `~/.cache/claude-nomad/push-manifest-<HOST>.json`.
 * Records the file metadata observed during the last successful push on this
 * host so `nomad push` can skip unchanged files. Never synced to the repo.
 *
 * Resolved on each call (same call-time HOME convention as `backupBase()` and
 * `home()`) so a mid-process HOME override is reflected immediately. This is
 * load-bearing for Stryker's worker-thread test runner, which swaps
 * `process.env.HOME` in a worker isolate where `os.homedir()` stays blind to
 * the change.
 *
 * `HOST` is embedded in the filename to prevent cross-contamination between
 * different hosts sharing the same filesystem (e.g. a multi-host CI setup
 * using `NOMAD_HOST` overrides).
 */
export function manifestPath(): string {
  // Encode HOST so a value containing a path separator (a custom NOMAD_HOST)
  // cannot escape the single-filename slot and redirect the manifest write.
  return join(home(), '.cache', 'claude-nomad', `push-manifest-${encodeURIComponent(HOST)}.json`);
}

/**
 * Per-host shared-links baseline path:
 * `~/.cache/claude-nomad/shared-baseline-<HOST>.json`. Records the files this
 * host actually materialized under `~/.claude/` at its last successful
 * shared-link apply, so a later run can tell "the user removed this" apart from
 * "this host has never received this yet". Host-local and never synced, exactly
 * like the push manifest it is modelled on.
 *
 * A MISSING file is the fail-safe state and means additive-only behavior: no
 * removal is ever propagated from a host that has no baseline, which is why a
 * fresh clone, a cleared cache, and a first-ever pull are all harmless.
 *
 * Resolved on each call (same call-time HOME convention as `manifestPath()` and
 * `backupBase()`) so a mid-process HOME override is reflected immediately; this
 * is load-bearing for Stryker's worker-thread test runner. `HOST` is embedded in
 * the filename, and encoded, so a custom `NOMAD_HOST` containing a path
 * separator cannot escape the single-filename slot.
 */
export function sharedBaselinePath(): string {
  return join(home(), '.cache', 'claude-nomad', `shared-baseline-${encodeURIComponent(HOST)}.json`);
}

/**
 * Per-host record of the skills, project files (`.claude`, `.planning`, `CLAUDE.md`) and, on native
 * Windows, shared files that were last in sync: `~/.cache/claude-nomad/synced-files-<HOST>.json`.
 * Same call-time HOME and HOST-encoding conventions as `sharedBaselinePath()`. Missing means push deletes nothing it cannot
 * explain.
 */
export function syncedRecordPath(): string {
  return join(home(), '.cache', 'claude-nomad', `synced-files-${encodeURIComponent(HOST)}.json`);
}

/**
 * Per-host record of the top-level keys the last successful settings write
 * produced: `~/.cache/claude-nomad/settings-written-<HOST>.json`. Same
 * call-time HOME and HOST-encoding conventions as `sharedBaselinePath()`.
 * Keyed on HOME and HOST but NOT the repo, so a `NOMAD_REPO` override pointing
 * at a second checkout reads a record the first one wrote.
 */
export function settingsWrittenPath(): string {
  return join(
    home(),
    '.cache',
    'claude-nomad',
    `settings-written-${encodeURIComponent(HOST)}.json`,
  );
}

/**
 * The Claude Code settings JSON schema on SchemaStore. One of the two sources
 * for `SCHEMA_KEYS` (kept current by `scripts/sync-settings-keys.ts`), and the
 * on-demand `nomad doctor --check-schema` reporter, which fetches it live to
 * flag local `settings.json` keys absent from both the schema and the settings docs.
 */
export const SETTINGS_SCHEMA_URL = 'https://json.schemastore.org/claude-code-settings.json';

/**
 * Markdown of the official settings reference. Its settings index table lists
 * every documented key, including ones the SchemaStore schema has not caught
 * up to; `sync-settings-keys.ts` unions both into `SCHEMA_KEYS`.
 */
export const SETTINGS_DOCS_URL = 'https://code.claude.com/docs/en/settings-reference.md';

/**
 * npm registry endpoint for the latest published `claude-nomad` release. Fetched
 * live by `nomad doctor`'s soft release-version check (`fetchLatestVersion`) to
 * compare the local `package.json.version` against the latest upstream tag. The
 * `version` field in the response is already bare semver (no leading `v`).
 */
export const NPM_REGISTRY_LATEST_URL = 'https://registry.npmjs.org/claude-nomad/latest';

/**
 * Pinned gitleaks version. Single source of truth for the gitleaks pin used by
 * `nomad doctor`'s version-drift check (`reportGitleaksVersionCheck`), which
 * WARNs when the host's installed gitleaks major.minor diverges from this
 * value. Mirrors the `GITLEAKS_VERSION` env in both `.github/workflows/tests.yml`
 * and `.github/workflows/gitleaks.yml`; `config.gitleaks-pin.test.ts` asserts
 * all three stay in lockstep so a CI bump that misses this constant (or vice
 * versa) fails the suite. Bump here and in both workflow YAMLs together.
 */
export const GITLEAKS_PINNED_VERSION = '8.30.1';

/**
 * Maximum wall-clock time (milliseconds) allowed for a single gitleaks
 * invocation. Bounds the `execFileSync` calls in both `scanStagedTree` and
 * `scanFile` so a stalled scan aborts with SIGTERM instead of hanging the
 * process indefinitely. Large mapped session trees can take several minutes to
 * scan (a real ~420MB tree measured at roughly 5 minutes), so the ceiling
 * exists to catch a pathological hang or stall rather than to cap a
 * legitimately-slow scan. Fifteen minutes leaves headroom above observed
 * real-world scan times while still bounding a true hang.
 *
 * Single source of truth for both scan sites; change it here to affect both.
 */
export const GITLEAKS_SCAN_TIMEOUT_MS = 900_000;

/** GitHub's hard per-file push limit in bytes; session files above it stay local. */
export const MAX_SESSION_FILE_BYTES = 100 * 1024 * 1024;

/**
 * Resolved host identity used to pick `hosts/<HOST>.json` and key entries in
 * `path-map.json`. Reads `NOMAD_HOST` first, falls back to `hostname()`, then
 * lowercases. A set-but-empty `NOMAD_HOST` (e.g. `export NOMAD_HOST=` in a
 * dotfile that clobbers the variable) must also fall through to `hostname()`.
 * `??` only triggers on null/undefined, so `||` is used here to fall through
 * on empty strings too.
 */
// eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
export const HOST = (process.env.NOMAD_HOST || hostname()).toLowerCase();

/**
 * Names under `shared/` that are symlinked into `~/.claude/` on every pull.
 * `hooks` and `agents` are intentionally absent: gsd (`@opengsd/gsd-core`)
 * installs versioned hook scripts and agent files per-host via npm, so nomad
 * must not symlink those dirs wholesale (each host's gsd version would write
 * churn into the synced repo and two hosts on different gsd versions would
 * collide on the pre-push rebase). gsd owns the real `~/.claude/{hooks,agents}`
 * dirs going forward; `RESERVED_SHARED` in `config.sharedDirs.guard.ts` keeps
 * both names blocked so a user cannot re-add them via the `sharedDirs` field.
 *
 * `skills` is also absent: it is copy-synced (filtered, gsd-* prefix excluded)
 * rather than symlinked. The copy model keeps the one-symlink-per-shared-dir
 * invariant intact for doctor/eject/adopt, while `syncSkillsPull`/
 * `syncSkillsPush` in `skills-sync.ts` handle the overlay and mirror. Copy
 * (not symlink) sync lets the gsd-owned prefix filter apply per-file at
 * write time instead of being all-or-nothing on a single symlink target.
 */
export const SHARED_LINKS = ['CLAUDE.md', 'commands', 'rules', 'my-statusline.cjs'] as const;

/**
 * Ownership prefix shared by every gsd-installed skill, agent, and hook script.
 * Detection is prefix-only: any name starting with `gsd-` is gsd-owned (covers
 * all gsd skills/agents/hook scripts; the user-authored skills are unprefixed).
 * Single source of truth for the gsd-ownership signal; consumed by
 * `isGsdOwned`/`isSkillExcluded` in `skills-sync.ts`.
 */
export const GSD_PREFIX = 'gsd-';

/**
 * Names previously in `SHARED_LINKS` that gsd (`@opengsd/gsd-core`) now owns
 * per-host (see the `SHARED_LINKS` comment for why they were dropped). A
 * leftover symlink at `~/.claude/<name>` is a symlink-era migration artefact
 * the doctor probe flags. Co-located with `SHARED_LINKS` and `GSD_PREFIX` so the
 * gsd-ownership model lives in one module; consumed by
 * `reportDroppedNamesMigration` in `commands/doctor/checks/repo.ts`.
 */
export const GSD_DROPPED_NAMES = ['hooks', 'agents'] as const;

declare const validatedSharedNames: unique symbol;

/**
 * Shared-link names that passed `validateSharedDirEntry`. Only `allSharedLinks`
 * produces the branded form, and the `linkNames` params in `src/sync/links*.ts`
 * require it, so a raw `map.sharedDirs` list cannot reach those joins. Eject,
 * adopt and the doctor path-map check guard their own joins. The empty list
 * carries no name and is accepted as is.
 */
export type ValidatedSharedNames =
  (readonly string[] & { readonly [validatedSharedNames]: true }) | readonly [];

/**
 * Returns the union of `SHARED_LINKS` and any validated entries from
 * `map.sharedDirs`. Entries that fail the `validateSharedDirEntry` guard (not
 * a string, path separator, NEVER_SYNC name, reserved shared/ name, or a
 * credential-shaped filename) are dropped with a single WARN per entry naming
 * the specific rejection reason; the remaining valid entries are appended
 * after the static `SHARED_LINKS` names. Callers iterate the result with
 * `for...of` to apply the same symlink machinery to both built-in and
 * user-configured dirs.
 *
 * A `sharedDirs` that is present but not an array is dropped whole with one
 * WARN. `path-map.json` is runtime input and `validatePathMapShape`
 * deliberately leaves this field unchecked, so both malformed shapes reach
 * here: a number is not iterable and would throw out of a function that feeds
 * `applySharedLinks`, while a string iterates character by character and would
 * ask for one symlink per character. Every consumer that only needs the entries
 * reads them through {@link sharedDirEntries} and agrees with this on what a
 * malformed value means. The one exception is `reportRejectedSharedDirs` in
 * `commands/doctor/checks/pathmap.ts`, which reads the field raw on purpose:
 * it has to tell a malformed value from an absent one to name the type in its
 * own WARN row, which is a distinction the accessor deliberately erases.
 *
 * Pass `quiet` from a caller that reports these rejections itself. `nomad
 * doctor` does: it prints one in-tree WARN row per rejected entry, and the
 * Summary then repeats it. The stderr warn here would be a THIRD line for the
 * same entry, and the only one outside the tree, so it is not counted by the
 * verdict. That breaks the documented contract that a problem line's glyph
 * count doubles, and hands a downstream glyph-grepping consumer an extra
 * uncounted hit. Every mutating caller leaves it loud, since there the warn is
 * the user's only notice.
 *
 * @param map - Parsed `path-map.json` content.
 * @param opts - `quiet` suppresses the per-entry and non-array WARNs.
 * @returns Array of link names to symlink under `~/.claude/`.
 */
export function allSharedLinks(map: PathMap, opts: { quiet?: boolean } = {}): ValidatedSharedNames {
  const emit = opts.quiet === true ? () => undefined : warn;
  const raw = map.sharedDirs;
  if (raw !== undefined && !Array.isArray(raw)) {
    emit('sharedDirs in path-map.json is not an array; ignoring the whole field');
    return [...SHARED_LINKS] as unknown as ValidatedSharedNames;
  }
  const extras: string[] = [];
  for (const entry of raw ?? []) {
    const rejection = validateSharedDirEntry(entry);
    if (rejection === null) {
      extras.push(entry);
    } else {
      emit(`sharedDirs entry ${JSON.stringify(entry)} rejected: ${rejection.message}; skipping`);
    }
  }
  return [...SHARED_LINKS, ...extras] as unknown as ValidatedSharedNames;
}

/**
 * Read `map.sharedDirs` as a list, treating any non-array value as absent.
 *
 * `path-map.json` is runtime input and `validatePathMapShape` deliberately
 * leaves this field unchecked, so a hand-edited or synced map can carry a
 * number, a string, or an object here. Every consumer that reaches for the
 * field goes through this accessor, because reading it raw fails differently
 * (and worse) at each call site: `.filter`/`.includes` on a number throws a
 * bare `TypeError`, which is not a `NomadFatal` and so writes a crash report
 * for what is really a malformed-config case, and a STRING answers
 * `.includes()` as a SUBSTRING test, which silently widens a membership gate
 * (`sharedDirs: "get-shit-done"` would otherwise authorize the name `shit`).
 *
 * Returns the entries unvalidated: callers still apply
 * `validateSharedDirEntry` or `isValidSharedDir` per entry. This only
 * normalizes the container.
 *
 * @param map - Parsed `path-map.json` content.
 * @returns The `sharedDirs` entries, or an empty array when the field is
 *   absent or not an array.
 */
export function sharedDirEntries(map: PathMap): unknown[] {
  const raw: unknown = map.sharedDirs;
  return Array.isArray(raw) ? raw : [];
}

/**
 * Whitelist of names allowed in the `extras` field of `path-map.json`. Each
 * entry is a directory (e.g. `.planning`) or root-level file (`CLAUDE.md`)
 * copied under `shared/extras/<logical>/<name>`. Only listed names are
 * eligible for sync; widening is a one-line edit with no migration required.
 *
 * `.claude` is supported and filtered against `CLAUDE_EXTRA_NEVER_SYNC` (the
 * full `NEVER_SYNC` set plus `projects`, with `worktrees/` stripped only at the
 * root via `CLAUDE_EXTRA_ROOT_NEVER_SYNC`), not just the `ALWAYS_NEVER_SYNC`
 * secret subset: its tree mirrors `~/.claude/` semantics, so ephemeral/
 * host-local names (`settings.local.json`, `projects/`, `shell-snapshots/`,
 * `statsig/`, `sessions/`, `todos/`, ...) are stripped on push, leaving only
 * config (`settings.json`, `hooks/`, `agents/`, `skills/`, `commands/`,
 * `rules/`). `.planning` keeps the narrow `ALWAYS_NEVER_SYNC` subset so its
 * legitimate `todos`/`plans` content passes. See `extrasDenySet` in
 * `sync/extras/core.ts`.
 */
export const SUPPORTED_EXTRAS = ['.planning', 'CLAUDE.md', '.claude'] as const;

// Path segments that must never cross the sync boundary, plus the predicates
// that decide which denylist applies to a given path. Defined in
// ./config.never-sync.ts (a dependency-free leaf) so config.sharedDirs.guard.ts
// can import them without importing config.ts (which would re-form a cycle),
// and so the push gate and the pull-side mirror gate share one implementation;
// re-exported here so existing `from './config.ts'` imports keep resolving.
export {
  NEVER_SYNC,
  CLAUDE_EXTRA_NEVER_SYNC,
  CLAUDE_EXTRA_ROOT_NEVER_SYNC,
  ALWAYS_NEVER_SYNC,
  isSecretFileName,
  isDeniedName,
  matchDeniedName,
  isClaudeExtraName,
  stripTrailingDotsAndWhitespace,
  deniedSegmentFor,
  isNeverSync,
} from './config.never-sync.ts';

// Schema-drift baseline for `~/.claude/settings.json`; top-level keys not in
// this set trigger a `nomad doctor` WARN. Defined in ./settings-keys.ts so the
// schema-derived half can be re-synced mechanically; re-exported here so
// existing `from './config.ts'` imports keep resolving.
export { KNOWN_SETTINGS_KEYS } from './settings-keys.ts';

/**
 * Static half of the push allow-list. Entries with trailing `/` are prefix
 * matches; others are exact matches. The `hosts/` entry has special-case
 * handling in `isAllowed` to limit it to `hosts/<name>.json` (single-level
 * `.json` files only, no credentials). Data-driven
 * `shared/projects/<logical>/` entries are added at runtime in
 * `enforceAllowList`.
 */
/**
 * Static half of the push allow-list. Entries with trailing `/` are prefix
 * matches; others are exact matches. The `hosts/` entry has special-case
 * handling in `isAllowed` to limit it to `hosts/<name>.json` (single-level
 * `.json` files only, no credentials). Data-driven
 * `shared/projects/<logical>/` entries are added at runtime in
 * `enforceAllowList`.
 *
 * `shared/hooks/` and `shared/agents/` are intentionally absent: gsd owns
 * those dirs per-host and an out-of-band gsd write to those repo trees must
 * not be pushable (`isAllowed` lets only their scaffolded `.gitkeep` through). `shared/skills/` remains allowed because
 * user-authored skills live there.
 */
export const PUSH_ALLOWED_STATIC = [
  'shared/CLAUDE.md',
  'shared/my-statusline.cjs',
  'shared/settings.base.json',
  'shared/skills/',
  'shared/commands/',
  'shared/rules/',
  'shared/.gitignore',
  'hosts/',
  'path-map.json',
  '.gitleaksignore', // written by nomad push Allow action
  '.gitleaks.overlay.toml', // user-owned gitleaks allowlist overlay layered on the bundled base
  '.gitattributes', // scaffolded by nomad init as the CRLF guard doctor recommends adding
] as const;

/**
 * Shape of `path-map.json`. Each logical project name maps a hostname (matched
 * against `HOST`) to the absolute path the project lives at on that host. Use
 * the literal string `'TBD'` as a placeholder while a host has not yet cloned
 * the project; `remapPull` / `remapPush` skip `'TBD'` entries.
 *
 * Optional `extras` field (additive, top-level): opt-in per-project sync of
 * named content. Keyed by the same logical project name used in `projects`;
 * values are arrays of directory or root-file names validated by downstream
 * consumers against `SUPPORTED_EXTRAS`. Absence of the field is equivalent
 * to no extras for any project; legacy `path-map.json` files without an
 * `extras` block continue to work unchanged (no migration required).
 *
 * Optional `sharedDirs` field (additive, top-level): opt-in global support
 * directories under `~/.claude/` to include in the `SHARED_LINKS` symlink set.
 * Each entry is a single path segment (e.g. `"get-shit-done"`); entries that
 * fail the `isValidSharedDir` guard are dropped with a WARN and never reach the
 * filesystem. Absence of the field is equivalent to no extra shared dirs; legacy
 * `path-map.json` files without a `sharedDirs` block continue to work unchanged.
 */
export type PathMap = {
  projects: Record<string, Record<string, string>>;
  extras?: Record<string, string[]>;
  sharedDirs?: string[];
};

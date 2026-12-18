import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { claudeHome, type PathMap, repoHome } from '../../core/config.ts';
import {
  disableActionsCommand,
  disableActions,
  ghAuthStatus,
  isActionsEnabled,
  isRepoPrivate,
  parseGitHubRemote,
  readOriginRemote,
} from './gh-actions.ts';
import { DEFAULT_REPO_NAME, ensureOriginRepo } from './gh-onboard.ts';
import { wireRemote } from './remote-onboard.ts';
import { snapshotIntoShared } from './snapshot.ts';
import { classifyPresence } from '../../core/fs-presence.ts';
import { die, item, log, warn } from '../../core/utils.ts';
import type { SpawnSyncFn } from '../../core/spawn-sync.ts';
import { writeJsonAtomic } from '../../core/utils.fs.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';

/**
 * The HTML comment line that anchors `shared/CLAUDE.md` on a fresh scaffold.
 * Empty file would be silently misleading after symlinking into `~/.claude/`;
 * the comment makes the file self-describing when grep'd or `cat`-ed later.
 */
const SHARED_CLAUDE_MD =
  '<!-- claude-nomad shared CLAUDE.md; symlinked into ~/.claude/CLAUDE.md by nomad pull -->\n';

/**
 * Content for the root `.gitattributes` scaffolded into every new sync repo.
 * All synced content (settings JSON, CLAUDE.md, skills, session `.jsonl`
 * transcripts) is byte-managed: nomad's drift comparisons and gitleaks scans
 * operate on exact bytes, so git must never rewrite line endings on checkout.
 * On a Windows host with the common global default `core.autocrlf=true`, an
 * unguarded repo would CRLF-ify every text file on checkout, and those CRLF
 * bytes would then get pulled into `~/.claude/`, permanently diverging that
 * host's copy from every other host's. `* -text` disables all git
 * line-ending conversion for every path in the repo, neutralizing the hazard
 * on any host regardless of its `core.autocrlf` setting.
 */
const GITATTRIBUTES =
  '# nomad: sync content is byte-managed, disable all line-ending conversion\n* -text\n';

/**
 * Subdirectories under `shared/` that get a `.gitkeep` placeholder on a fresh
 * scaffold so the empty dirs survive git and materialize on every host. Pairs
 * with the SHARED_LINKS contract in `src/core/config.ts` (those same names are
 * symlinked into `~/.claude/` on every pull).
 */
const SHARED_KEEP_DIRS = ['agents', 'skills', 'commands', 'rules', 'hooks'] as const;

/**
 * Pre-flight refuse-to-clobber list. If ANY of these absolute paths
 * already exists at the target REPO_HOME, `cmdInit` aborts with a NomadFatal
 * naming the offender. Partial state is unsafe to merge with; init writes
 * only into a clean target. Note that REPO_HOME itself is allowed to exist
 * (e.g. it might be an empty dir created by `git clone` of an empty repo);
 * the guard fires only on artifacts cmdInit is about to write. A symlink whose
 * target is missing counts as existing.
 */
function preflightConflict(repoHome: string): string | null {
  const candidates = [
    join(repoHome, 'shared', 'settings.base.json'),
    join(repoHome, 'shared', 'CLAUDE.md'),
    join(repoHome, 'path-map.json'),
    join(repoHome, 'hosts'),
    join(repoHome, 'shared'),
  ];
  for (const c of candidates) {
    if (classifyPresence(c) !== 'absent') return c;
  }
  return null;
}

/**
 * True when REPO_HOME already holds an init scaffold (any artifact `cmdInit`
 * would refuse to clobber). Exposed so the dispatcher can skip the
 * snapshot prompt on a re-init: without this gate, re-running `nomad init` on a
 * configured host would ask about seeding `~/.claude/` (or print the tip) and
 * only then abort, so the question would be moot. Wraps `preflightConflict` to
 * keep the clobber set a single source of truth.
 *
 * @param repoHome - Absolute path to the sync repo root.
 * @returns True when an existing scaffold is present.
 */
export function isAlreadyInitialized(repoHome: string): boolean {
  return preflightConflict(repoHome) !== null;
}

/**
 * Build the scaffold in a private staging dir, then move it into `repo`. A
 * failure or Ctrl+C while building leaves `repo` as it was, so init can be
 * rerun, and only the staging dir is ever deleted. It sits inside `.git`, where
 * a leftover is never pushed, unless `.git` is a file or a symlink.
 */
function installScaffold(repo: string, snapshot: boolean): void {
  const gitDir = join(repo, '.git');
  const inGit = lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() === true;
  const staging = mkdtempSync(join(inGit ? gitDir : repo, 'nomad-init-'));
  try {
    writeScaffold(staging, snapshot);
    // Wiring the remote can wait on a prompt, so look again before moving in.
    dieOnConflict(repo);
    moveScaffold(staging, repo);
  } finally {
    try {
      rmSync(staging, { recursive: true, force: true });
    } catch (err) {
      warn(`could not remove ${staging}: ${(err as Error).message}`);
    }
  }
}

/** Rename `from` to `to`; the error text when that fails, else `null`. */
function tryRename(from: string, to: string): string | null {
  try {
    renameSync(from, to);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/**
 * Move the finished scaffold into `repo`, moving everything back if one part
 * fails. `.gitattributes` goes last because it alone may replace a file.
 */
function moveScaffold(staging: string, repo: string): void {
  const moved: string[] = [];
  try {
    for (const name of ['shared', 'hosts', 'path-map.json', '.gitattributes']) {
      renameSync(join(staging, name), join(repo, name));
      moved.push(name);
    }
  } catch (err) {
    const stuck = moved.flatMap((name) => {
      const why = tryRename(join(repo, name), join(staging, name));
      return why === null ? [] : [`${name} (could not move it back: ${escapeUnsafe(why)})`];
    });
    const remove = stuck.length === 0 ? '' : `remove ${stuck.join(', ')} from that folder, `;
    die(
      `could not move the new files into ${escapeUnsafe(repo)} (${escapeUnsafe((err as Error).message)}). Fix what the error names, ${remove}then run 'nomad init' again.`,
    );
  }
}

/** Refuse to write over an existing scaffold; see `preflightConflict`. */
function dieOnConflict(repo: string): void {
  const conflict = preflightConflict(repo);
  if (conflict !== null) die(`already initialized; refusing to clobber ${conflict}`);
}

/**
 * Write the scaffold into the empty dir `repo`, overlaying the user's current
 * `~/.claude/` config when `snapshot` is true.
 */
function writeScaffold(repo: string, snapshot: boolean): void {
  // Create the directory structure first so the subsequent file writes have
  // a parent. `recursive: true` is a no-op when the dir already exists, but
  // the preflight guarantees it does not.
  mkdirSync(join(repo, 'shared'), { recursive: true });
  mkdirSync(join(repo, 'hosts'), { recursive: true });
  for (const name of SHARED_KEEP_DIRS) {
    mkdirSync(join(repo, 'shared', name), { recursive: true });
  }

  // Per-artifact writes. Each emits a log line so the user sees the
  // structure being built. Atomic writes for JSON so a power loss mid-init
  // leaves either a clean fresh-clone state or the fully-written scaffold,
  // never a half-written JSON the next pull would die on. In snapshot mode,
  // skip the CLAUDE.md placeholder when a real source exists so the overlay
  // copies the user content verbatim instead of an overwrite-from-placeholder.
  const userClaudeMd = join(claudeHome(), 'CLAUDE.md');
  if (!snapshot || !existsSync(userClaudeMd)) {
    writeFileSync(join(repo, 'shared', 'CLAUDE.md'), SHARED_CLAUDE_MD);
    item('created shared/CLAUDE.md');
  }
  for (const name of SHARED_KEEP_DIRS) {
    writeFileSync(join(repo, 'shared', name, '.gitkeep'), '');
    item(`created shared/${name}/.gitkeep`);
  }
  writeFileSync(join(repo, 'hosts', '.gitkeep'), '');
  item('created hosts/.gitkeep');
  writeJsonAtomic(join(repo, 'shared', 'settings.base.json'), {});
  item('created shared/settings.base.json');
  writeJsonAtomic(join(repo, 'path-map.json'), { projects: {} } satisfies PathMap);
  item('created path-map.json');
  writeFileSync(join(repo, '.gitattributes'), GITATTRIBUTES);
  item('created .gitattributes');

  if (snapshot) {
    // In the init path, path-map.json was just written as `{ projects: {} }`
    // (preflight refuses a pre-existing one), so sharedDirs is empty by
    // construction. Pass the minimal map literal to satisfy the type.
    snapshotIntoShared({ projects: {} }, repo);
    log(`snapshot staged in shared/; review, then 'nomad push' to share with other hosts.`);
    log('~/.claude/ originals were NOT removed.');
  }
}

/**
 * Scaffold REPO_HOME with the minimal layout `cmdDoctor` expects: `shared/`
 * with `CLAUDE.md`, four `<name>/.gitkeep` markers, and an empty
 * `settings.base.json`; `hosts/.gitkeep`; root `path-map.json` =
 * `{"projects":{}}`. No auto-commit; no lock (no concurrent-mutator surface
 * on a fresh target).
 *
 * When no `origin` remote exists in REPO_HOME, a private GitHub repository is
 * created via `gh` and wired as `origin` before scaffolding. The
 * repo name defaults to {@link DEFAULT_REPO_NAME} but can be overridden with
 * `opts.repoName`. `gh` is a hard prerequisite on this path and its absence or
 * unauthenticated state results in a NomadFatal. When `origin` already
 * exists it is only checked: a GitHub repo that is not private is refused. With `opts.remoteUrl` the given
 * remote is wired as `origin` instead and `gh` is only used to check that a GitHub repo is private.
 *
 * When `opts.snapshot` is true, the user's current `~/.claude/` SHARED_LINKS
 * are overlaid onto `shared/` and `~/.claude/settings.json` (if present) is
 * translated into `hosts/<HOST>.json`. The placeholder `shared/CLAUDE.md`
 * write is skipped when `~/.claude/CLAUDE.md` exists so the snapshot captures
 * verbatim content; originals are NOT removed. Aborts with NomadFatal
 * (containing `already initialized`) when any scaffold path already exists,
 * identical to plain init; a bare `shared/` dir is enough to refuse since
 * partial state is unsafe to merge with. A scaffold that fails partway leaves the
 * repo untouched, so init can be rerun.
 */
export function cmdInit(
  opts: {
    snapshot?: boolean;
    keepActions?: boolean;
    repoName?: string;
    remoteUrl?: string;
    run?: SpawnSyncFn;
  } = {},
): void {
  const snapshot = opts.snapshot === true;
  const keepActions = opts.keepActions === true;
  const repo = repoHome();

  // Create repo root, then refuse to clobber an already-initialized tree BEFORE
  // any onboarding side effects. ensureOriginRepo can create a GitHub repo and
  // wire a remote, so the conflict guard must run first: otherwise a re-init on
  // an already-scaffolded repo that lacks an origin would create a stray
  // private repo and wire it, then abort with "already initialized".
  mkdirSync(repo, { recursive: true });

  dieOnConflict(repo);

  // Wire the backing repo: the user's own remote (any host), or a new
  // private GitHub repo. Both are idempotent when origin already exists.
  if (opts.remoteUrl === undefined) {
    ensureOriginRepo(opts.repoName ?? DEFAULT_REPO_NAME, opts.run);
  } else {
    wireRemote(opts.remoteUrl, opts.run);
  }

  installScaffold(repo, snapshot);

  if (!keepActions) {
    maybeDisableRepoActions(repo, opts.run);
  }

  log('init complete');
}

/**
 * Best-effort hook that disables GitHub Actions on the user's private repo
 * after a fresh `nomad init`. The repo is a settings store that holds full
 * session transcripts, not a CI target, so this is a defense-in-depth step:
 * the standalone repo ships no workflow files of its own, but disabling Actions
 * guarantees none can ever run against private content even if a workflow file
 * is later added by hand. Cheap and idempotent. (Under the retired fork model
 * the repo inherited the upstream CI workflows, so disabling was load-bearing;
 * on a `gh repo create` standalone repo it is precautionary.)
 *
 * Silently no-ops when: the repo is not a git repo, the origin remote is not
 * GitHub, `gh` CLI is missing, or `gh` is not authed. Prints a tip on the last
 * two so the user can finish the step manually, and warns when the origin is
 * not private. Suppress entirely with `nomad init --keep-actions`.
 */
function maybeDisableRepoActions(repoHome: string, run?: SpawnSyncFn): void {
  let remote: string;
  try {
    remote = readOriginRemote(repoHome, run);
  } catch {
    return;
  }
  const ref = parseGitHubRemote(remote);
  if (ref === null) return;

  const ghStatus = ghAuthStatus(run);
  if (ghStatus === 'gh-not-installed') {
    log(
      `tip: install gh CLI and run '${disableActionsCommand(ref)}' to disable Actions on your private repo.`,
    );
    return;
  }
  if (ghStatus === 'gh-not-authed') {
    log(
      `tip: run 'gh auth login --hostname github.com' then '${disableActionsCommand(ref)}' to disable Actions on your private repo.`,
    );
    return;
  }
  // A gh-probe-error (auth-status timed out or hiccuped) is deliberately left to
  // fall through: auth state is unknown, so the privacy probe below tries
  // optimistically with its own catch + tip. This avoids the misleading
  // 'gh auth login' tip a transient failure used to trigger when the user may
  // in fact be authed (#124).

  let isPrivate: boolean;
  try {
    isPrivate = isRepoPrivate(ref, run);
  } catch {
    log(
      `could not determine privacy for ${ref.owner}/${ref.repo}; run '${disableActionsCommand(ref)}' manually if it is private.`,
    );
    return;
  }
  if (!isPrivate) {
    // `checkPrivate` could not tell earlier in this run, or the repo changed since.
    warn(
      `${ref.owner}/${ref.repo} is not private. Make it private on GitHub before you run 'nomad push': pushes include your full session transcripts.`,
    );
    return;
  }

  let alreadyDisabled = false;
  try {
    alreadyDisabled = !isActionsEnabled(ref, run);
  } catch {
    // Treat as enabled and attempt the disable; the API call itself is
    // idempotent so this is safe.
  }
  if (alreadyDisabled) {
    log(`actions already disabled on ${ref.owner}/${ref.repo}`);
    return;
  }

  try {
    disableActions(ref, run);
    log(`disabled GitHub Actions on private repo ${ref.owner}/${ref.repo}`);
  } catch {
    log(
      `could not auto-disable Actions on ${ref.owner}/${ref.repo}; run '${disableActionsCommand(ref)}' manually.`,
    );
  }
}

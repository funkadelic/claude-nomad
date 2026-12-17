import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { repoHome } from '../../core/config.ts';
import { GH_TIMEOUT_MS, ghAuthStatus, isRepoPrivate, parseGitHubRemote } from './gh-actions.ts';
import { die, log, NomadFatal, warn } from '../../core/utils.ts';
import type { SpawnSyncFn } from '../../core/spawn-sync.ts';

/**
 * Default private GitHub repository name used by `ensureOriginRepo` when no
 * explicit `--repo <name>` flag is provided. Users can override with
 * `nomad init --repo <name>`.
 */
export const DEFAULT_REPO_NAME = 'claude-nomad-config';

/**
 * Validate a user-supplied GitHub repository name. Accepts only characters
 * that GitHub allows: alphanumerics, hyphens, underscores, and dots, up to
 * 100 characters. This blocks argument-injection or path-escape attempts when
 * the name flows into subprocess argv.
 */
function isValidRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name);
}

/**
 * Timeout for the network-bound `gh` calls in the onboarding create flow. These
 * hit the GitHub API (repo creation, user lookup) and may also refresh auth, so
 * a tight bound risks a false NomadFatal on a slow link. Generous on purpose:
 * this is a one-time, user-initiated step, not the soft doctor version probe.
 */
const GH_NETWORK_TIMEOUT_MS = 30_000;

/**
 * Refuse an existing repo unless GitHub confirms it is private: pushes carry
 * full session transcripts.
 */
function assertPrivate(owner: string, repoName: string, run: SpawnSyncFn): void {
  const other = 'or pick another name with `nomad init --repo <name>`';
  let isPrivate: boolean;
  try {
    isPrivate = isRepoPrivate({ owner, repo: repoName }, run);
  } catch {
    return die(
      `${owner}/${repoName} already exists, but nomad could not check that it is private. Retry, ${other}.`,
    );
  }
  if (!isPrivate) {
    die(
      `${owner}/${repoName} already exists and is not private, so your session transcripts could be exposed. Make it private on GitHub and retry, ${other}.`,
    );
  }
}

/** Whether the repo at `remote` is private, or `null` when that cannot be checked. */
function lookUpPrivacy(remote: string, run: SpawnSyncFn, timeout: number): boolean | null {
  const ref = parseGitHubRemote(remote);
  if (ref === null || timeout <= 0) return null;
  try {
    return isRepoPrivate(ref, run, timeout);
  } catch {
    return null;
  }
}

/** One address a push goes to; `isPrivate` is `null` when that cannot be checked. */
export type RemotePrivacy = { name: string; isPrivate: boolean | null };

/**
 * Look up each distinct repo in `remotes`, under a name that is safe to print.
 * The lookups split one timeout, so a slow one cannot use up another's share.
 *
 * @param remotes - Addresses as git resolves them, `insteadOf` rules applied.
 */
export function remotePrivacy(remotes: readonly string[], run: SpawnSyncFn): RemotePrivacy[] {
  const byName = new Map<string, string>();
  for (const remote of remotes) {
    const ref = parseGitHubRemote(remote);
    // An unrecognized URL is not printed: it may hold a password.
    byName.set(ref === null ? 'your sync repo' : `${ref.owner}/${ref.repo}`, remote);
  }
  const deadline = Date.now() + GH_TIMEOUT_MS;
  return [...byName].map(([name, remote], i) => {
    const share = Math.floor((deadline - Date.now()) / (byName.size - i));
    return { name, isPrivate: lookUpPrivacy(remote, run, share) };
  });
}

/**
 * Refuse a repo the user brought (cloned, or given to `--remote`) when GitHub
 * says any address a push goes to is not private. When one cannot be checked
 * (`gh` is missing, logged out or failing, or the host is not github.com, which
 * an ssh alias can hide), warn instead.
 *
 * @param remotes - Addresses as git resolves them, `insteadOf` rules applied.
 */
export function checkPrivate(remotes: readonly string[], run: SpawnSyncFn): void {
  const results = remotePrivacy(remotes, run);
  const exposed = results.find((r) => r.isPrivate === false);
  if (exposed !== undefined) {
    die(
      `${exposed.name} is not private, so your session transcripts could be exposed. Make it private on GitHub and retry, or set up with a different repo.`,
    );
  }
  const unknown = results.filter((r) => r.isPrivate === null).map((r) => r.name);
  if (unknown.length > 0) {
    warn(
      `nomad could not check that ${unknown.join(' and ')} is private. Make sure before you run 'nomad push': pushes include your full session transcripts.`,
    );
  }
}

/**
 * Every address a push from `repo` to `remote` goes to, empty when there is no
 * such remote. Without its own `.git`, git would answer for an enclosing repo.
 */
export function originPushUrls(repo: string, run: SpawnSyncFn, remote = 'origin'): string[] {
  if (!existsSync(join(repo, '.git'))) return [];
  try {
    return run('git', ['remote', 'get-url', '--push', '--all', remote], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line !== '');
  } catch {
    return [];
  }
}

/** The branch and remote a first push is about to switch the repo to. */
export type NextPush = { branch: string; remote: string };

/** Git config entries whose key matches `pattern`, in file order; none on failure. */
function gitConfig(repo: string, run: SpawnSyncFn, pattern: string): [string, string][] {
  try {
    const raw = run('git', ['config', '-z', '--get-regexp', pattern], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString();
    // Each record is `key\nvalue`, or the key alone when it has no value.
    return raw.split('\0').map((record) => {
      const nl = record.indexOf('\n');
      return nl < 0 ? [record, ''] : [record.slice(0, nl), record.slice(nl + 1)];
    });
  } catch {
    return [];
  }
}

/**
 * The remote a bare `git push` uses when git config names one, else `null`.
 * Same order as git: `branch.<name>.pushRemote`, `remote.pushDefault`,
 * `branch.<name>.remote`. The value can also be an address.
 *
 * @param next - Answer as if this branch were checked out and tracked this remote.
 */
function configuredPushRemote(repo: string, run: SpawnSyncFn, next?: NextPush): string | null {
  let branch: string;
  try {
    // Not `--short`, which answers `heads/main` when a tag is also named `main`.
    const head = (): string =>
      run('git', ['symbolic-ref', 'HEAD'], { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'] })
        .toString()
        .trim()
        .replace('refs/heads/', '');
    branch = next?.branch ?? head();
  } catch {
    return null;
  }
  // A later entry wins, as in git.
  const config = new Map(gitConfig(repo, run, String.raw`^(branch|remote)\.`));
  return (
    config.get(`branch.${branch}.pushremote`) ??
    config.get('remote.pushdefault') ??
    next?.remote ??
    config.get(`branch.${branch}.remote`) ??
    null
  );
}

/** The address git uses for `url` once the user's `insteadOf` rules are applied. */
function resolveUrl(url: string, repo: string, run: SpawnSyncFn): string {
  try {
    const resolved = run('git', ['ls-remote', '--get-url', '--', url], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return resolved.toString().trim() || url;
  } catch {
    return url;
  }
}

/**
 * The address a push to the raw address `url` goes to. As in git, the longest
 * matching `pushInsteadOf` prefix wins, then the base address that config names
 * first, and `insteadOf` applies only without a match.
 */
export function resolvePushUrl(url: string, repo: string, run: SpawnSyncFn): string {
  const all = gitConfig(repo, run, String.raw`^url\..*\.pushinsteadof$`);
  const keys = all.map(([key]) => key);
  const rules = all
    .filter(([, prefix]) => prefix !== '' && url.startsWith(prefix))
    .sort((a, b) => b[1].length - a[1].length || keys.indexOf(a[0]) - keys.indexOf(b[0]));
  if (rules.length === 0) return resolveUrl(url, repo, run);
  const [key, prefix] = rules[0];
  return key.slice('url.'.length, -'.pushinsteadof'.length) + url.slice(prefix.length);
}

/** Every address `nomad push` sends to, which is not always `origin`. */
export function pushUrls(repo: string, run: SpawnSyncFn, next?: NextPush): string[] {
  if (!existsSync(join(repo, '.git'))) return [];
  const remote = configuredPushRemote(repo, run, next);
  if (remote === null) return originPushUrls(repo, run);
  const urls = originPushUrls(repo, run, remote);
  return urls.length > 0 ? urls : [resolvePushUrl(remote, repo, run)];
}

/**
 * Ensure REPO_HOME has a GitHub `origin` remote. When one already exists only
 * its privacy is checked (see `checkPrivate`). When none exists, a new private
 * repository named `repoName` is created via `gh repo create`, the owner is
 * resolved from `gh api user`, and `git remote add origin` is wired into
 * REPO_HOME. All subprocess calls use the argv-array form via the injectable
 * `run` runner; no shell strings are used, avoiding shell-string injection
 * when building the gh onboarding commands.
 *
 * `gh` is a hard prerequisite on this path: missing or unauthenticated `gh`
 * results in a `NomadFatal`, not a soft tip.
 *
 * @param repoName - The GitHub repository name to create (validated by
 *   `isValidRepoName` before any subprocess call).
 * @param run - Injectable subprocess runner; defaults to `execFileSync`.
 */
export function ensureOriginRepo(repoName: string, run: SpawnSyncFn = execFileSync): void {
  // `gh` would otherwise create the repo on the server in `GH_HOST`, while origin is on github.com.
  const runOnGitHub: SpawnSyncFn = (bin, args, opts) =>
    run(bin, args, { ...opts, env: { ...process.env, GH_HOST: 'github.com' } });
  if (!isValidRepoName(repoName)) {
    die(
      `invalid repo name: ${JSON.stringify(repoName)}. Use only letters, digits, hyphens, underscores, and dots (1-100 chars).`,
    );
  }

  const repo = repoHome();

  // Fast idempotency path: if origin is already wired, only check it.
  const existing = originPushUrls(repo, run);
  if (existing.length > 0) {
    checkPrivate(existing, run);
    return;
  }

  // gh is a hard prerequisite when no origin is present.
  const ghStatus = ghAuthStatus(runOnGitHub);
  if (ghStatus === 'gh-not-installed') {
    die(
      'gh CLI is required for nomad init. Install: https://cli.github.com, or use --remote <url> to set up with any Git host.',
    );
  }
  if (ghStatus === 'gh-probe-error') {
    die(
      'could not verify gh CLI status (network issue?). Retry, or check `gh auth status --hostname github.com`.',
    );
  }
  if (ghStatus !== null) {
    die('gh CLI is not authenticated. Run `gh auth login --hostname github.com` and retry.');
  }

  // Initialize the repo root as a git repo so `git remote add` below has a
  // repository to write to. On a first host this is a brand-new empty
  // directory (just mkdir'd by cmdInit); without this `git remote add` fails
  // with "not a git repository". `git init` is idempotent: re-running on an
  // already-initialized repo reinitializes harmlessly and leaves the branch
  // and config untouched.
  try {
    run('git', ['init', '-b', 'main'], { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw new NomadFatal(`git init failed: ${e.message}`);
  }

  // Create the private repo on GitHub. When the repo already exists on the
  // account, gh exits non-zero; treat that as a no-op and fall through to wire
  // origin rather than failing (a prior run may have created the repo but
  // died before `git remote add`). Any other failure is fatal.
  let reused = false;
  try {
    runOnGitHub('gh', ['repo', 'create', repoName, '--private'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: GH_NETWORK_TIMEOUT_MS,
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer | string };
    const detail = String(e.stderr ?? '') + e.message;
    if (!/already exists/i.test(detail)) {
      throw new NomadFatal(`gh repo create failed: ${e.message}`);
    }
    reused = true;
  }

  // Resolve the authenticated user's login for the remote URL.
  let owner: string;
  try {
    owner = runOnGitHub('gh', ['api', 'user', '--jq', '.login'], {
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GH_NETWORK_TIMEOUT_MS,
    })
      .toString()
      .trim();
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw new NomadFatal(`gh api user failed: ${e.message}`);
  }

  // Guard an empty or null login: `gh api user --jq .login` yields an empty
  // string or the literal "null" when the field is absent. Either would wire a
  // malformed remote (git accepts any URL string) that fails confusingly only
  // at first push, so fail fast here with a clear message instead.
  if (owner.length === 0 || owner === 'null') {
    throw new NomadFatal('gh api user returned an empty login; cannot wire origin remote.');
  }

  if (reused) assertPrivate(owner, repoName, run);

  // Wire origin in the local git working tree.
  try {
    run('git', ['remote', 'add', 'origin', `git@github.com:${owner}/${repoName}.git`], {
      cwd: repo,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    throw new NomadFatal(`git remote add failed: ${e.message}`);
  }

  log(
    `${reused ? 'reusing your existing' : 'created'} private repo ${owner}/${repoName} and wired origin`,
  );
}

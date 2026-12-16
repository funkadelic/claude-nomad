import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { repoHome } from '../../core/config.ts';
import { checkPrivate, originPushUrls } from './gh-onboard.ts';
import { stripUrlUserinfo, stripUserinfo } from '../../core/strip-userinfo.ts';
import { die, log, NomadFatal } from '../../core/utils.ts';
import type { SpawnSyncFn } from '../../core/spawn-sync.ts';

/** True when `url` carries more than the bare user name of an ssh URL. */
function hasPassword(url: string): boolean {
  return stripUrlUserinfo(url) !== url && !/^ssh:\/\/[\w.-]+@[^@]*$/.test(url);
}

/**
 * Throw a `NomadFatal` for a failed git step: `what` plus git's stderr. With a
 * password in `url` the stderr is left out, since git can repeat any piece of
 * it. Never uses `err.message`, which carries the whole argv (and so the URL).
 */
function gitFatal(what: string, err: unknown, url: string): never {
  if (hasPassword(url)) {
    throw new NomadFatal(
      `${what} at ${stripUrlUserinfo(url)}. git's own error is not shown because your URL has a password in it. Check the address and the password; a /, ?, # or @ in the password has to be written as %2F, %3F, %23 or %40.`,
    );
  }
  // An `insteadOf` rewrite in the user's git config can still add a token to the URL git prints.
  const stderr = String((err as { stderr?: Buffer | string }).stderr ?? '');
  const detail = stripUserinfo(stderr).trim();
  throw new NomadFatal(detail === '' ? what : `${what}: ${detail}`);
}

/** True when `url` is empty, starts with `-`, or holds a control character. */
function isUnsafeUrl(url: string): boolean {
  if (url === '' || url.startsWith('-')) return true;
  return [...url].some((c) => c.codePointAt(0)! < 0x20 || c === '\x7f');
}

/**
 * The repo's own `origin` URL, or `null` when it has none. A directory that is
 * not yet a git repo is reported as having none even when an enclosing repo
 * has an origin. Reads the stored value, since `git remote get-url` applies the
 * user's `insteadOf` rewrites and would not match the URL they typed. With more
 * than one URL the first is the one git fetches from.
 */
function ownOrigin(repo: string, run: SpawnSyncFn): string | null {
  if (!existsSync(join(repo, '.git'))) return null;
  try {
    return run('git', ['config', '--get-all', 'remote.origin.url'], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .split('\n')[0]
      .trim();
  } catch {
    return null;
  }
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
 * Wire a user-supplied Git remote as `origin`. `gh` is only used, when present,
 * to check that a github.com repo is private. Works for any host (GitLab, Codeberg, Gitea, a bare repo over SSH). Refuses a remote
 * that already holds branches, since init would then diverge from it, and
 * probes the remote before changing anything so a bad URL leaves no `origin`
 * behind. Credentials in the URL are never printed.
 *
 * @param remote - The remote URL, or a local path relative to the current directory, given to `--remote`.
 * @param run - Injectable subprocess runner; defaults to `execFileSync`.
 */
export function wireRemote(remote: string, run: SpawnSyncFn = execFileSync): void {
  if (isUnsafeUrl(remote)) {
    die(
      'invalid --remote URL: it must not be empty, start with "-", or contain control characters.',
    );
  }
  const repo = repoHome();
  // git runs inside the sync repo, so a relative local path has to be made absolute.
  const url = existsSync(remote) ? resolve(remote) : remote;

  const origin = ownOrigin(repo, run);
  if (origin !== null && origin !== url) {
    die(
      `origin already points at ${stripUrlUserinfo(origin)}; remove it with 'git remote remove origin' to use a different remote.`,
    );
  }

  // No timeout: git may be waiting for a password, and `installGitStallBounds`
  // already ends a dead connection.
  let heads: string;
  try {
    heads = run('git', ['ls-remote', '--heads', '--', url], {
      cwd: repo,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).toString();
  } catch (err) {
    gitFatal('could not reach the remote', err, url);
  }
  if (heads.trim() !== '') {
    die(
      `the remote is not empty. If it already holds your nomad config, clone it to ${repo} and run 'nomad pull'. Otherwise create a new repo with no files in it (no README or license) and use that.`,
    );
  }

  checkPrivate(origin === null ? [resolveUrl(url, repo, run)] : originPushUrls(repo, run), run);

  if (origin === null) {
    try {
      run('git', ['init', '-b', 'main'], { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] });
      run('git', ['remote', 'add', 'origin', url], {
        cwd: repo,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      gitFatal('could not set up the repo', err, url);
    }
  }
  log('wired origin to your remote');
}

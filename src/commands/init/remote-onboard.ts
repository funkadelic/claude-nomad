import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { repoHome } from '../../core/config.ts';
import { readOriginRemote } from './gh-actions.ts';
import { stripUserinfo } from '../../core/strip-userinfo.ts';
import { die, log, NomadFatal } from '../../core/utils.ts';
import type { SpawnSyncFn } from '../../core/spawn-sync.ts';

/**
 * Pull the stderr off a failed subprocess, credential-stripped. Never reads
 * `err.message`, which carries the whole argv (and so the URL).
 */
function safeStderr(err: unknown): string {
  const e = err as { stderr?: Buffer | string };
  return stripUserinfo(String(e.stderr ?? '').trim());
}

/**
 * Throw a `NomadFatal` for a failed git step: `what` plus git's own
 * (credential-stripped) stderr when there is any.
 */
function gitFatal(what: string, err: unknown): never {
  const detail = safeStderr(err);
  throw new NomadFatal(detail === '' ? what : `${what}: ${detail}`);
}

/** True when `url` is empty, starts with `-`, or holds a control character. */
function isUnsafeUrl(url: string): boolean {
  if (url === '' || url.startsWith('-')) return true;
  return [...url].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

/**
 * The repo's own `origin` URL, or `null` when it has none. A directory that is
 * not yet a git repo is reported as having none even when an enclosing repo
 * has an origin (`git remote get-url` would otherwise find that one).
 */
function ownOrigin(repo: string, run: SpawnSyncFn): string | null {
  if (!existsSync(join(repo, '.git'))) return null;
  try {
    return readOriginRemote(repo, run);
  } catch {
    return null;
  }
}

/**
 * Wire a user-supplied Git remote as `origin` without touching `gh`. Works for
 * any host (GitLab, Codeberg, Gitea, a bare repo over SSH). Refuses a remote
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
      `origin already points at ${stripUserinfo(origin)}; remove it with 'git remote remove origin' to use a different remote.`,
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
    gitFatal('could not reach the remote', err);
  }
  if (heads.trim() !== '') {
    die(
      `the remote is not empty. If it already holds your nomad config, clone it to ${repo} and run 'nomad pull'. Otherwise create a new repo with no files in it (no README or license) and use that.`,
    );
  }

  if (origin === null) {
    try {
      run('git', ['init', '-b', 'main'], { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] });
      run('git', ['remote', 'add', 'origin', url], {
        cwd: repo,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (err) {
      gitFatal('could not set up the repo', err);
    }
  }
  log('wired origin to your remote');
  log('nomad cannot check whether that repo is private; make sure it is before you push.');
}

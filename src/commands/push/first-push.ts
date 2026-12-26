import { execFileSync } from 'node:child_process';

import { shQuotePrintable } from '../../sync/resume.ts';
import { emptyRemote } from '../../sync/synced-state.ts';
import { NomadFatal } from '../../core/utils.ts';
import { notingStaged } from '../save-staged.ts';
import { assertFirstPushPrivate } from './privacy-gate.ts';

/**
 * Run a git command in `repo` with piped stdio and return its stdout. Throws
 * on a non-zero exit; callers decide what a failure means.
 */
function git(args: string[], repo: string): string {
  return execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
}

/**
 * Whether HEAD is a lone commit nomad made itself, left behind when the first
 * push failed after committing.
 */
function isOwnFirstCommit(repo: string): boolean {
  const subjects = git(['log', '--format=%s'], repo).trimEnd().split('\n');
  return subjects.length === 1 && subjects[0].startsWith('chore: sync from ');
}

/**
 * The branch a first push uses: `main`, the only one pull recovery and doctor
 * know, unless a local `main` already exists. Switching to that could send
 * commits nomad never scanned.
 */
function firstPushBranch(repo: string, branch: string): string {
  return git(['branch', '--list', 'main'], repo).trim() === '' ? 'main' : branch;
}

/** Point HEAD at `target` with no commits and track `remote` from it. */
function startUnborn(repo: string, target: string, remote: string): void {
  if (headResolves(repo)) git(['update-ref', '-d', 'HEAD'], repo);
  git(['symbolic-ref', 'HEAD', `refs/heads/${target}`], repo);
  git(['config', `branch.${target}.remote`, remote], repo);
  git(['config', `branch.${target}.merge`, `refs/heads/${target}`], repo);
}

/**
 * Prepare the very first push to an empty remote, where there is nothing to
 * pull yet. When `@{u}` does not resolve and the branch's remote, else `origin`, has no branches:
 *
 * - No commit yet, or only nomad's own commit from a first push that failed:
 *   track that remote and return `true`, so the caller skips the pull. The leftover
 *   commit is undone (its files stay), so its content is scanned again.
 * - Any other commits: throw, since a push would send them unscanned.
 *
 * Every other case (see `emptyRemote`, or a detached HEAD) returns `false` and
 * the caller pulls as usual.
 *
 * @param repo - Sync repo root.
 * @param dryRun - When `true`, report the same outcome but change nothing.
 * @returns `true` when the pull must be skipped.
 * @throws NomadFatal when the empty remote faces commits nomad did not make, or
 *   when the first push would go to a repo that is not private.
 */
export function prepareFirstPush(repo: string, dryRun: boolean): boolean {
  const remote = emptyRemote(repo);
  if (remote === undefined) return false;
  let branch: string;
  try {
    branch = git(['symbolic-ref', '--short', 'HEAD'], repo).trim();
  } catch {
    return false;
  }
  if (!headResolves(repo) || isOwnFirstCommit(repo)) {
    const target = firstPushBranch(repo, branch);
    assertFirstPushPrivate(repo, dryRun, { branch: target, remote });
    // Without its commit, all that is in the index counts as staged, and nomad staged it.
    if (!dryRun) notingStaged(repo, () => startUnborn(repo, target, remote));
    return true;
  }
  const q = `git -C ${shQuotePrintable(repo)}`;
  throw new NomadFatal(
    `the sync repo has commits that were never sent to the empty remote, and nomad has not necessarily scanned them for secrets. Review them with \`${q} log\`, then send them with \`${q} push -u ${remote} ${shQuotePrintable(branch)}\` and run nomad push again.`,
  );
}

/**
 * Whether HEAD points at a commit. False in a repo with no commits yet, where
 * `git diff HEAD` and `git restore --staged` fail.
 *
 * @param repo - Sync repo root.
 */
export function headResolves(repo: string): boolean {
  try {
    git(['rev-parse', '--verify', '-q', 'HEAD'], repo);
    return true;
  } catch {
    return false;
  }
}

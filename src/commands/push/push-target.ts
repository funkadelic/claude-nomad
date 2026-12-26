import { die, gitCaptureRaw } from '../../core/utils.ts';
import { pushSubject } from '../../sync/synced-history.ts';
import {
  addressOf,
  configValue,
  followCommands,
  gitLine,
  namedRemotes,
  orStop,
  upstreamRef,
} from '../../sync/synced-state.ts';

/** Folders push compares with the upstream branch. On native Windows, also the shared names. */
const compared = (): string[] =>
  process.platform === 'win32'
    ? ['shared', ':!shared/settings.base.json']
    : ['shared/skills', 'shared/extras', 'shared/projects'];

/** Whether `to` has commits the upstream branch lacks, with compared files, not made by a push from here. */
function hasOthers(repo: string, to: string): boolean {
  const log = ['-c', 'log.showSignature=false', 'log', '--no-color', '--encoding=UTF-8'];
  // The mark keeps a commit without a subject from looking like no commit.
  const args = [...log, '--format=:%s', `@{u}..${to}`, '--', ...compared()];
  const subjects = orStop(repo, () => gitCaptureRaw(args, repo)).split('\n');
  return subjects.some((s) => s !== '' && s !== `:${pushSubject().trim()}`);
}

/** Take in the other machines' commits, as the pull is about to. Whether that worked. */
function fetched(repo: string): boolean {
  try {
    gitCaptureRaw(['fetch', '-q'], repo);
    return true;
  } catch {
    return false;
  }
}

/** The branches a `git push` would send `branch` to, with the commit each has now, asked from git. */
function pushTargets(repo: string, branch: string): { ref: string; commit: string }[] {
  let out: string;
  try {
    const args = ['-c', 'core.abbrev=40', 'push', '--dry-run', '--porcelain', '--no-verify'];
    out = gitCaptureRaw(args, repo);
  } catch (err) {
    // Git refused some or all of it, as the real push will.
    out = String((err as { stdout?: Buffer }).stdout);
  }
  // `<flag>\t<from>:<to>\t<old>..<new>`. New and refused branches have other flags.
  const line = /^[ +=]\t(\S+):refs\/heads\/(\S+)\t(?:([0-9a-f]{40,})\.\.)?/gm;
  return [...out.matchAll(line)]
    .filter(([, from]) => from === 'HEAD' || from === `refs/heads/${branch}`)
    .map(([, , ref, old]) => ({ ref, commit: old ?? 'HEAD' }));
}

/** The remote a `git push` of `branch` goes to, by name. Undefined for an address without a name. */
function pushRemote(repo: string, branch: string): string | undefined {
  const format = '--format=%(push:remotename)';
  const own = orStop(repo, () =>
    gitCaptureRaw(['for-each-ref', format, `refs/heads/${branch}`], repo),
  ).trim();
  return namedRemotes(repo).find((name) => addressOf(repo, name) === addressOf(repo, own));
}

/**
 * Stop when `git push` goes to another branch than the one the sync repo pulls from, and that has
 * files of other machines: push does not compare with it, so it would delete or undo them. Passes
 * when only this machine sent there, as to a fork, and when git refuses the push itself.
 *
 * @param repo - Sync repo root.
 */
export function assertPushTarget(repo: string): void {
  // Most runs end here, without asking the remote.
  if (upstreamRef(repo) === undefined || !hasOthers(repo, 'HEAD')) return;
  if (!fetched(repo) || !hasOthers(repo, 'HEAD')) return;
  const head = orStop(repo, () => gitCaptureRaw(['symbolic-ref', 'HEAD'], repo)).trim();
  const branch = head.replace('refs/heads/', '');
  const [remote, merge] = ['remote', 'merge'].map((k) =>
    configValue(repo, `branch.${branch}.${k}`),
  );
  // `assertTracked` stops for this one.
  if (remote === '.') return;
  const to = pushRemote(repo, branch);
  const isPulled = (ref: string): boolean => to === remote && `refs/heads/${ref}` === merge;
  const target = pushTargets(repo, branch).find(
    ({ ref, commit }) => !isPulled(ref) && hasOthers(repo, commit),
  );
  if (target === undefined) return;
  const start =
    to === undefined
      ? `:${gitLine(repo)} remote add pushes <address your pushes go to>`
      : `. Stop if the first does not show the address of your sync repo:${gitLine(repo)} remote get-url ${to}`;
  const from = `\`${merge.replace('refs/heads/', '')}\` of \`${remote}\``;
  const at = to === undefined ? 'another address' : `\`${to}\``;
  die(
    `your sync repo pulls from ${from}, but git pushes to \`${target.ref}\` of ${at}, which has files that no push from this machine sent. nomad does not compare with those, so it could delete or undo them. To pull from there instead, run these commands one at a time, then try again${start}` +
      followCommands(repo, branch, to ?? 'pushes', target.ref),
  );
}

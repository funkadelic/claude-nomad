import { withSpinner } from '../../render/spinner.ts';
import { die, forwardGitStderr, gitCaptureRaw } from '../../core/utils.ts';
import { gitProbe } from '../../core/git-probe.ts';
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

/** A branch git pushes to, with the commit it has now. None if the push would create it. */
type Target = { ref: string; commit: string | undefined };

/** Folders push compares with the upstream branch. On native Windows, also the shared names. */
const compared = (): string[] =>
  process.platform === 'win32'
    ? ['shared', ':!shared/settings.base.json']
    : ['shared/skills', 'shared/extras', 'shared/projects'];

/** Whether `to` has commits the upstream branch lacks, with compared files, not made by a push from here. */
function hasOthers(repo: string, to: string): boolean {
  // Not `git log`, whose output the user's settings change.
  const args = ['rev-list', '--encoding=UTF-8', '--format=:%s', `@{u}..${to}`, '--', ...compared()];
  const lines = orStop(repo, () => gitCaptureRaw(args, repo)).split('\n');
  return lines.some((s) => s.startsWith(':') && s !== `:${pushSubject().trim()}`);
}

/** Every address a push to the remote `name` goes to, at least one. */
const pushAddresses = (repo: string, name: string): string[] =>
  orStop(repo, () => gitCaptureRaw(['remote', 'get-url', '--push', '--all', name], repo))
    .trimEnd()
    .split('\n');

/** The name of the remote `own`, which can be an address. Undefined for an address no remote has. */
function pushRemote(repo: string, own: string): string | undefined {
  const names = namedRemotes(repo);
  if (names.includes(own)) return own;
  const address = addressOf(repo, own);
  return names.find((name) => address !== undefined && addressOf(repo, name) === address);
}

/** Whether git can only push to the branch it pulls from, as in most setups. Asks no remote. */
function goesWhereItPulls(repo: string, to: string, push: string, upstream: string): boolean {
  if (push !== upstream || configValue(repo, `remote.${to}.push`) !== '') return false;
  const address = addressOf(repo, to);
  return pushAddresses(repo, to).every((a) => a === address);
}

/** The branch that is checked out, what it follows, and where a push of it goes. */
function readPlace(
  repo: string,
  upstream: string,
): { branch: string; remote: string; merge: string; to: string | undefined; isHome: boolean } {
  const head = orStop(repo, () => gitCaptureRaw(['symbolic-ref', 'HEAD'], repo)).trim();
  const branch = head.replace('refs/heads/', '');
  const [remote, merge] = ['remote', 'merge'].map((k) =>
    configValue(repo, `branch.${branch}.${k}`),
  );
  const format = '--format=%(push:remotename) %(push)';
  const [own, push] = orStop(repo, () => gitCaptureRaw(['for-each-ref', format, head], repo))
    .trimEnd()
    .split(' ');
  const to = pushRemote(repo, own);
  const isHome = to === remote && goesWhereItPulls(repo, to, push, upstream);
  return { branch, remote, merge, to, isHome };
}

/** An environment in which git asks for no password. */
const quiet = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_ASKPASS: '',
});

/** Take in the other machines' commits, as the pull is about to. Whether that worked. */
function fetched(repo: string, env: NodeJS.ProcessEnv): boolean {
  try {
    gitCaptureRaw(['fetch', '-q'], repo, env);
    return true;
  } catch {
    return false;
  }
}

/**
 * The branches a `git push` would send `branch` to, asked from git. Undefined when an address did
 * not answer: git names the branches of each one that does, also of those it refuses.
 */
function pushTargets(
  repo: string,
  branch: string,
  addresses: number,
  env?: NodeJS.ProcessEnv,
): Target[] | undefined {
  let out: string;
  try {
    const args = ['-c', 'core.abbrev=40', 'push', '--dry-run', '--porcelain', '--no-verify'];
    out = gitCaptureRaw(args, repo, env);
  } catch (err) {
    const { stdout = '', stderr } = err as { stdout?: Buffer | string; stderr?: Buffer };
    out = String(stdout);
    if ((out.match(/^To /gm) ?? []).length < addresses) {
      if (env === undefined && stderr) forwardGitStderr(stderr);
      return undefined;
    }
  }
  // `<flag>\t<from>:<to>\t<old>..<new>`. A refused branch has another flag.
  const line = /^([ +=*])\t(\S+):refs\/heads\/(\S+)\t(?:([0-9a-f]{40,})\.\.)?/gm;
  return [...out.matchAll(line)]
    .filter(([, , from]) => from === 'HEAD' || from === `refs/heads/${branch}`)
    .map(([, flag, , ref, old]) => ({ ref, commit: flag === '*' ? undefined : (old ?? 'HEAD') }));
}

/** Stop when a place that git pushes to did not answer, so nobody can tell whether it has `what`. */
const dieForSilence = (repo: string, what: string): never =>
  die(
    `could not ask git where it pushes, so nomad cannot tell whether that has ${what}. Nothing was pushed. See what this says, then try again:${gitLine(repo)} push --dry-run --no-verify`,
  );

/** To how many addresses a push goes. */
const countAddresses = (repo: string, to: string | undefined): number =>
  to === undefined ? 1 : pushAddresses(repo, to).length;

/** Whether `commit` is `of` or comes before it. Not when this repo does not know it. */
const isBefore = (repo: string, commit: string, of: string): boolean =>
  gitProbe(['merge-base', '--is-ancestor', commit, of], repo) !== null;

/**
 * The commit after which nothing arrived where git pushes: `sent`, unless that is another branch or
 * address than the one that is pulled, which can have later ones. None if it has them all or refuses
 * them, or if several places have different ones. Stops when one does not answer.
 *
 * @param upstream - What `upstreamRef` returned.
 * @param sent - The last commit here that the upstream branch has.
 * @param isOffline - Return `sent` instead of stopping.
 */
export function lastArrived(
  repo: string,
  upstream: string,
  sent: string,
  isOffline = false,
): string | undefined {
  const { branch, to, isHome } = readPlace(repo, upstream);
  if (isHome) return sent;
  const targets = pushTargets(
    repo,
    branch,
    countAddresses(repo, to),
    isOffline ? quiet() : undefined,
  );
  if (targets === undefined) {
    if (isOffline) return sent;
    return dieForSilence(repo, 'the commits that the branch it pulls from does not have');
  }
  const found = targets.map(({ commit = sent }) => (isBefore(repo, commit, sent) ? sent : commit));
  const [last, ...others] = new Set(found);
  const isPart = others.length === 0 && last !== undefined && last !== 'HEAD';
  return isPart && isBefore(repo, last, 'HEAD') ? last : undefined;
}

/** Whether git pushes to another place than it pulls from, and that has every commit from here. */
export function hasArrivedElsewhere(repo: string): boolean {
  const upstream = upstreamRef(repo);
  if (upstream === undefined) return false;
  const { branch, to, isHome } = readPlace(repo, upstream);
  if (isHome) return false;
  const targets = pushTargets(repo, branch, countAddresses(repo, to), quiet()) ?? [];
  return targets.length > 0 && targets.every(({ commit }) => commit === 'HEAD');
}

/** Whether the target has files from elsewhere. A commit this repo does not know is from elsewhere. */
const isFromElsewhere = (repo: string, { commit }: Target): boolean =>
  commit !== undefined &&
  (gitProbe(['cat-file', '-e', `${commit}^{commit}`], repo) === null || hasOthers(repo, commit));

const WHY =
  'has files that no nomad push from this machine sent. nomad does not compare with those, so it could delete or undo them';

/** Stop for a target at another address than the one the same remote is pulled from. */
function dieForAddress(repo: string, name: string): never {
  const git = gitLine(repo);
  const key = `remote.${name}.pushurl`;
  // Only a setting of the sync repo itself can go with a fixed command.
  const isSet = gitProbe(['config', '--local', '--get-all', key], repo) !== null;
  const fix = isSet
    ? `run this:${git} config --unset-all "${key}"`
    : `find the \`pushurl\` or \`pushInsteadOf\` setting with this, and remove it from the place it names:${git} config --show-origin --get-regexp "pushurl|pushinsteadof"`;
  return die(
    `your sync repo pulls from \`${name}\`, but git pushes to another address, which ${WHY}. To push to where it pulls from, ${fix}\nThen run \`nomad pull\` before you push again, which keeps those files. That pull can replace changes here that you did not send. It keeps a copy in the backup folder.`,
  );
}

/** Stop for a target that is another branch than the one that is pulled. */
function dieForBranch(
  repo: string,
  branch: string,
  from: string,
  to: string | undefined,
  { ref }: Target,
): never {
  const at = to === undefined ? 'another address' : `\`${to}\``;
  const start =
    to === undefined
      ? `:${gitLine(repo)} remote add pushes <address your pushes go to>`
      : `. Stop if the first does not show the address of your sync repo:${gitLine(repo)} remote get-url ${to}`;
  return die(
    `your sync repo pulls from ${from}, but git pushes to \`${ref}\` of ${at}, which ${WHY}. If this machine sent them under another host name, set NOMAD_HOST back to that name. Otherwise you can pull from there instead, but this machine then no longer gets what the others send to ${from}. To do that, run these commands one at a time, then try again${start}` +
      followCommands(repo, branch, to ?? 'pushes', ref),
  );
}

/**
 * Stop when `git push` goes to another branch or address than the one the sync repo pulls from, and
 * that has files of other machines: push does not compare with it, so it would delete or undo them.
 * Passes when only pushes from this machine went there, as to a fork, and when git refuses the push.
 *
 * @param repo - Sync repo root.
 * @param isPulled - Whether git pull already succeeded. Then a remote that does not answer stops
 *   too, as the push could still go out. Before, the pull reports it, so git may not ask for a
 *   password yet either.
 * @param isKnown - What an earlier call returned: true needs no second question.
 * @returns Whether the remote was asked, so that asking again after the pull adds nothing.
 */
export function assertPushTarget(repo: string, isPulled = false, isKnown = false): boolean {
  if (isKnown) return true;
  const upstream = upstreamRef(repo);
  // Most runs end here.
  if (upstream === undefined || !hasOthers(repo, 'HEAD')) return false;
  const { branch, remote, merge, to, isHome } = readPlace(repo, upstream);
  // `assertTracked` stops for the first one.
  if (remote === '.' || isHome) return false;

  const addresses = countAddresses(repo, to);
  const env = isPulled ? undefined : quiet();
  const targets = withSpinner('Checking where git pushes', () =>
    env === undefined || fetched(repo, env) ? pushTargets(repo, branch, addresses, env) : undefined,
  );
  if (targets === undefined) {
    if (!isPulled) return false;
    return dieForSilence(repo, 'files from your other machines');
  }
  const target = targets.find((t) => isFromElsewhere(repo, t));
  if (target === undefined) return true;
  if (to === remote && `refs/heads/${target.ref}` === merge) return dieForAddress(repo, to);
  const from = `\`${merge.replace('refs/heads/', '')}\` of \`${remote}\``;
  return dieForBranch(repo, branch, from, to, target);
}

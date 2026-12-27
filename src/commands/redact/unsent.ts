/** Reads the files in commits of the sync repo that an earlier push made and could not send. */

import { join } from 'node:path';

import { eachBlob } from '../../core/git-blobs.ts';
import { gitProbe } from '../../core/git-probe.ts';
import { die, gitCaptureRaw } from '../../core/utils.ts';
import { blobsEver } from '../../sync/synced-history.ts';
import {
  emptyRemote,
  followCommands,
  gitLine,
  namedRemotes,
  orStop,
  upstreamRef,
} from '../../sync/synced-state.ts';
import { classifyWedge } from '../pull/wedge.ts';
import { headResolves } from '../push/first-push.ts';
import { repoExecOpts } from '../push/gitleaks.stage.ts';

/** A file in a commit: where it is in the sync repo, as a full path and as a repo path. */
type UnsentFile = { path: string; stagedRel: string };

/** Full name of the branch that is checked out, undefined when there is none, as in a rebase. */
const branchRef = (repo: string): string | undefined =>
  gitProbe(['symbolic-ref', '-q', 'HEAD'], repo)?.trim();

/** Whether the upstream is a copy of a remote branch, and not a branch on this machine. */
const followsRemote = (repo: string): boolean =>
  upstreamRef(repo)?.startsWith('refs/heads/') === false;

/** Git arguments for the commits that were not sent yet. */
function unsentRevs(repo: string): string[] {
  if (followsRemote(repo)) return ['@{u}..HEAD'];
  // Without a branch, as in a rebase, the commits the user goes back to are on one of them.
  const branches = branchRef(repo) === undefined ? ['--branches'] : [];
  return ['HEAD', ...branches, '--not', '--remotes'];
}

/**
 * Call `use` with each file content that the next push sends with the commits that are there now.
 *
 * @throws {NomadFatal} When git cannot read all of them.
 */
export function unsentFiles(repo: string, use: (file: UnsentFile, bytes: Buffer) => void): void {
  if (!headResolves(repo)) return;
  const revs = unsentRevs(repo);
  const listed = orStop(repo, () => gitCaptureRaw(['rev-list', '--objects', ...revs], repo));
  // Of what those commits changed, a merge can have brought what the other machines already have.
  const isNew = new Set(listed.split('\n').map((line) => line.split(' ')[0]));
  const names = new Map<string, Set<string>>();
  for (const [name, id] of blobsEver(repo, revs, [], '')) {
    if (isNew.has(id)) names.set(id, (names.get(id) ?? new Set()).add(name));
  }
  eachBlob([...names.keys()], repoExecOpts(repo), (id, bytes) => {
    for (const stagedRel of names.get(id)!) use({ path: join(repo, stagedRel), stagedRel }, bytes);
    names.delete(id);
  });
  if (names.size > 0) die('could not read the commits that were not sent yet. Try again');
}

/** Commands that make the branch follow the one with its name, when the only remote has that. */
function followSameName(repo: string, ref: string): string | undefined {
  const branch = ref.replace('refs/heads/', '');
  // With more remotes, this machine may not have fetched the right one yet.
  const [name, ...others] = namedRemotes(repo);
  if (name === undefined || others.length > 0) return undefined;
  const sent = gitProbe(['rev-parse', '--verify', '-q', `refs/remotes/${name}/${branch}`], repo);
  return sent === null ? undefined : followCommands(repo, branch, name, branch);
}

/** Whether nothing was ever sent from `repo`, as far as git and the remote can tell. */
function isNeverSent(repo: string): boolean {
  const ask = (...args: string[]): string => orStop(repo, () => gitCaptureRaw(args, repo));
  if (ask('for-each-ref', '--count=1', 'refs/remotes') !== '') return false;
  return ask('remote') === '' || emptyRemote(repo) !== undefined;
}

/** Why git cannot take a commit back now, and what to do first. */
const IN_THE_WAY = {
  rebase: 'in the middle of a rebase. Finish or abort it first',
  merge: 'in the middle of a merge. Finish or abort it first',
  'unmerged-index': 'left with files in conflict. Resolve them first',
  detached: 'not on a branch. Switch back to your branch first',
};

/**
 * How to take back the commits that were not sent. Only a command that is safe in the state the
 * repo is in: deleting a branch whose commits were sent, or HEAD in a rebase, breaks the repo.
 */
export function takeBackNote(repo: string): string {
  const wedge = classifyWedge(repo);
  const ref = branchRef(repo);
  if (wedge !== null || ref === undefined) {
    return `The sync repo is ${IN_THE_WAY[wedge ?? 'detached']}, then try again.`;
  }
  const command = (line: string): string =>
    `First take back what was not sent. This keeps your files as they are:${gitLine(repo)} ${line}`;
  if (followsRemote(repo)) {
    const sent = orStop(repo, () => gitCaptureRaw(['merge-base', 'HEAD', '@{u}'], repo)).trim();
    return command(`reset --soft ${sent.slice(0, 12)}`);
  }
  if (isNeverSent(repo)) return command('update-ref -d HEAD');
  const why = 'The branch of the sync repo does not follow a remote branch, so nomad cannot tell';
  const follow = followSameName(repo, ref);
  return follow === undefined
    ? `${why} how to take back what was not sent. Run nomad pull, fix what it stops on, then try again.`
    : `${why} yet how to take back what was not sent. Run these commands one at a time, then try again:${follow}`;
}

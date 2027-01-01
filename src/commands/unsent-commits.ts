/** Takes back commits that an earlier push could not send, so that this push checks and sends them. */

import { join, sep } from 'node:path';

import { isNeverSync } from '../core/config.never-sync.ts';
import { lexists } from '../core/fs-presence.ts';
import { gitCaptureRaw, log, warn } from '../core/utils.ts';
import { withSpinner } from '../render/spinner.ts';
import { blobsHere } from '../sync/remap.theirs.ts';
import { isRootSkillExcluded } from '../sync/skills-sync.ts';
import { unsentCommits } from '../sync/synced-history.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { relOf } from '../sync/synced-roots.ts';
import { orStop, upstreamOf, upstreamRef, type SyncedState } from '../sync/synced-state.ts';
import { copiedRoots, treeOf } from './local-copies.ts';
import { headResolves } from './push/first-push.ts';
import { unsentLeak } from './push/gitleaks.unsent.ts';
import { hasArrivedElsewhere, lastArrived } from './push/push-target.ts';
import { attempt } from './save-staged.ts';
import { takeBack } from './taken-back.ts';

/** The files in git that differ on disk from the commit `base`, by repo path. */
function changedSince(repo: string, base: string, ...flags: string[]): string[] {
  const args = ['diff', '--name-only', '--no-renames', ...flags, '-z', base];
  return orStop(repo, () => gitCaptureRaw(args, repo))
    .split('\0')
    .filter(Boolean);
}

/** The last commit here that the upstream branch has. */
const lastSent = (repo: string): string =>
  orStop(repo, () => gitCaptureRaw(['merge-base', '@{u}', 'HEAD'], repo)).trim();

/** What a dry run knows of the commits that the real push would take back. */
export type TakenBack = {
  /** The commit it would go back to. */
  base: string;
  /** The files in the later ones, by repo path. */
  paths: ReadonlySet<string>;
  /** Those of them that would then be as in `base` again, as they were changed back or deleted here. */
  undone: ReadonlySet<string>;
};

/**
 * Those of `paths` that push would make the same as in `base`. None that cannot be read here.
 *
 * @param synced - What push leaves alone, and what the rebase merged, which still goes out.
 */
function undoneHere(
  repo: string,
  base: string,
  paths: ReadonlySet<string>,
  { spare, merged }: Pick<SyncedState, 'spare' | 'merged'>,
): Set<string> {
  const { roots, sessions } = copiedRoots(repo);
  const sent = treeOf(repo, base);
  const undone = [...roots, ...sessions].flatMap((root) => {
    const isSkills = root.repo === 'shared/skills';
    // Push leaves a copy of a file that is gone here, except in these.
    const isMirrored = isSkills || root.repo.endsWith('/.claude');
    const inRoot = [...paths]
      .filter((path) => path === root.repo || path.startsWith(`${root.repo}/`))
      .filter((path) => merged?.has(path) !== true)
      .map((path) => ({ path, rel: relOf(root, path), abs: join(root.local, relOf(root, path)) }));
    const [here, gone] = [true, false].map((is) =>
      inRoot.filter(
        ({ rel, abs }) =>
          (lexists(abs) && !(isSkills && isRootSkillExcluded(rel.split(sep)[0]))) === is,
      ),
    );
    const blobs = attempt(() =>
      blobsHere(
        repo,
        here.map(({ abs }) => abs),
        root.local,
      ),
    );
    return [
      ...here.filter(
        ({ path, abs }) => spare.has(abs) || (sent.has(path) && blobs?.get(abs) === sent.get(path)),
      ),
      // One that must never sync stops the push.
      ...gone.filter(({ path }) => isMirrored && !sent.has(path) && !isNeverSync(path)),
    ].map(({ path }) => path);
  });
  return new Set(undone);
}

/**
 * Take back the commits that pushes from this machine made and could not send. Their files stay
 * staged, so this push checks, scans, commits and names them like any others. Where git pushes to
 * another place, only those that have not arrived there, or all when they have a private file or their
 * scan finds something. Commits that someone else made stay as they are, with a warning about private
 * files.
 *
 * @param isPrivate - Tells whether a repo path must not go out.
 * @param synced - What `readSynced` found, and what this push left alone.
 * @returns For a dry run, what the real push would take back, if anything.
 */
export function takeBackUnsent(
  repo: string,
  isPrivate: (path: string) => boolean,
  dryRun: boolean,
  synced: Pick<SyncedState, 'repo' | 'commit' | 'spare' | 'merged'>,
): TakenBack | undefined {
  const upstream = upstreamOf(synced);
  if (upstream === undefined) return undefined;
  // Before the scan: `@{u}` can move on meanwhile, and a reset to it would undo what others sent.
  const sent = lastSent(repo);
  const { paths, isOwn } = unsentCommits(repo);
  if (paths.size === 0) return undefined;
  const found = [...paths].filter(isPrivate);
  if (!isOwn) {
    if (found.length > 0) {
      warn(
        `this push ${dryRun ? 'would send' : 'sends'} the text of ${fileCount(found.length)} that should stay private: ${nameList(found)}. It is in commits in the sync repo that were never sent, and nomad did not make all of them, so it leaves them as they are. If the text holds a secret, replace that secret`,
      );
    }
    return undefined;
  }
  const isClean = (): boolean =>
    dryRun || withSpinner('Checking commits that were not sent', () => unsentLeak(repo)) === null;
  const arrived = lastArrived(repo, upstream, sent);
  if (arrived === undefined && found.length === 0 && isClean()) return undefined;
  const base = arrived ?? sent;
  if (dryRun) return { base, paths, undone: undoneHere(repo, base, paths, synced) };
  takeBack(repo, base);
  return undefined;
}

/**
 * Name the files a dry run would still send from the commits that the real push takes back.
 *
 * @param taken - Files that the real push leaves out.
 */
export function reportTakenBack(
  repo: string,
  back: TakenBack | undefined,
  taken: ReadonlySet<string>,
): void {
  if (back === undefined) return;
  // Not what only differs on disk, nor what is as in `base` again, as after `pull --take-synced`.
  const left = changedSince(repo, back.base).filter(
    (path) => back.paths.has(path) && !taken.has(path),
  );
  if (left.length === 0) return;
  log(
    `an earlier push could not send its commit, so this one would send what is left of its changes to ${fileCount(left.length)}: ${nameList(left)}`,
  );
}

/**
 * Before a pull: say that a push did not go out, as the pull goes back to what that push had. Commits
 * of someone else need no push from nomad, and those a fork has did go out.
 *
 * @param opts.isAlone - Whether no push follows in the same run.
 */
export function warnBeforePull(
  repo: string,
  { isAlone = false, dryRun = false }: { isAlone?: boolean; dryRun?: boolean },
): void {
  if (!isAlone || upstreamRef(repo) === undefined) return;
  const { paths, isOwn } = unsentCommits(repo);
  if (!isOwn || paths.size === 0 || hasArrivedElsewhere(repo)) return;
  warn(
    `an earlier push did not go out: ${nameList([...paths])}. This pull ${dryRun ? 'could' : 'can'} put the version of that push back over what you changed here since, after saving a copy. To send what is here now instead, run \`nomad push\` before you pull`,
  );
}

/**
 * The files in the commits that the next push takes back, and the commit it goes back to. Undefined
 * without such commits, as for one that someone else made or that a fork has or refuses. Only asks a
 * remote where git pushes to another place than it pulls from.
 *
 * @param isOffline - Go by the last commit that was sent when that place does not answer.
 */
export function ownWaiting(
  repo: string,
  isOffline = false,
): { base: string; paths: string[] } | undefined {
  const upstream = upstreamRef(repo);
  if (upstream === undefined || !headResolves(repo)) return undefined;
  const { paths, isOwn } = unsentCommits(repo);
  if (!isOwn || paths.size === 0) return undefined;
  const base = lastArrived(repo, upstream, lastSent(repo), isOffline);
  return base === undefined ? undefined : { base, paths: [...paths] };
}

/** What `git status` would add once the commits after `base`, if any, are taken back. */
export function takenBackStatus(repo: string, base: string | undefined): string {
  if (base === undefined) return '';
  return changedSince(repo, base, '--diff-filter=d')
    .map((path) => `A  ${path}\0`)
    .join('');
}

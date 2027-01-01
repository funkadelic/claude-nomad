/**
 * What nomad remembers in the sync repo about its commits that did not go out. `HERE` is a tree: the
 * files as they were on this machine when it made the last commit. A rebase can merge another
 * machine's changes into that commit later. `TAKEN` is a commit that a push took back to make it again.
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { gitProbe } from '../core/git-probe.ts';
import { gitCaptureRaw, gitOrFatal } from '../core/utils.ts';
import { unsentCommits } from '../sync/synced-history.ts';
import { relOf, type SyncedRoot } from '../sync/synced-roots.ts';
import { idsOnDisk, lsTree, orStop, upstreamRef, type SyncedState } from '../sync/synced-state.ts';
import { copiedRoots, trackedFiles } from './local-copies.ts';
import { isOnDisk } from './private-staged.ts';
import { attempt, notingStaged } from './save-staged.ts';

const HERE = 'refs/nomad/here';
export const TAKEN = 'refs/nomad/taken-back';

/** A file as `git ls-tree` has it. */
type Entry = { mode: string; blob: string };

/** The files that stay as the rebase left them: by repo path, what this machine has, if anything. */
export type Merged = ReadonlyMap<string, Entry | undefined>;

const has = (repo: string, ref: string): boolean =>
  gitProbe(['rev-parse', '--verify', '-q', ref], repo) !== null;

/** Whether the file at `abs` is still `entry`, or still missing. Not one that cannot be read. */
function isSame(state: SyncedState, abs: string, path: string, entry: Entry | undefined): boolean {
  const wanted = entry && `${state.modes ? entry.mode : '100644'} ${entry.blob}`;
  const ids = attempt(() => idsOnDisk(state, [{ abs, repoPath: path, wanted: [wanted] }])[0]);
  return wanted === undefined ? ids?.length === 0 : ids?.includes(wanted) === true;
}

/**
 * The files that other machines changed, added or deleted since nomad made the commits that wait,
 * and that nobody changed here since. Push must not copy these: the rebase has put both changes
 * together. Not in `.planning` and for root files, where the version here counts, as in a pull.
 *
 * @param before - The last commit before the rebase. It counts when an older nomad made the commits.
 */
export function mergedSince(repo: string, state: SyncedState, before: string | null): Merged {
  if (before === null || upstreamRef(repo) === undefined) return new Map();
  const { paths, isOwn } = unsentCommits(repo);
  const isNoted = has(repo, HERE);
  // Noted without a commit that waits: a push went out, and was stopped before it was recorded.
  if (!isOwn || (paths.size === 0 && !isNoted)) return new Map();
  const here = isNoted ? HERE : before.trim();
  const diff = ['diff', '--name-only', '--no-renames', '-z', here, 'HEAD', '--', 'shared'];
  const changed = orStop(repo, () => gitCaptureRaw(diff, repo))
    .split('\0')
    .filter(Boolean);
  if (changed.length === 0) return new Map();
  const entries = new Map(lsTree(repo, here, 'shared/').map((e) => [e.path, e]));
  const { roots, sessions } = copiedRoots(repo);
  const isPulled = ({ repo: path }: SyncedRoot): boolean =>
    !/^shared\/extras\/[^/]+\/(?!\.claude$)/.test(path);
  const merged = [...roots, ...sessions].filter(isPulled).flatMap((root) =>
    changed
      .filter((path) => path.startsWith(`${root.repo}/`))
      .filter((path) => isSame(state, join(root.local, relOf(root, path)), path, entries.get(path)))
      .map((path) => [path, entries.get(path)] as const),
  );
  return new Map(merged);
}

/** Undo what the copy steps did to the `merged` files. Call it while the commits still wait. */
export function restoreMerged(repo: string, merged: Merged, dryRun: boolean): void {
  if (dryRun || merged.size === 0) return;
  const tracked = trackedFiles(repo);
  const paths = [...merged.keys()];
  // Another machine deleted these, and the copies are the same as the files here.
  for (const path of paths.filter((p) => !tracked.has(p) && isOnDisk(repo, p))) {
    rmSync(join(repo, path));
  }
  const kept = paths.filter((path) => tracked.has(path));
  if (kept.length === 0) return;
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const args = ['restore', '--source=HEAD', '--staged', '--worktree', ...fromStdin];
  notingStaged(repo, () =>
    gitOrFatal(['--literal-pathspecs', ...args], 'git restore', repo, kept.join('\0')),
  );
}

/** Remember the files of this machine, right after nomad committed them. */
export function noteHere(repo: string, merged: Merged = new Map()): void {
  let tree = 'HEAD^{tree}';
  if (merged.size > 0) {
    const tmp = mkdtempSync(join(tmpdir(), 'nomad-here-'));
    try {
      const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') };
      const none = `0 ${'0'.repeat(40)}`;
      const idOf = (e: Entry | undefined): string => (e ? `${e.mode} ${e.blob}` : none);
      const lines = [...merged].map(([path, e]) => `${idOf(e)}\t${path}\0`);
      gitCaptureRaw(['read-tree', 'HEAD'], repo, env);
      gitCaptureRaw(['update-index', '-z', '--index-info'], repo, env, lines.join(''));
      tree = gitCaptureRaw(['write-tree'], repo, env).trim();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  gitCaptureRaw(['update-ref', HERE, tree], repo);
}

/** Undo the last commits back to `base`, and remember them until this push is over. */
export function takeBack(repo: string, base: string): void {
  gitOrFatal(['update-ref', TAKEN, 'HEAD'], 'git update-ref', repo);
  notingStaged(repo, () => gitOrFatal(['reset', '-q', '--soft', base], 'git reset', repo));
}

/** Forget the commits that a push took back, as it is over. Once what it sent is recorded, `HERE` too. */
export function forgetTaken(repo: string, isRecorded: boolean): void {
  for (const ref of isRecorded ? [TAKEN, HERE] : [TAKEN]) gitProbe(['update-ref', '-d', ref], repo);
}

/** Forget the files of the last commit once a pull has brought the synced ones, if none waits. */
export function forgetHere(repo: string): void {
  if (has(repo, HERE) && attempt(() => unsentCommits(repo).paths.size) === 0) {
    forgetTaken(repo, true);
  }
}

/**
 * Put back the commits that a push took back before it stopped or was killed, so that they wait
 * again. Their files stay as they are staged. Not when there is a new commit since.
 */
export function putBackTaken(repo: string): void {
  if (!has(repo, TAKEN)) return;
  const [head, taken] = ['HEAD', TAKEN].map((ref) => gitProbe(['rev-parse', ref], repo));
  const isBefore = gitProbe(['merge-base', '--is-ancestor', 'HEAD', TAKEN], repo) !== null;
  if (isBefore && head !== taken) {
    notingStaged(repo, () => gitOrFatal(['reset', '-q', '--soft', TAKEN], 'git reset', repo));
  }
  forgetTaken(repo, false);
}

/**
 * Takes staged files that no commit has out of the next push once a `.gitignore` hides them. A push
 * that stopped leaves its files staged, and git goes by no rule for a staged file.
 */

import { existsSync, lstatSync, rmdirSync } from 'node:fs';
import { join, sep } from 'node:path';

import { backupBase } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { die, gitErrorText, gitOrFatal, warn } from '../core/utils.ts';
import { parentsOf } from '../sync/remap.mirror.ts';
import { obstruction } from '../sync/remap.selective.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { cleanFolder } from '../sync/synced-clean.ts';
import { rulesFrom, rulesOnDisk } from '../sync/synced-ignore.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { relOf, type SyncedRoot } from '../sync/synced-roots.ts';
import { orStop } from './held-files.ts';
import { bytes, listBytes } from './repo-names.ts';
import { copiedRoots, rulesHere, trackedFiles, treeOf } from './local-copies.ts';
import { notingStaged, saveByHand, unusedStamp } from './save-staged.ts';

/**
 * The staged files that no commit has, `git add -N` ones too: git's bytes for each, by repo path.
 *
 * @param base - Go by this commit instead of the last one.
 */
function stagedNew(repo: string, base?: string): Map<string, string[]> {
  const found = Map.groupBy(new Set(listBytes(repo, ['ls-files', '-z', '--', 'shared'])), (name) =>
    bytes(name).toString(),
  );
  if (found.size === 0) return found;
  const tracked = base === undefined ? trackedFiles(repo) : treeOf(repo, base).keys();
  for (const path of tracked) found.delete(path);
  return found;
}

/** Where a repo path is on this machine, `''` for one that push copies from nowhere. */
export function placeOf({ roots, sessions }: ReturnType<typeof copiedRoots>, path: string): string {
  const isIn = (root: SyncedRoot): boolean => path.startsWith(`${root.repo}/`);
  const root = roots.find(isIn);
  if (root !== undefined) return join(root.local, relOf(root, path));
  const session = sessions.find(isIn);
  // Directly in a session folder, push copies only transcripts, and so no `.gitignore`.
  const isCopied = session !== undefined && relOf(session, path).includes(sep);
  return isCopied ? join(session.local, relOf(session, path)) : '';
}

/** Which text of the `.gitignore` at a repo path counts. `here`: its place on this machine, `''` for none. */
type RulesAt = (repo: string, path: string, here: string) => Buffer | undefined;

/** Those in the sync repo folder. Once push has copied, `git add` goes by them for the next commit. */
export const rulesInRepo: RulesAt = (repo, path) => rulesOnDisk(join(repo, path));

/** Those a pull leaves here: the ones here, and those only the sync repo has. */
const rulesForPull: RulesAt = (repo, path, here) =>
  lexists(here) ? rulesHere(here) : rulesOnDisk(join(repo, path));

/**
 * Those here, before push copies. One that is only in the sync repo counts later: in session folders and
 * in the shared folders of native Windows. Elsewhere, push does not delete it there.
 */
const rulesBeforeCopy: RulesAt = (repo, path, here) => {
  const isKept = /^shared\/(skills|extras\/[^/]+\/\.(planning|claude))\//.test(path);
  const isDeletable = here !== '' && !isKept;
  return isDeletable && !lexists(here) ? undefined : rulesForPull(repo, path, here);
};

/** What push would do with the session files, by local path. Without a `selection`, it copies all. */
export type WouldCopy = {
  selection?: { changed: ReadonlySet<string> };
  /** Not copied, as the sync repo has a newer version. */
  withheld?: ReadonlySet<string>;
};

/**
 * `rulesInRepo` for a dry run, which copies nothing. Outside session folders, push itself leaves out
 * what a new rule of another machine hides.
 */
export const rulesOnceCopied =
  ({ selection, withheld }: WouldCopy): RulesAt =>
  (repo, path, here) => {
    if (!path.startsWith('shared/projects/')) return rulesBeforeCopy(repo, path, here);
    const isCopied = selection?.changed.has(here) !== false && withheld?.has(here) !== true;
    return (isCopied ? rulesForPull : rulesInRepo)(repo, path, here);
  };

/** The staged files that no commit has and that `rulesAt` hides. One that hides itself counts too. */
function privateStaged(repo: string, rulesAt: RulesAt, base?: string): Map<string, string[]> {
  if (!existsSync(join(repo, '.git'))) return new Map();
  return orStop(repo, () => {
    const staged = stagedNew(repo, base);
    if (staged.size === 0) return staged;
    const copied = copiedRoots(repo);
    const rules = rulesFrom(repo, [...staged.keys()], (path) =>
      rulesAt(repo, path, placeOf(copied, path)),
    );
    return new Map([...staged].filter(([path]) => rules.has(path)));
  });
}

/** Whether a file or link is at a repo path, and no link in a folder above it. */
export function isOnDisk(repo: string, path: string): boolean {
  const abs = join(repo, path);
  const isClear = obstruction(join(repo, 'shared'), abs) === undefined;
  return isClear && lstatSync(abs, { throwIfNoEntry: false }) !== undefined;
}

/**
 * Remove the folders in `base` that `rels` left empty. No other empty one: a link here can lead to it.
 * `base` stays: on native Windows, push only sends a shared folder that the sync repo has.
 */
function dropEmptyParents(base: string, rels: string[]): void {
  for (const rel of rels) {
    try {
      for (const dir of parentsOf(rel).slice(1).reverse()) rmdirSync(join(base, dir));
    } catch {
      // The first one that is not empty, or that is gone already.
    }
  }
}

/**
 * Remove nomad's copies of `paths` from the sync repo folder. A memory file that is still here keeps
 * its copy, as push copies private ones too, and only once.
 *
 * @returns Those saved first, as this machine has no such file or a different one.
 */
function dropCopies(repo: string, paths: string[], ts: string, dryRun: boolean): string[] {
  const { roots, sessions } = copiedRoots(repo);
  const byRepo = new Map([...roots, ...sessions].map((root) => [root.repo, root]));
  return [...byRepo.values()].flatMap((root) => {
    const found = paths
      .filter((path) => path.startsWith(`${root.repo}/`) && isOnDisk(repo, path))
      .map((path) => relOf(root, path))
      .filter((rel) => !sessions.includes(root) || !lexists(join(root.local, rel)));
    const place = { local: root.local, isSynced: true };
    const { saved, isCleaned } = cleanFolder(repo, root.repo, found, place, ts, dryRun);
    if (isCleaned) dropEmptyParents(join(repo, root.repo), found);
    return saved;
  });
}

/**
 * Take staged files that `rulesAt` hides out of the index. What the user staged is saved and named, and
 * so are copies that differ from the file here. After a failure partway, all are still staged.
 *
 * @param ts - Backup timestamp of this run.
 * @param rulesAt - Which rules count.
 * @param opts.dryRun - Only name them.
 * @param opts.known - Paths that this dry run found already.
 * @param opts.isQuiet - Name nothing.
 * @param opts.base - See {@link stagedNew}.
 * @returns Their repo paths.
 */
function dropHidden(
  repo: string,
  ts: string,
  rulesAt: RulesAt,
  opts: { dryRun?: boolean; known?: ReadonlySet<string>; isQuiet?: boolean; base?: string } = {},
): ReadonlySet<string> {
  const { dryRun = false, known, isQuiet = false, base } = opts;
  const found = privateStaged(repo, rulesAt, base);
  const paths = [...found.keys()].filter((path) => known?.has(path) !== true);
  if (paths.length === 0 || isQuiet) return new Set(paths);
  const stamp = unusedStamp(ts);
  const root = join(backupBase(), stamp);
  // The run can have saved other things there.
  const isSaved = (): boolean => unusedStamp(stamp) !== stamp;
  const names = new Set<string>();
  try {
    const copied = copiedRoots(repo);
    const isGone = (path: string): boolean => !lexists(placeOf(copied, path) || join(repo, path));
    const gone = new Set(paths.filter(isGone));
    for (const path of saveByHand(repo, paths, gone, dryRun ? undefined : root)) names.add(path);
    for (const path of dropCopies(repo, paths, stamp, dryRun)) names.add(path);
    if (!dryRun) {
      const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
      const args = ['--literal-pathspecs', 'rm', '--cached', '-q', '-f', ...fromStdin];
      // As git's bytes: a name that is not UTF-8 reads back changed.
      const input = bytes(paths.flatMap((path) => found.get(path)!).join('\0'));
      notingStaged(repo, () => gitOrFatal(args, 'git rm', repo, input));
    }
  } catch (err) {
    // The message of a failed git command would show its arguments.
    const { stderr } = err as { stderr?: Buffer };
    const why = stderr === undefined ? errorText(err) : gitErrorText(stderr).trim();
    const saved = isSaved() ? ` What nomad saved so far is in ${escapeUnsafe(root)}.` : '';
    die(
      `could not take files that an ignore rule hides now out of the next push (${escapeUnsafe(why)}). Nothing was sent.${saved} ` +
        `Check that git works in ${escapeUnsafe(repo)}, that you may change the files in it, and that nomad can write to ${escapeUnsafe(backupBase())}. Then try again.`,
    );
  }
  if (names.size > 0) report([...names], dryRun, isSaved() ? root : '', known !== undefined);
  return new Set(paths);
}

/**
 * Name the files, and say how to share one.
 *
 * @param root - Where the copies are, `''` without any.
 * @param isTheirs - Whether only the sync repo has the rule, so that a pull must bring it first.
 */
function report(names: string[], dryRun: boolean, root: string, isTheirs: boolean): void {
  const which = `${fileCount(names.length)} that an ignore rule hides now out of what \`nomad push\` sends`;
  const list = nameList(names);
  const copies = root === '' ? '' : ` Copies are in ${escapeUnsafe(root)}.`;
  const edit = isTheirs
    ? 'run `nomad pull` to get the rule that hides it, edit it'
    : 'edit the rule that hides it';
  warn(
    dryRun
      ? `would take ${which}, and first save the versions that are not on this machine: ${list}`
      : `took ${which}: ${list}.${copies} To share one, ${edit} (in \`.planning\`, session folders, skills and project \`.claude\` folders, deleting the .gitignore is not enough), make sure the file is in your project or in ~/.claude and not only in the sync repo, then push`,
  );
}

/** What a push knows about itself. `isPulledFirst`: the push half of a sync dry run. */
type PushOpts = { dryRun?: boolean; isPulledFirst?: boolean };

/** `dropHidden` for a pull, after its rebase and before it copies anything. */
export function dropPrivateStaged(repo: string, ts: string, dryRun: boolean): void {
  dropHidden(repo, ts, rulesForPull, { dryRun });
}

/**
 * `dropHidden` for a push, after its rebase and before it copies anything over a version the user
 * staged. In a sync dry run, the pull half named the files already.
 */
export const dropPrivateFirst = (
  repo: string,
  ts: string,
  { dryRun, isPulledFirst: isQuiet = false }: PushOpts,
): ReadonlySet<string> =>
  dropHidden(repo, ts, isQuiet ? rulesForPull : rulesBeforeCopy, { dryRun, isQuiet });

/**
 * `dropHidden` again, once push has copied, by the rules of the next commit: another machine can have
 * changed one that is here too.
 *
 * @param opts.base - Commit the real push would go back to first, see `takeBackUnsent`.
 * @param known - What `dropPrivateFirst` returned.
 * @param would - What a dry run would have copied.
 * @returns The files of both.
 */
export function dropPrivateLast(
  repo: string,
  ts: string,
  { dryRun = false, base }: PushOpts & { base?: string },
  known: ReadonlySet<string>,
  would: WouldCopy,
): ReadonlySet<string> {
  const rulesAt = dryRun ? rulesOnceCopied(would) : rulesInRepo;
  return new Set([...known, ...dropHidden(repo, ts, rulesAt, { dryRun, known, base })]);
}

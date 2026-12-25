/**
 * Finds the private files that a rebase exposes, for the list in `held-files.ts`: another machine
 * can remove their `.gitignore` rule, start syncing their folder, or share a file of that name.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { gitProbe } from '../core/git-probe.ts';
import { die, gitCaptureRaw, gitStatusPorcelainZ, warn } from '../core/utils.ts';
import { pruneEmptyDirs } from '../sync/remap.mirror.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { isSameContent } from '../sync/synced-clean.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { bare, finder, listPath, orStop, readList, writeList } from './held-files.ts';
import {
  hiddenHere,
  hiddenPaths,
  isCommitted,
  localFiles,
  type LocalFile,
  type LocalFiles,
  type Rules,
  rulesIn,
  rulesNow,
  trackedFiles,
} from './local-copies.ts';
import { classifyWedge } from './pull/wedge.ts';

/** What a rebase can change, as it was before. */
type Before = {
  local: LocalFiles;
  tracked: Set<string>;
  /** The rules on disk, and those of an earlier run that could not finish its check. */
  rules: Rules[];
  isUnfinished: boolean;
};

/** Holds the commit from before the first rebase whose changes are not checked yet. */
const markPath = (repo: string): string => `${listPath(repo)}-from`;

/** What git ignores, a folder as one path with a slash at the end if a rule hides all of it. */
const hiddenIn = (repo: string): string[] =>
  gitStatusPorcelainZ(repo, { untrackedAll: true, noRenames: true, ignored: true })
    .split('\0')
    .filter((record) => record.startsWith('!!'))
    .map((record) => record.slice(3));

/** The hidden files in one hidden folder, one by one. */
const filesIn = (repo: string, folder: string): string[] => {
  const list = ['ls-files', '-z', '--others', '--ignored', '--exclude-standard'];
  const files = gitCaptureRaw(['--literal-pathspecs', ...list, '--', folder], repo);
  return files.split('\0').filter(Boolean);
};

/** What `rules` hide of `paths`, as list entries. */
const entriesBy = (repo: string, paths: string[], rules: Rules[]): string[] =>
  rules.flatMap((one) => [...hiddenPaths(repo, paths, one).values()]);

/**
 * Add everything git ignores now to the list, also the files here that the next push would copy into
 * the sync repo for the first time. Call it before anything that can bring another
 * machine's `.gitignore`: a run stopped after that must not lose what was private.
 *
 * @param shared - Hidden copies whose rule the user removed on this machine, so not private.
 */
export function noteHidden(repo: string, shared: string[] = []): Before {
  return orStop(repo, () => {
    const mark = markPath(repo);
    const isUnfinished = existsSync(mark);
    const from = isUnfinished ? `${readFileSync(mark, 'utf8').trim()}^{commit}` : '';
    const old = gitProbe(['rev-parse', '--verify', '-q', from], repo)?.trim();
    const tracked = trackedFiles(repo);
    const local = localFiles(repo, tracked);
    const rules = [rulesNow(repo), ...(old ? [rulesIn(repo, old)] : [])];

    const hasShared = (folder: string): boolean =>
      folder.endsWith('/') && shared.some((path) => path.startsWith(folder));
    const hidden = hiddenIn(repo).flatMap((path) => (hasShared(path) ? filesIn(repo, path) : path));
    const unsent = local.files.map(({ path }) => path).filter((path) => !tracked.has(path));
    const all = new Set([...readList(repo), ...hidden, ...entriesBy(repo, unsent, rules)]);
    for (const path of shared) all.delete(path);
    writeList(repo, [...all]);
    const head = gitProbe(['rev-parse', '--verify', '-q', 'HEAD'], repo);
    if (!isUnfinished && head !== null) {
      mkdirSync(dirname(mark), { recursive: true });
      writeFileSync(mark, head.trim());
    }
    return { local, tracked, rules, isUnfinished };
  });
}

/** Remove the sync repo's copy of a file that now has another path there, if this machine has it. */
function removeOldCopy(repo: string, path: string, abs: string): void {
  const copy = join(repo, path);
  if (!lexists(copy) || !isSameContent(copy, abs)) return;
  rmSync(copy);
  pruneEmptyDirs(dirname(copy));
}

/**
 * Follow a changed path-map.json: files on the list whose project has another name now, and files
 * push only copies since then that the rules before the rebase hide.
 *
 * @returns The new list, and the repo paths that are new.
 */
function followMap(
  repo: string,
  before: Before,
  files: LocalFile[],
  tracked: ReadonlySet<string>,
): { entries: string[]; added: Set<string> } {
  const list = readList(repo);
  const find = finder(list);
  const oldPaths = new Map<string, string[]>();
  for (const { abs, path } of before.local.files) {
    oldPaths.set(abs, [...(oldPaths.get(abs) ?? []), path]);
  }
  const paths = new Set(files.map(({ path }) => path));
  const added = new Set<string>();
  const entries: string[] = [];
  const left = new Set<string>();
  for (const { abs, path } of files) {
    const old = oldPaths.get(abs) ?? [];
    if (old.includes(path)) continue;
    added.add(path);
    const from = old.find((one) => find(one) !== undefined);
    if (from === undefined) continue;
    const entry = find(from)!;
    // A folder stays a folder: what is below it has the same path in both.
    const end = path.length - (from.length - entry.length);
    entries.push(entry.endsWith('/') ? path.slice(0, end) : path);
    if (paths.has(from) || tracked.has(from)) continue;
    removeOldCopy(repo, from, abs);
    left.add(entry);
  }
  const isGone = (entry: string): boolean => left.has(entry) && !lexists(join(repo, bare(entry)));
  entries.push(...list.filter((entry) => !isGone(entry)));
  return { entries: [...entries, ...entriesBy(repo, [...added], before.rules)], added };
}

/** Update the list after a rebase: what is still hidden goes, and what became exposed comes. */
function settle(repo: string, before: Before, isPush: boolean): void {
  const tracked = trackedFiles(repo);
  const { files, problem, isMapThere } = localFiles(repo, tracked);
  if (problem !== undefined && (isMapThere || before.local.isMapThere || before.isUnfinished)) {
    // The mark stays, so that the next run checks against the same rules.
    if (!isPush) return;
    die(
      `${escapeUnsafe(problem)}. Without it nomad cannot tell which files of your projects are private. Nothing was sent. Repair path-map.json in ${escapeUnsafe(repo)}, or run \`nomad pull\` once another machine has pushed a repaired one, then push again.`,
    );
  }
  const { entries, added } = followMap(repo, before, files, tracked);
  const listed = new Set(entries);
  const find = finder(entries);
  // Another machine shares a file of that name. One that was in git before is only private if the
  // list has it by its own name: otherwise it was shared, and has been changed here since.
  const taken = files.filter(
    (file) =>
      tracked.has(file.path) &&
      find(file.path) !== undefined &&
      (listed.has(file.path) || added.has(file.path) || !before.tracked.has(file.path)) &&
      !isCommitted(repo, file),
  );
  const open = entries.filter((entry) => !tracked.has(entry));
  const hidden = hiddenPaths(repo, open);
  const shown = open.filter((entry) => !hidden.has(entry));
  const safe = hiddenHere(repo, shown);
  writeList(repo, [
    ...shown.filter((entry) => !safe.has(entry)),
    ...taken.map((file) => file.path),
  ]);
  rmSync(markPath(repo), { force: true });
}

/**
 * Run `rebase` and remember the files it exposes: those git ignored before it and not after.
 *
 * @param shared - See {@link noteHidden}.
 * @param isPush - Whether this run sends files, and so must stop when it cannot tell which are private.
 */
export function rebaseHolding(
  repo: string,
  shared: string[],
  rebase: () => void,
  isPush = false,
): void {
  if (!existsSync(join(repo, '.git'))) return rebase();
  const before = noteHidden(repo, shared);
  try {
    rebase();
  } finally {
    // Stopped halfway, the rules are not final: keep the whole list for the next run.
    if (classifyWedge(repo) === null) orStop(repo, () => settle(repo, before, isPush));
  }
}

/**
 * After a pull was applied, name the private files it replaced with another machine's. They are
 * shared from now on.
 *
 * @param ts - Backup timestamp of the pull, which saved them.
 */
export function releaseReplaced(repo: string, ts: string): void {
  const list = readList(repo);
  if (list.length === 0) return;
  orStop(repo, () => {
    const tracked = trackedFiles(repo);
    const kept = new Set(
      localFiles(repo, tracked)
        .files.filter((file) => !isCommitted(repo, file))
        .map(({ path }) => path),
    );
    const replaced = list.filter((entry) => tracked.has(entry) && !kept.has(entry));
    if (replaced.length === 0) return;
    writeList(
      repo,
      list.filter((entry) => !replaced.includes(entry)),
    );
    warn(
      `replaced ${fileCount(replaced.length)} that only this machine had, because another machine shared a file with the same name: ${nameList(replaced)}. ` +
        `Your version is in ${escapeUnsafe(join(backupBase(), ts))}. To use it again, copy it back under another name. To keep it private, first add the new name to a .gitignore`,
    );
  });
}

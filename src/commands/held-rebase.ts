/**
 * Finds the private files that a rebase exposes, for the list in `held-files.ts`: another machine
 * can remove their `.gitignore` rule, start syncing their folder, or share a file of that name.
 */

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { die, gitCaptureRaw, gitStatusPorcelainZ, warn } from '../core/utils.ts';
import { isOneFile } from '../sync/remap.head.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { fileCount, nameList } from '../sync/synced-report.ts';
import { compareHeld, stopAtClash } from './held-clash.ts';
import { bare, finder, listPath, orStop, readList, writeList } from './held-files.ts';
import {
  asInGit,
  commitOf,
  heldFiles,
  foldersOf,
  hiddenByOwnRule,
  hiddenHere,
  hiddenPaths,
  isAlwaysCopied,
  localFiles,
  type LocalFile,
  type LocalFiles,
  type Rules,
  type Tree,
  rulesIn,
  rulesNow,
  trackedFiles,
  treeOf,
  wereHiddenHere,
} from './local-copies.ts';
import { pathKey } from './path-key.ts';
import { classifyWedge } from './pull/wedge.ts';

/** What a rebase can change, as it was before. */
type Before = {
  local: LocalFiles;
  tracked: Set<string>;
  /** The rules on disk, and those of an earlier run that could not finish its check. */
  rules: Rules[];
  isUnfinished: boolean;
  /** Files only a rule on this machine hides. They are on the list during this run, see `releaseOwn`. */
  own: LocalFile[];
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

/** The commit in the mark. Without it, nomad cannot tell what was private before. */
const markedCommit = (repo: string, mark: string): string =>
  commitOf(repo, readFileSync(mark, 'utf8').trim()) ??
  die(
    `${escapeUnsafe(mark)} names no commit, so nomad cannot tell which files were private before an earlier run stopped. Nothing was sent. Add any private file that is missing from ${escapeUnsafe(listPath(repo))}, one path in the sync repo per line. Then delete ${escapeUnsafe(mark)} and try again.`,
  );

/** Those of `files` that git has nothing for: not the file, nor a folder or file in its place. */
function newFiles(files: LocalFile[], tracked: ReadonlySet<string>): LocalFile[] {
  const folders = new Set([...tracked].flatMap(foldersOf));
  return files.filter(
    ({ path }) => ![path, ...foldersOf(path)].some((at) => tracked.has(at)) && !folders.has(path),
  );
}

/** Put the files that only a rule on this machine hides on the list, for this run. */
const holdOwn = (repo: string, { own }: Before): void => {
  if (own.length > 0) writeList(repo, [...readList(repo), ...own.map(({ path }) => path)]);
};

/**
 * Take the files of `holdOwn` off the list again. Those stay on it that no rule here hides now, as a
 * pull can replace the `.gitignore`, and those another machine shared something in the place of.
 * Safe to call at any point: the next run finds what a rule still hides again.
 */
export function releaseOwn(repo: string, own: LocalFile[]): void {
  if (own.length === 0) return;
  try {
    const tree = treeOf(repo);
    const { files } = localFiles(repo, new Set(tree.keys()));
    // By where they are here, as the project can have got another name in the sync repo.
    const places = new Set(own.map(({ abs }) => abs));
    const hidden = hiddenByOwnRule(repo, files).filter(({ abs }) => places.has(abs));
    const safe = new Set(newFiles(hidden, new Set(tree.keys())).map(({ abs }) => abs));
    const free = new Set([...own, ...hidden].filter((f) => safe.has(f.abs)).map((f) => f.path));
    writeList(
      repo,
      readList(repo).filter((entry) => !free.has(entry)),
    );
  } catch {
    // What stays on the list is only kept private longer.
  }
}

/**
 * Add everything git ignores now to the list, also the files here that the next push would copy into
 * the sync repo for the first time. Call it before anything that can bring another
 * machine's `.gitignore`: a run stopped after that must not lose what was private.
 *
 * @param left - Hidden copies in the sync repo that no rule on this machine hides. Where one did, the
 *   user removed it here to share the file. The others are private, as only another machine had a rule.
 */
export function noteHidden(repo: string, left: string[] = []): Before {
  return orStop(repo, () => {
    const shared = wereHiddenHere(repo, left);
    const mark = markPath(repo);
    const isUnfinished = lexists(mark);
    const old = isUnfinished ? markedCommit(repo, mark) : undefined;
    // What an unfinished run brought is not checked yet, so it counts as new.
    const tracked = old === undefined ? trackedFiles(repo) : new Set(treeOf(repo, old).keys());
    const local = localFiles(repo, tracked);
    const rules = [rulesNow(repo), ...(old === undefined ? [] : [rulesIn(repo, old)])];

    const hasShared = (folder: string): boolean =>
      folder.endsWith('/') && shared.some((path) => path.startsWith(folder));
    const hidden = hiddenIn(repo).flatMap((path) => (hasShared(path) ? filesIn(repo, path) : path));
    const unsent = local.files.map(({ path }) => path).filter((path) => !tracked.has(path));
    const all = new Set([...readList(repo), ...hidden, ...entriesBy(repo, unsent, rules)]);
    for (const path of shared) all.delete(path);
    const find = finder([...all]);
    const own = newFiles(hiddenByOwnRule(repo, local.files), tracked);
    writeList(repo, [...all]);
    const head = commitOf(repo, 'HEAD');
    if (!isUnfinished && head !== undefined) {
      mkdirSync(dirname(mark), { recursive: true });
      writeFileSync(`${mark}.tmp`, head);
      renameAtomicRetry(`${mark}.tmp`, mark);
    }
    return {
      local,
      tracked,
      rules,
      isUnfinished,
      own: own.filter(({ path }) => find(path) === undefined),
    };
  });
}

/**
 * List entries that a changed path-map.json adds: for files on the list whose project has another
 * name now, and for files push only copies since then that the rules before the rebase hide. The old
 * entries stay, as the sync repo folder can still have copies under them.
 */
function followMap(repo: string, before: Before, files: LocalFile[]): string[] {
  const find = finder(repo, readList(repo));
  const oldPaths = new Map<string, string[]>();
  for (const { abs, path } of before.local.files) {
    oldPaths.set(abs, [...(oldPaths.get(abs) ?? []), path]);
  }
  const added = files.filter(({ abs, path }) => oldPaths.get(abs)?.includes(path) !== true);
  const moved = added.flatMap(({ abs, path }) => {
    const from = oldPaths.get(abs)?.find((one) => find(one) !== undefined);
    if (from === undefined) return [];
    const entry = find(from)!;
    // A folder stays a folder: what is below it has the same path in both.
    if (!entry.endsWith('/')) return path;
    // Counted in folders, as the two forms of an accent differ in length.
    const below = from.split('/').length - bare(entry).split('/').length;
    const parts = path.split('/');
    return `${parts.slice(0, parts.length - below).join('/')}/`;
  });
  const paths = added.map(({ path }) => path);
  return [...moved, ...entriesBy(repo, paths, before.rules)];
}

/** Whether push copies a repo path from elsewhere. Other shared folders are links, but on native Windows. */
const isCopied = (path: string): boolean => process.platform === 'win32' || isAlwaysCopied(path);

/**
 * The files here that list entries stand for and that are the same in a commit, in every spelling.
 * Git can have two names for the one file here, which can only match one of them.
 */
const sameIn = (repo: string, entries: string[], tree: Tree): Set<string> => {
  const files = asInGit(heldFiles(repo, entries), tree.keys());
  const { same } = compareHeld(repo, files, tree);
  const key = pathKey(repo);
  const byKey = new Map(same.map((file) => [key(file.path), file.abs]));
  const twins = files.filter(({ path, abs }) => {
    const other = byKey.get(key(path));
    return other !== undefined && isOneFile(other, abs);
  });
  return new Set([...same, ...twins].flatMap(({ path, own = path }) => [path, own]));
};

/**
 * The list with the spelling git has of each name, or the one here if git has none. A line only
 * changes where the disk of the file has one file for the old and the new spelling.
 */
function respelled(repo: string, tracked: Set<string>, files: LocalFile[]): string[] {
  const lines = readList(repo);
  const inRepo = asInGit(
    // Files copied from elsewhere are compared there: that disk can keep the two names apart.
    lines.filter((path) => !isCopied(path)).map((path) => ({ path, abs: join(repo, path) })),
    tracked,
  );
  const inGit = files.filter(({ path }) => tracked.has(path));
  // Without `own`, which is about git's spelling and not that of a line.
  const unsent = files.flatMap(({ path, abs }) => (tracked.has(path) ? [] : [{ path, abs }]));
  const byOwn = [...inGit, ...inRepo].map(({ path, own = path }) => [own, path] as const);
  const byLine = asInGit(unsent, lines.map(bare)).map(
    ({ path, own = path }) => [path, own] as const,
  );
  const names = new Map([...byLine, ...byOwn.filter(([own, path]) => own !== path)]);
  return lines.map((line) => names.get(line) ?? line);
}

/** Update the list after a rebase: what is still hidden goes, and what became exposed comes. */
function settle(repo: string, before: Before, isPush: boolean): void {
  const tree = treeOf(repo);
  const tracked = new Set(tree.keys());
  const { files, problem, isMapThere } = localFiles(repo, tracked);
  if (problem !== undefined && (isMapThere || before.local.isMapThere || before.isUnfinished)) {
    // The mark stays, so that the next run checks against the same rules.
    if (!isPush) return;
    die(
      `${escapeUnsafe(problem)}. Without it nomad cannot tell which files of your projects are private. Nothing was sent. Repair path-map.json in ${escapeUnsafe(repo)}, or run \`nomad pull\` once another machine has pushed a repaired one, then push again.`,
    );
  }
  const listed = respelled(repo, tracked, files);
  const added = followMap(repo, before, files);
  const entries = [...new Set([...listed, ...added])];
  const [find, findAdded] = [finder(repo, entries), finder(repo, added)];
  const own = new Set(entries);
  // Another machine's file of that name gets a line of its own, also while there is none here. One
  // that was in git before and has no line was shared, and may have been changed here since.
  const taken = [...tracked].filter(
    (path) =>
      isCopied(path) &&
      find(path) !== undefined &&
      (own.has(path) || !before.tracked.has(path) || findAdded(path) !== undefined),
  );
  const same = sameIn(repo, taken, tree);
  const open = entries.filter((entry) => !tracked.has(entry));
  const hidden = hiddenPaths(repo, open);
  const shown = [
    ...open.filter((entry) => !hidden.has(entry)),
    ...taken.filter((path) => !same.has(path)),
  ];
  const safe = hiddenHere(repo, shown);
  // A copy in the sync repo that is not in git could still go out.
  const isOpen = (entry: string): boolean =>
    !safe.has(entry) || (!tracked.has(entry) && lexists(join(repo, bare(entry))));
  writeList(repo, shown.filter(isOpen));
  rmSync(markPath(repo), { force: true });
}

/**
 * Stop at a clash before this run copies anything. First finish the check of an earlier run, whose
 * rebase can have brought the other version without a line for it on the list.
 *
 * @param isPush - See {@link rebaseHolding}.
 */
export function checkAtStart(repo: string, isPush: boolean): void {
  const isUnfinished = orStop(
    repo,
    () => existsSync(join(repo, '.git')) && lexists(markPath(repo)),
  );
  if (isUnfinished) {
    const before = noteHidden(repo);
    orStop(repo, () => {
      holdOwn(repo, before);
      settle(repo, before, isPush);
    });
    releaseOwn(repo, before.own);
  }
  stopAtClash(repo);
}

/**
 * Run `rebase` and remember the files it exposes: those git ignored before it and not after.
 *
 * @param left - See {@link noteHidden}.
 * @param isPush - Whether this run sends files, and so must stop when it cannot tell which are private.
 * @returns The files to give to {@link releaseOwn} at the end of the run, also of one that fails.
 */
export function rebaseHolding(
  repo: string,
  left: string[],
  rebase: () => void,
  isPush = false,
): LocalFile[] {
  if (!existsSync(join(repo, '.git'))) {
    rebase();
    return [];
  }
  const before = noteHidden(repo, left);
  let isDone = false;
  try {
    orStop(repo, () => holdOwn(repo, before));
    try {
      rebase();
    } finally {
      // Stopped halfway, the rules are not final: keep the whole list for the next run.
      if (classifyWedge(repo) === null) orStop(repo, () => settle(repo, before, isPush));
    }
    stopAtClash(repo);
    isDone = true;
  } finally {
    if (!isDone) releaseOwn(repo, before.own);
  }
  return before.own;
}

/**
 * After a pull was applied: take off the list what is the same file on every machine now, and name
 * the private files the pull removed because the sync repo does not have them.
 *
 * @param held - The private files here before the pull copied anything.
 * @param ts - Backup timestamp of the pull, which saved them.
 */
export function finishPull(repo: string, held: LocalFile[], ts: string): void {
  const list = readList(repo);
  if (list.length === 0) return;
  orStop(repo, () => {
    const same = sameIn(repo, list, treeOf(repo));
    if (list.some((entry) => same.has(entry))) {
      writeList(
        repo,
        list.filter((entry) => !same.has(entry)),
      );
    }
  });
  const gone = held.filter(({ abs }) => !lexists(abs)).map(({ abs }) => abs);
  if (gone.length === 0) return;
  warn(
    `removed ${fileCount(gone.length)} that nomad keeps private, as a pull makes that folder the same as in the sync repo: ${nameList(gone)}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}`,
  );
}

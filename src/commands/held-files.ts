/**
 * Keeps private files out of every push after another machine removes the `.gitignore` rule that
 * hid them. Shared folders are links into the sync repo, so the file there is the only copy: this
 * module leaves it out of the commit and does not move or delete it. A list in the repo's git folder
 * remembers which files; `held-rebase.ts` fills it. `save-replaced.ts` saves their content before git
 * replaces one. A listed path that is in git is a file here that another machine shares its own
 * version of: push sends neither, until the line is gone.
 */

import { lstatSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import {
  die,
  gitCaptureBuffer,
  gitCaptureRaw,
  gitOrFatal,
  gitStatusPorcelainZ,
  NomadFatal,
  warn,
} from '../core/utils.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { nameList } from '../sync/synced-report.ts';
import { localFiles, trackedFiles } from './local-copies.ts';
import { notingStaged } from './save-staged.ts';

/** Run a git command that stages files, with `input` on its stdin. */
type RunGit = (args: string[], input?: string) => void;

/** Environment for git, the process environment when not set. */
type Env = NodeJS.ProcessEnv | undefined;

/** What a push sees of the sync repo. */
export type PushStatus = {
  /** `git status --porcelain=v1 -z` without the held files. */
  status: string;
  /** Repo paths of the held files that `git add -A` would send. */
  paths: string[];
  /** Entries of the list those files are held by. */
  entries: string[];
  /** Repo paths of private files whose name is in git, as another machine shared one. */
  taken: string[];
};

/** Where the list is. Git's own folder is never pushed. */
export const listPath = (repo: string, env?: Env): string => {
  const git = join(repo, '.git');
  // Only in a linked work tree is `.git` a file.
  if (statSync(git, { throwIfNoEntry: false })?.isFile() !== true) {
    return join(git, 'info', 'nomad-private');
  }
  const path = gitCaptureRaw(['rev-parse', '--git-path', 'info/nomad-private'], repo, env);
  return resolve(repo, path.replace(/\n$/, ''));
};

/** Any failure stops the command before it can send a private file. */
export function orStop<T>(repo: string, step: () => T): T {
  try {
    return step();
  } catch (err) {
    if (err instanceof NomadFatal) throw err;
    // Of a failed command, only the last line says why.
    const why = errorText(err).trim().replace(/^.*\n/s, '');
    return die(
      `could not check which files in the sync repo are private (${escapeUnsafe(why)}). Nothing was sent. Check that git works in ${escapeUnsafe(repo)}, then try again.`,
    );
  }
}

/** One list line per path. A name that an editor could change, or that spans lines, is JSON. */
const toLine = (path: string): string =>
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1f]|^["\s]|\s$/.test(path) ? JSON.stringify(path) : path;

/** A repo path without the slash git puts after a folder. */
export const bare = (path: string): string => path.replace(/\/$/, '');

/** A function that finds which of `entries` a repo path is, or is inside. The outermost one wins. */
export function finder(entries: string[]): (path: string) => string | undefined {
  // macOS can store an accent as a character of its own, and git then names the other form.
  const byPath = new Map(entries.map((entry) => [bare(entry).normalize('NFC'), entry]));
  return (path) => {
    const parts = bare(path).normalize('NFC').split('/');
    const at = parts.findIndex((_, i) => byPath.has(parts.slice(0, i + 1).join('/')));
    return at < 0 ? undefined : byPath.get(parts.slice(0, at + 1).join('/'));
  };
}

/**
 * The list of private files: repo paths, a whole folder with a slash at the end. Stops when it
 * cannot be read, as a guess could send one of them.
 */
export function readList(repo: string, env?: Env): string[] {
  const path = orStop(repo, () => listPath(repo, env));
  try {
    // An editor can save it in another encoding, which would change the names. This also drops a
    // byte order mark.
    const text = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path));
    if (text.includes('\0')) throw new Error('UTF-16');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const entries = lines.map((line) => (line.startsWith('"') ? String(JSON.parse(line)) : line));
    // No file in the repo has such a path, and it must not lead out of it.
    return entries.filter((entry) => bare(entry) !== '' && !entry.split('/').includes('..'));
  } catch (err) {
    // Looked at only now, so there is no check before the read. A link whose target is gone is there.
    const isMissing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    if (isMissing && lstatSync(path, { throwIfNoEntry: false }) === undefined) return [];
    return die(
      `could not read ${escapeUnsafe(path)}, the list of files nomad keeps private. nomad sends nothing until it can. Save it as UTF-8 text, and make sure that a line that starts with a quote is complete. To share the file on a line, delete the line.`,
    );
  }
}

/**
 * Replace the list in one step, so a stopped run leaves the old or the new one. An entry inside
 * another is left out, as deleting the line of one would not share the file. One in git is not:
 * the line of its folder does not hold it.
 */
export function writeList(repo: string, entries: string[]): void {
  const path = listPath(repo);
  if (entries.length === 0) return rmSync(path, { force: true });
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp.${process.pid}`;
  const find = finder(entries);
  const isInner = (entry: string): boolean => find(entry) !== entry;
  const tracked = entries.some(isInner) ? trackedFiles(repo) : new Set<string>();
  const outer = [...new Set(entries)].filter((entry) => !isInner(entry) || tracked.has(entry));
  writeFileSync(tmp, outer.map((entry) => `${toLine(entry)}\n`).join(''));
  renameAtomicRetry(tmp, path);
}

/** Repo paths of private files whose name is in git, as another machine shared one. */
export function takenPaths(repo: string): string[] {
  const list = readList(repo);
  if (list.length === 0) return [];
  const tracked = orStop(repo, () => trackedFiles(repo));
  return list.filter((entry) => tracked.has(entry));
}

/** Read the sync repo's status, with the held files set apart. */
export function readPushStatus(repo: string, env?: Env): PushStatus {
  return orStop(repo, () => {
    const list = readList(repo, env);
    if (list.length === 0) {
      const status = gitStatusPorcelainZ(repo, { untrackedAll: true, env });
      return { status, paths: [], entries: [], taken: [] };
    }
    const status = gitStatusPorcelainZ(repo, { untrackedAll: true, noRenames: true, env });
    const find = finder(list);
    const taken = takenPaths(repo);
    const paths: string[] = [];
    const entries = new Set<string>();
    const others = status.split('\0').filter((record) => {
      if (taken.includes(record.slice(3))) return false;
      // ` A` is what `git add -N` leaves.
      const entry = /^(\?\?|A| A)/.test(record) ? find(record.slice(3)) : undefined;
      if (entry === undefined) return true;
      paths.push(record.slice(3));
      entries.add(entry);
      return false;
    });
    return { status: others.join('\0'), paths, entries: [...entries], taken };
  });
}

/**
 * Whether git lists only names that are UTF-8. Asked for a name with U+FFFD, which is either that
 * character or what a bad byte reads back as.
 */
function isAllUtf8(repo: string, env: Env): boolean {
  const list = ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const names = orStop(repo, () => gitCaptureBuffer(list, repo, env));
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(names);
    return true;
  } catch {
    return false;
  }
}

/**
 * `git add -A` without the held files, also when an earlier run or the user staged them.
 *
 * @param env - Environment `run` gives git, so that every step here looks at the same index.
 */
export function stageAll(
  repo: string,
  run: RunGit = (args, input) => gitOrFatal(args, 'git add', repo, input),
  env?: Env,
): void {
  notingStaged(repo, () => addAll(repo, run, env), env);
}

/** The `git add` of {@link stageAll}. */
function addAll(repo: string, run: RunGit, env: Env): void {
  // Most repos have no list, and then need no extra status.
  const isEmpty = orStop(repo, () => readList(repo, env)).length === 0;
  const none = { paths: [], entries: [], taken: [] };
  const { paths, entries, taken } = isEmpty ? none : readPushStatus(repo, env);
  if (paths.length + taken.length === 0) return run(['add', '-A']);
  // Git would not find a name that reads back changed, and so would not leave the file out.
  const garbled = paths.filter((path) => path.includes('\ufffd'));
  if (garbled.length > 0 && !isAllUtf8(repo, env)) {
    die(
      `cannot keep ${nameList(garbled)} private, because the name is not valid UTF-8. Nothing was sent. Rename or move it in ${escapeUnsafe(repo)}, then push again.`,
    );
  }
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const tracked = orStop(repo, () => gitCaptureRaw(['ls-files', '-z'], repo, env)).split('\0');
  const held = new Set(paths.map(bare));
  const staged = tracked.filter((path) => held.has(path));
  if (staged.length > 0) {
    run(['--literal-pathspecs', 'rm', '--cached', '-q', '-f', ...fromStdin], staged.join('\0'));
  }
  const others = [...foldHeld(entries, held, tracked), ...taken].map(
    (path) => `:(top,exclude,literal)${path}`,
  );
  run(['add', '-A', ...fromStdin], ['.', ...others].join('\0'));
}

/**
 * What to leave out of `git add`: a list entry as a whole, as git is slow with thousands of paths,
 * or its held files one by one if it also has files in git, whose changes must go out.
 */
function foldHeld(entries: string[], held: Set<string>, tracked: string[]): string[] {
  const find = finder(entries);
  // Git would not find an entry with another form of an accent than its own.
  const isRespelled = (path: string): boolean => !`${path}/`.startsWith(`${bare(find(path)!)}/`);
  const mixed = new Set([
    ...tracked.filter((path) => !held.has(path)).map(find),
    ...[...held].filter(isRespelled).map(find),
  ]);
  return [
    ...entries.filter((entry) => !mixed.has(entry)).map(bare),
    ...[...held].filter((path) => mixed.has(find(path))),
  ];
}

/** Those of `paths` that a push would hold if they were in the sync repo. */
export function wouldHold(repo: string, paths: string[]): string[] {
  const list = readList(repo);
  if (list.length === 0) return [];
  const find = finder(list);
  const tracked = orStop(repo, () => trackedFiles(repo));
  return paths.filter((path) => (tracked.has(path) ? list.includes(path) : find(path)));
}

/**
 * Give the files in the sync repo that a private one here has the name of their committed content,
 * after push copied over them. Call it before the status is read.
 */
export function putBackTaken(repo: string): void {
  const taken = takenPaths(repo);
  if (taken.length === 0) return;
  const restore = ['restore', '--source=HEAD', '--staged', '--worktree'];
  const fromStdin = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const args = ['--literal-pathspecs', ...restore, ...fromStdin];
  gitOrFatal(args, 'git restore', repo, taken.join('\0'));
}

/** The list entries that hold files here which push has not copied into the sync repo yet. */
function heldHere(repo: string): string[] {
  const list = readList(repo);
  if (list.length === 0) return [];
  const find = finder(list);
  return orStop(repo, () => {
    const tracked = trackedFiles(repo);
    const { files } = localFiles(repo, tracked);
    return files.flatMap(({ path }) => (tracked.has(path) ? [] : (find(path) ?? [])));
  });
}

/** Name the held files and say how to share them. A dry run copies nothing, so it looks here too. */
export function reportHeld(repo: string, held: PushStatus, dryRun: boolean): void {
  const entries = [...new Set([...held.entries, ...(dryRun ? heldHere(repo) : [])])];
  const countOf = (n: number): string =>
    n === 1 ? '1 private file or folder' : `${n} private files or folders`;
  const verb = dryRun ? 'would not send' : 'did not send';
  const list = escapeUnsafe(listPath(repo));
  if (entries.length > 0) {
    warn(
      `${verb} ${countOf(entries.length)} that a .gitignore no longer hides: ${nameList(entries)}. ` +
        `Another machine changed the rule, so nomad keeps them out of every push. To share one, delete its line in ${list}, then push again`,
    );
  }
  if (held.taken.length === 0) return;
  warn(
    `${verb} ${countOf(held.taken.length)} because another machine shared a file with the same name: ${nameList(held.taken)}. ` +
      `The sync repo keeps the other version. To keep yours private, rename it and add the new name to a .gitignore; the next pull then brings the other one. To replace the other version with yours, delete its line in ${list}, then push again`,
  );
}

/**
 * Finds this machine's private files that push has not copied into the sync repo yet. Git lists only
 * what is in the repo folder, so it does not name them before another machine's `.gitignore` comes in.
 */

import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { claudeHome, HOST, type PathMap } from '../core/config.ts';
import { assertSafeLogical } from '../core/config.sharedDirs.guard.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { encodePath, readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureBuffer, gitCaptureRaw } from '../core/utils.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras } from '../sync/extras/core.ts';
import type { Manifest, ManifestEntry } from '../sync/manifest.ts';
import { isOneFile, looseKey } from '../sync/remap.head.ts';
import { parentsOf } from '../sync/remap.mirror.ts';
import { isAtOrAbove, isDeadLink, listFiles } from '../sync/remap.size.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { skillsRoot } from '../sync/skills-sync.ts';
import { ignoredIn, rulesFrom, rulesOnDisk } from '../sync/synced-ignore.ts';
import { recordedRoots } from '../sync/synced-record.ts';
import {
  recordKey,
  repoPathOf,
  syncedRoot,
  treeFiles,
  type SyncedRoot,
} from '../sync/synced-roots.ts';
import { lsTree, readSynced } from '../sync/synced-state.ts';
import { rename, respelledFolders } from '../sync/synced-spelling.ts';

/**
 * A repo path in the form git has. macOS takes both forms of an accent for one name, and can store the
 * one git does not use. Elsewhere they are two files.
 */
export const inGitForm = (path: string): string =>
  process.platform === 'darwin' ? path.normalize('NFC') : path;

/** Every folder above a repo path, the outermost first. */
export const foldersOf = (path: string): string[] =>
  parentsOf(path.split('/').join(sep))
    .slice(1)
    .map((dir) => dir.split(sep).join('/'));

/** The `.planning` folders and root files such as `CLAUDE.md` of this machine's projects. */
function plainExtras(): SyncedRoot[] {
  const extras = loadValidatedExtras({});
  if (extras === null) return [];
  return [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })]
    .filter(({ dirname }) => dirname !== '.claude')
    .map(({ logical, localRoot, dirname }) =>
      syncedRoot(
        join(localRoot, dirname),
        `shared/extras/${logical}/${dirname}`,
        extrasDenySet(dirname),
      ),
    );
}

/** The session folders of this machine's projects. */
function sessionRoots(map: PathMap | null): SyncedRoot[] {
  return Object.entries(map?.projects ?? {}).flatMap(([logical, hosts]) => {
    assertSafeLogical(logical);
    const path = hosts[HOST];
    if (!path || path === 'TBD') return [];
    const local = join(claudeHome(), 'projects', encodePath(path));
    return [syncedRoot(local, `shared/projects/${logical}`, new Set())];
  });
}

/** Whether a path leads to a folder. A broken link does not. Push stops at one, but a pull does not. */
const isFolderAt = (path: string): boolean =>
  classifyPresence(path) === 'resolves' && statSync(path).isDirectory();

/** List local files. One that cannot be listed could be private, so a failure stops the command. */
function orStop(list: () => string[]): string[] {
  try {
    return list();
  } catch (err) {
    const why = escapeUnsafe(errorText(err));
    // Node cannot open a name that reads back changed.
    if ((err as NodeJS.ErrnoException).path?.includes('\ufffd')) {
      return die(
        `could not read a folder that nomad syncs, because its name is not valid UTF-8 (${why}). Nothing more was pulled or sent. Rename the folder, then try again.`,
      );
    }
    return die(
      `could not read a folder that nomad syncs (${why}), so it cannot tell which files there are private. Nothing more was pulled or sent. Make the folder readable, then try again.`,
    );
  }
}

/**
 * The session files push would send, as relative paths. Like push, looks into linked folders.
 *
 * @param from - Only this file, or what is in this folder.
 */
function sessionFiles(local: string, from = ''): string[] {
  const walk = (rel: string, above: string[]): string[] => {
    const real = realpathSync(join(local, rel));
    // The same rule as in `enumerateSourceFiles`: what push sends and this misses could be private.
    if (rel !== '' && isDeadLink(join(local, rel))) return [];
    if (above.some((path) => isAtOrAbove(real, path))) return [];
    const walked = rel === '' ? [] : [...above, real];
    return readdirSync(real, { withFileTypes: true }).flatMap((entry) => {
      const path = join(rel, entry.name);
      const isFolder = entry.isSymbolicLink() ? isFolderAt(join(local, path)) : entry.isDirectory();
      return isFolder ? walk(path, walked) : [path];
    });
  };
  if (!lexists(join(local, from))) return [];
  const files = isFolderAt(join(local, from)) ? walk(from, []) : [from];
  return files.filter((rel) => rel.includes(sep) || rel.endsWith('.jsonl'));
}

/** A file push copies: its repo path, and where it is here. */
export type LocalFile = {
  path: string;
  abs: string;
  /** The repo path as spelled here, where git spells it differently and the disk has one file for both. */
  own?: string;
};

/** Everything push copies from this machine. */
export type LocalFiles = {
  files: LocalFile[];
  /** Why the project folders are not in it. */
  problem?: string;
  isMapThere: boolean;
};

/** Whether push copies a repo path from elsewhere on every system. */
export const isAlwaysCopied = (path: string): boolean =>
  /^shared\/(skills|extras|projects)\//.test(path);

/** The files at or below `from` in the folder `base`, as paths relative to `base`. */
function filesBelow(base: string, from: string, skip: (rel: string) => boolean): string[] {
  const relOf = (rel: string): string => (rel === '' ? from : join(from, rel));
  // `lexists` also takes a file above `from` for an absent path.
  if (!lexists(join(base, from))) return [];
  return listFiles(join(base, from), (rel) => skip(relOf(rel))).map(relOf);
}

/** The folders push copies from this machine, or those known without a usable path-map.json. */
function copiedRoots(repo: string): {
  roots: SyncedRoot[];
  sessions: SyncedRoot[];
  problem?: string;
  isMapThere: boolean;
} {
  const path = join(repo, 'path-map.json');
  const isMapThere = lexists(path);
  try {
    const map = isMapThere ? readPathMap(path) : null;
    const problem = isMapThere ? undefined : 'path-map.json is missing';
    const roots = [...recordedRoots(map).map(({ root }) => root), ...plainExtras()];
    return { roots, sessions: sessionRoots(map), problem, isMapThere };
  } catch (err) {
    return { roots: [skillsRoot()], sessions: [], problem: errorText(err), isMapThere };
  }
}

/** The files of a commit: git blobs by repo path. */
export type Tree = Map<string, string>;

/** ID of the commit `ref` names; `undefined` when there is none. Any other failure is thrown. */
export function commitOf(repo: string, ref: string): string | undefined {
  try {
    return gitCaptureRaw(['rev-parse', '--verify', '-q', `${ref}^{commit}`], repo).trim();
  } catch (err) {
    if ((err as { status?: number }).status === 1) return undefined;
    throw err;
  }
}

/** The files of a commit, none without a commit. */
export function treeOf(repo: string, commit = commitOf(repo, 'HEAD')): Tree {
  if (commit === undefined) return new Map();
  return new Map(lsTree(repo, commit, '.').map(({ path, blob }) => [path, blob]));
}

/** Repo paths of the files in the last commit. */
export const trackedFiles = (repo: string): Set<string> => new Set(treeOf(repo).keys());

/**
 * The files on this machine that list entries stand for, where push copies from. Files in a linked
 * shared folder are only in the sync repo, so they are not among them.
 */
export function heldFiles(repo: string, entries: string[]): LocalFile[] {
  if (entries.length === 0) return [];
  const { roots, sessions } = copiedRoots(repo);
  const found = new Map<string, LocalFile>();
  const look = (root: SyncedRoot, list: (from: string) => string[]): void => {
    for (const path of entries.map((entry) => entry.replace(/\/$/, ''))) {
      const isAbove = `${root.repo}/`.startsWith(`${path}/`);
      if (!isAbove && !path.startsWith(`${root.repo}/`)) continue;
      const from = isAbove ? '' : path.slice(root.repo.length + 1).replaceAll('/', sep);
      for (const rel of orStop(() => list(from))) {
        const file = { path: repoPathOf(root, rel), abs: join(root.local, rel) };
        found.set(file.path, file);
      }
    }
  };
  for (const root of roots) {
    look(root, (from) => filesBelow(root.local, from, (rel) => root.isExcluded(rel)));
  }
  for (const root of sessions) look(root, (from) => sessionFiles(root.local, from));
  return [...found.values()];
}

/**
 * Record the private files `entries` stand for as never sent, so that a push looks at them again once
 * the user deletes their line, and still sees when one is deleted. Files in git are shared.
 */
export function forgetHeld(repo: string, entries: string[], { files }: Manifest): void {
  const held = heldFiles(repo, entries);
  if (held.length === 0) return;
  const tracked = trackedFiles(repo);
  for (const { path, abs } of held) {
    if (files[abs] !== undefined && !tracked.has(path))
      files[abs] = { size: -1, mtime: 0, hash: '' };
  }
}

/**
 * `files` under the names git has for them and their folders, where the disk has one file for both
 * spellings, as one that ignores case does.
 */
export function asInGit(files: LocalFile[], tracked: Iterable<string>): LocalFile[] {
  const names = new Set([...tracked].flatMap((path) => [path, ...foldersOf(path)]));
  const known = new Map([...names].map((name) => [looseKey(name), name]));
  const listed = new Set(files.map(({ path }) => path));
  return files.map((file) => {
    if (names.has(file.path)) return file;
    const near = [file.path, ...foldersOf(file.path).reverse()].find((at) =>
      known.has(looseKey(at)),
    );
    if (near === undefined || names.has(near)) return file;
    const path = known.get(looseKey(near))! + file.path.slice(near.length);
    // Two names of one file that are both in the listing are hard links.
    if (listed.has(path)) return file;
    const [here, theirs] = [file.path, path].map((one) => one.split('/'));
    // Each folder too, as a link to a folder also leads to one file.
    const isSame = here.every((name, i) => {
      if (name === theirs[i]) return true;
      const above = join(file.abs, ...here.slice(i).fill('..'));
      return isOneFile(join(above, name), join(above, theirs[i]));
    });
    return isSame ? { ...file, path, own: file.path } : file;
  });
}

/** The files push would copy from this machine, under the names git has for them. */
export function localFiles(repo: string, tracked: ReadonlySet<string>): LocalFiles {
  const { roots, sessions, ...rest } = copiedRoots(repo);
  const listed = [
    ...roots.map((root) => ({ root, rels: orStop(() => listFiles(root.local, root.isExcluded)) })),
    ...sessions.map((root) => ({ root, rels: orStop(() => sessionFiles(root.local)) })),
  ];
  const files = listed.flatMap(({ root, rels }) =>
    rels.map((rel) => ({ path: repoPathOf(root, rel), abs: join(root.local, rel) })),
  );
  const named = asInGit(files, tracked).map((file) => {
    const composed = inGitForm(file.path);
    return !tracked.has(file.path) && tracked.has(composed) ? { ...file, path: composed } : file;
  });
  return { files: named, ...rest };
}

/** Text of `.gitignore` files, by repo path. */
export type Rules = (path: string) => Buffer | undefined;

/** The `.gitignore` files on disk now, as they may be gone later. */
export function rulesNow(repo: string): Rules {
  const list = ['ls-files', '-z', '--cached', '--others', '--', ':(glob)**/.gitignore'];
  const paths = gitCaptureRaw(list, repo).split('\0').filter(Boolean);
  const texts = new Map(paths.map((path) => [path, rulesOnDisk(join(repo, path))]));
  return (path) => texts.get(path);
}

/** Whether a repo path is a `.gitignore`. */
export const isRule = (path: string): boolean => /(^|\/)\.gitignore$/.test(path);

/** The folders whose hidden files push copies into the sync repo, and pull compares by itself. */
export const COPIED_WHOLE = /^shared\/(projects\/|extras\/[^/]+\/\.planning\/)/;

/** `rulesOnDisk`, but stops at a file that is there and cannot be read: it may hide private files. */
function rulesHere(abs: string): Buffer | undefined {
  const text = rulesOnDisk(abs);
  if (text === undefined && lstatSync(abs, { throwIfNoEntry: false })?.isFile()) {
    die(
      `could not read ${escapeUnsafe(abs)}, so nomad cannot tell which files it hides. Nothing was copied or sent. Make the file readable, then try again.`,
    );
  }
  return text;
}

/**
 * Those of `files` in `.planning` and session folders that a `.gitignore` there on this machine hides.
 * The sync repo may not have that rule yet. In the other folders, push and pull go by it themselves.
 */
export function hiddenByOwnRule(repo: string, files: LocalFile[]): LocalFile[] {
  const own = files.filter(({ path }) => COPIED_WHOLE.test(path));
  const rules = own.filter(({ path }) => isRule(path));
  if (rules.length === 0) return [];
  const texts = new Map(rules.map(({ path, abs }) => [path, rulesHere(abs)]));
  const others = own.filter(({ path }) => !isRule(path));
  const paths = others.map(({ path }) => path);
  const hidden = hiddenPaths(repo, paths, (path) => texts.get(path));
  return others.filter(({ path }) => hidden.has(path));
}

/** The `.gitignore` files of a commit. */
export function rulesIn(repo: string, commit: string): Rules {
  const names = gitCaptureRaw(['ls-tree', '-r', '-z', '--name-only', commit], repo).split('\0');
  const texts = new Map(
    names
      .filter(isRule)
      .map((path) => [path, gitCaptureBuffer(['cat-file', 'blob', `${commit}:${path}`], repo)]),
  );
  return (path) => texts.get(path);
}

/**
 * Those of `paths` that `.gitignore` files hide, whether the file is there or not. Each comes with
 * what is hidden: the path, or the outermost hidden folder with a slash.
 *
 * @param paths - Repo paths, a folder with a slash at the end.
 * @param rules - The `.gitignore` files; those on disk when not set.
 */
export function hiddenPaths(
  repo: string,
  paths: string[],
  rules: Rules = (path) => rulesOnDisk(join(repo, path)),
): Map<string, string> {
  // Git only knows a folder by what is in it, so ask about a name in it.
  const asked = new Map(paths.map((path) => [path, path.endsWith('/') ? `${path}-` : path]));
  const folders = new Set([...asked.values()].flatMap(foldersOf));
  const hiding = rulesFrom(repo, [...new Set([...folders, ...asked.values()])], rules);
  return new Map(
    [...asked].flatMap(([path, name]) => {
      const folder = foldersOf(name).find((dir) => hiding.has(dir));
      if (folder !== undefined) return [[path, `${folder}/`]];
      return hiding.has(path) ? [[path, path]] : [];
    }),
  );
}

/**
 * Those of `entries` that a `.gitignore` in the same folder on this machine still hides. Push does
 * not copy them and a pull keeps that rule, so they need no other protection.
 */
export function hiddenHere(repo: string, entries: string[]): Set<string> {
  if (entries.length === 0) return new Set();
  const path = join(repo, 'path-map.json');
  const roots = recordedRoots(existsSync(path) ? readPathMap(path) : null);
  const found = roots.flatMap(({ root }) => {
    const own = entries.filter((entry) => entry.startsWith(`${root.repo}/`));
    const relOf = (entry: string): string =>
      entry
        .slice(root.repo.length + 1)
        .replace(/\/$/, '')
        .replaceAll('/', sep);
    const hidden = own.length > 0 ? ignoredIn(repo, root.local, own.map(relOf), true) : undefined;
    return own.filter((entry) => hidden?.has(relOf(entry)));
  });
  return new Set(found);
}

/** Text of a `.gitignore` as the record has it for this machine, `undefined` when that is not known. */
function recordedRules(repo: string, entry: ManifestEntry | undefined): Buffer | undefined {
  // Seen only through a link to the sync repo, a rule may never have been in a folder here.
  if (!entry || entry.linked) return undefined;
  // `mine` is set where a pull left another version here. Git reads no rules from a link.
  const [, blob] = /^100\d{3} ([\da-f]{40,64})$/.exec(entry.mine ?? entry.hash) ?? [];
  if (blob === undefined) return undefined;
  try {
    return gitCaptureBuffer(['cat-file', 'blob', blob], repo);
  } catch {
    // A version that was never in the sync repo.
    return undefined;
  }
}

/**
 * The `.gitignore` files of skills, project `.claude` folders and native Windows shared folders, as the
 * record has them for this machine. `dropHiddenCopies` returns paths from no other folder.
 */
function rulesAtLastSync(repo: string): Rules {
  const state = readSynced(repo);
  const map = join(repo, 'path-map.json');
  const roots = recordedRoots(existsSync(map) ? readPathMap(map) : null).map(({ root }) => {
    // The record has the spelling on disk. Only where the disk takes both for one folder do they differ.
    const local = listFiles(root.local, root.isExcluded);
    return { root, respelled: respelledFolders(root, local, treeFiles(root, state)) };
  });
  return (path) => {
    const found = roots.find(({ root }) => path.startsWith(`${root.repo}/`));
    if (found === undefined) return undefined;
    const { root, respelled } = found;
    const rel = path.slice(root.repo.length + 1).replaceAll('/', sep);
    const abs = join(root.local, rename(rel, respelled));
    return recordedRules(repo, state.record?.[recordKey({ repoPath: path, abs })]);
  };
}

/**
 * Those of `paths` that a `.gitignore` in the same folder on this machine hid at its last push or
 * pull. For a file that is not hidden here now, that means the user removed the rule here. A rule
 * that only another machine had is not in the record. What the record does not say counts as no.
 */
export function wereHiddenHere(repo: string, paths: string[]): string[] {
  if (paths.length === 0) return [];
  try {
    const rules = rulesFrom(repo, paths, rulesAtLastSync(repo));
    // The user's global ignore file can hide a path too.
    return paths.filter((path) => rules.get(path)?.startsWith('shared/'));
  } catch {
    // Nothing is known, as before a fetch that brings back the remote branch. The files stay private.
    return [];
  }
}

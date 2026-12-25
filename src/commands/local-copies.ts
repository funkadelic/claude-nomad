/**
 * Finds this machine's private files that push has not copied into the sync repo yet. Git lists only
 * what is in the repo folder, so it does not name them before another machine's `.gitignore` comes in.
 */

import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { claudeHome, HOST, type PathMap } from '../core/config.ts';
import { assertSafeLogical } from '../core/config.sharedDirs.guard.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { encodePath, readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureRaw, warn } from '../core/utils.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras } from '../sync/extras/core.ts';
import { enumerateSourceFiles } from '../sync/manifest.ts';
import { parentsOf } from '../sync/remap.mirror.ts';
import { listFiles } from '../sync/remap.size.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { skillsRoot } from '../sync/skills-sync.ts';
import { ignoredIn, ignoreRules } from '../sync/synced-ignore.ts';
import { recordedRoots } from '../sync/synced-record.ts';
import { repoPathOf, syncedRoot, treeFiles, type SyncedRoot } from '../sync/synced-roots.ts';
import { rename, respelledFolders } from '../sync/synced-spelling.ts';

/** Every folder above a repo path, the outermost first. */
const foldersOf = (path: string): string[] =>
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

/** List local files. One that cannot be listed could be private, so a failure stops the command. */
function orStop(list: () => string[]): string[] {
  try {
    return list();
  } catch (err) {
    return die(
      `could not read a folder that nomad syncs (${escapeUnsafe(errorText(err))}), so it cannot tell which files there are private. Nothing was pulled or sent. Make the folder readable, then try again.`,
    );
  }
}

/** The session files push would send, as relative paths. Like push, looks into linked folders. */
function sessionFiles({ local }: SyncedRoot): string[] {
  if (!existsSync(local)) return [];
  try {
    return enumerateSourceFiles(local).map((path) => relative(local, path));
  } catch {
    // A broken link. Push stops at it, but a pull does not.
    return orStop(() => listFiles(local));
  }
}

/** Everything push copies from this machine, with its files as relative paths. */
function copiedFolders(repo: string): { root: SyncedRoot; files: string[] }[] {
  const listed = (root: SyncedRoot): { root: SyncedRoot; files: string[] } => ({
    root,
    files: orStop(() => listFiles(root.local, root.isExcluded)),
  });
  const path = join(repo, 'path-map.json');
  let roots: SyncedRoot[];
  let sessions: SyncedRoot[];
  try {
    const map = existsSync(path) ? readPathMap(path) : null;
    roots = [...recordedRoots(map).map(({ root }) => root), ...plainExtras()];
    sessions = sessionRoots(map);
  } catch (err) {
    // No reason to stop a pull, which may bring a repaired map. Push stops at it later.
    warn(
      `${escapeUnsafe(errorText(err))}. Without path-map.json nomad cannot tell which files of your projects a .gitignore hides, so check those files before the next push`,
    );
    return [listed(skillsRoot())];
  }
  return [...roots.map(listed), ...sessions.map((root) => ({ root, files: sessionFiles(root) }))];
}

/** Repo paths of the files push would copy from this machine that are not in git yet. */
export function newLocalFiles(repo: string): string[] {
  const tracked = gitCaptureRaw(['ls-files', '-z', '--', 'shared'], repo).split('\0');
  const theirs = new Map(tracked.map((path) => [path, '']));
  return copiedFolders(repo).flatMap(({ root, files }) => {
    // A disk that ignores case has one folder where git and this machine spell it differently.
    const respelled = respelledFolders(root, files, treeFiles(root, { theirs }));
    const names = new Map([...respelled].map(([there, here]) => [here, there]));
    const paths = files.map((rel) => repoPathOf(root, rename(rel, names)));
    return paths.filter((path) => !theirs.has(path));
  });
}

/**
 * Those of `paths` that the `.gitignore` files now in the sync repo hide, whether the file is there
 * or not. Each comes with what is hidden: the path, or the outermost hidden folder with a slash.
 *
 * @param paths - Repo paths, a folder with a slash at the end.
 */
export function hiddenPaths(repo: string, paths: string[]): Map<string, string> {
  // Git only knows a folder by what is in it, so ask about a name in it.
  const asked = new Map(paths.map((path) => [path, path.endsWith('/') ? `${path}-` : path]));
  const folders = new Set([...asked.values()].flatMap(foldersOf));
  const names = [...new Set([...folders, ...asked.values()])];
  const rules = ignoreRules({ repo, theirs: new Map() }, '', names, new Map());
  return new Map(
    [...asked].flatMap(([path, name]) => {
      const folder = foldersOf(name).find((dir) => rules.has(dir));
      if (folder !== undefined) return [[path, `${folder}/`]];
      return rules.has(path) ? [[path, path]] : [];
    }),
  );
}

/**
 * Those of `entries` that a `.gitignore` in the same folder on this machine still hides. Push does
 * not copy them and a pull keeps that rule, so they need no other protection. An entry with a copy
 * in the sync repo does.
 */
export function hiddenHere(repo: string, entries: string[]): Set<string> {
  const absent = entries.filter((entry) => !lexists(join(repo, entry.replace(/\/$/, ''))));
  if (absent.length === 0) return new Set();
  const path = join(repo, 'path-map.json');
  const roots = recordedRoots(existsSync(path) ? readPathMap(path) : null);
  const found = roots.flatMap(({ root }) => {
    const own = absent.filter((entry) => entry.startsWith(`${root.repo}/`));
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

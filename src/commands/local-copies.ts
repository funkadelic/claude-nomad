/**
 * Finds this machine's private files that push has not copied into the sync repo yet. Git lists only
 * what is in the repo folder, so it does not name them before another machine's `.gitignore` comes in.
 */

import { existsSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

import { claudeHome, HOST, type PathMap } from '../core/config.ts';
import { assertSafeLogical } from '../core/config.sharedDirs.guard.ts';
import { errorText } from '../core/error-text.ts';
import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { gitProbe } from '../core/git-probe.ts';
import { encodePath, readPathMap } from '../core/utils.json.ts';
import { die, gitCaptureBuffer, gitCaptureRaw } from '../core/utils.ts';
import { eachExtrasTarget, extrasDenySet, loadValidatedExtras } from '../sync/extras/core.ts';
import { parentsOf } from '../sync/remap.mirror.ts';
import { listFiles } from '../sync/remap.size.ts';
import { escapeUnsafe } from '../sync/settings-classify.ts';
import { skillsRoot } from '../sync/skills-sync.ts';
import { ignoredIn, rulesFrom, rulesOnDisk } from '../sync/synced-ignore.ts';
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

/** The session files push would send, as relative paths. Like push, looks into linked folders. */
function sessionFiles(local: string): string[] {
  const walk = (rel: string, above: string[]): string[] => {
    const real = realpathSync(join(local, rel));
    if (above.includes(real)) return [];
    return readdirSync(real).flatMap((name) => {
      const path = join(rel, name);
      const abs = join(local, path);
      // A broken link counts as a file. Push stops at it, but a pull does not.
      const isFolder = classifyPresence(abs) === 'resolves' && statSync(abs).isDirectory();
      return isFolder ? walk(path, [...above, real]) : [path];
    });
  };
  if (!existsSync(local)) return [];
  return walk('', []).filter((rel) => rel.includes(sep) || rel.endsWith('.jsonl'));
}

/** A file push copies: its repo path, and where it is here. */
export type LocalFile = { path: string; abs: string };

/** Everything push copies from this machine. */
export type LocalFiles = {
  files: LocalFile[];
  /** Why the project folders are not in it. */
  problem?: string;
  isMapThere: boolean;
};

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

/** Repo paths of the files in the last commit. */
export function trackedFiles(repo: string): Set<string> {
  if (gitProbe(['rev-parse', '--verify', '-q', 'HEAD'], repo) === null) return new Set();
  const list = gitCaptureRaw(['ls-tree', '-r', '-z', '--name-only', 'HEAD'], repo);
  return new Set(list.split('\0').filter(Boolean));
}

/** The files push would copy from this machine, under the names git has for them. */
export function localFiles(repo: string, tracked: ReadonlySet<string>): LocalFiles {
  const { roots, sessions, ...rest } = copiedRoots(repo);
  const theirs = new Map([...tracked].map((path) => [path, '']));
  const listed = [
    ...roots.map((root) => ({ root, rels: orStop(() => listFiles(root.local, root.isExcluded)) })),
    ...sessions.map((root) => ({ root, rels: orStop(() => sessionFiles(root.local)) })),
  ];
  const files = listed.flatMap(({ root, rels }) => {
    // A disk that ignores case has one folder where git and this machine spell it differently.
    const respelled = respelledFolders(root, rels, treeFiles(root, { theirs }));
    const names = new Map([...respelled].map(([there, here]) => [here, there]));
    return rels.map((rel) => {
      const path = repoPathOf(root, rename(rel, names));
      // macOS can store an accent as a character of its own, and git then has the other form.
      const composed = path.normalize('NFC');
      return {
        path: !tracked.has(path) && tracked.has(composed) ? composed : path,
        abs: join(root.local, rel),
      };
    });
  });
  return { files, ...rest };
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

/** The `.gitignore` files of a commit. */
export function rulesIn(repo: string, commit: string): Rules {
  const isRule = (path: string): boolean => /(^|\/)\.gitignore$/.test(path);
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

/** Whether a local file is the one in the sync repo's last commit. */
export function isCommitted(repo: string, { path, abs }: LocalFile): boolean {
  const hash = (...args: string[]): string | null => gitProbe(args, repo);
  const own = hash('hash-object', `--path=${path}`, '--', abs);
  return own !== null && own === hash('rev-parse', `HEAD:${path}`);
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

/**
 * Session files in the sync repo folder that no commit has: copies push made from this machine, most
 * of them private. The file here always counts more than such a copy.
 */

import { cpSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, join, posix, relative } from 'node:path';

import { classifyPresence, lexists } from '../core/fs-presence.ts';
import { headReader, isIgnoreFile, type CompareWithHead } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { toRepoPath } from './synced-clean.list.ts';
import { rulesFrom, rulesOnDisk } from './synced-ignore.ts';

/** A copy in the sync repo folder: its repo path, its full path, and the path of its file here. */
export type OwnCopy = { path: string; copy: string; abs: string };

/** The copies in one project's folder of the sync repo. `undefined` when git cannot tell. */
export function ownCopies(
  repo: string,
  logical: string,
  localDir: string,
  compareWithHead: CompareWithHead,
): OwnCopy[] | undefined {
  const folder = `shared/projects/${logical}`;
  const base = join(repo, folder);
  const { leftover, isUnknown } = compareWithHead(base, listFiles(base));
  if (isUnknown) return undefined;
  return leftover.map((rel) => ({
    path: toRepoPath(folder, rel),
    copy: join(base, rel),
    abs: join(localDir, rel),
  }));
}

/** Whether this machine has no file for a copy: nothing there, a broken link or a folder. */
function isAway({ abs }: OwnCopy): boolean {
  const presence = classifyPresence(abs);
  if (presence === 'absent') return true;
  const st = lstatSync(abs);
  return st.isDirectory() || (st.isSymbolicLink() && presence !== 'resolves');
}

/** Whether a copy is in the folder of the `.gitignore` `rule`. */
const isBeside = (rule: OwnCopy, { path }: OwnCopy): boolean =>
  path.startsWith(`${posix.dirname(rule.path)}/`);

/**
 * The `.gitignore` files among `away` that go, as the user deleted them here. Not one beside another
 * file of `away`, which would no longer be private without it.
 */
function deletedRules(away: OwnCopy[]): OwnCopy[] {
  const files = away.filter(({ path }) => !isIgnoreFile(path));
  return away.filter((c) => isIgnoreFile(c.path) && !files.some((file) => isBeside(c, file)));
}

/** Those of `copies` that no rule hides, going by the `.gitignore` texts of `textOf`, by repo path. */
function openIn(
  repo: string,
  copies: OwnCopy[],
  textOf: (path: string) => Buffer | undefined,
): OwnCopy[] {
  const paths = copies.map(({ path }) => path);
  const hidden = rulesFrom(repo, paths, textOf);
  return copies.filter(({ path }) => !hidden.has(path));
}

/** Those of `copies` that a rule in the sync repo folder hides now, and none of `textOf` would. */
function opened(...[repo, copies, textOf]: Parameters<typeof openIn>): OwnCopy[] {
  const open = openIn(repo, copies, textOf);
  const visible = openIn(repo, open, (path) => rulesOnDisk(join(repo, path)));
  return open.filter((c) => !visible.includes(c));
}

/**
 * The copies a pull does not take back, by their full path: of a file that is here, with where that
 * file really is, and with `undefined` of a `.gitignore` that was deleted here, and of a file that was
 * deleted here and that no rule would hide any more.
 */
export function keptHere(repo: string, copies: OwnCopy[]): Map<string, string | undefined> {
  const away = new Set(copies.filter(isAway));
  const here = copies.filter((c) => !away.has(c));
  const rules = deletedRules([...away]);
  const own = new Map(here.map(({ path, abs }) => [path, abs]));
  const lost = opened(repo, [...away], (path) => rulesOnDisk(own.get(path) ?? join(repo, path)));
  return new Map([
    ...[...rules, ...lost].map(({ copy }) => [copy, undefined] as const),
    ...here.map(
      ({ copy, abs }) => [copy, join(realpathSync(dirname(abs)), basename(abs))] as const,
    ),
  ]);
}

/** Put the files of `kept` back that were only here through a link, which the pull replaced. */
export function putBackKept(kept: Map<string, string | undefined>, src: string, dst: string): void {
  for (const [copy, file] of kept) {
    const place = join(dst, relative(src, copy));
    if (file === undefined || lexists(place)) continue;
    cpSync(file, place, { recursive: true, verbatimSymlinks: true });
  }
}

/** What a push does with copies besides its own list, as absolute local paths. */
export type CopyVerdict = {
  /** Files here that no rule hides once push has copied the rules from here. */
  shared: string[];
  /** Copies to remove: `orphans`, and each `.gitignore` that was deleted here. */
  removed: string[];
  /** Copies of files that are not here, and that no rule would hide any more. */
  orphans: string[];
  /** Each `.gitignore` deleted here that stays, and keeps files here private, as it hides others too. */
  blocked: string[];
};

/** The verdict without any copies. */
export const noVerdict = (): CopyVerdict => ({ shared: [], removed: [], orphans: [], blocked: [] });

/** `judgeCopies` for the copies of one project. */
function judgeProject(
  repo: string,
  localDir: string,
  copies: OwnCopy[],
  isSent: (abs: string) => boolean,
  gone: ReadonlySet<string>,
): CopyVerdict {
  const away = new Set(copies.filter((c) => !gone.has(c.abs) && isAway(c)));
  const rules = deletedRules([...away]);
  const deleted = new Set([...gone, ...rules.map(({ abs }) => abs)]);
  const textOf = (path: string): Buffer | undefined => {
    // Without `shared/projects/<logical>/`.
    const abs = join(localDir, ...path.split('/').slice(3));
    if (deleted.has(abs)) return undefined;
    return rulesOnDisk(isSent(abs) ? abs : join(repo, path));
  };
  const open = openIn(repo, copies, textOf).filter(({ abs }) => !deleted.has(abs));
  // One that is not hidden now either can be the user's only one, as after a link to it is gone.
  const lost = open.filter((c) => away.has(c));
  const orphans = opened(repo, lost, textOf).map(({ abs }) => abs);
  const isHiding = (rule: OwnCopy): boolean =>
    copies.some((c) => isSent(c.abs) && !open.includes(c) && isBeside(rule, c));
  const staying = [...away].filter((c) => isIgnoreFile(c.path) && !rules.includes(c));
  return {
    blocked: staying.filter(isHiding).map(({ abs }) => abs),
    shared: open.map(({ abs }) => abs).filter(isSent),
    removed: [...orphans, ...rules.map(({ abs }) => abs)],
    orphans,
  };
}

/**
 * Judge the copies of every project whose session folder is here. None where git cannot tell.
 *
 * @param dirs - Logical project names by local session folder.
 * @param isSent - Whether push looks at a local file.
 * @param gone - The local files that push deletes in the sync repo anyway.
 */
export function judgeCopies(
  repo: string,
  dirs: ReadonlyMap<string, string>,
  isSent: (abs: string) => boolean,
  gone: ReadonlySet<string>,
): CopyVerdict {
  const compareWithHead = headReader(repo);
  const all: CopyVerdict = noVerdict();
  for (const [localDir, logical] of dirs) {
    const copies = ownCopies(repo, logical, localDir, compareWithHead) ?? [];
    if (copies.length === 0) continue;
    const verdict = judgeProject(repo, localDir, copies, isSent, gone);
    for (const key of Object.keys(all) as (keyof CopyVerdict)[]) all[key].push(...verdict[key]);
  }
  return all;
}

/**
 * Lock-free session drop helper for the push-time recovery menu.
 * `dropSessionFromStaged` puts a session's files under
 * `REPO_HOME/shared/projects/` back to the last commit, so the recovery loop's
 * next `git add -A` leaves the copy that was already synced as it is.
 *
 * Kept separate from `commands/push/recovery/actions.ts` and
 * `commands/push/recovery/redact-all.ts` to respect the ~220-line module cap.
 */

import { closeSync, constants, lutimesSync, openSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { repoHome } from '../../../core/config.ts';
import { lexists } from '../../../core/fs-presence.ts';
import { gitCaptureRaw, gitOrFatal } from '../../../core/utils.ts';
import { isOneFile, looseKey } from '../../../sync/remap.head.ts';
import { lsTree, orStop } from '../../../sync/synced-state.ts';
import { headResolves } from '../first-push.ts';

/**
 * HEAD's session files, none in a repo with no commits yet. Stops when git cannot tell, which
 * `headResolves` alone reports like a repo with no commits.
 */
function headFiles(repo: string): ReturnType<typeof lsTree> {
  if (!headResolves(repo)) {
    const ask = (args: string[]): string => orStop(repo, () => gitCaptureRaw(args, repo)).trim();
    const branch = ask(['symbolic-ref', 'HEAD']);
    if (ask(['for-each-ref', branch]) === '') return [];
  }
  return lsTree(repo, 'HEAD', 'shared/projects/');
}

/** The part of a repo path that names a session: its transcript or its folder. */
const sessionOf = (path: string): string => path.split('/').slice(0, 4).join('/');

/** Whether a file with CRLF line endings, and not a link, is at `path`. */
function hasCrlf(path: string): boolean {
  let fd: number | undefined;
  try {
    // Native Windows has no O_NOFOLLOW, and there a link is read.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    return readFileSync(fd).includes('\r\n');
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * Put `paths` back to HEAD. A pull compares the files with the local ones byte by byte, so each
 * keeps the line endings of the copy push made: with CRLF git's settings decide, else LF stays.
 *
 * @param files - HEAD's files in `paths`.
 */
function restoreHead(repo: string, paths: string[], files: string[]): void {
  const crlf = files.filter((path) => hasCrlf(join(repo, path)));
  // Given a folder, this also removes the staged files in it that HEAD does not have.
  const restore = ['restore', '--staged', '--worktree', '--', ...paths];
  gitOrFatal(['-c', 'core.autocrlf=false', ...restore], 'git restore', repo);
  if (crlf.length === 0) return;
  // With another time, git writes them again.
  for (const path of crlf) lutimesSync(join(repo, path), 1, 1);
  const again = ['restore', '--worktree', '--pathspec-from-file=-', '--pathspec-file-nul'];
  gitOrFatal(['--literal-pathspecs', ...again], 'git restore', repo, crlf.join('\0'));
}

/**
 * Take this machine's version of a session out of the push. For every logical
 * project in `map`, the flat `<sid>.jsonl` and the subagent directory `<sid>/`
 * go back to HEAD's version. What HEAD does not have is removed. The originals
 * under `~/.claude/projects/` are never touched.
 *
 * Lock-free by design: the caller (`dispatchActions`) runs inside a `push`
 * that already holds the global nomad lock. Calling `cmdDropSession` here
 * would deadlock on the lock it already owns.
 *
 * @param sid Session id to drop from the staged tree.
 * @param map Parsed path-map; provides the logical project names.
 * @returns True when `map.projects` has at least one logical entry, false when
 *   the map is empty and no paths were evaluated.
 * @throws NomadFatal when git cannot list or restore HEAD's files. Nothing HEAD
 *   has is removed then.
 */
export function dropSessionFromStaged(sid: string, map: PathMap): boolean {
  const logicals = Object.keys(map.projects);
  if (logicals.length === 0) return false;
  // Resolve the repo root once at entry so the checks and the mutation
  // below observe the same filesystem state: resolving twice could see a
  // different state between the check and the use.
  const repo = repoHome();
  // Not `isTrackedInHead`: it reads a git failure as "not in HEAD", which would remove the file.
  const head = headFiles(repo).map(({ path }) => path);
  const synced = new Set(head.map(sessionOf));
  const loose = new Map([...synced].map((path) => [looseKey(path), path]));
  // On a disk that ignores case, HEAD can spell the same file differently.
  const spelled = (path: string): string => {
    const other = synced.has(path) ? undefined : loose.get(looseKey(path));
    if (other === undefined) return path;
    const file = join(repo, path);
    return !lexists(file) || isOneFile(file, join(repo, other)) ? other : path;
  };
  const paths = logicals.flatMap((logical) =>
    [`${sid}.jsonl`, sid].map((name) => spelled(`shared/projects/${logical}/${name}`)),
  );
  const inHead = paths.filter((path) => synced.has(path));
  if (inHead.length > 0) {
    const files = head.filter((path) => inHead.includes(sessionOf(path)));
    restoreHead(repo, inHead, files);
  }
  for (const path of paths.filter((p) => !synced.has(p))) {
    rmSync(join(repo, path), { recursive: true, force: true });
  }
  return true;
}

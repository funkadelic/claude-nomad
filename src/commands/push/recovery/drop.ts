/**
 * Lock-free session drop helper for the push-time recovery menu.
 * `dropSessionFromStaged` puts a session's files under
 * `REPO_HOME/shared/projects/` back to the last commit, so the recovery loop's
 * next `git add -A` leaves the copy that was already synced as it is.
 *
 * Kept separate from `commands/push/recovery/actions.ts` and
 * `commands/push/recovery/redact-all.ts` to respect the ~220-line module cap.
 */

import { rmSync } from 'node:fs';
import { join } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { repoHome } from '../../../core/config.ts';
import { lexists } from '../../../core/fs-presence.ts';
import { gitOrFatal } from '../../../core/utils.ts';
import { isOneFile, looseKey } from '../../../sync/remap.head.ts';
import { lsTree } from '../../../sync/synced-state.ts';
import { headResolves } from '../first-push.ts';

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
  const head = headResolves(repo) ? lsTree(repo, 'HEAD', 'shared/projects/') : [];
  const synced = new Set(head.map(({ path }) => path.split('/').slice(0, 4).join('/')));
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
    // Given a folder, this also removes the staged files in it that HEAD does not have.
    const restore = ['restore', '--staged', '--worktree', '--', ...inHead];
    gitOrFatal(restore, 'git restore', repo);
  }
  for (const path of paths.filter((p) => !synced.has(p))) {
    rmSync(join(repo, path), { recursive: true, force: true });
  }
  return true;
}

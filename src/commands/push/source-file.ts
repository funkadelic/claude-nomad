/** Which file to edit for a finding: what push copies again, or the sync repo's own file. */

import { join, relative, sep } from 'node:path';

import { allSharedLinks, claudeHome, HOST, type PathMap, repoHome } from '../../core/config.ts';
import { assertSafeLogical } from '../../core/config.sharedDirs.guard.ts';
import { classifyPresence } from '../../core/fs-presence.ts';
import { encodePath } from '../../core/utils.json.ts';
import { eachExtrasTarget } from '../../sync/extras/core.ts';
import { assertSafeLocalRoot } from '../../sync/extras/guards.ts';
import type { Finding } from './gitleaks.scan.ts';

/** A project file and the project folder it is in. */
export type ExtraFile = { local: string; localRoot: string };

/**
 * The project file a finding's file was copied from, which may not exist.
 *
 * @returns `null` when this machine does not sync it.
 * @throws {NomadFatal} When `path-map.json` has an unsafe name or path for the project.
 */
export function extraFileOf(f: Pick<Finding, 'File'>, map: PathMap): ExtraFile | null {
  const targets = eachExtrasTarget(
    { map, extrasMap: map.extras ?? {} },
    { unmapped: 0, skipped: 0 },
  );
  for (const { logical, localRoot, dirname: name } of targets) {
    const prefix = `shared/extras/${logical}/`;
    const rel = f.File.slice(prefix.length);
    if (!f.File.startsWith(prefix) || rel.split('/')[0] !== name) continue;
    assertSafeLogical(logical);
    assertSafeLocalRoot(localRoot, logical);
    const local = join(localRoot, rel);
    // Differs when `rel` has `..` in it, or a backslash where that separates folders.
    if (relative(localRoot, local).split(sep).join('/') !== rel) continue;
    return { local, localRoot };
  }
  return null;
}

/**
 * What to do after editing a file by hand. Push skips a session file or memory note that is back to
 * what it last sent, and would keep the old copy in the sync repo; a full scan copies it.
 *
 * @param repoPath - The file's path in the sync repo.
 */
export const thenPush = (repoPath: string): string =>
  /^shared[/\\]projects[/\\]/.test(repoPath)
    ? ', then run nomad push --full-scan'
    : ', then push again';

/** Where push copies the finding's file from, or `undefined` when the sync repo has the only copy. */
function sourceOf(f: Pick<Finding, 'File'>, map: PathMap): string | undefined {
  const [root, top, ...rest] = f.File.split('/');
  if (root !== 'shared') return undefined;
  if (top === 'extras') return extraFileOf(f, map)?.local;
  if (top === 'skills') return join(claudeHome(), top, ...rest);
  if (top === 'projects') {
    const project = map.projects[rest[0]]?.[HOST];
    return project && join(claudeHome(), top, encodePath(project), ...rest.slice(1));
  }
  // Only native Windows copies shared names; elsewhere they are links into the sync repo.
  if (process.platform !== 'win32') return undefined;
  const copied: readonly string[] = allSharedLinks(map, { quiet: true });
  return copied.includes(top) ? join(claudeHome(), top, ...rest) : undefined;
}

/**
 * The file to edit for a finding, so that the next push does not bring the secret back.
 *
 * @param f - The finding.
 * @param map - Parsed `path-map.json`.
 * @returns Its absolute path, and whether it is this machine's own copy, not the sync repo's.
 */
export function fileToEdit(
  f: Pick<Finding, 'File'>,
  map: PathMap,
): { path: string; isLocal: boolean } {
  const source = sourceOf(f, map);
  // A file that cannot be opened is still the one push copies; a link to nothing has no secret.
  const isThere =
    source !== undefined && !['absent', 'dangling'].includes(classifyPresence(source));
  return isThere
    ? { path: source, isLocal: true }
    : { path: join(repoHome(), f.File), isLocal: false };
}

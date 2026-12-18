import { join, relative } from 'node:path';

import { claudeHome, HOST, type PathMap } from '../../core/config.ts';
import { classifyPresence } from '../../core/fs-presence.ts';
import { encodePath, readPathMap } from '../../core/utils.json.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';

/**
 * Number of leading path segments that name one copied folder: every push copies
 * `shared/extras/<logical>/<dirname>` and `shared/projects/<logical>` from this host.
 */
const COPIED_DEPTH: ReadonlyMap<string, number> = new Map([
  ['extras', 4],
  ['projects', 3],
]);

/** `path-map.json` projects, or none when the file is missing or unreadable. */
function mappedProjects(repo: string): PathMap['projects'] {
  try {
    return readPathMap(join(repo, 'path-map.json')).projects;
  } catch {
    return {};
  }
}

/** The host folder a push copies `segments` from, or `undefined` when this host has none. */
function hostPath(segments: string[], projects: PathMap['projects']): string | undefined {
  const [, region, logical, ...rest] = segments;
  const root = Object.hasOwn(projects, logical) ? projects[logical][HOST] : undefined;
  if (root === undefined || root === 'TBD') return undefined;
  return region === 'extras'
    ? join(root, ...rest)
    : join(claudeHome(), 'projects', encodePath(root), ...rest);
}

/** The leading segments every path in `paths` shares, leaving out the final `.git`. */
function commonFolder(paths: string[][]): string[] {
  const first = paths[0].slice(0, -1);
  const end = first.findIndex((seg, i) => paths.some((p) => i >= p.length - 1 || p[i] !== seg));
  return end === -1 ? first : first.slice(0, end);
}

/** The line for the nested repos found in one folder that push copies from the host. */
function copiedLine(hits: string[][], projects: PathMap['projects']): string {
  const one = hits.length === 1;
  // A single hit names its own `.git`; several name the folder that holds them all.
  const shown = one ? hits[0] : commonFolder(hits);
  const where = escapeUnsafe(shown.join('/'));
  const what = one
    ? `gitlink: ${where} would push as submodule`
    : `gitlink: ${hits.length} nested .git entries under ${where} would push as submodules ` +
      `(first: ${escapeUnsafe(hits[0].join('/'))})`;
  const repoFix = one ? `delete ${where}` : `delete the nested repos under ${where}`;
  const folder = hostPath(shown, projects);
  const onHost = (root: string): boolean =>
    hits.some((hit) => classifyPresence(join(root, ...hit.slice(shown.length))) !== 'absent');
  if (folder === undefined || !onHost(folder)) return `${what}: ${repoFix} in the sync repo`;
  const source = escapeUnsafe(folder);
  const hostFix = one ? `move or delete ${source}` : `move or delete the nested repos in ${source}`;
  return `${what}: first ${hostFix} (every push copies it again), then ${repoFix} in the sync repo`;
}

/**
 * One line per problem for the nested `.git` entries `findGitlinks` reports.
 * Entries in a folder that push copies from this host are grouped into one line
 * that names the host folder to clean first, since deleting only the sync repo
 * copy is undone by the next push. Every other entry gets its own line.
 *
 * @param repo - Sync repo root.
 * @param gitlinks - Absolute paths from `findGitlinks`.
 */
export function gitlinkLines(repo: string, gitlinks: string[]): string[] {
  const projects = mappedProjects(repo);
  const lines: string[] = [];
  const copied = new Map<string, string[][]>();
  for (const path of gitlinks) {
    // Git reports forward slashes on every platform; relative() is native.
    const segments = relative(repo, path).replaceAll('\\', '/').split('/');
    const depth = COPIED_DEPTH.get(segments[1]) ?? Infinity;
    if (segments.length <= depth) {
      const rel = escapeUnsafe(segments.join('/'));
      lines.push(
        `gitlink: ${rel} would push as submodule (run: rm -rf ${rel} or remove the nested repo)`,
      );
      continue;
    }
    const key = segments.slice(0, depth).join('/');
    copied.set(key, [...(copied.get(key) ?? []), segments]);
  }
  return [...lines, ...[...copied.values()].map((hits) => copiedLine(hits, projects))];
}

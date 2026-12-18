import { join, relative, sep } from 'node:path';

import { claudeHome, HOST, isNeverSync, type PathMap } from '../../core/config.ts';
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

/** Parsed `path-map.json`, or an empty map when the file is missing or unreadable. */
function tolerantMap(repo: string): PathMap {
  try {
    return readPathMap(join(repo, 'path-map.json'));
  } catch {
    return { projects: {} };
  }
}

/** The host folder of the project `segments` belongs to, joined with the rest of the path. */
function hostPath(segments: string[], map: PathMap): string | undefined {
  const [, region, logical, ...rest] = segments;
  const root = Object.hasOwn(map.projects, logical) ? map.projects[logical][HOST] : undefined;
  if (!root || root === 'TBD') return undefined;
  return region === 'extras'
    ? join(root, ...rest)
    : join(claudeHome(), 'projects', encodePath(root), ...rest);
}

/** Whether the next push copies this extra path: still opted in, and not a never-sync name. */
function isCopiedExtra(segments: string[], map: PathMap): boolean {
  const [, , logical, dirname] = segments;
  const extras = map.extras ?? {};
  return (
    Object.hasOwn(extras, logical) &&
    extras[logical].includes(dirname) &&
    !isNeverSync(segments.join('/'))
  );
}

/** Whether the next push would copy this `.git` entry from the host again. */
function comesBack(segments: string[], map: PathMap): boolean {
  if (segments[1] === 'extras' && !isCopiedExtra(segments, map)) return false;
  const path = hostPath(segments, map);
  return path !== undefined && classifyPresence(path) !== 'absent';
}

/** The leading segments every path in `paths` shares, leaving out the final `.git`. */
function commonFolder(paths: string[][]): string[] {
  const first = paths[0].slice(0, -1);
  const end = first.findIndex((seg, i) => paths.some((p) => i >= p.length - 1 || p[i] !== seg));
  return end === -1 ? first : first.slice(0, end);
}

/** The line for `.git` entries of one copied folder; `again` when push would copy them back. */
function copiedLine(hits: string[][], map: PathMap, again: boolean): string {
  const one = hits.length === 1;
  // A single hit names its own `.git`; several name the folder that holds them all.
  const shown = one ? hits[0] : commonFolder(hits);
  const where = escapeUnsafe(shown.join('/'));
  const what = one
    ? `gitlink: ${where} would push as submodule`
    : `gitlink: ${hits.length} nested .git entries under ${where} would push as submodules ` +
      `(first: ${escapeUnsafe(hits[0].join('/'))})`;
  const repoFix = one ? `delete ${where}` : `delete those .git entries under ${where}`;
  const source = again ? hostPath(shown, map) : undefined;
  if (source === undefined) return `${what}: ${repoFix} in the sync repo`;
  const hostFix = `move or delete ${one ? '' : 'those .git entries in '}${escapeUnsafe(source)}`;
  return `${what}: first ${hostFix} (every push copies it again), then ${repoFix} in the sync repo`;
}

/**
 * One line per problem for the nested `.git` entries `findGitlinks` reports.
 * Entries under a project's extra or session folder are grouped. The ones the
 * next push would copy from this host again name the host folder to clean first;
 * the rest name only the sync repo copy. Every other entry gets its own line.
 *
 * @param repo - Sync repo root.
 * @param gitlinks - Absolute paths from `findGitlinks`.
 */
export function gitlinkLines(repo: string, gitlinks: string[]): string[] {
  const map = tolerantMap(repo);
  const lines: string[] = [];
  const copied = new Map<string, { again: boolean; hits: string[][] }>();
  for (const path of gitlinks) {
    const segments = relative(repo, path).split(sep);
    const depth = COPIED_DEPTH.get(segments[1]) ?? Infinity;
    if (segments.length <= depth) {
      const rel = escapeUnsafe(segments.join('/'));
      lines.push(
        `gitlink: ${rel} would push as submodule (run: rm -rf ${rel} or remove the nested repo)`,
      );
      continue;
    }
    const again = comesBack(segments, map);
    const key = `${segments.slice(0, depth).join('/')}\0${again}`;
    const group = copied.get(key) ?? { again, hits: [] };
    group.hits.push(segments);
    copied.set(key, group);
  }
  return [...lines, ...[...copied.values()].map((g) => copiedLine(g.hits, map, g.again))];
}

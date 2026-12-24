import { lstatSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import {
  claudeHome,
  HOST,
  isNeverSync,
  SUPPORTED_EXTRAS,
  type PathMap,
} from '../../core/config.ts';
import { lexists } from '../../core/fs-presence.ts';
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
export function tolerantMap(repo: string): PathMap {
  try {
    return readPathMap(join(repo, 'path-map.json'));
  } catch {
    return { projects: {} };
  }
}

/** Where `segments` lives on this host: the folder push reads from, then the path inside it. */
function hostParts(segments: string[], map: PathMap): [string, ...string[]] | undefined {
  const [, region, logical, ...rest] = segments;
  const root = Object.hasOwn(map.projects, logical) ? map.projects[logical][HOST] : undefined;
  if (!root || root === 'TBD') return undefined;
  return region === 'extras'
    ? [root, ...rest]
    : [join(claudeHome(), 'projects'), encodePath(root), ...rest];
}

/** Whether the next push copies this extra path: supported, still opted in, not never-sync. */
function isCopiedExtra(segments: string[], map: PathMap): boolean {
  const [, , logical, dirname] = segments;
  const extras: Record<string, unknown> = map.extras ?? {};
  const names = Object.hasOwn(extras, logical) ? extras[logical] : undefined;
  // readPathMap does not validate `extras`, so a hand-edited value can be any shape.
  return (
    Array.isArray(names) &&
    names.includes(dirname) &&
    (SUPPORTED_EXTRAS as readonly string[]).includes(dirname) &&
    !isNeverSync(segments.join('/'))
  );
}

/** Whether a folder above the last part is a symlink (push copies only the link) or unreadable. */
function isBehindLink([base, ...rest]: [string, ...string[]]): boolean {
  try {
    return rest
      .slice(0, -1)
      .some((_, i) => lstatSync(join(base, ...rest.slice(0, i + 1))).isSymbolicLink());
  } catch {
    return true;
  }
}

/** Whether the next push would copy this `.git` entry from the host again. */
function comesBack(segments: string[], map: PathMap): boolean {
  if (segments[1] === 'extras' && !isCopiedExtra(segments, map)) return false;
  const parts = hostParts(segments, map);
  return parts !== undefined && !isBehindLink(parts) && lexists(join(...parts));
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
  const source = again ? hostParts(shown, map) : undefined;
  if (source === undefined) return `${what}: ${repoFix} in the sync repo`;
  const hostFix = `move or delete ${one ? '' : 'those .git entries in '}${escapeUnsafe(join(...source))}`;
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

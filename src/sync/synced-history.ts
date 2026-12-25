/** Which content the sync repo has ever had, by its place in a skill. */

import { HOST } from '../core/config.ts';
import { gitCaptureRaw } from '../core/utils.ts';
import { looseKey } from './remap.head.ts';
import type { SyncedRow } from './synced-decide.ts';
import { idsOnDisk, orStop, type SyncedState } from './synced-state.ts';

/** A repo path as the project it is in, `''` for your own skills, and the rest of the path. */
function splitPlace(repoPath: string): { project: string; place: string } {
  const project = /^shared\/extras\/([^/]+)\//.exec(repoPath)?.[1] ?? '';
  const start = project === '' ? 0 : `shared/extras/${project}/`.length;
  return { project, place: looseKey(repoPath.slice(start)) };
}

/** Most paths `blobsEver` looks up one by one, since Windows limits a command line. */
const MAX_PATHS = 50;

/**
 * Every blob the commits in `range` had at `paths`, before or after each change, as pairs of repo
 * path and blob id.
 *
 * @param folder - Read all of this folder instead when there are too many paths for one command.
 * @param filter - Options for `git log` that pick commits.
 */
export function blobsEver(
  repo: string,
  range: string,
  paths: string[],
  folder: string,
  filter: string[] = [],
): [string, string][] {
  const specs = paths.length > MAX_PATHS ? [folder] : paths.map((path) => `:(literal)${path}`);
  return readBlobs(repo, range, specs, filter);
}

/** Subject of every commit a push makes. */
export const pushSubject = (): string => `chore: sync from ${HOST}`;

/** Every version that pushes from this machine put at `paths`, as `<repo path> <blob id>`. See `blobsEver`. */
export function sentFromHere(repo: string, paths: string[], folder: string): Set<string> {
  // Git may match byte by byte, so other characters than these match anything.
  const pattern = pushSubject().replaceAll(/\.|[^\w: -]+/g, (c) =>
    c === '.' ? String.raw`\.` : '.*',
  );
  const subject = `--grep=^${pattern}$`;
  const blobs = blobsEver(repo, '@{u}', paths, folder, ['--basic-regexp', subject]);
  // Each change is two pairs, and only the second is what the commit put there.
  return new Set(blobs.filter((_, i) => i % 2 === 1).map((pair) => pair.join(' ')));
}

/** `blobsEver` for git pathspecs. */
function readBlobs(
  repo: string,
  range: string,
  specs: string[],
  filter: string[] = [],
): [string, string][] {
  // The user's git config must not add lines to the output, or leave the first commit out.
  const settings = ['log.showSignature=false', 'log.showRoot=true', 'log.diffMerges=separate'];
  const config = settings.flatMap((setting) => ['-c', setting]);
  const log = ['log', '--raw', '-z', '-m', '--full-history', '--no-renames', '--no-abbrev'];
  const args = [...config, ...log, '--no-color', '--format=', ...filter, range, '--', ...specs];
  const out = orStop(repo, () => gitCaptureRaw(args, repo));
  const blobs: [string, string][] = [];
  // Two fields per change: `:<old mode> <new mode> <old blob> <new blob> <status>`, then the path.
  const fields = out.split('\0');
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [, , before, after] = fields[i].split(' ');
    blobs.push([fields[i + 1], before], [fields[i + 1], after]);
  }
  return blobs;
}

/** Every blob the upstream branch ever had in a skills folder, by place and then project. */
function readHistory(repo: string): NonNullable<SyncedState['history']> {
  const skills = ':(glob)shared/extras/*/.claude/skills';
  const history = new Map<string, Map<string, Set<string>>>();
  for (const [path, blob] of readBlobs(repo, '@{u}', ['shared/skills', skills, `${skills}/**`])) {
    const { project, place } = splitPlace(path);
    const projects = history.get(place) ?? new Map<string, Set<string>>();
    history.set(place, projects);
    projects.set(project, (projects.get(project) ?? new Set()).add(blob));
  }
  return history;
}

/**
 * A lookup for `decideSkill`, reading the history on first use only. Leaves out the file mode, and
 * upper and lower case below the project. With line endings git would convert, either form counts. Another project's
 * history counts only when that project is gone from the sync repo, as it may have been renamed.
 */
export function historyOf(state: SyncedState): (row: SyncedRow) => boolean {
  let projects: Set<string> | undefined;
  return (row) => {
    state.history ??= readHistory(state.repo);
    projects ??= new Set([...state.theirs.keys()].map((path) => splitPlace(path).project));
    const { project, place } = splitPlace(row.repoPath);
    const blobs = new Set<string>();
    for (const [other, own] of state.history.get(place) ?? []) {
      if (other === project || (other !== '' && project !== '' && !projects.has(other))) {
        for (const blob of own) blobs.add(blob);
      }
    }
    if (blobs.size === 0) return false;
    const wanted = [...blobs].flatMap((blob) => [`100644 ${blob}`, `100755 ${blob}`]);
    return idsOnDisk(state, [{ ...row, wanted }])[0].some((id) => blobs.has(id.split(' ')[1]));
  };
}

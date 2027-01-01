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
 * @param range - A range, or several revision arguments.
 * @param folder - Read all of this folder instead when there are too many paths for one command.
 */
export function blobsEver(
  repo: string,
  range: string | readonly string[],
  paths: string[],
  folder: string,
): [string, string][] {
  const specs = paths.length > MAX_PATHS ? [folder] : paths.map((path) => `:(literal)${path}`);
  return readBlobs(repo, range, specs);
}

/** Start of a `git log`. The user's git config must not add to its output or leave something out. */
const LOG = [
  ...['showSignature=false', 'showRoot=true', 'diffMerges=separate', 'follow=false'].flatMap(
    (setting) => ['-c', `log.${setting}`],
  ),
  'log',
  '-m',
  '--no-renames',
  '--no-color',
  // Not `none`, which gives the character set of the system, as on native Windows.
  '--encoding=UTF-8',
];

/** `blobsEver` for git pathspecs. */
function readBlobs(
  repo: string,
  range: string | readonly string[],
  specs: string[],
): [string, string][] {
  const flags = ['--raw', '-z', '--full-history', '--no-abbrev', '--format='];
  const args = [...LOG, ...flags, ...[range].flat(), '--', ...specs];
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

/** Every blob the upstream history has in a folder, by repo path. Read once for each state. */
export function pastBlobs(state: SyncedState, folder: string): Map<string, Set<string>> {
  state.past ??= new Map();
  const known = state.past.get(folder);
  if (known !== undefined) return known;
  const past = new Map<string, Set<string>>();
  for (const [path, blob] of readBlobs(state.repo, state.commit, [`:(literal)${folder}`])) {
    // Zeros stand for a file that is not there before or after the commit.
    if (!/^0+$/.test(blob)) past.set(path, (past.get(path) ?? new Set()).add(blob));
  }
  state.past.set(folder, past);
  return past;
}

/** Subject of every commit a push makes. */
export const pushSubject = (): string => `chore: sync from ${HOST}`;

/** What the commits that were never sent changed, and whether pushes from this machine made them all. */
export function unsentCommits(repo: string): { paths: Set<string>; isOwn: boolean } {
  const read = (...flags: string[]): string =>
    orStop(repo, () => gitCaptureRaw([...LOG, ...flags, '@{u}..HEAD', '--'], repo));
  const paths = read('--name-only', '-z', '--format=').split('\0').filter(Boolean);
  const subjects = read('--no-patch', '--format=%s').split('\n').slice(0, -1);
  return {
    paths: new Set(paths),
    isOwn: subjects.every((subject) => subject === pushSubject().trim()),
  };
}

/** One file that a commit of the upstream branch changed. */
type Change = {
  path: string;
  /** Blob the file had after it, all zeros for a deletion. */
  blob: string;
  /** Whether a push from this machine made the commit. */
  isOwn: boolean;
  /** Whether the commit has no parent. */
  isFirst: boolean;
};

/**
 * What the upstream commits changed in `paths`, newest first. What a merge brought counts as the
 * merge's own change. May also return other paths of `folder`. Throws when git fails.
 *
 * @param folder - Read all of this folder instead when there are too many paths for one command.
 */
function changesOf(repo: string, paths: string[], folder: string): Change[] {
  const specs = paths.length > MAX_PATHS ? [folder] : paths.map((path) => `:(literal)${path}`);
  const flags = ['--first-parent', '--raw', '-z', '--no-abbrev', '--format=%x01%P%x01%s'];
  const out = gitCaptureRaw([...LOG, ...flags, '@{u}', '--', ...specs], repo);
  const own = pushSubject().trim();
  const changes: Change[] = [];
  let commit = { isOwn: false, isFirst: false };
  const fields = out.split('\0').values();
  for (const field of fields) {
    // Each commit is one field, `\x01<parents>\x01<subject>`. Two follow for each file it changed:
    // `:<old mode> <new mode> <old blob> <new blob> <status>`, then the path.
    const [, parents, subject] = field.split('\x01', 3);
    const [, , , blob] = field.split(' ');
    if (parents !== undefined) commit = { isOwn: subject === own, isFirst: parents === '' };
    else if (blob !== undefined) changes.push({ ...commit, blob, path: fields.next().value! });
  }
  return changes;
}

/**
 * What the upstream history says of a file here: `old` when the branch had the upstream version before
 * the one here, `edited` when a push from here changed the file after this version, or else `new`.
 */
export type Standing = 'edited' | 'new' | 'old';

/**
 * The standing of `files`. One whose version here the branch never had is left out. Throws when git
 * fails.
 *
 * @param files - Blob of the version here and of the upstream one, by repo path.
 * @param folder - See `changesOf`.
 */
export function standingOf(
  repo: string,
  files: ReadonlyMap<string, { mine: string; theirs?: string }>,
  folder: string,
): Map<string, Standing> {
  const found = new Map<string, Standing>();
  // What pushes from here left a file as, while going back in time.
  const own = new Map<string, string>();
  for (const { path, blob, isOwn } of changesOf(repo, [...files.keys()], folder)) {
    const { mine, theirs } = files.get(path) ?? {};
    const sent = own.get(path);
    if (found.has(path)) {
      if (blob === theirs) found.set(path, 'old');
    } else if (blob === mine) found.set(path, sent === undefined ? 'new' : 'edited');
    else if (isOwn) own.set(path, sent ?? blob);
    // Pushes from here that ended with the version before them changed nothing.
    else if (sent === blob) own.delete(path);
  }
  return found;
}

/** Whether the sync repo lacks older commits. Throws when git fails. */
const isShallow = (repo: string): boolean =>
  gitCaptureRaw(['rev-parse', '--is-shallow-repository'], repo).trim() !== 'false';

/**
 * Those of `paths` whose upstream version a push from this machine put there, going by the newest
 * commit that changed each. May also return other paths of `folder`. Throws when git fails.
 *
 * @param folder - See `changesOf`.
 */
export function sentFromHere(repo: string, paths: string[], folder: string): Set<string> {
  const newest = new Map<string, Change>();
  for (const change of changesOf(repo, paths, folder)) {
    if (!newest.has(change.path)) newest.set(change.path, change);
  }
  const sent = [...newest].filter(([, { isOwn }]) => isOwn);
  // The oldest commit of a shallow clone seems to add every file, whoever did.
  const isCut = sent.some(([, { isFirst }]) => isFirst) && isShallow(repo);
  return new Set(sent.flatMap(([path, { isFirst }]) => (isFirst && isCut ? [] : [path])));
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

/** Whether git can say which texts the sync repo ever had. */
export function isHistoryKnown(state: SyncedState): boolean {
  try {
    state.history ??= readHistory(state.repo);
    return !isShallow(state.repo);
  } catch {
    return false;
  }
}

/**
 * A lookup for `decideSkill`, reading the history on first use only. Leaves out the file mode, and
 * upper and lower case below the project. With line endings git would convert, either form counts. Another project's
 * history counts only when that project is gone from the sync repo, as it may have been renamed.
 */
export function historyOf(
  state: SyncedState,
): (row: Pick<SyncedRow, 'repoPath' | 'abs'>) => boolean {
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

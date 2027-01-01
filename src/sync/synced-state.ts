/** Reads what `synced-files.ts` compares: the upstream commit, this machine's record, file ids. */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, sep } from 'node:path';

import { syncedRecordPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { gitInfoPath } from '../core/git-info-path.ts';
import { gitProbe } from '../core/git-probe.ts';
import { die, gitCaptureRaw, warn } from '../core/utils.ts';
import { readManifest, type Manifest, type ManifestEntry } from './manifest.ts';
import { quoteForWindows, shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';

/** Producer tag of the record; a file written by anything else counts as no record. */
export const SYNCED_RECORD_KIND = 'synced-files/2';

/** Most paths given to one git command, since Windows limits a command line to 32K characters. */
export const BATCH = 50;
/** Paths per `git check-attr`, whose answer has each three times: below what `gitCaptureRaw` reads. */
const ATTR_BATCH = 5000;

/** What push compares the local files with, plus what it has to tell the user. */
export type SyncedState = {
  repo: string;
  /** First commit of the upstream branch, which tells one sync repo from another. Empty: no upstream. */
  firstCommit: string;
  /** The upstream commit itself. Empty: no upstream. */
  commit: string;
  /** Git ids of the upstream commit's files, by repo path. */
  theirs: Map<string, string>;
  /** Repo paths in `theirs` that are links. */
  links: Set<string>;
  /** Git blobs of the upstream commit's session files, by repo path. */
  sessions: Map<string, string>;
  /** The record's entries, by `recordKey`; `undefined` without a usable record. */
  record: Record<string, ManifestEntry | undefined> | undefined;
  /** `core.autocrlf`, or `any` to count the LF form of every file, whatever git's rules say. */
  autocrlf: string;
  /** Whether git tracks the exec bit here. */
  modes: boolean;
  /** Repo paths this machine's copy replaced although another machine may have changed them. */
  replaced: string[];
  /** How many files another machine changed and push left alone. */
  left: number;
  /** Files here nobody edited, where the sync repo has an older version again. They stay. */
  older: Set<string>;
  /** How many files only the sync repo has and push left there. */
  kept: number;
  /** Repo paths not sent because git could not say whether a local `.gitignore` covers them. */
  unchecked: string[];
  /** A changed file of each skill push sent again, or kept, although one machine deleted it. */
  resent: string[];
  spared: string[];
  /** Files of skills that changed here and were not sent, as another machine's copy stays. */
  unsent: string[];
  /** New files not sent because another machine's `.gitignore` hides them. */
  hidden: string[];
  /** Files not sent because the `.gitignore` that hid them is missing here. */
  freed: { path: string; abs: string }[];
  /** Where those `.gitignore` files were. */
  lostRules: Set<string>;
  /** Folders with nothing left here, whose files push kept, and how many those are. */
  emptied: { local: string; repo: string; count: number }[];
  /** How many sessions push kept, as none this machine had is left. */
  lostSessions: number;
  /** `recordKey` of every file push copied into the sync repo. */
  sent: Set<string>;
  /** Local paths of files that push did not send, as another machine has a newer version. */
  spare: Set<string>;
  /** Repo paths where the rebase merged another machine's change into ours, see `mergedSince`. */
  merged?: ReadonlySet<string>;
  /** Content the sync repo ever had in a skill; read by `synced-history.ts` when needed. */
  history?: Map<string, Map<string, Set<string>>>;
  /** Blobs it ever had, by folder and then repo path; read by `synced-history.ts` when needed. */
  past?: Map<string, Map<string, Set<string>>>;
  /** Local `.gitignore` files a pull kept, with how many private files each hides. */
  keptIgnores: Map<string, number>;
  /**
   * Local folders a pull kept where the sync repo has a link or a file: the files they stay for, and
   * whether the next push would replace that link or file (`isAtRisk`, and `mayBeAtRisk` in a preview).
   */
  keptFolders: Map<
    string,
    { files: string[]; isAtRisk: () => boolean; mayBeAtRisk: () => boolean }
  >;
  /**
   * Local files a pull keeps because they were changed here and never sent. `both`: another machine
   * changed or deleted it too. `hidden`: a .gitignore the pull brings hides it. `skill`: the sync repo
   * does not have its skill.
   */
  keptEdits: Map<string, 'here' | 'both' | 'hidden' | 'skill'>;
  /** A changed file of each skill a pull keeps although another machine deleted it, by skill name. */
  keptSkills: Map<string, string>;
  /** Names of the other skills with files never sent that another machine deleted. A pull removes them. */
  goneSkills: Set<string>;
  /** Missing `.gitignore` files that a pull has put back. */
  putBack: Set<string>;
  /** Local files a pull has warned about before the copy, as they differ from the synced ones. */
  announced: Set<string>;
  /** Local folders whose private files a pull could not tell, so it left all that may be. */
  unsure: Set<string>;
  /** How far this pull is with each folder, by `folderKey`. A failed step stays `started`. */
  steps: Map<string, 'marked' | 'started' | 'done'>;
  /** Folders an earlier pull was stopped in, by `folderKey`. */
  unfinished: Map<string, Mark>;
  /** Whether marks of a stopped pull may be missing: there is a note, or the record is damaged. */
  isUnsaved: boolean;
  /** Files such a pull may have changed, which push neither sends nor deletes. */
  undecided: string[];
  /** Whether this previews a sync, whose pull takes over unsent changes, so that its push sends them. */
  isPulledFirst?: boolean;
  /** Whether this push runs in a sync before its pull, which brings newer versions. */
  isBeforePull?: boolean;
  /**
   * Whether `nomad pull` has `--take-synced`. Absent in a sync, which does not have the flag and does
   * not suggest it.
   */
  takeSynced?: boolean;
  /** Whether a pull could not read the sync repo; everything above is then empty. */
  isFailed: boolean;
};

/** A file to identify, with the ids the caller would compare it with. */
export type Candidate = { abs: string; repoPath: string; wanted: readonly (string | undefined)[] };

/** What the record keeps about a folder while no pull finished it. */
export type Mark = NonNullable<Manifest['unfinished']>[string];

/** File in the sync repo's git folder that says the marks of a pull may be missing. */
export const UNSAVED_PULL = 'nomad-unsaved-pull';

/** Read from git, stopping the command on failure: "git failed" must not read as "git has nothing". */
export function orStop<T>(repo: string, read: () => T): T {
  try {
    return read();
  } catch {
    return die(
      `could not read what the other machines synced. Check the sync repo with \`git -C ${shQuotePrintable(repo)} status\`, then try again.`,
    );
  }
}

const ask = (repo: string, args: readonly string[]): string =>
  orStop(repo, () => gitCaptureRaw(args, repo));

/** A git setting, empty when it is not set. */
export const configValue = (repo: string, key: string): string =>
  ask(repo, ['config', '--default', '', '--get', key]).trim();

/** `core.autocrlf` as `input`, `true` or `false`, also when it is spelled `yes` or `1`. */
function autocrlfOf(repo: string): string {
  const read = (...type: string[]): string =>
    ask(repo, ['config', ...type, '--default', 'false', '--get', 'core.autocrlf']).trim();
  // Not `--type=bool-or-str`, which older git does not have.
  const value = read().toLowerCase();
  return value === 'input' ? value : read('--type=bool');
}

const askUpstream = (repo: string): string =>
  gitCaptureRaw(['rev-parse', '--verify', '-q', '--symbolic-full-name', '@{u}'], repo).trim();

/** Full name of the upstream branch, undefined when its commit is not known here, or git fails. */
export function upstreamRef(repo: string): string | undefined {
  try {
    return askUpstream(repo);
  } catch {
    return undefined;
  }
}

/**
 * `upstreamRef` for a step that must not take a failure for a branch without one: that stops. Git has a
 * line about ahead and behind only when it knows the upstream commit.
 */
export function upstreamOrStop(repo: string): string | undefined {
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return undefined;
  const status = ask(repo, ['status', '--porcelain=v2', '--branch', '-uno']);
  return /^# branch\.ab /m.test(status) ? orStop(repo, () => askUpstream(repo)) : undefined;
}

/** The remotes with an address, but for those with a name that is not safe to print. */
export const namedRemotes = (repo: string): string[] =>
  ask(repo, ['remote'])
    .split('\n')
    .filter((n) => /^\w[\w./-]*$/.test(n) && configValue(repo, `remote.${n}.url`) !== '');

/** The address git uses for a remote or an address. It can hold a password: do not print it. */
export const addressOf = (repo: string, remote: string): string | undefined =>
  gitProbe(['ls-remote', '--get-url', '--', remote], repo)?.trim();

/**
 * The remote a first push goes to: the one the branch names, or the one of `main`, to which that
 * push switches when there is none here yet. `origin` when neither names one, or only a branch on
 * this machine. Undefined when it is an address that is not `origin`'s, or git fails.
 */
function firstPushRemote(repo: string): string | undefined {
  // Not `--short`, which answers `heads/main` when a tag is also named `main`.
  let head: string;
  try {
    head = gitCaptureRaw(['symbolic-ref', '-q', 'HEAD'], repo).trim();
  } catch (err) {
    // 1 is a detached HEAD.
    return (err as { status?: number }).status === 1 ? 'origin' : undefined;
  }
  const names = [head.replace('refs/heads/', '')];
  if (ask(repo, ['for-each-ref', 'refs/heads/main']) === '') names.push('main');
  const own = names
    .map((name) => configValue(repo, `branch.${name}.remote`))
    .find((remote) => remote !== '' && remote !== '.');
  if (own === undefined) return 'origin';
  if (namedRemotes(repo).includes(own)) return own;
  const address = addressOf(repo, own);
  return address !== undefined && address === addressOf(repo, 'origin') ? 'origin' : undefined;
}

/**
 * The remote a first push goes to, when it answers with no branches, so nothing has been pushed yet.
 * Undefined when `@{u}` resolves (no network call then) or the remote is missing or
 * unreachable, which leaves the caller's own git command to report it.
 *
 * @param repo - Sync repo root.
 */
export function emptyRemote(repo: string): string | undefined {
  if (upstreamRef(repo) !== undefined) return undefined;
  const remote = firstPushRemote(repo);
  if (remote === undefined) return undefined;
  try {
    return gitCaptureRaw(['ls-remote', '--heads', remote], repo).trim() === '' ? remote : undefined;
  } catch {
    return undefined;
  }
}

/** Start of a git command for the user to paste, on a line of its own. */
export const gitLine = (repo: string): string =>
  `\n  git -C ${quoteForWindows(repo.replaceAll(sep, '/'))}`;

/** Commands that make `branch` follow the branch `merge` of the remote `name`. */
export function followCommands(repo: string, branch: string, name: string, merge: string): string {
  const set = (key: string, value: string): string =>
    `${gitLine(repo)} config --replace-all ${quoteForWindows(key)} ${quoteForWindows(value)}`;
  return (
    set(`remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`) +
    set(`branch.${branch}.remote`, name) +
    set(`branch.${branch}.merge`, `refs/heads/${merge}`)
  );
}

/** The branch of remote `name` to follow in place of `merge`, a branch on this machine. */
function insteadOfLocal(repo: string, name: string, branch: string, merge: string): string {
  const isFetched = (b: string): boolean =>
    gitProbe(['rev-parse', '--verify', '-q', `refs/remotes/${name}/${b}`], repo) !== null;
  return [branch, merge.replace(`refs/remotes/${name}/`, '')].find(isFetched) ?? branch;
}

/**
 * Stop when git keeps no copy of the remote branch, as when the branch follows an address instead
 * of a remote name: the remote would look empty, and push would delete what is there. Also when it
 * follows a branch on this machine, as nothing would reach the others. Passes when a fetch brings
 * the copy back, when the remote is empty, and when git's own pull will stop.
 *
 * @param repo - Sync repo root.
 * @param isPulled - Whether git pull already succeeded, so the copy must be there.
 */
export function assertTracked(repo: string, isPulled = false): void {
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return;
  const upstream = upstreamRef(repo);
  // A branch can follow `.` and still have a copy of a remote branch as its upstream.
  const local = gitProbe(
    ['config', '--get-regexp', String.raw`^branch\..*\.remote$`, '^[.]$'],
    repo,
  );
  if (upstream?.startsWith('refs/heads/') === false && !local) return;
  const status = ask(repo, ['status', '--porcelain=v2', '--branch', '-uno']);
  const branch = /^# branch\.head (.+)$/m.exec(status)![1];
  const own = configValue(repo, `branch.${branch}.remote`);
  const isLocal = own === '.';
  const isLeftToGit = !isPulled && /^# branch\.(upstream |head \(detached\)$)/m.test(status);
  if (!isLocal && (upstream !== undefined || isLeftToGit)) return;
  const remotes = namedRemotes(repo);
  // The remote git pull uses when the branch names none. `own` can be an address with a password,
  // so only the name of a remote is printed.
  const byDefault = remotes.length === 1 ? remotes[0] : 'origin';
  const name = [own, 'origin'].find((n) => remotes.includes(n)) ?? byDefault;
  const isKnown = remotes.includes(name);
  // Then git pull stops if the first fetch setting is a pattern. Otherwise it takes some branch.
  const fetches = gitProbe(['config', '--get-all', `remote.${name}.fetch`], repo) ?? '';
  if (!isPulled && own === '' && (!isKnown || /^.*\*/.test(fetches))) return;
  if (emptyRemote(repo) !== undefined) return;
  const merge = configValue(repo, `branch.${branch}.merge`).replace(/^refs\/heads\//, '') || branch;
  const git = gitLine(repo);
  const why = isLocal
    ? `your sync repo follows a branch on this machine (\`branch.${branch}.remote\` is \`.\`), so nomad cannot tell what your other machines synced, and they may not get what you push`
    : 'git does not keep track of the remote branch your sync repo uses, so nomad cannot tell what your other machines synced';
  const start = isKnown
    ? `. Stop if the first does not show the address of your sync repo:${git} remote get-url ${name}`
    : `:${git} config --replace-all "remote.origin.url" <address of your sync repo>`;
  const target = isLocal ? insteadOfLocal(repo, name, branch, merge) : merge;
  die(
    `${why}. Run these commands one at a time, then try again${start}` +
      followCommands(repo, branch, name, target),
  );
}

/** Whether git fetched no branch of the remote, so no file is another machine's. */
function isRemoteEmpty(repo: string): boolean {
  const branch = ask(repo, ['symbolic-ref', '--short', 'HEAD']).trim();
  const remote = configValue(repo, `branch.${branch}.remote`) || 'origin';
  return ask(repo, ['for-each-ref', '--count=1', `refs/remotes/${remote}`]) === '';
}

/** Git's own name for file content: its mode and blob id. */
function gitId(state: Pick<SyncedState, 'modes' | 'commit'>, mode: string, bytes: Buffer): string {
  const kind = state.commit.length === 64 ? 'sha256' : 'sha1';
  const blob = createHash(kind).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  return `${state.modes ? mode : '100644'} ${blob}`;
}

/** The files `ref` has under `folder`. */
export function lsTree(
  repo: string,
  ref: string,
  folder: string,
): { path: string; mode: string; blob: string }[] {
  const lines = ask(repo, ['ls-tree', '-r', '-z', ref, '--', folder]).split('\0');
  // The last one is empty.
  return lines.slice(0, -1).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, , blob] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, blob };
  });
}

/** Ids of the upstream commit's files under `shared/`. */
function readTheirs(
  repo: string,
  commit: string,
  modes: boolean,
): Pick<SyncedState, 'theirs' | 'links' | 'sessions'> {
  const theirs = new Map<string, string>();
  const links = new Set<string>();
  const sessions = new Map<string, string>();
  for (const { path, mode, blob } of lsTree(repo, commit, 'shared/')) {
    if (path.startsWith('shared/projects/')) sessions.set(path, blob);
    else theirs.set(path, `${modes ? mode : '100644'} ${blob}`);
    if (mode === '120000') links.add(path);
  }
  return { theirs, links, sessions };
}

/** This machine's record, unless it is missing, damaged or about another sync repo. */
export function readRecord(firstCommit: string): Manifest | undefined {
  const record = readManifest(syncedRecordPath());
  return record?.scannerVersion === SYNCED_RECORD_KIND && record.configHash === firstCommit
    ? record
    : undefined;
}

/** The marks in a record. One that somebody damaged still counts, with no commit known. */
export function marksIn(record: Manifest | undefined): Map<string, Mark> {
  const marks = Object.entries((record?.unfinished ?? {}) as Record<string, Partial<Mark> | null>);
  return new Map(
    marks.map(([key, mark]) => {
      const commits: unknown = mark?.commits;
      const isGood = Array.isArray(commits) && commits.length > 0;
      return [
        key,
        { commits: isGood ? commits.map(String) : [''], isFirst: mark?.isFirst !== false },
      ];
    }),
  );
}

/** Whether there is a record that cannot be read. It may hold marks. */
export const isRecordDamaged = (): boolean =>
  lexists(syncedRecordPath()) && readManifest(syncedRecordPath()) === null;

/** Whether a pull left its note (`synced-note.ts`). */
const hasNote = (repo: string): boolean =>
  lexists(orStop(repo, () => gitInfoPath(repo, UNSAVED_PULL)));

/** The part of the state that comes from this machine's record. */
function fromRecord(
  repo: string,
  firstCommit: string,
): Pick<SyncedState, 'record' | 'unfinished' | 'isUnsaved'> {
  const record = readRecord(firstCommit);
  const unfinished = marksIn(record);
  // A first pull that was stopped leaves only its marks, which say nothing about any file.
  const isEmpty = unfinished.size > 0 && Object.keys(record!.files).length === 0;
  const isUnsaved = hasNote(repo) || isRecordDamaged();
  return { record: isEmpty ? undefined : record?.files, unfinished, isUnsaved };
}

/** A state for a sync repo nothing was fetched from. */
const emptyState = (repo: string): SyncedState => ({
  repo,
  firstCommit: '',
  commit: '',
  theirs: new Map(),
  links: new Set(),
  sessions: new Map(),
  record: undefined,
  autocrlf: 'false',
  modes: process.platform !== 'win32',
  replaced: [],
  left: 0,
  older: new Set(),
  kept: 0,
  unchecked: [],
  resent: [],
  spared: [],
  unsent: [],
  hidden: [],
  freed: [],
  lostRules: new Set(),
  emptied: [],
  lostSessions: 0,
  sent: new Set(),
  spare: new Set(),
  keptIgnores: new Map(),
  keptFolders: new Map(),
  keptEdits: new Map(),
  keptSkills: new Map(),
  goneSkills: new Set(),
  putBack: new Set(),
  announced: new Set(),
  unsure: new Set(),
  steps: new Map(),
  unfinished: new Map(),
  isUnsaved: false,
  undecided: [],
  isFailed: false,
});

/**
 * Read what the other machines have, as of the last fetch. Before the first push there is no
 * upstream commit, so nothing is another machine's. Any other git failure is a `NomadFatal`.
 *
 * @param repo - Sync repo root.
 */
export function readSynced(repo: string): SyncedState {
  const state = emptyState(repo);
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git'))) return state;
  assertTracked(repo);
  if (upstreamRef(repo) === undefined && isRemoteEmpty(repo)) return state;
  const config = (key: string, fallback: string, ...type: string[]): string =>
    ask(repo, ['config', ...type, '--default', fallback, '--get', key]).trim();
  // Read once: an editor can fetch in between, and the mark must name the commit that was compared.
  const commit = ask(repo, ['rev-parse', '@{u}']).trim();
  const roots = ask(repo, ['rev-list', '--max-parents=0', commit]).trim().split('\n');
  roots.sort((a, b) => a.localeCompare(b));
  const firstCommit = roots.join(' ');
  const modes = state.modes && config('core.filemode', 'true', '--type=bool') === 'true';
  return {
    ...state,
    firstCommit,
    commit,
    modes,
    ...readTheirs(repo, commit, modes),
    ...fromRecord(repo, firstCommit),
    autocrlf: autocrlfOf(repo),
  };
}

/** `readSynced` for a pull, which warns and goes on when git fails, keeping what may be private. */
export function readForPull(repo: string): SyncedState {
  try {
    // Only push has to be told: this pull left the note itself, and replaces a damaged record.
    return { ...readSynced(repo), isUnsaved: false };
  } catch (err) {
    warn(
      `${escapeUnsafe(errorText(err))} Until then a pull leaves files next to a .gitignore in your skills, project .claude folders and shared folders as they are`,
    );
    return { ...emptyState(repo), isFailed: true };
  }
}

/** Those of `files` with the content of their git blob, also when only the line endings differ. */
export function withBlob<T extends { abs: string; path: string; blob: string }>(
  repo: string,
  files: T[],
): T[] {
  if (files.length === 0) return [];
  // Without modes, an id is this prefix and the blob for every kind of file.
  // The length of `commit` tells `gitId` how the repo makes its ids.
  const own = { modes: false, autocrlf: autocrlfOf(repo), commit: files[0].blob };
  const state = { ...emptyState(repo), ...own };
  const idOf = ({ blob }: T): string => `100644 ${blob}`;
  const wanted = files.map((f) => ({ abs: f.abs, repoPath: f.path, wanted: [idOf(f)] }));
  const ids = idsOnDisk(state, wanted);
  return files.filter((f, i) => ids[i].includes(idOf(f)));
}

/** The values of three git attributes for each of `paths`. */
function attributesOf(
  state: SyncedState,
  paths: string[],
  names: [string, string, string],
): Map<string, string[]> {
  const values = new Map<string, string[]>();
  const args = ['check-attr', '--stdin', '-z', ...names];
  for (let i = 0; i < paths.length; i += ATTR_BATCH) {
    const batch = paths.slice(i, i + ATTR_BATCH);
    const input = batch.map((path) => `${path}\0`).join('');
    const out = orStop(state.repo, () => gitCaptureRaw(args, state.repo, undefined, input));
    const fields = out.split('\0');
    // Three path, attribute, value records per path.
    batch.forEach((path, n) =>
      values.set(
        path,
        [2, 5, 8].map((at) => fields[n * 9 + at]),
      ),
    );
  }
  return values;
}

/** Repo paths that git stores with other content than on disk, so that `idsOnDisk` says nothing. */
export const filteredPaths = (state: SyncedState, paths: string[]): Set<string> =>
  new Set(
    [...attributesOf(state, paths, ['filter', 'ident', 'working-tree-encoding'])]
      .filter(([, values]) => values.some((value) => value !== 'unspecified' && value !== 'unset'))
      .map(([path]) => path),
  );

/** Repo paths whose CRLF line endings git turns into LF when it stores the file. */
function convertedPaths(state: SyncedState, paths: string[]): Set<string> {
  if (state.autocrlf === 'any') return new Set(paths);
  const converted = new Set<string>();
  for (const [path, [text, eol, crlf]] of attributesOf(state, paths, ['text', 'eol', 'crlf'])) {
    const decides = text === 'unspecified' ? crlf : text;
    const byDefault = eol !== 'unspecified' || /^(true|input)$/.test(state.autocrlf);
    if (decides === 'unspecified' ? byDefault : decides !== 'unset') converted.add(path);
  }
  return converted;
}

/** Target of a link as git stores it. */
function linkText(abs: string): string {
  const target = readlinkSync(abs);
  return process.platform === 'win32' ? target.replaceAll('\\', '/') : target;
}

/**
 * Git ids of files on disk: none when a path holds no file or link, two when git would also store
 * the file with LF line endings. Links are read as text, never followed.
 *
 * @param isOneEnough - Leave out the second when the first is wanted, which saves asking git.
 */
export function idsOnDisk(state: SyncedState, files: Candidate[], isOneEnough = false): string[][] {
  const withLf = new Map<string, string>();
  const ids = files.map(({ abs, repoPath, wanted }) => {
    const st = lstatSync(abs, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) return [gitId(state, '120000', Buffer.from(linkText(abs)))];
    if (!st?.isFile()) return [];
    const mode = st.mode & 0o100 ? '100755' : '100644';
    const bytes = readFileSync(abs);
    const id = gitId(state, mode, bytes);
    const lf = Buffer.from(bytes.toString('latin1').replaceAll('\r\n', '\n'), 'latin1');
    const lfId = gitId(state, mode, lf);
    // Only ask git about a file where the answer changes the outcome; most machines have none.
    const isDone = isOneEnough && wanted.includes(id);
    if (lfId !== id && !isDone && wanted.includes(lfId)) withLf.set(repoPath, lfId);
    return [id];
  });
  const converted = convertedPaths(state, [...withLf.keys()]);
  return ids.map((own, i) => {
    const { repoPath } = files[i];
    return converted.has(repoPath) ? [...own, withLf.get(repoPath)!] : own;
  });
}

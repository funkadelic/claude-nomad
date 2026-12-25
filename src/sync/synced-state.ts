/** Reads what `synced-files.ts` compares: the upstream commit, this machine's record, file ids. */

import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, sep } from 'node:path';

import { syncedRecordPath } from '../core/config.ts';
import { errorText } from '../core/error-text.ts';
import { gitProbe } from '../core/git-probe.ts';
import { die, gitCaptureRaw, warn } from '../core/utils.ts';
import { readManifest, type ManifestEntry } from './manifest.ts';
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
  /** Git ids of the upstream commit's files, by repo path. */
  theirs: Map<string, string>;
  /** Git blobs of the upstream commit's session files, by repo path. */
  sessions: Map<string, string>;
  /** The record's entries, by `recordKey`; `undefined` without a usable record. */
  record: Record<string, ManifestEntry | undefined> | undefined;
  /** `core.autocrlf`. */
  autocrlf: string;
  /** Whether git tracks the exec bit here. */
  modes: boolean;
  /** Repo paths this machine's copy replaced although another machine may have changed them. */
  replaced: string[];
  /** How many files another machine changed and push left alone. */
  left: number;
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
  /** Folders with nothing left here, whose files push kept, and how many those are. */
  emptied: { local: string; repo: string; count: number }[];
  /** How many sessions push kept, as none this machine had is left. */
  lostSessions: number;
  /** `recordKey` of every file push copied into the sync repo. */
  sent: Set<string>;
  /** Content the sync repo ever had in a skill; read by `synced-history.ts` when needed. */
  history?: Map<string, Map<string, Set<string>>>;
  /** Local `.gitignore` files a pull kept, with how many private files each hides. */
  keptIgnores: Map<string, number>;
  /** Local folders whose private files a pull could not tell, so it left all that may be. */
  unsure: Set<string>;
  /** `folderKey` of each folder a pull failed in, so that it may not have applied every file. */
  partial: Set<string>;
  /** Whether this previews a sync, whose pull takes over unsent changes, so that its push sends them. */
  isPulledFirst?: boolean;
  /** Whether a pull could not read the sync repo; everything above is then empty. */
  isFailed: boolean;
};

/** A file to identify, with the ids the caller would compare it with. */
export type Candidate = { abs: string; repoPath: string; wanted: readonly (string | undefined)[] };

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
const configValue = (repo: string, key: string): string =>
  ask(repo, ['config', '--default', '', '--get', key]).trim();

/** `core.autocrlf` as `input`, `true` or `false`, also when it is spelled `yes` or `1`. */
function autocrlfOf(repo: string): string {
  const read = (...type: string[]): string =>
    ask(repo, ['config', ...type, '--default', 'false', '--get', 'core.autocrlf']).trim();
  // Not `--type=bool-or-str`, which older git does not have.
  const value = read().toLowerCase();
  return value === 'input' ? value : read('--type=bool');
}

/** Whether the branch's upstream commit is known here. */
function hasUpstream(repo: string): boolean {
  try {
    gitCaptureRaw(['rev-parse', '--verify', '-q', '@{u}'], repo);
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether `origin` answers with no branches, so nothing has been pushed yet.
 * `false` when `@{u}` resolves (no network call then) or `origin` is missing or
 * unreachable, which leaves the caller's own git command to report it.
 *
 * @param repo - Sync repo root.
 */
export function remoteIsEmpty(repo: string): boolean {
  if (hasUpstream(repo)) return false;
  try {
    return gitCaptureRaw(['ls-remote', '--heads', 'origin'], repo).trim() === '';
  } catch {
    return false;
  }
}

/**
 * Stop when git keeps no copy of the remote branch, as when the branch follows an address instead
 * of a remote name: the remote would look empty, and push would delete what is there. Passes when a
 * fetch brings the copy back, when `origin` is empty, and when git's own pull will stop.
 *
 * @param repo - Sync repo root.
 * @param isPulled - Whether git pull already succeeded, so the copy must be there.
 */
export function assertTracked(repo: string, isPulled = false): void {
  // Without its own .git, git would answer for a repo further up.
  if (!existsSync(join(repo, '.git')) || hasUpstream(repo)) return;
  const status = ask(repo, ['status', '--porcelain=v2', '--branch', '-uno']);
  const branch = /^# branch\.head (.+)$/m.exec(status)![1];
  if (!isPulled && /^# branch\.(upstream |head \(detached\)$)/m.test(status)) return;
  const remotes = ask(repo, ['remote'])
    .split('\n')
    .filter((n) => /^[\w./-]+$/.test(n) && configValue(repo, `remote.${n}.url`) !== '');
  const own = configValue(repo, `branch.${branch}.remote`);
  // The remote git pull uses when the branch names none. `own` can be an address with a password,
  // so only the name of a remote is printed.
  const byDefault = remotes.length === 1 ? remotes[0] : 'origin';
  const name = [own, 'origin'].find((n) => remotes.includes(n)) ?? byDefault;
  const isKnown = remotes.includes(name);
  // Then git pull stops if the first fetch setting is a pattern. Otherwise it takes some branch.
  const fetches = gitProbe(['config', '--get-all', `remote.${name}.fetch`], repo) ?? '';
  if (!isPulled && own === '' && (!isKnown || /^.*\*/.test(fetches))) return;
  if (remoteIsEmpty(repo)) return;
  const merge = configValue(repo, `branch.${branch}.merge`).replace(/^refs\/heads\//, '') || branch;
  const git = `\n  git -C ${quoteForWindows(repo.replaceAll(sep, '/'))}`;
  const set = (key: string, value: string): string =>
    `${git} config --replace-all ${quoteForWindows(key)} ${quoteForWindows(value)}`;
  const start = isKnown
    ? `. Stop if the first does not show the address of your sync repo:${git} remote get-url ${name}`
    : `:${git} config --replace-all "remote.origin.url" <address of your sync repo>`;
  die(
    `git does not keep track of the remote branch your sync repo uses, so nomad cannot tell what your other machines synced. Run these commands one at a time, then try again${start}` +
      set(`remote.${name}.fetch`, `+refs/heads/*:refs/remotes/${name}/*`) +
      set(`branch.${branch}.remote`, name) +
      set(`branch.${branch}.merge`, `refs/heads/${merge}`),
  );
}

/** Whether git fetched no branch of the remote, so no file is another machine's. */
function isRemoteEmpty(repo: string): boolean {
  const branch = ask(repo, ['symbolic-ref', '--short', 'HEAD']).trim();
  const remote = configValue(repo, `branch.${branch}.remote`) || 'origin';
  return ask(repo, ['for-each-ref', '--count=1', `refs/remotes/${remote}`]) === '';
}

/** Git's own name for file content: its mode and blob id. */
function gitId(state: Pick<SyncedState, 'modes'>, mode: string, bytes: Buffer): string {
  // eslint-disable-next-line sonarjs/hashing -- git's blob id, not used for security
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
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
function readTheirs(repo: string, modes: boolean): Pick<SyncedState, 'theirs' | 'sessions'> {
  const theirs = new Map<string, string>();
  const sessions = new Map<string, string>();
  for (const { path, mode, blob } of lsTree(repo, '@{u}', 'shared/')) {
    if (path.startsWith('shared/projects/')) sessions.set(path, blob);
    else theirs.set(path, `${modes ? mode : '100644'} ${blob}`);
  }
  return { theirs, sessions };
}

/** This machine's record, unless it is missing, damaged or about another sync repo. */
export function readRecord(firstCommit: string): SyncedState['record'] {
  const record = readManifest(syncedRecordPath());
  return record?.scannerVersion === SYNCED_RECORD_KIND && record.configHash === firstCommit
    ? record.files
    : undefined;
}

/** A state for a sync repo nothing was fetched from. */
const emptyState = (repo: string): SyncedState => ({
  repo,
  firstCommit: '',
  theirs: new Map(),
  sessions: new Map(),
  record: undefined,
  autocrlf: 'false',
  modes: process.platform !== 'win32',
  replaced: [],
  left: 0,
  kept: 0,
  unchecked: [],
  resent: [],
  spared: [],
  unsent: [],
  hidden: [],
  emptied: [],
  lostSessions: 0,
  sent: new Set(),
  keptIgnores: new Map(),
  unsure: new Set(),
  partial: new Set(),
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
  if (!hasUpstream(repo) && isRemoteEmpty(repo)) return state;
  const config = (key: string, fallback: string, ...type: string[]): string =>
    ask(repo, ['config', ...type, '--default', fallback, '--get', key]).trim();
  const roots = ask(repo, ['rev-list', '--max-parents=0', '@{u}']).trim().split('\n');
  roots.sort((a, b) => a.localeCompare(b));
  const firstCommit = roots.join(' ');
  const modes = state.modes && config('core.filemode', 'true', '--type=bool') === 'true';
  return {
    ...state,
    firstCommit,
    modes,
    ...readTheirs(repo, modes),
    record: readRecord(firstCommit),
    autocrlf: autocrlfOf(repo),
  };
}

/** `readSynced` for a pull, which warns and goes on when git fails, keeping what may be private. */
export function readForPull(repo: string): SyncedState {
  try {
    return readSynced(repo);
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
  const state = { ...emptyState(repo), modes: false, autocrlf: autocrlfOf(repo) };
  const idOf = ({ blob }: T): string => `100644 ${blob}`;
  const wanted = files.map((f) => ({ abs: f.abs, repoPath: f.path, wanted: [idOf(f)] }));
  const ids = idsOnDisk(state, wanted);
  return files.filter((f, i) => ids[i].includes(idOf(f)));
}

/** Repo paths whose CRLF line endings git turns into LF when it stores the file. */
function convertedPaths(state: SyncedState, paths: string[]): Set<string> {
  const converted = new Set<string>();
  const args = ['check-attr', '--stdin', '-z', 'text', 'eol', 'crlf'];
  for (let i = 0; i < paths.length; i += ATTR_BATCH) {
    const batch = paths.slice(i, i + ATTR_BATCH);
    const input = batch.map((path) => `${path}\0`).join('');
    const out = orStop(state.repo, () => gitCaptureRaw(args, state.repo, undefined, input));
    const fields = out.split('\0');
    batch.forEach((path, n) => {
      // Three path, attribute, value records per path.
      const [text, eol, crlf] = [2, 5, 8].map((at) => fields[n * 9 + at]);
      const decides = text === 'unspecified' ? crlf : text;
      const byDefault = eol !== 'unspecified' || /^(true|input)$/.test(state.autocrlf);
      if (decides === 'unspecified' ? byDefault : decides !== 'unset') converted.add(path);
    });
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

/** Runs the gitleaks process for the scans in `gitleaks.scan.ts`. */

import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { closeSync, fstatSync, mkdirSync, openSync, readSync } from 'node:fs';

import { GITLEAKS_SCAN_TIMEOUT_MS } from '../../core/config.ts';
import { NomadFatal } from '../../core/utils.ts';
import { removeScratch } from './gitleaks.stage.ts';

/** A secret scan that ran out of time, so nobody knows whether there is a secret. */
export class ScanTimeout extends NomadFatal {
  /** Short form for a one-line verdict. */
  readonly row: string;

  constructor() {
    const limit = `${GITLEAKS_SCAN_TIMEOUT_MS / 60_000} minutes`;
    super(
      `the secret scan was not done after ${limit}, so nomad stopped it. Not everything was checked, so there may be a secret. Nothing was sent. Try again when this machine is less busy`,
    );
    this.row = `scan stopped after ${limit}, before it was done`;
  }
}

/** Whether a command was stopped because its time was up. */
export const isTimeout = (err: unknown): boolean =>
  (err as NodeJS.ErrnoException).code === 'ETIMEDOUT';

/**
 * Env for the gitleaks process. gitleaks runs its own `git diff` and reports
 * "no leaks" when that diff fails or is colored, so it skips the global and
 * system git config (`noGlobal` is a path that never exists) and forces color
 * off over the repo's own config.
 */
function gitleaksEnv(opts: ExecFileSyncOptions, noGlobal: string): NodeJS.ProcessEnv {
  return {
    ...opts.env,
    GIT_CONFIG_GLOBAL: noGlobal,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'color.diff',
    GIT_CONFIG_VALUE_0: 'never',
  };
}

/** A `--no-color` gitleaks log line at ERR level, e.g. `11:47AM ERR [git] fatal: ...`. */
const ERR_LOG_LINE = /^\S+ ERR /m;

/**
 * Run gitleaks with its log written to `logPath`, returning the log when it holds an
 * ERR line and null otherwise. gitleaks logs ERR and still exits 0 when its own
 * `git diff` fails (a bad `diff.orderFile` in the repo config, say), having scanned
 * nothing, so a clean exit with an ERR line must not count as clean.
 */
function runGitleaks(args: string[], opts: ExecFileSyncOptions, logPath: string): string | null {
  const fd = openSync(logPath, 'w+', 0o600);
  try {
    execFileSync('gitleaks', [...args, '--no-color'], { ...opts, stdio: ['ignore', 'pipe', fd] });
    const log = readFd(fd).toString('utf8');
    return ERR_LOG_LINE.test(log) ? log : null;
  } catch (err) {
    // stderr goes to the log, so restore it for the crash diagnostic.
    (err as { stderr?: Buffer | null }).stderr ??= readFd(fd);
    throw err;
  } finally {
    closeSync(fd);
  }
}

/** The whole file behind `fd`, read through the fd so the path cannot be swapped in between. */
function readFd(fd: number): Buffer {
  const buf = Buffer.alloc(fstatSync(fd).size);
  readSync(fd, buf, 0, buf.length, 0);
  return buf;
}

/**
 * Scan the index of a repo without its `.gitleaksignore`, which nomad applies itself
 * (`allow-entries.ts`). gitleaks reads one from its source folder and from the ignore path, so both
 * are an empty folder, and `GIT_DIR` leads to the repo. The process still runs in `opts.cwd`: a
 * relative `extend` path in a gitleaks config starts there.
 *
 * @param args - The gitleaks arguments, with a `--report-path` of `reportPath`.
 * @param opts - Exec options of the repo.
 * @param gitDir - The git folder of the repo.
 * @param reportPath - Files that gitleaks needs meanwhile are made next to it.
 * @returns The log when gitleaks exited clean but logged an error, else `null`.
 * @throws When gitleaks found something, failed, or is not installed.
 */
export function runOnIndex(
  args: string[],
  opts: ExecFileSyncOptions,
  gitDir: string,
  reportPath: string,
): string | null {
  const empty = `${reportPath}.empty`;
  mkdirSync(empty, { recursive: true });
  try {
    const env = { ...gitleaksEnv(opts, `${reportPath}.no-gitconfig`), GIT_DIR: gitDir };
    const noIgnore = [`--source=${empty}`, `--gitleaks-ignore-path=${empty}`];
    return runGitleaks([...args, ...noIgnore], { ...opts, env }, `${reportPath}.log`);
  } finally {
    removeScratch(empty);
  }
}

/**
 * The one-file Redact shared by memory, skill and project file findings: scan the file, rewrite it
 * in place, and copy it to the staged tree.
 */

import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import { backupBase, repoHome } from '../../../core/config.ts';
import { errorText } from '../../../core/error-text.ts';
import { backupBeforeWrite, backupRepoWrite } from '../../../core/utils.fs.ts';
import { log, warn } from '../../../core/utils.ts';
import { obstruction } from '../../../sync/remap.selective.ts';
import { escapeUnsafe } from '../../../sync/settings-classify.ts';
import { applyRedactions, isEachLocated, type RedactFinding } from '../../redact/core.ts';
import { findLeft, secretOf } from '../../redact/subtree.ts';
import { isSystemError } from '../copy-step.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { thenPush } from '../source-file.ts';
import { withRedactProgress } from './progress.ts';

/** One file to redact. */
type RedactTarget = {
  /** Absolute path, already checked by the caller. */
  path: string;
  /** Repo path of its staged copy. */
  stagedRel: string;
  /** Short name for messages. */
  label: string;
  /** Backup timestamp. */
  ts: string;
};

/** What `redactLocalFile` does around the rewrite. */
type RedactFileOptions = {
  /** Saves the original (default: `backupBeforeWrite`, which only covers `~/.claude`). */
  backup?: () => void;
  /** Whether to replace the staged copy with the cleaned file (default: `true`). */
  copy?: boolean;
};

/** What a Redact of one file came to. */
type RedactOutcome = {
  /** `clean`: nothing to replace. `left`: a secret is still found. `failed`: a scan or write failed. */
  state: 'done' | 'clean' | 'left' | 'failed';
  /** How many secrets were to be replaced. */
  count: number;
  /** Whether the file was changed. */
  isChanged: boolean;
  /** What went wrong with a file, if that is why it failed. */
  error?: string;
};

/**
 * One character per byte, so a file that is not valid UTF-8 keeps every other byte.
 *
 * @param text - Text from the scan report.
 */
const asBytes = (text: string): string => Buffer.from(text).toString('latin1');

/**
 * Why a file or its staged copy cannot be rewritten, or `null` when both can. Changes nothing.
 *
 * @param path - Absolute path of the local file.
 * @param stagedRel - Repo path of its staged copy, which may be missing.
 */
export function writeBlocker(path: string, stagedRel: string): string | null {
  const shared = join(repoHome(), 'shared');
  const staged = join(repoHome(), stagedRel);
  const isBlocked = obstruction(shared, staged) !== undefined;
  const st = isBlocked ? undefined : lstatSync(staged, { throwIfNoEntry: false });
  if (isBlocked || st?.isFile() === false) {
    return 'the copy in the sync repo is not a regular file';
  }
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
  } catch {
    return 'the file on this machine is missing or cannot be changed';
  }
  try {
    if (st !== undefined) accessSync(staged, constants.R_OK | constants.W_OK);
    if (st !== undefined) accessSync(dirname(staged), constants.W_OK);
  } catch {
    return 'the copy in the sync repo is read-only';
  }
  return null;
}

/** The error for a file that someone wrote to between the scan and the rewrite. */
const changedMeanwhile = (): Error =>
  Object.assign(new Error('it changed while nomad was redacting it'), { code: 'EBUSY' });

/**
 * Whether a scan of a rewritten file still finds one of the secrets that were to go, or fails.
 *
 * @param path - The rewritten file.
 * @param stagedRel - Repo path push stages it at.
 * @param targets - The findings that were to go.
 * @param scan - Scan function that reports real values.
 */
export function isAnyLeft(
  path: string,
  stagedRel: string,
  targets: readonly RedactFinding[],
  scan: ScanFn,
): boolean {
  return findLeft(path, stagedRel, targets, scan)?.length !== 0;
}

/**
 * Redact one file behind the progress line and stage the cleaned copy. Nothing is written when the
 * scan fails or finds nothing.
 *
 * @param target - The file.
 * @param scan - Scan function that reports real values.
 * @param opts - Backup and copy; see `RedactFileOptions`.
 */
export function redactLocalFile(
  { path, stagedRel, label, ts }: RedactTarget,
  scan: ScanFn,
  opts: RedactFileOptions = {},
): RedactOutcome {
  const { backup = () => backupBeforeWrite(path, ts), copy = true } = opts;
  const dest = join(repoHome(), stagedRel);
  const out: RedactOutcome = { state: 'failed', count: 0, isChanged: false };
  let scanned: Buffer | undefined;
  /** Rewrite the file; returns whether every target was located in it. */
  const rewrite = (targets: Finding[]): boolean => {
    if (copy) mkdirSync(dirname(dest), { recursive: true });
    backup();
    const before = readFileSync(path, 'latin1');
    // What was not scanned must not go into the push.
    if (!scanned?.equals(Buffer.from(before, 'latin1'))) throw changedMeanwhile();
    const findings = targets.map((f) => ({
      ...f,
      Match: asBytes(f.Match),
      Secret: asBytes(f.Secret ?? ''),
      RuleID: asBytes(f.RuleID),
    }));
    const after = applyRedactions(before, findings);
    if (after === before) return false;
    writeFileSync(path, after, 'latin1');
    out.isChanged = true;
    if (copy) writeFileSync(dest, after, 'latin1');
    return isEachLocated(before, findings);
  };
  return withRedactProgress(
    scan,
    1,
    (counted, later) => {
      try {
        scanned = readFileSync(path);
        const targets = counted(path, { stagedRel });
        if (targets === null) return out;
        if (targets.length === 0) return { ...out, state: 'clean' };
        out.count = new Set(targets.map((f) => `${f.StartLine}\0${secretOf(f)}`)).size;
        // A `Match` that is not in the file as reported, such as an encoded secret, needs a new scan.
        const isLeft =
          !rewrite(targets) && (!out.isChanged || isAnyLeft(path, stagedRel, targets, scan));
        if (!out.isChanged) {
          later(() =>
            warn(
              `no redaction applied to ${escapeUnsafe(label)}: finding match values were not located in the ` +
                `file. Inspect it manually; the push re-scan still blocks a real leak.`,
            ),
          );
        }
        return { ...out, state: isLeft ? 'left' : 'done' };
      } catch (err) {
        if (!isSystemError(err)) throw err;
        return { ...out, error: errorText(err) };
      }
    },
    ({ state }) => state === 'done',
  );
}

/**
 * Say what a Redact of one file came to.
 *
 * @param target - The file.
 * @param outcome - What `redactLocalFile` returned.
 * @param saved - Folder with the original (default: this run's backup folder).
 * @param toEdit - The file to edit when a secret is left (default: the target).
 * @returns Whether every secret that was to go is gone.
 */
function reportRedact(
  { path, stagedRel, label, ts }: RedactTarget,
  { state, count, isChanged, error }: RedactOutcome,
  saved = join(backupBase(), ts),
  toEdit = path,
): boolean {
  const name = escapeUnsafe(label);
  const where = escapeUnsafe(path);
  const original = `the original is in ${escapeUnsafe(saved)}`;
  const changed = isChanged ? `The file was changed; ${original}. ` : '';
  if (state === 'done') {
    log(`redacted ${count} ${count === 1 ? 'secret' : 'secrets'} in ${where}; ${original}`);
  } else if (state === 'clean') {
    log(`nothing to redact in ${name}; choose Skip.`);
  } else if (state === 'left') {
    log(
      `could not remove every secret from ${name}. ${changed}Edit ${escapeUnsafe(toEdit)} yourself${thenPush(stagedRel)}.`,
    );
  } else if (error === undefined) {
    log(`re-scan of ${name} failed; choose Skip.`);
  } else {
    log(`could not redact ${name}: ${escapeUnsafe(error)}. ${changed}Choose Skip.`);
  }
  return state === 'done';
}

/**
 * Redact a file and its staged copy. When they differ, each is redacted by itself and neither is
 * replaced, so that nothing the push did not scan goes out with it.
 *
 * @param target - The local file.
 * @param scan - Scan function that reports real values.
 * @param place - Where the original is saved, and how; by default as for a file in `~/.claude`.
 * @returns Whether every secret that was to go is gone from both copies.
 */
export function redactBoth(
  target: RedactTarget,
  scan: ScanFn,
  place: { backup?: () => void; saved?: string } = {},
): boolean {
  const { path, stagedRel, ts } = target;
  const { backup, saved } = place;
  const repo = repoHome();
  const staged = join(repo, stagedRel);
  const blocker = writeBlocker(path, stagedRel);
  if (blocker !== null) {
    log(`did not redact ${escapeUnsafe(target.label)}: ${blocker}; choose Skip.`);
    return false;
  }
  /** A copy that cannot be read counts as different, and redacting it says why. */
  const isSame = (): boolean => {
    try {
      return readFileSync(path).equals(readFileSync(staged));
    } catch {
      return false;
    }
  };
  if (!existsSync(staged) || isSame()) {
    return reportRedact(target, redactLocalFile(target, scan, { backup }), saved);
  }
  const theirs = { ...target, path: staged };
  const sent = redactLocalFile(theirs, scan, {
    backup: () => backupRepoWrite(staged, ts, repo),
    copy: false,
  });
  const own = redactLocalFile(target, scan, { backup, copy: false });
  // Push copies this machine's file again, so where that has the secret too, it is the one to edit.
  const toEdit = own.state === 'left' ? path : staged;
  const isSentDone = reportRedact(theirs, sent, join(backupBase(), ts, 'repo'), toEdit);
  // A local file that is clean already needs no word.
  const isOwnDone = own.state === 'clean' || reportRedact(target, own, saved);
  if (!isSame()) {
    warn(
      `your version of ${escapeUnsafe(path)} differs from the one in this push and was not sent. ` +
        'Run `nomad push` again before the next pull or sync, which can replace it',
    );
  }
  return isOwnDone && isSentDone;
}

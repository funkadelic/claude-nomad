/** Stops a push before Redact changes anything, when a copy of a secret would be left behind unseen. */

import { closeSync, constants, lstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { claudeHome, type PathMap, repoHome } from '../../../core/config.ts';
import { errorText } from '../../../core/error-text.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import { NomadFatal } from '../../../core/utils.ts';
import { allowCommand, listHidden, undoUnsent } from '../../redact/hidden-note.ts';
import { type Hidden, hiddenCopies, type Place } from '../../redact/hidden.ts';
import { resolveLiveTranscript } from '../../redact/redact.ts';
import { listSubtreeFiles } from '../../redact/subtree.ts';
import { isSystemError } from '../copy-step.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { fileToEdit, thenPush } from '../source-file.ts';
import { stagedNames } from './copies-left.ts';
import { resolveStagedDir } from './redact.ts';
import { sessionIdFromFinding } from './seams.ts';

/** The files on this machine that Redact rewrites for a finding, by the repo path push stages them at. */
function localFilesOf(f: Finding, map: PathMap): [string, string][] {
  const sid = sessionIdFromFinding(f);
  if (sid === null) return [[f.File, fileToEdit(f, map).path]];
  const main = resolveLiveTranscript(sid);
  const repo = repoHome();
  const stagedDir = main && resolveStagedDir(main, map, claudeHome(), repo);
  // Redact refuses such a session.
  if (!main || !stagedDir) return [];
  const dir = dirname(main);
  return [main, ...listSubtreeFiles(join(dir, sid))].map((path) => {
    const rel = relative(repo, join(stagedDir, relative(dir, path)));
    return [rel.replaceAll('\\', '/'), path];
  });
}

/**
 * The content of a regular file, `undefined` when there is none at `path`, as push copies no links.
 *
 * @throws When the file cannot be read.
 */
function readRegular(path: string): Buffer | undefined {
  const isFile = (): boolean => lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
  let fd: number | undefined;
  try {
    // `O_NONBLOCK` keeps a pipe from hanging the open. Native Windows has neither flag.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    return isFile() ? readFileSync(fd) : undefined;
  } catch (err) {
    if (isFile()) throw err;
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/**
 * The files of the push and those to redact, each where this machine has it. Where the version here
 * differs from the staged one, both.
 */
function placesOf(toRedact: readonly Finding[], asked: readonly Finding[], map: PathMap): Place[] {
  const repo = repoHome();
  const keyOf = (f: Finding): string => `${f.File}\0${f.StartLine}\0${f.RuleID}`;
  const keys = new Set(asked.map(keyOf));
  const local = new Map(toRedact.flatMap((f) => localFilesOf(f, map)));
  const names = new Set(stagedNames(repo));
  return [...new Set([...names, ...local.keys()])].flatMap((stagedRel) => {
    const isRedacted = local.has(stagedRel);
    const staged = join(repo, stagedRel);
    const path = local.get(stagedRel) ?? fileToEdit({ File: stagedRel }, map).path;
    const own = { path, stagedRel, isRedacted };
    const bytes = readRegular(path);
    if (!names.has(stagedRel)) return bytes === undefined ? [] : [own];
    const isAsked = (f: Finding): boolean => keys.has(keyOf({ ...f, File: stagedRel }));
    if (bytes?.equals(readFileSync(staged))) return [{ ...own, isAsked }];
    return [{ ...own, path: staged, isAsked }, ...(bytes === undefined ? [] : [own])];
  });
}

/**
 * Whether a copy stays here together with its secret, as both are only in dropped sessions. A secret
 * that is redacted elsewhere would be gone, and a later push would send the copy.
 */
function isKept({ stagedRel, seenAs, isUnsent }: Hidden, dropped: ReadonlySet<string>): boolean {
  const isDropped = (File: string): boolean => dropped.has(String(sessionIdFromFinding({ File })));
  const files = seenAs.map((fingerprint) => fingerprint.replace(/:[^:]*:\d+$/, ''));
  return !isUnsent && [stagedRel.replaceAll('\\', '/'), ...files].every(isDropped);
}

/**
 * Refuse the push, before anything is changed, when Redact would leave a copy of a secret that
 * gitleaks does not see. The secret stays where gitleaks sees it, so every later push stops as well.
 *
 * @param toRedact - The findings to redact.
 * @param asked - All findings of the push.
 * @param map - Parsed `path-map.json`.
 * @param scan - Scan function that reports real values.
 * @param dropped - Sessions that are held back from the push as they are.
 * @throws {NomadFatal} When there is a copy, or the files cannot be checked.
 */
export function assertNoHiddenCopies(
  toRedact: readonly Finding[],
  asked: readonly Finding[],
  map: PathMap,
  scan: ScanFn,
  dropped: ReadonlySet<string> = new Set(),
): void {
  if (toRedact.length === 0) return;
  const refuse = (why: string): NomadFatal =>
    new NomadFatal(`nothing was redacted or pushed: ${why}`, { code: EXIT.LEAK_BLOCKED });
  let found: ReturnType<typeof hiddenCopies>;
  try {
    found = hiddenCopies(placesOf(toRedact, asked, map), scan).filter((e) => !isKept(e, dropped));
  } catch (err) {
    if (err instanceof NomadFatal) throw err;
    const why = isSystemError(err) ? `: ${escapeUnsafe(errorText(err))}` : '';
    throw refuse(
      `nomad could not check the files for other copies of the secrets${why}. Try again`,
    );
  }
  if (found.length === 0) return;
  // Push copies the version here again, so where both have a copy, that is the one to edit.
  const toEdit = found
    .filter((e, i) => found[i + 1]?.stagedRel !== e.stagedRel || found[i + 1].isUnsent)
    .map((e) => (e.isUnsent ? { ...e, path: fileToEdit({ File: e.stagedRel }, map).path } : e));
  const session = found.find(({ stagedRel }) => /^shared[/\\]projects[/\\]/.test(stagedRel));
  throw refuse(
    `a secret that was to be redacted has copies that gitleaks does not see:\n${listHidden(toEdit)}\n` +
      `${undoUnsent(found)}Remove them there yourself${thenPush((session ?? found[0]).stagedRel)}. ` +
      (session === undefined ? '' : 'Redact works 5 minutes after the last change to a session. ') +
      `Until then nomad does not redact the secret. If it is not a real one, ${allowCommand(found)}`,
  );
}

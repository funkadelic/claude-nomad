/** Stops a push before Redact changes anything, when a copy of a secret would be left behind unseen. */

import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

import { claudeHome, type PathMap, repoHome } from '../../../core/config.ts';
import { errorText } from '../../../core/error-text.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { EXIT } from '../../../core/exit-codes.ts';
import { NomadFatal } from '../../../core/utils.ts';
import { allowCommand, listHidden, undoUnsent } from '../../redact/hidden-note.ts';
import { hiddenCopies, type Place } from '../../redact/hidden.ts';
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
    const isHere = lstatSync(path, { throwIfNoEntry: false })?.isFile() === true;
    if (!names.has(stagedRel)) return isHere ? [own] : [];
    const isAsked = (f: Finding): boolean => keys.has(keyOf({ ...f, File: stagedRel }));
    const isSame = isHere && readFileSync(path).equals(readFileSync(staged));
    if (isSame) return [{ ...own, isAsked }];
    return [{ ...own, path: staged, isAsked }, ...(isHere ? [own] : [])];
  });
}

/**
 * Refuse the push, before anything is changed, when Redact would leave a copy of a secret that
 * gitleaks does not see. The secret stays where gitleaks sees it, so every later push stops as well.
 *
 * @param toRedact - The findings to redact.
 * @param asked - All findings of the push.
 * @param map - Parsed `path-map.json`.
 * @param scan - Scan function that reports real values.
 * @throws {NomadFatal} When there is a copy, or the files cannot be checked.
 */
export function assertNoHiddenCopies(
  toRedact: readonly Finding[],
  asked: readonly Finding[],
  map: PathMap,
  scan: ScanFn,
): void {
  if (toRedact.length === 0) return;
  const refuse = (why: string): NomadFatal =>
    new NomadFatal(`nothing was redacted or pushed: ${why}`, { code: EXIT.LEAK_BLOCKED });
  let found: ReturnType<typeof hiddenCopies>;
  try {
    found = hiddenCopies(placesOf(toRedact, asked, map), scan);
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

/**
 * Redact for project files (`shared/extras/<logical>/...`): maps a finding back to the file in the
 * project and cleans both copies.
 */

import { accessSync, constants, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { backupBase, type PathMap, repoHome } from '../../../core/config.ts';
import { assertSafeLogical } from '../../../core/config.sharedDirs.guard.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { isSafeRelPath } from '../../../core/rel-path-guard.ts';
import { backupExtrasWrite, backupRepoWrite } from '../../../core/utils.fs.ts';
import { log } from '../../../core/utils.ts';
import { eachExtrasTarget } from '../../../sync/extras/core.ts';
import { assertSafeLocalRoot } from '../../../sync/extras/guards.ts';
import { obstruction } from '../../../sync/remap.selective.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import { redactLocalFile } from './redact-file.ts';

/** A project file and the project folder it is in. */
type ExtraFile = { local: string; localRoot: string };

/** Whether a finding is in a project file. */
export const isExtraFindingPath = (f: Finding): boolean => f.File.startsWith('shared/extras/');

/**
 * The project file a finding's file was copied from, which may not exist.
 *
 * @returns `null` when this machine does not sync it.
 * @throws {NomadFatal} When `path-map.json` has an unsafe name or path for the project.
 */
export function extraFileOf(f: Finding, map: PathMap): ExtraFile | null {
  const targets = eachExtrasTarget(
    { map, extrasMap: map.extras ?? {} },
    { unmapped: 0, skipped: 0 },
  );
  for (const { logical, localRoot, dirname } of targets) {
    const prefix = `shared/extras/${logical}/`;
    const rel = f.File.slice(prefix.length);
    const names = rel.split('/');
    if (!f.File.startsWith(prefix) || names[0] !== dirname || !isSafeRelPath(rel)) continue;
    assertSafeLogical(logical);
    assertSafeLocalRoot(localRoot, logical);
    return { local: join(localRoot, ...names), localRoot };
  }
  return null;
}

/** Why the project file cannot be changed in place, or `null` when it can. */
function localBlocker({ local, localRoot }: ExtraFile): string | null {
  try {
    const plain = join(realpathSync(localRoot), relative(localRoot, local));
    if (realpathSync(local) !== plain) return 'it is reached through a link';
    if (!statSync(local).isFile()) return 'it is not a regular file';
    accessSync(local, constants.R_OK | constants.W_OK);
    return null;
  } catch {
    return 'the file in your project is missing or cannot be changed';
  }
}

/**
 * Why Redact cannot change the project file of a finding, or `null` when it can. Changes nothing.
 *
 * @param f - A finding in a project file.
 * @param map - Parsed `path-map.json`.
 */
export function preflightExtraRedactable(f: Finding, map: PathMap): string | null {
  const found = extraFileOf(f, map);
  if (found === null) return 'this machine does not sync that project file';
  const repo = repoHome();
  const staged = join(repo, f.File);
  const isPlain =
    obstruction(join(repo, 'shared'), staged) === undefined &&
    lstatSync(staged, { throwIfNoEntry: false })?.isFile() === true;
  if (!isPlain) return 'the copy in the sync repo is not a regular file';
  return localBlocker(found);
}

/**
 * Redact a project file and its copy in the sync repo, each backed up first. A copy that differs,
 * such as another machine's version, is redacted by itself and not replaced.
 *
 * @param f - A finding in the file.
 * @param ts - Backup timestamp.
 * @param map - Parsed `path-map.json`.
 * @param scan - Scan function that reports real values.
 * @returns `true` only when a new scan finds no secret in either copy.
 */
export function applyExtraRedact(
  f: Finding,
  ts: string,
  map: PathMap,
  scan: ScanFn = scanFile,
): boolean {
  const name = escapeUnsafe(f.File);
  const blocker = preflightExtraRedactable(f, map);
  const found = extraFileOf(f, map);
  if (blocker !== null || found === null) {
    log(`did not redact ${name}: ${blocker}; choose Skip.`);
    return false;
  }
  const { local, localRoot } = found;
  const repo = repoHome();
  const staged = join(repo, f.File);
  const isSame = readFileSync(local).equals(readFileSync(staged));
  const own = redactLocalFile(local, f.File, f.File, ts, scan, {
    backup: () => backupExtrasWrite(local, ts, localRoot),
    copy: isSame,
  });
  const backup = (): void => backupRepoWrite(staged, ts, repo);
  const theirs = isSame
    ? own
    : redactLocalFile(staged, f.File, f.File, ts, scan, { backup, copy: false });
  const isClean = (path: string): boolean => scan(path, { stagedRel: f.File })?.length === 0;
  // Nothing found is a failure too: push did find a secret, so an Allow must not cover it.
  if (theirs === null || theirs.length === 0 || ![local, staged].every(isClean)) {
    log(`could not remove every secret from ${name}; edit ${escapeUnsafe(local)} yourself.`);
    return false;
  }
  if (own !== null && own.length > 0) {
    const saved = join(backupBase(), ts, 'extras');
    log(`redacted ${escapeUnsafe(local)}; the original is in ${escapeUnsafe(saved)}`);
  }
  return true;
}

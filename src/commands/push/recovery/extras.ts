/**
 * Redact for project files (`shared/extras/<logical>/...`): maps a finding back to the file in the
 * project and cleans both copies.
 */

import { realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { backupBase, type PathMap } from '../../../core/config.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { backupExtrasWrite } from '../../../core/utils.fs.ts';
import { log } from '../../../core/utils.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import { type ExtraFile, extraFileOf } from '../source-file.ts';
import { redactBoth, writeBlocker } from './redact-file.ts';

/** Whether a finding is in a project file. */
export const isExtraFindingPath = (f: Finding): boolean => f.File.startsWith('shared/extras/');

/** Why the project file is not one Redact may change, or `null` when it is. */
function placeBlocker({ local, localRoot }: ExtraFile): string | null {
  try {
    const plain = join(realpathSync(localRoot), relative(localRoot, local));
    if (realpathSync(local) !== plain) return 'it is reached through a link';
    if (!statSync(local).isFile()) return 'it is not a regular file';
    return null;
  } catch {
    return 'the file in your project is missing or cannot be opened';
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
  return placeBlocker(found) ?? writeBlocker(found.local, f.File);
}

/**
 * Redact a project file and its copy in the sync repo, each backed up first. A copy that differs,
 * such as another machine's version, is redacted by itself and not replaced.
 *
 * @param f - A finding in the file.
 * @param ts - Backup timestamp.
 * @param map - Parsed `path-map.json`.
 * @param scan - Scan function that reports real values.
 * @returns `true` only when every secret that was to go is gone from both copies.
 */
export function applyExtraRedact(
  f: Finding,
  ts: string,
  map: PathMap,
  scan: ScanFn = scanFile,
): boolean {
  const blocker = preflightExtraRedactable(f, map);
  const found = extraFileOf(f, map);
  if (blocker !== null || found === null) {
    log(`did not redact ${escapeUnsafe(f.File)}: ${blocker}; choose Skip.`);
    return false;
  }
  const { local, localRoot } = found;
  const target = { path: local, stagedRel: f.File, label: f.File, ts };
  return redactBoth(target, scan, {
    backup: () => backupExtrasWrite(local, ts, localRoot),
    saved: join(backupBase(), ts, 'extras'),
  });
}

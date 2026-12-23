/** Which findings outside a session Redact can clean, and which file to edit for the others. */

import { join } from 'node:path';

import { allSharedLinks, claudeHome, HOST, type PathMap, repoHome } from '../../../core/config.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { classifyPresence } from '../../../core/fs-presence.ts';
import { encodePath } from '../../../core/utils.json.ts';
import type { Finding } from '../gitleaks.scan.ts';
import { extraFileOf, isExtraFindingPath, preflightExtraRedactable } from './extras.ts';
import { isMemoryFindingPath, preflightMemoryRedactable } from './memory.ts';
import { sessionIdFromFinding } from './seams.ts';
import { isSkillFindingPath, preflightSkillRedactable } from './skills.ts';

/** Where push copies the finding's file from, or `undefined` when the sync repo has the only copy. */
function sourceOf(f: Finding, map: PathMap): string | undefined {
  if (isExtraFindingPath(f)) return extraFileOf(f, map)?.local;
  const [root, top, ...rest] = f.File.split('/');
  if (root !== 'shared') return undefined;
  if (top === 'skills') return join(claudeHome(), top, ...rest);
  if (top === 'projects') {
    const project = map.projects[rest[0]]?.[HOST];
    return project && join(claudeHome(), top, encodePath(project), ...rest.slice(1));
  }
  // Only native Windows copies shared names; elsewhere they are links into the sync repo.
  if (process.platform !== 'win32') return undefined;
  const copied: readonly string[] = allSharedLinks(map, { quiet: true });
  return copied.includes(top) ? join(claudeHome(), top, ...rest) : undefined;
}

/** Why Redact cannot clean the file of a finding outside a session, or `null` when it can. */
function blockerOf(f: Finding, map: PathMap): string | null {
  if (isMemoryFindingPath(f)) return preflightMemoryRedactable(f, map);
  if (isSkillFindingPath(f)) return preflightSkillRedactable(f);
  if (isExtraFindingPath(f)) return preflightExtraRedactable(f, map);
  return 'nomad does not change this kind of file';
}

/**
 * Why Redact is not offered for a finding, and which file to edit instead. `null` when it is offered,
 * which for a session is always: Redact itself checks whether the session is in use.
 *
 * @param f - The finding.
 * @param map - Parsed `path-map.json`.
 */
export function redactBlocker(f: Finding, map: PathMap): string | null {
  if (sessionIdFromFinding(f) !== null) return null;
  const reason = blockerOf(f, map);
  if (reason === null) return null;
  const source = sourceOf(f, map);
  const isThere = source !== undefined && classifyPresence(source) !== 'absent';
  const path = isThere ? source : join(repoHome(), f.File);
  return escapeUnsafe(`${reason}. Remove the secret from ${path} yourself, then push again`);
}

/** Which findings outside a session Redact can clean, and which file to edit for the others. */

import type { PathMap } from '../../../core/config.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import type { Finding } from '../gitleaks.scan.ts';
import { isExtraFindingPath, preflightExtraRedactable } from './extras.ts';
import { isMemoryFindingPath, preflightMemoryRedactable } from './memory.ts';
import { sessionIdFromFinding } from './seams.ts';
import { isSkillFindingPath, preflightSkillRedactable } from './skills.ts';
import { fileToEdit, thenPush } from '../source-file.ts';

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
  const { path } = fileToEdit(f, map);
  return escapeUnsafe(`${reason}. Remove the secret from ${path} yourself${thenPush(f.File)}`);
}

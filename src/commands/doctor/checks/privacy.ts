import { execFileSync } from 'node:child_process';

import { blue, dim, failGlyph, green, infoGlyph, okGlyph, red } from '../../../render/color.ts';
import { repoHome } from '../../../core/config.ts';
import type { SpawnSyncFn } from '../../../core/spawn-sync.ts';
import { pushUrls, remotePrivacy } from '../../init/gh-onboard.ts';
import { addItem, type DoctorSection } from '../format.ts';

/** Row label the compact view keeps on (`compact.ts`): push is silent in this case. */
export const PRIVACY_UNCHECKED_MARKER = 'repo privacy: not checked';

/**
 * One row per repo a push goes to: FAIL (exit 1) when GitHub says it is not
 * private, an info row when that cannot be checked. No rows without a remote.
 *
 * @param section - The Repository section.
 * @param run - Injectable subprocess runner.
 * @returns Whether GitHub confirmed at least one of them as private.
 */
export function reportRepoPrivacy(
  section: DoctorSection,
  run: SpawnSyncFn = execFileSync,
): boolean {
  const results = remotePrivacy(pushUrls(repoHome(), run), run);
  for (const { name, isPrivate } of results) {
    if (isPrivate === null) {
      addItem(
        section,
        `${dim(infoGlyph)} ${PRIVACY_UNCHECKED_MARKER} for ${blue(name)}, so make sure it is private (pushes include your full session transcripts)`,
      );
    } else if (isPrivate) {
      addItem(section, `${green(okGlyph)} repo privacy: ${blue(name)} is private`);
    } else {
      addItem(
        section,
        `${red(failGlyph)} repo privacy: ${blue(name)} is not private, so your session transcripts could be exposed (make it private on GitHub; nomad push refuses until then)`,
      );
      process.exitCode = 1;
    }
  }
  return results.some((r) => r.isPrivate === true);
}

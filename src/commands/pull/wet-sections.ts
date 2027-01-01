/**
 * The wet-pull grouped-tree section builder, extracted from `pull.ts` so the
 * command entry file stays focused on lock/lifecycle orchestration.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  buildExtrasSection,
  buildSessionsSection,
  buildSettingsSection,
} from '../push/sections.ts';
import { repoHome, type PathMap } from '../../core/config.ts';
import { remapExtrasPull } from '../../sync/extras/extras.ts';
import { forgetMissing } from '../../sync/forget-missing.ts';
import { applySharedLinks, regenerateSettings } from '../../sync/links.ts';
import { writeSharedBaseline } from '../../sync/links.baseline.ts';
import { planSkillsPull, skillsRoot, syncSkillsPull } from '../../sync/skills-sync.ts';
import { reportPull } from '../../sync/synced-report.ts';
import { markAll, recordApplied, recordSynced, restoreLost } from '../../sync/synced-record.ts';
import { readForPull, type SyncedState } from '../../sync/synced-state.ts';
import { keepUnsent } from '../../sync/synced-unsent.ts';
import { section, addItem, type DoctorSection } from '../../render/output-tree.ts';
import { remapPull, scanLocalOnly } from '../../sync/remap.ts';
import { withSpinner } from '../../render/spinner.ts';
import { summaryRow } from '../../render/summary.ts';
import { EXIT } from '../../core/exit-codes.ts';

/**
 * The pull half's grouped-tree summary header; re-exported via `pull.ts` so
 * `src/commands/sync.ts` can string-match it.
 */
export const PULL_SUMMARY_HEADER = 'Pull summary';

/**
 * Runs the WET pull side effects in order and builds, but does not render,
 * the `Settings`/`Sessions`/`Extras`/`Pull summary` sections. `prePostHeads`
 * lets extras/skills/settings delete an upstream-removed item instead of
 * refusing it; `namesDerived` only silences a duplicate `sharedDirs` WARN;
 * `captured` is passed on to `applySharedLinks`; `synced` is what the sync repo
 * has after the rebase, read here when absent.
 */
export function buildWetPullSections(
  ts: string,
  map: PathMap,
  prePostHeads?: { pre: string; post: string },
  namesDerived = false,
  captured: readonly string[] = [],
  synced: SyncedState = readForPull(repoHome()),
): {
  sections: DoctorSection[];
  localOnly: number;
  settingsLabel: string;
  settingsBlocked: string[];
  unmapped: number;
  extrasSkipped: number;
} {
  // Before anything changes: it stops when nomad cannot tell what to keep. The skills step asks again.
  keepUnsent(skillsRoot(), synced);
  markAll(map, synced);
  restoreLost(map, synced);
  const missing = forgetMissing(map);
  applySharedLinks(ts, map, { quietNames: namesDerived, captured, synced });
  // Baseline write must follow a successful apply: it records what this host
  // now has, so a later run can tell a user delete apart from a never-synced
  // file. Always quiet: the apply call just above already reported this map.
  writeSharedBaseline(map, { quiet: true });
  const { label, blocked, removed } = regenerateSettings(ts, { prePostHeads });
  // Non-fatal: sets the exit code but never throws, so the rest still runs.
  if (blocked.length > 0) {
    process.exitCode = EXIT.SETTINGS_BLOCKED;
  }
  // Without skills in the sync repo the step copies nothing, so the folder is not finished by it.
  // `recordSynced` still removes what another machine deleted, but no skill with a new file: that
  // needs the step, and so an empty folder.
  const shared = join(repoHome(), 'shared', 'skills');
  if (!existsSync(shared)) {
    planSkillsPull(synced, prePostHeads);
    if (synced.goneSkills.size > 0) mkdirSync(shared, { recursive: true });
  }
  if (existsSync(shared)) {
    recordApplied(skillsRoot(), synced, () => syncSkillsPull(ts, prePostHeads, synced));
  }
  const remapResult = withSpinner('Syncing sessions', () => remapPull(ts, { missing }));
  const extrasResult = remapExtrasPull(ts, { prePostHeads, synced });
  // Last, so it sees what this machine has after every other step.
  recordSynced(map, { ts, synced });
  reportPull(synced);
  // Retain-merge never changes the local-only set, so counting after the
  // copy matches counting before it.
  const localOnly = scanLocalOnly();
  const unmapped = remapResult.unmapped + extrasResult.unmapped;
  const summary = section(PULL_SUMMARY_HEADER);
  addItem(
    summary,
    summaryRow('pull', unmapped, 0, extrasResult.skipped, localOnly, remapResult.grownKept),
  );
  return {
    sections: [
      buildSettingsSection(label, blocked, removed),
      buildSessionsSection(
        remapResult.pulled,
        remapResult.unmapped,
        localOnly,
        remapResult.grownKept,
      ),
      buildExtrasSection(extrasResult.pulled, extrasResult.skipped),
      summary,
    ],
    localOnly,
    settingsLabel: label,
    settingsBlocked: blocked,
    unmapped,
    extrasSkipped: extrasResult.skipped,
  };
}

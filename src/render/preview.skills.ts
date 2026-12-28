import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { claudeHome, repoHome } from '../core/config.ts';
import { addItem, section, type DoctorSection } from './output-tree.ts';
import { attempt } from '../sync/extras/replaced.ts';
import { listFiles } from '../sync/remap.size.ts';
import { isRootSkillExcluded, skillsRoot } from '../sync/skills-sync.ts';

/** Whether a local skill has only files that never sync, as when another machine deleted the skill. */
function hasOnlyUnsynced(name: string): boolean {
  const { local, isExcluded } = skillsRoot();
  const files = attempt(() => listFiles(join(local, name)), []);
  return files.length > 0 && files.every((rel) => isExcluded(join(name, rel)));
}

/**
 * Build the read-only `Skills` preview section shared by `pull --dry-run`,
 * `nomad diff`, and `sync --dry-run` (all three route through
 * `computePreview`). Resolves `shared/skills/` and `~/.claude/skills/` at
 * call time.
 *
 * When `shared/skills/` does not exist, returns the empty section
 * immediately; `renderTree` skips a section with zero items, so a repo with
 * no synced skills renders no `Skills` header at all (matching the existing
 * Extras section's no-`shared/extras/` behavior).
 *
 * Otherwise lists one glyph-free row per non-`gsd-*`/non-denied/non-`synced/`
 * entry in `shared/skills/` (what a wet pull would overlay), then, only when
 * non-zero, a single row naming how many local-only skills (present under
 * `~/.claude/skills/`, not `gsd-*`/denied/`synced/`, and absent from the
 * shared listing) would be retained. Wording deliberately mirrors the
 * existing Sessions local-only row so the two surfaces read the same.
 *
 * This section is filesystem-only and deliberately does NOT forecast an
 * upstream skill deletion (a root entry tracked at the host's last sync but
 * removed from `shared/skills/` since): `computePreview` is shared with the
 * offline `nomad diff`, which has no pre/post-rebase HEADs to compare
 * against. This mirrors the existing Extras preview, which likewise cannot
 * foresee a `.planning` upstream deletion ahead of time.
 *
 * Read-only contract: only `readdirSync`/`existsSync` are used here. No
 * `cpSync`/`rmSync`/`mkdirSync`, so `pull --dry-run`, `nomad diff`, and
 * `sync --dry-run` remain zero-mutation.
 *
 * @returns A `Skills` `DoctorSection` (possibly empty).
 */
export function buildSkillsPreviewSection(): DoctorSection {
  const s = section('Skills');
  const sharedSkills = join(repoHome(), 'shared', 'skills');
  if (!existsSync(sharedSkills)) return s;

  // Sorted: readdirSync returns filesystem order, so an unsorted listing renders
  // the same repo differently on different hosts. The locale is pinned because
  // the default is the host's, which would reintroduce the variance.
  const sharedNames = readdirSync(sharedSkills, { encoding: 'utf8' })
    .filter((name) => !isRootSkillExcluded(name))
    .sort((a, b) => a.localeCompare(b, 'en'));
  for (const name of sharedNames) addItem(s, name);

  const localSkills = join(claudeHome(), 'skills');
  const localOnly = existsSync(localSkills)
    ? readdirSync(localSkills, { encoding: 'utf8' }).filter(
        (name) =>
          !isRootSkillExcluded(name) && !sharedNames.includes(name) && !hasOnlyUnsynced(name),
      ).length
    : 0;
  if (localOnly > 0) {
    addItem(s, `${localOnly} local-only present, not in repo (push to reconcile)`);
  }

  return s;
}

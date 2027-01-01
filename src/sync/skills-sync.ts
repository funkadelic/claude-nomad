import { existsSync, lstatSync, mkdirSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import {
  ALWAYS_NEVER_SYNC,
  claudeHome,
  GSD_PREFIX,
  isDeniedName,
  repoHome,
} from '../core/config.ts';
import { type KeptPaths } from './extras/collision.ts';
import { copyExtrasFilteredPreservingBy } from './extras/core.ts';
import { attempt } from './extras/replaced.ts';
import { trackedRootSkillsAt } from './skills-sync.tracked.ts';
import { keepUpstream, pushFiles } from './synced-apply.ts';
import { hasRealFolder, recordKey, syncedRoot, type SyncedRoot } from './synced-roots.ts';
import { keepPrivate, previewPrivate } from './synced-private.ts';
import { readForPull, readSynced, type SyncedState } from './synced-state.ts';
import { skillsBrought } from './synced-unfinished.ts';
import { keepUnsent, namingUnsent } from './synced-unsent.ts';
import { backupBeforeWrite } from '../core/utils.fs.ts';

/**
 * Returns `true` when a skill (or agent/hook) basename is owned by gsd rather
 * than the user. Detection is prefix-only: any name starting with `gsd-` is
 * gsd-owned. This covers all 68 gsd skills, all 33 gsd agents, and all 14
 * gsd hook scripts (the `gsd-` prefix is the one ownership signal uniform
 * across all three dirs; no manifest read, no fs access, no exec required).
 *
 * The three user-authored skills (`graphify`, `patch-coverage-check`,
 * `pr-feedback-sweep`) are unprefixed and return `false`.
 *
 * Foot-gun: the prefix is the only signal, so a user who authors a
 * skill literally named `gsd-*` will have it treated as gsd-owned: silently
 * excluded from the push mirror and never synced. Name user skills without the
 * `gsd-` prefix.
 *
 * @param name - Basename of the skill/agent/hook directory or file to test.
 * @returns `true` if the name is gsd-owned; `false` if it is user-authored.
 */
export function isGsdOwned(name: string): boolean {
  return name.startsWith(GSD_PREFIX);
}

/**
 * Skills-copy exclusion predicate composing the gsd-ownership filter with the
 * `ALWAYS_NEVER_SYNC` denylist via `isDeniedName` (so the match is
 * case-insensitive and also covers credential-file patterns: dotenv, private
 * keys, npm/netrc auth). A basename is excluded from the push mirror and
 * preserved on pull when it is either gsd-owned (the prefix) OR a hard-blocked
 * sensitive name (`settings.local.json`, `.credentials.json`, `*.pem`, ...). The
 * denylist check applies at every depth via the recursive `cpSync` filter, so a
 * stray host-config file nested inside a user skill cannot ride into
 * `shared/skills/` on push. Mirrors the extras path's `extrasDenySet` boundary
 * rather than inventing a new one (the `gitleaks` scan only catches
 * credential-shaped content; non-secret names like `settings.local.json` need
 * this name-based filter).
 *
 * @param name - Basename of a skill entry (at any depth) to test.
 * @returns `true` if the entry must be excluded/preserved.
 */
export function isSkillExcluded(name: string): boolean {
  return isGsdOwned(name) || isDeniedName(ALWAYS_NEVER_SYNC, name);
}

/** Top-level skills/ folders Claude Code manages itself (account skills sync); never nomad's to sync. */
const ROOT_EXCLUDED_SKILLS_DIRS = new Set(['synced', '.trash', '.staging']);

/**
 * `isSkillExcluded` plus Claude Code's app-managed root `synced/`, `.trash/`
 * and `.staging/` folders (case-insensitive); a nested one inside a user skill still syncs.
 *
 * @param name - Basename of a top-level `skills/` entry to test.
 */
export function isRootSkillExcluded(name: string): boolean {
  return isSkillExcluded(name) || ROOT_EXCLUDED_SKILLS_DIRS.has(name.toLowerCase());
}

/**
 * Pull-side preserving overlay for `skills/`. Overlays non-gsd skills from
 * `src` into `dst` WITHOUT rmSync-ing the dst root, so gsd's locally-installed
 * `gsd-*` skills in `~/.claude/skills/` are never removed. The preserve
 * decision is the `isGsdOwned` predicate itself (not a src-derived Set), so a
 * local `gsd-*` skill present ONLY in dst (absent from src) is preserved even
 * though it is not in any src-derived allow-set. Defense-in-depth: gsd-owned
 * entries present in src are also excluded from the cpSync copy, so a stale
 * `shared/skills/gsd-*` entry cannot overwrite or create a local gsd skill.
 * Passes `verbatimSymlinks: true` to keep relative symlink targets unrewritten
 * across hosts (see nodejs/node issue 41693).
 *
 * Routes through `copyExtrasFilteredPreservingBy` (the predicate-driven
 * preserving-copy variant in `sync/extras/core.ts`). The FORBIDDEN alternative
 * -- building a blockSet by scanning src for gsd-* names and passing it to
 * `copyExtrasFilteredPreserving` -- is unsafe: a local gsd-* skill in dst but
 * absent from src would not be in that set and would be rmSync-deleted (a
 * dst-only entry must be preserved regardless of what is currently in src).
 *
 * The preserve/exclude predicate is `isSkillExcluded` (gsd-ownership composed
 * with `ALWAYS_NEVER_SYNC`), mirroring the push-side boundary so a poisoned repo
 * cannot overlay a sensitive host-config name into `~/.claude/skills/`.
 *
 * `isRootPreserved`, when provided, is an additional root-depth-only preserve
 * predicate (see `copyExtrasFilteredPreservingBy`): a dst-only root entry it
 * marks preserved survives the prune even though it is not gsd-owned. This is
 * how a never-pushed user skill survives a pull while a skill genuinely
 * deleted upstream since the host's last sync is still removed. Optional so
 * every existing direct caller of this function compiles and behaves
 * unchanged.
 *
 * Also passes `isRootSkillExcluded` as the root-only exclusion, so Claude
 * Code's root `synced/` folder is never pruned, overwritten, or overlaid
 * from the repo.
 *
 * @param src - Source skills directory (`shared/skills/` on pull).
 * @param dst - Destination skills directory (`~/.claude/skills/` on pull).
 * @param isRootPreserved - Optional root-depth-only preserve predicate.
 * @param keep - Files in dst to neither remove nor write (`planSkillsPull`).
 */
export function copySkillsPull(
  src: string,
  dst: string,
  isRootPreserved?: (name: string) => boolean,
  keep?: KeptPaths,
): void {
  copyExtrasFilteredPreservingBy(
    src,
    dst,
    isSkillExcluded,
    isRootPreserved,
    isRootSkillExcluded,
    keep,
  );
}

/**
 * Pull-side path-resolving wrapper for `skills/` copy-sync. Resolves
 * `repoHome()`/`claudeHome()` at call time (the lazy-resolution convention),
 * then:
 *   1. Backup: snapshots `~/.claude/skills/` via `backupBeforeWrite`
 *      UNCONDITIONALLY (not only on the symlink-migration path below), so any
 *      destructive change this function makes -- including the retained-skill
 *      prune inside a still-tracked skill directory -- is recoverable from
 *      `~/.cache/claude-nomad/backup/<ts>/skills/`. `backupBeforeWrite`
 *      no-ops on a missing source and is idempotent per `ts` (`cpSync` with
 *      `force:false`), so this is safe to call every pull.
 *   2. Migration: if `~/.claude/skills` is a symlink (left over from the
 *      whole-dir-symlink era), replace it with a real directory before
 *      calling `copySkillsPull`. This ensures gsd's locally-reinstalled
 *      `gsd-*` skills and the user skills can coexist in a real directory
 *      tree. The migration is idempotent: if `~/.claude/skills` is already a
 *      real directory (or absent), the replace step is skipped.
 *   3. Overlay: calls `copySkillsPull(sharedSkills, localSkills, isRootPreserved)`
 *      to overlay non-gsd skills from `shared/skills/` into
 *      `~/.claude/skills/`, preserving local `gsd-*` skills AND any
 *      never-pushed local skill (a top-level dst entry absent from the
 *      pre-rebase `shared/skills/` tree, per `trackedRootSkillsAt`). A root
 *      entry that WAS tracked at the pre-rebase HEAD but is now absent from
 *      `shared/skills/` (a genuine upstream deletion) is still pruned, unless
 *      this machine's record says it never had that skill in sync (`removesSkill`).
 *      Files changed here and never sent stay, and so does a skill with such a file
 *      (`planSkillsPull`).
 *
 * No-op when `shared/skills/` does not exist (nothing to overlay; mirrors
 * `applySharedLinks`'s skip when the repo has no `shared/<name>` counterpart).
 *
 * @param ts - Backup timestamp passed to `backupBeforeWrite`. Use the pull
 *   invocation's `freshBackupTs` result.
 * @param prePostHeads - Pre/post-rebase HEADs captured by `cmdPull`. When
 *   provided, `trackedRootSkillsAt(prePostHeads.pre, repoHome())` drives the
 *   root-retention decision above. `undefined` (fresh clone / unborn HEAD, or
 *   any caller that has not captured heads) is fail-safe: every root entry is
 *   retained and nothing is pruned, mirroring `remapExtrasPull`'s contract
 *   that without `prePostHeads` only the overlay runs and nothing is deleted.
 * @param synced - State to share with the other pull steps; read here when absent.
 */
export function syncSkillsPull(
  ts: string,
  prePostHeads?: { pre: string; post: string },
  synced: SyncedState = readForPull(repoHome()),
): void {
  const sharedSkills = join(repoHome(), 'shared', 'skills');
  if (!existsSync(sharedSkills)) return;
  const localSkills = join(claudeHome(), 'skills');
  backupBeforeWrite(localSkills, ts);
  const dstStat = lstatSync(localSkills, { throwIfNoEntry: false });
  if (dstStat?.isSymbolicLink() === true) {
    rmSync(localSkills, { recursive: true, force: true });
    mkdirSync(localSkills, { recursive: true });
  }
  const { isRemoved, keep } = planSkillsPull(synced, prePostHeads);
  const copy = (): void =>
    copySkillsPull(sharedSkills, localSkills, (name) => !isRemoved(name), keep);
  namingUnsent(skillsRoot(), synced, ts, copy);
}

/**
 * Plan what a pull keeps in `~/.claude/skills`, and note it in `synced` for `reportPull`: private
 * files, and changes made here that were never sent.
 *
 * @param isPreview - Claim nothing about a folder that cannot be read, instead of stopping.
 */
export function planSkillsPull(
  synced: SyncedState,
  prePostHeads?: { pre: string; post: string },
  isPreview = false,
): { isRemoved: (rel: string) => boolean; keep: KeptPaths } {
  const note = (): void => keepUnsent(skillsRoot(), synced);
  if (isPreview) attempt(note, undefined);
  else note();
  const removes = removesSkill(synced, prePostHeads);
  const isRemoved = (rel: string): boolean => {
    const name = rel.split(sep)[0];
    // An earlier push or dry run can have taken the deletion in, which `removesSkill` does not see.
    return synced.goneSkills.has(name) || (removes(rel) && !synced.keptSkills.has(name));
  };
  const keepFiles = isPreview ? previewPrivate : keepPrivate;
  return { isRemoved, keep: keepFiles(skillsRoot(), synced, isRemoved) };
}

/**
 * Which local skills a pull removes when the sync repo lacks them: those the repo had before the
 * rebase and, with a usable record, that this machine once had in sync, and those a stopped pull
 * brought. None when the sync repo could not be read. Only the first name of the path counts.
 */
export function removesSkill(
  synced: SyncedState,
  prePostHeads?: { pre: string; post: string },
): (rel: string) => boolean {
  if (prePostHeads === undefined || synced.isFailed) return () => false;
  const tracked = trackedRootSkillsAt(prePostHeads.pre, synced.repo);
  const { record } = synced;
  const keys = Object.keys(record ?? {});
  // A stopped pull brought these and could not record them. A push may have taken in the deletion.
  const brought = skillsBrought(skillsRoot(), synced);
  return (rel) => {
    const name = rel.split(sep)[0];
    const at = { repoPath: `shared/skills/${name}`, abs: join(claudeHome(), 'skills', name) };
    const isOf = (key: string): boolean =>
      key === recordKey(at) ||
      (key.startsWith(`${at.repoPath}/`) && key.includes(`\0${at.abs}${sep}`));
    return brought.has(name) || (tracked.has(name) && (record === undefined || keys.some(isOf)));
  };
}

/** `~/.claude/skills/` as a synced folder: gsd-owned, never-sync and Claude Code's own names stay out. */
export function skillsRoot(): SyncedRoot {
  const local = join(claudeHome(), 'skills');
  return {
    ...syncedRoot(local, 'shared/skills', ALWAYS_NEVER_SYNC, isRootSkillExcluded),
    skills: '',
  };
}

/**
 * Push the user skills in `~/.claude/skills/` to `shared/skills/`: what changed or was deleted
 * here goes out, what another machine synced stays. Excluded names already in the repo folder,
 * such as `gsd-*` entries from the symlink era, are removed.
 *
 * Sends nothing when the local folder is missing, or is a link (`keepUpstream`): a symlink-era
 * link points into `shared/skills` itself, and the next `nomad pull` replaces it with a real folder.
 *
 * @param ts - Backup timestamp namespace.
 * @param opts.synced - State to share with the other push steps; read here when absent.
 * @param opts.dryRun - When `true`, only count what would happen, writing nothing.
 */
export function syncSkillsPush(
  ts: string,
  opts: { synced?: SyncedState; dryRun?: boolean } = {},
): void {
  const root = skillsRoot();
  const synced = opts.synced ?? readSynced(repoHome());
  // For the preview of a sync, note what its pull keeps, going by the files as they are now.
  if (synced.isPulledFirst) {
    planSkillsPull({ ...synced, isPulledFirst: false }, undefined, true);
  }
  if (hasRealFolder(root)) pushFiles(root, synced, ts, opts.dryRun);
  else keepUpstream(root, synced, ts, opts.dryRun);
}

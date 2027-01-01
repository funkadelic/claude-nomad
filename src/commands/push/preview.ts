/**
 * Push dry-run gitleaks leak preview.
 *
 * Stages a read-only copy of the session transcripts and extras that a real
 * `nomad push` would send for this host, then runs `scanStagedTree` against
 * that temp tree. The verdict is RETURNED as a structured
 * `{ leak, verdictRow, recovery }` (rather than logged) so `cmdPush` can place
 * `verdictRow` in the grouped tree's Leak scan section and print `recovery`
 * (the `buildSessionAwareFatal` body) below the tree. On findings it sets
 * `process.exitCode = EXIT.LEAK_BLOCKED` (5, matching a real push); a scan that
 * ran but produced no parseable report also fails closed to `5` (matching the
 * real push); only a scan that threw before any report (gitleaks/git absent)
 * or a staging failure (EACCES, ENOSPC) sets `1` (see `verdictFromFindings`/`verdictScanError`).
 *
 * This module is the push-dry-run-only path. The `nomad doctor --check-shared`
 * preflight (session-only scan, no extras) is unchanged and lives in
 * `commands/doctor/checks/shared.ts`. Extras-in-doctor is a deferred
 * follow-up (out of scope here).
 */

import { randomBytes } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, sep } from 'node:path';

import { dim, infoGlyph } from '../../render/color.ts';
import {
  allSharedLinks,
  claudeHome,
  repoHome,
  HOST,
  SUPPORTED_EXTRAS,
  type PathMap,
} from '../../core/config.ts';
import { assertSafeLogical } from '../../core/config.sharedDirs.guard.ts';
import { lexists } from '../../core/fs-presence.ts';
import { isTemporary } from '../../sync/extras/collision.ts';
import { claudeExtraRoot, planningRoot, type ExtrasTarget } from '../../sync/extras/core.ts';
import { copyExtras } from '../../sync/extras/extras.ts';
import { privatePlanning } from '../../sync/extras/planning-private.ts';
import { leadsTo } from '../../sync/extras/root-file.ts';
import { untouchedFiles } from '../../sync/extras/untouched.ts';
import { sharedNameRoot } from '../../sync/links.mirror.ts';
import { wouldHold } from '../held-files.ts';
import { stageHomeCopies } from './home-copy.ts';
import { type ManifestDiff } from './manifest.ts';
import { assertStagedUnderCap } from './size-gate.ts';
import { copyDirJsonlOnly } from '../../sync/remap.ts';
import { hasAnyFile, listFiles } from '../../sync/remap.size.ts';
import {
  applySelective,
  assertPlainProjectsRoot,
  selectionNeedsMirror,
} from '../../sync/remap.selective.ts';
import {
  type LeakVerdict,
  verdictFromFindings,
  verdictScanError,
  verdictTimedOut,
} from './leak-verdict.ts';
import { ScanTimeout } from './gitleaks.run.ts';
import { scanStagedTree } from './gitleaks.ts';
import { addBase } from './preview-base.ts';
import { skillsRoot } from '../../sync/skills-sync.ts';
import { stageFiles } from '../../sync/synced-apply.ts';
import { hasRealFolder, type SyncedRoot } from '../../sync/synced-roots.ts';
import { readSynced, type SyncedState } from '../../sync/synced-state.ts';
import { cutFiles } from '../../sync/synced-unfinished.ts';
import { nowTimestamp } from '../../core/utils.fs.ts';
import { NomadFatal, warn } from '../../core/utils.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';
import { isSystemError } from './copy-step.ts';
import { encodePath } from '../../core/utils.json.ts';

/** What a push already worked out before the preview. */
export type PreviewOpts = {
  /** Manifest diff; absent for a full scan. */
  selection: ManifestDiff | undefined;
  /** What push compares files with. */
  synced: SyncedState;
  /** Local session files and links push does not copy, by absolute path. */
  withheld: ReadonlySet<string> | undefined;
  /** Repo paths of session files push sends as they are in the sync repo (`changedBehind`). */
  linked: readonly string[] | undefined;
  /** Staged files push would take out, by repo path, see `dropPrivateStaged`. */
  taken?: ReadonlySet<string>;
  /** Commit a real push would go back to first, see `takeBackUnsent`. */
  base?: string;
};

/** Rendered neutral Leak scan row when there was nothing to scan. */
const NOTHING_TO_SCAN_ROW = `${dim(infoGlyph)} nothing to scan, no leaks`;

/**
 * Copy one project directory into the staging tree. With a `selection`, only
 * the changed files rooted under `localDir` are copied via `applySelective`,
 * which skips over-cap files like a real push. Without one (cold start), or
 * when the real repo copy is obstructed (`selectionNeedsMirror`, the same
 * check `remapPush` makes), falls back to `copyDirJsonlOnly` (full mirror).
 * `withheld` files are left out, as push does not send them.
 * Returns `true` when at least one file was staged, so a mirror left empty by
 * the cap is not scanned.
 *
 * @param localDir - Absolute path to `~/.claude/projects/<encoded>/`.
 * @param dstDir - Absolute path to `<tmpRoot>/shared/projects/<logical>/`.
 * @param repoDst - Absolute path to the real `<repo>/shared/projects/<logical>/`.
 * @param selection - Manifest diff, or `undefined` for a full copy.
 * @param withheld - Local files push does not send.
 * @returns `true` when files were staged, `false` when the dir was skipped.
 */
function stageSessionDir(
  localDir: string,
  dstDir: string,
  repoDst: string,
  selection: ManifestDiff | undefined,
  withheld: ReadonlySet<string> = new Set(),
): boolean {
  if (selection !== undefined && !selectionNeedsMirror(selection, localDir, repoDst)) {
    applySelective({ changed: selection.changed, deleted: [] }, localDir, dstDir);
  } else {
    copyDirJsonlOnly(localDir, dstDir, undefined, withheld);
  }
  for (const rel of listFiles(dstDir)) {
    if (withheld.has(join(localDir, rel))) rmSync(join(dstDir, rel));
  }
  return hasAnyFile(dstDir);
}

/**
 * Stage local session transcripts for HOST into `<tmpRoot>/shared/projects/<logical>/`
 * using the same depth-0 `*.jsonl` filter as a real push. Builds the
 * encoded-dir-to-logical reverse map from `map.projects` (skipping TBD or
 * missing entries), then copies each matching `~/.claude/projects/<dir>/`.
 *
 * When `selection` is provided only its changed source files are staged (one
 * `applySelective` call per project dir), unless the project would be mirrored
 * by the real push; dirs with no matching files are skipped entirely. A
 * non-directory `shared/` or `shared/projects/` refuses, as the real push does.
 *
 * @param tmpRoot - Root of the throwaway staging tree.
 * @param map - Parsed `path-map.json`.
 * @param opts - Optional manifest diff, and the files push does not send.
 * @returns Number of session directories staged.
 */
function stageSessions(
  tmpRoot: string,
  map: PathMap,
  { selection, withheld }: Partial<PreviewOpts>,
): number {
  if (typeof map.projects !== 'object' || map.projects === null) return 0;

  const reverse = new Map<string, string>();
  for (const [logical, hosts] of Object.entries(map.projects)) {
    assertSafeLogical(logical);
    const p = hosts[HOST];
    if (!p || p === 'TBD') continue;
    reverse.set(encodePath(p), logical);
  }

  const localProjects = join(claudeHome(), 'projects');
  if (!existsSync(localProjects)) return 0;
  assertPlainProjectsRoot(repoHome());
  const repoProjects = join(repoHome(), 'shared', 'projects');

  let staged = 0;
  for (const dir of readdirSync(localProjects)) {
    const logical = reverse.get(dir);
    if (!logical) continue;
    const localDir = join(localProjects, dir);
    const dstDir = join(tmpRoot, 'shared', 'projects', logical);
    const repoDst = join(repoProjects, logical);
    if (stageSessionDir(localDir, dstDir, repoDst, selection, withheld)) staged++;
  }
  return staged;
}

/** Stage the session files that were changed in the sync repo itself, through a link. */
function stageLinked(tmpRoot: string, linked: readonly string[] = []): number {
  const files = linked.filter((path) => lexists(join(repoHome(), path)));
  for (const path of files) {
    const [from, to] = [join(repoHome(), path), join(tmpRoot, path)];
    mkdirSync(dirname(to), { recursive: true });
    // What git sends of a link is its text.
    if (lstatSync(from).isSymbolicLink()) writeFileSync(to, readlinkSync(from));
    else copyFileSync(from, to);
  }
  return files.length;
}

/**
 * Stage the files push would send from one synced folder. Nothing when the local side is a link
 * or missing, as in the real push.
 */
const stageChanged = (root: SyncedRoot, synced: SyncedState, tmpRoot: string): number =>
  hasRealFolder(root) ? stageFiles(root, synced, tmpRoot) : 0;

/** Stage what native Windows would send from its copies of the shared files and folders. */
function stageShared(tmpRoot: string, map: PathMap, synced: SyncedState): number {
  if (process.platform !== 'win32') return 0;
  return allSharedLinks(map, { quiet: true })
    .filter((name) => existsSync(join(synced.repo, 'shared', name)))
    .map(sharedNameRoot)
    .filter((root) => lstatSync(root.local, { throwIfNoEntry: false })?.isSymbolicLink() === false)
    .reduce((staged, root) => staged + stageFiles(root, synced, tmpRoot), 0);
}

/** What push sends for `src`: a link to its own synced copy sends that copy, not the link. */
const sentFrom = (src: string, own: string): string => (leadsTo(src, own) ? own : src);

/** Stage `.planning` or a root file, without what push leaves out. Returns 0 if nothing is left. */
function stageWhole(target: ExtrasTarget, synced: SyncedState, tmpRoot: string): number {
  const { logical, localRoot, dirname } = target;
  const src = join(localRoot, dirname);
  const repoPath = join('shared', 'extras', logical, dirname);
  const [from, dst] = [sentFrom(src, join(repoHome(), repoPath)), join(tmpRoot, repoPath)];
  copyExtras(from, dst);
  if (from !== src) return 1;
  const isPlanning = dirname === '.planning';
  const root = planningRoot(logical, localRoot);
  const cut = isPlanning ? cutFiles(root, synced, true) : [];
  const hidden = isPlanning ? privatePlanning(root, synced.repo) : [];
  const temporary = isPlanning ? listFiles(dst).filter(isTemporary) : [];
  const untouched = untouchedFiles(synced, target).map(({ rel }) => rel);
  const left = [...cut, ...hidden, ...temporary, ...untouched];
  for (const rel of left) rmSync(join(dst, rel), { recursive: true, force: true });
  return left.length > 0 && !hasAnyFile(dst) ? 0 : 1;
}

/**
 * Stage whitelisted extras for HOST into
 * `<tmpRoot>/shared/extras/<logical>/<dirname>/`. Mirrors the skip semantics of
 * `remapExtrasPush`: skips logicals with no host path or `'TBD'`, skips
 * dirnames not in `SUPPORTED_EXTRAS`, and skips when the source path does not
 * exist locally.
 *
 * Guards a non-object or missing `map.projects` defensively (mirroring
 * `stageSessions`): a malformed map with an `extras` block but no usable
 * `projects` stages nothing rather than throwing on the `map.projects[logical]`
 * read. Only the files push would send are staged for `.claude` (`stageChanged`), and all but the
 * ones it leaves as they are for the others (`untouchedFiles`).
 *
 * @param tmpRoot - Root of the throwaway staging tree.
 * @param map - Parsed `path-map.json`.
 * @param synced - What push compares `.claude` files with.
 * @returns How much was staged, zero when nothing was.
 */
function stageExtras(tmpRoot: string, map: PathMap, synced: SyncedState): number {
  if (typeof map.projects !== 'object' || map.projects === null) return 0;
  const extrasMap = map.extras ?? {};
  const whitelist: readonly string[] = SUPPORTED_EXTRAS;
  let staged = 0;
  for (const [logical, dirnames] of Object.entries(extrasMap)) {
    assertSafeLogical(logical);
    const localRoot = map.projects[logical]?.[HOST];
    if (!localRoot || localRoot === 'TBD') continue;
    for (const name of dirnames) {
      if (!whitelist.includes(name)) continue;
      const src = join(localRoot, name);
      if (!existsSync(src)) continue;
      if (name === '.claude') {
        staged += stageChanged(claudeExtraRoot(logical, localRoot, map), synced, tmpRoot);
        continue;
      }
      staged += stageWhole({ logical, localRoot, dirname: name }, synced, tmpRoot);
    }
  }
  return staged;
}

/**
 * Create the cache dir and stage sessions, extras, skills and shared files into `tmpRoot`,
 * copying the repo `.gitleaksignore` alongside when anything was staged.
 *
 * @returns Total number of entries staged.
 */
function stageAll(tmpRoot: string, map: PathMap, opts: Partial<PreviewOpts>): number {
  mkdirSync(dirname(tmpRoot), { recursive: true });
  const synced = opts.synced ?? readSynced(repoHome());
  const staged =
    stageSessions(tmpRoot, map, opts) +
    stageLinked(tmpRoot, opts.linked) +
    stageExtras(tmpRoot, map, synced) +
    stageChanged(skillsRoot(), synced, tmpRoot) +
    stageShared(tmpRoot, map, synced);
  // Push leaves held files out, so they are not scanned either.
  const files = listFiles(tmpRoot).map((rel) => rel.split(sep).join('/'));
  const wouldTake = files.filter((path) => opts.taken?.has(path) === true);
  const held = [...new Set([...wouldHold(repoHome(), files), ...wouldTake])];
  for (const path of held) rmSync(join(tmpRoot, path));
  // Also when no file is there, as in an empty folder or one with only cut-off files.
  const hasNone = held.length === files.length;
  const total = (hasNone ? 0 : staged) + stageHomeCopies(map, synced, tmpRoot);
  const ignoreFile = join(repoHome(), '.gitleaksignore');
  if (total > 0 && existsSync(ignoreFile)) {
    copyFileSync(ignoreFile, join(tmpRoot, '.gitleaksignore'));
  }
  return total;
}

/**
 * Run a read-only gitleaks leak preview of what `nomad push` would stage for
 * this host: mapped session transcripts
 * (`shared/projects/<logical>/*.jsonl`), opted-in extras
 * (`shared/extras/<logical>/<dirname>`), non-gsd user skills
 * (`shared/skills/<name>/...`), and on native Windows the shared files and folders.
 *
 * Only text that is not in the sync repo yet is scanned, as in a push (`addBase`).
 *
 * Skills, `.claude` files and shared files are staged from the same plan the real push carries
 * out, so the scan covers the files that push would send and no others.
 * The preview stages into the throwaway tree only; `REPO_HOME/shared/skills` is
 * never written.
 *
 * Stages the content into a throwaway tree under
 * `~/.cache/claude-nomad/push-preview-tree-<stamp>` and runs `scanStagedTree`
 * with `forwardStreams=false` (read-only: no gitleaks stderr/stdout leak to the
 * terminal). The temp tree is always removed in a `finally`, regardless of
 * whether the scan found leaks, crashed, or returned clean. `REPO_HOME/shared`
 * is never written.
 *
 * Returns a structured `LeakVerdict` rather than logging the verdict line so
 * `cmdPush` can render `verdictRow` in the Leak scan section and print
 * `recovery` below the tree. Side effects preserved: `process.exitCode` is set
 * on a leak (`EXIT.LEAK_BLOCKED` 5, matching a real push) and on a scan
 * crash/error (`1`, a generic failure). A scan that throws maps to a ✗
 * scan-error row with `exitCode = 1`: ENOENT (gitleaks/git absent) keeps the
 * "not on PATH" wording, one that ran out of time says so and exits `5`, any other error (e.g. EACCES) surfaces its real
 * message so the cause is not mislabeled. Nothing-to-scan maps to a neutral ℹ︎ row.
 *
 * Fails closed before any copy: an unsafe `logical` key (path separator or
 * `..`) raised by `assertSafeLogical` in the staging step propagates out as a
 * `NomadFatal` to `cmdPush`, and the `finally` still removes the temp tree.
 * Any other staging failure (EACCES, ENOSPC, a file that became a folder)
 * maps to a ✗ "staging failed" row with `exitCode = 1` instead of a crash report;
 * an error with no `code` (a bug) still reaches the crash report.
 *
 * @param map - Parsed `path-map.json` (already in scope from `cmdPush`).
 * @param opts - Optional `selection` from `ManifestDiff`; when provided only
 *   the changed files are staged (delta scan), omitting files unchanged since
 *   the last push. Omit or pass `{}` for a full scan (cold start or
 *   `--full-scan`). `synced` is the state push already read.
 * @returns The structured verdict for the Leak scan section.
 */
export function previewPushLeaks(map: PathMap, opts: Partial<PreviewOpts> = {}): LeakVerdict {
  const stamp = `${nowTimestamp()}-${process.pid}-${randomBytes(4).toString('hex')}`;
  const tmpRoot = join(homedir(), '.cache', 'claude-nomad', `push-preview-tree-${stamp}`);

  try {
    let staged: number;
    try {
      staged = stageAll(tmpRoot, map, opts);
    } catch (err) {
      // Only filesystem errors are expected; a bug still reaches the crash report.
      if (err instanceof NomadFatal || !isSystemError(err)) throw err;
      return verdictScanError(`staging failed: ${escapeUnsafe((err as Error).message)}`);
    }
    if (staged === 0) {
      return { leak: false, verdictRow: NOTHING_TO_SCAN_ROW, recovery: null, findings: [] };
    }
    addBase(repoHome(), tmpRoot);
    let findings: ReturnType<typeof scanStagedTree>;
    try {
      findings = scanStagedTree(tmpRoot);
    } catch (err) {
      if (err instanceof ScanTimeout) return verdictTimedOut(err, true);
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return verdictScanError('scan error (git or gitleaks not on PATH)');
      }
      return verdictScanError(`scan error: ${escapeUnsafe((err as Error).message)}`);
    }
    const verdict = verdictFromFindings(findings);
    // The pull of a sync puts a real folder there first, and push leaves big files in that out.
    if (findings?.length !== 0 || opts.synced?.isPulledFirst) return verdict;
    // Those left out of the preview, as push holds them back, are gone from it by now.
    const sizes = (opts.linked ?? [])
      .filter((path) => existsSync(join(tmpRoot, path)))
      .map((path) => ({ path, size: lstatSync(join(tmpRoot, path)).size }));
    assertStagedUnderCap(repoHome(), undefined, () => sizes);
    return verdict;
  } finally {
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // A cleanup failure must not replace the verdict with a crash report.
      warn(`could not remove the preview copy at ${escapeUnsafe(tmpRoot)}; delete it by hand`);
    }
  }
}

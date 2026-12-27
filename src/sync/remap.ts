import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import { assertSafeLogical } from '../core/config.sharedDirs.guard.ts';
import { keptClashes } from './extras/collision.ts';
import { attempt } from './extras/replaced.ts';
import { cpSyncGuarded, stripCollidingDstSymlinks } from './extras/core.ts';
import { assertSafeLocalRoot } from './extras/guards.ts';
import { claudeHome, manifestPath, repoHome, HOST, type PathMap } from '../core/config.ts';
import { escapeUnsafe } from '../core/escape-unsafe.ts';
import { statIfReachable } from '../core/fs-presence.ts';
import { knownFiles, readManifest, type Manifest, type ManifestDiff } from './manifest.ts';
import { recordPulled, settleManifest, type Look, type Rewrites } from './remap.base.ts';
import { recordRedacted } from './remap.redacted.ts';
import { isGrownEntry, listGrownLocally } from './remap.grown.ts';
import { headReader } from './remap.head.ts';
import { changedBehind, ownLinks } from './remap.linked.ts';
import { changedHere, keptHere, ownCopies, putBackKept } from './remap.own.ts';
import {
  clearStrayCopies,
  planProject,
  TMP_SUFFIX,
  type ProjectPush,
  type PushContext,
} from './remap.mirror.ts';
import { replacedReporter, reportSessions } from './remap.report.ts';
import { assertPlainProjectsRoot, copyLink, skipForSelection } from './remap.selective.ts';
import { isDeadLink, skipOversize } from './remap.size.ts';
import { closeTheirs, isSuperseded, openTheirs } from './remap.theirs.ts';
import { fileCount, nameList } from './synced-report.ts';
import { readSynced, type SyncedState } from './synced-state.ts';
import { die, item, log } from '../core/utils.ts';
import { backupBeforeWrite, backupRepoWrite, renameAtomicRetry } from '../core/utils.fs.ts';
import { encodePath, readPathMap } from '../core/utils.json.ts';

export { scanLocalOnly } from './remap.scan.ts';

/**
 * Atomic mirror copy: fully populate a sibling temp dir, then swap it into
 * place via `renameAtomicRetry` (a single `renameSync` call on posix; a
 * bounded EPERM/EBUSY retry on win32). The temp dir is a sibling of `dst`
 * (same parent, so same filesystem) which keeps the rename atomic with no
 * EXDEV cross-device fallback.
 *
 * Replaces the previous rm-then-copy: that wiped `dst` and then ran the long
 * `cpSync` into the empty dir, so an interrupt (Ctrl-C during a large copy,
 * crash, ENOSPC) left `dst` empty or half-written. Here an interrupt leaves
 * the live `dst` untouched and only a stray `<dst>.nomad-tmp` behind.
 *
 * `force:true` is preserved for parity with the prior call options though the
 * temp dir is always fresh. The leading `rmSync(tmp)` clears any leftover from
 * a previously interrupted run before copying.
 */
function atomicMirror(src: string, dst: string, options: Parameters<typeof cpSync>[2]): void {
  const tmp = `${dst}${TMP_SUFFIX}`;
  rmSync(tmp, { recursive: true, force: true });
  cpSync(src, tmp, options);
  rmSync(dst, { recursive: true, force: true });
  renameAtomicRetry(tmp, dst);
}

/**
 * Pull-only retain-merge overlay for a session dir. This ADDS and OVERWRITES
 * repo-tracked files while NEVER deleting a local-only entry: session
 * transcripts, sibling `subagents/` dirs, and `memory/` files that were never
 * pushed survive the pull. It follows the
 * same copy-plus-path-translate approach as `copyExtrasFilteredPreserving`
 * MINUS the prune pass (retention means never delete local-only), so there is
 * no `rmSync(dst)` and no prune call.
 *
 * `stripCollidingDstSymlinks` runs BEFORE the copy so a benignly-named dst symlink
 * colliding with a repo `src` entry is removed rather than written THROUGH to an
 * external target (`~/.ssh`, `~/.bashrc`). Links to a file that `own` keeps stay.
 * `verbatimSymlinks: true` keeps relative symlink targets from being rewritten
 * across hosts (see nodejs/node issue 41693). Pull-only: `remapPush`
 * merges through `planProject`.
 *
 * An upstream file/folder/link type flip (e.g. a `subagents/` dir replaced by a
 * regular `subagents` file) leaves the local one alone (`keptClashes`), as it may
 * hold what only this machine has, and the rest of the pull goes on. A local link
 * is replaced, after the caller's backup.
 *
 * A `.jsonl` whose local copy grew since the last push (longer, and starting
 * with the repo bytes) keeps the local copy instead of being truncated. One that is unchanged since
 * it was last in sync did not grow: another machine cut it.
 *
 * @param src - Repo-side `shared/projects/<logical>/` dir to overlay from.
 * @param dst - Host-side `~/.claude/projects/<encoded>/` dir; local-only
 *   entries survive unchanged after the overlay.
 * @param kept - Collects the absolute local paths of the grown transcripts kept.
 * @param looks - Collects how each copied file looked right after its copy.
 * @param isGrown - Whether to keep a local transcript, by its repo and local path.
 * @param own - What `keptHere` returned: the copies in `src` that are not taken.
 */
function overlaySessionDir(
  src: string,
  dst: string,
  kept: string[],
  looks: Map<string, Look>,
  isGrown: typeof isGrownEntry,
  own: ReturnType<typeof keptHere>,
): void {
  const clashes = keptClashes(src, dst);
  stripCollidingDstSymlinks(src, dst, (_, srcEntry) => own.has(srcEntry));
  let last: string | undefined;
  // cpSync asks about an entry once it has copied the one before.
  const lookAtLast = (): void => {
    const st = last === undefined ? undefined : statIfReachable(last);
    if (st?.isFile()) looks.set(last!, { size: st.size, mtimeMs: st.mtimeMs });
  };
  // Checked per entry as cpSync reaches it, not in an earlier walk, so an append
  // during the copy of earlier files is still seen. Claude Code offers no lock to close the rest.
  cpSyncGuarded(
    src,
    dst,
    (srcEntry) => {
      lookAtLast();
      const rel = relative(src, srcEntry);
      const dstEntry = join(dst, rel);
      if (clashes.has(rel)) {
        last = undefined;
        return false;
      }
      const isKept = isGrown(srcEntry, dstEntry);
      const isCopied = !isKept && !own.has(srcEntry);
      last = isCopied ? dstEntry : undefined;
      if (isKept) kept.push(dstEntry);
      return isCopied;
    },
    'overlaySessionDir',
  );
  lookAtLast();
  putBackKept(own, src, dst);
}

/**
 * Push-side mirror copy: an `atomicMirror` with a depth-0 extension filter
 * restricting to *.jsonl files only. Subdirectory contents (subagents,
 * memory, tool-results, etc.) copy recursively with no further filtering.
 * Stray .bak / .tmp / .swp / editor backups at the source root are skipped
 * and produce one dim, indented `skip <rel>: extension not in allowlist`
 * list line each. The filter must allow the source root explicitly: cpSync
 * invokes the filter on src === src first, and a false return
 * there would abort the whole copy. It REPLACES `dst`, so callers pass a path
 * that holds nothing to keep: push a temp dir that `applyMirror` then merges,
 * the leak preview and doctor a throwaway tree. The filter keys off
 * `relative(src, ...)` so it is unaffected by the staging destination.
 * Files over `cap` at any depth are skipped with a warn line, and dead links without one, as push
 * names those.
 *
 * @param leave - Absolute paths not to copy.
 */
export function copyDirJsonlOnly(
  src: string,
  dst: string,
  cap?: number,
  leave: ReadonlySet<string> = new Set(),
): void {
  atomicMirror(src, dst, {
    recursive: true,
    force: true,
    filter: (srcPath, dstPath) => {
      const rel = relative(src, srcPath);
      if (rel === '') return true;
      if (isDeadLink(srcPath) || skipOversize(srcPath, cap) || leave.has(join(src, rel))) {
        return false;
      }
      const isRoot = !rel.includes(sep);
      if (isRoot && !srcPath.endsWith('.jsonl') && !statSync(srcPath).isDirectory()) {
        item(`skip ${escapeUnsafe(rel)}: extension not in allowlist`);
        return false;
      }
      if (!lstatSync(srcPath).isSymbolicLink()) return true;
      copyLink(srcPath, dstPath, src);
      return false;
    },
  });
}

/**
 * Event emitted by `remapPull` when `onPreview` is provided under dryRun.
 * `overwrite` is a per-project would-overwrite; `note` is a one-off status
 * message (e.g. the degenerate early return when there is nothing to remap).
 */
export type RemapPullPreviewEvent =
  { kind: 'overwrite'; dst: string; src: string } | { kind: 'note'; text: string };

/**
 * Deliver a dry-run preview event to `onPreview` when present (the glyph-free
 * tree path), else fall back to the `ℹ︎`-prefixed `log(fallback)` line for
 * direct callers. Keeping this branch in one helper keeps `remapPull` under
 * the cognitive-complexity gate.
 *
 * @param onPreview Optional structured sink supplied by `computePreview`.
 * @param event Structured event delivered to `onPreview`.
 * @param fallback Plain message logged when `onPreview` is absent.
 */
function emitPreview(
  onPreview: ((e: RemapPullPreviewEvent) => void) | undefined,
  event: RemapPullPreviewEvent,
  fallback: string,
): void {
  if (onPreview) onPreview(event);
  else log(fallback);
}

/**
 * Pull: copy from repo's logical project names into local path-encoded dirs.
 *
 * Returns `{ unmapped, pulled, wouldPull, grownKept }`. `grownKept` is the count of
 * session transcripts kept because they grew locally (same in wet and dry-run).
 * `unmapped` counts path-map entries skipped for this host (`'TBD'` placeholder or no
 * entry for `HOST`); `pulled` holds logical names copied (wet), `wouldPull` those that would copy under
 * `dryRun`. The arrays let cmdPull render a grouped tree; the wet path no longer
 * logs per-project `pulled X -> Y` / `skip ...` inline. The dry-run path KEEPS
 * its `would overwrite:` line because `computePreview` renders those as the
 * Projects section of `nomad diff` and the dry-run pull preview.
 *
 * `opts.onPreview`: optional structured-event sink for the dry-run preview.
 * When provided, both the per-project `overwrite` events AND the degenerate
 * early-return `note` (nothing to remap) are delivered as
 * `RemapPullPreviewEvent` objects INSTEAD of the `log(...)` lines, so the diff
 * tree stays glyph-free. When absent, the `log(...)` fallback is used unchanged
 * so direct-call tests continue to pass.
 *
 * @param ts - backup timestamp namespace.
 * @param opts.dryRun - when `true`, collect `wouldPull` and log would-overwrite.
 * @param opts.onPreview - structured event sink used by computePreview.
 * @param opts.missing - What `forgetMissing` returned.
 */
export function remapPull(
  ts: string,
  opts: {
    dryRun?: boolean;
    onPreview?: (e: RemapPullPreviewEvent) => void;
    missing?: Manifest['files'];
  } = {},
): { unmapped: number; pulled: string[]; wouldPull: string[]; grownKept: number } {
  const dryRun = opts.dryRun === true;
  let unmapped = 0;
  const pulled: string[] = [];
  const wouldPull: string[] = [];
  let grownKept = 0;
  const kept: string[] = [];
  const repo = repoHome();
  const claude = claudeHome();
  const mapPath = join(repo, 'path-map.json');
  const repoProjects = join(repo, 'shared', 'projects');
  if (!existsSync(mapPath) || !existsSync(repoProjects)) {
    const text = 'no path-map or repo projects dir; skipping session remap';
    emitPreview(opts.onPreview, { kind: 'note', text }, text);
    return { unmapped: 0, pulled, wouldPull, grownKept: 0 };
  }

  const map = readPathMap(mapPath);
  const localProjects = join(claude, 'projects');
  if (!dryRun) mkdirSync(localProjects, { recursive: true });

  const dirs = new Map<string, string>();
  const looks = new Map<string, Look>();
  const linked: string[] = [];
  const known = knownFiles(readManifest(manifestPath()));
  const isGrown = (srcEntry: string, dstEntry: string): boolean => {
    const path = relative(repo, srcEntry).split(sep).join('/');
    return (
      isGrownEntry(srcEntry, dstEntry) && !isSuperseded(repo, path, dstEntry, known[dstEntry]?.blob)
    );
  };
  const compareWithHead = headReader(repo);
  let isComplete = false;
  try {
    for (const [logical, hosts] of Object.entries(map.projects)) {
      assertSafeLogical(logical);
      const localPath = hosts[HOST];
      if (!localPath || localPath === 'TBD') {
        unmapped++;
        continue;
      }
      // Guard the host VALUE, not just the logical KEY: encodePath only rewrites
      // separators, so a separator-free '..' or '.' survives and join() escapes
      // the projects dir (a '..' resolves dst to ~/.claude itself, which the
      // overlay would then write into). assertSafeLocalRoot rejects non-absolute and
      // unnormalized values, matching the extras-pull defense.
      assertSafeLocalRoot(localPath, logical);
      const src = join(repoProjects, logical);
      if (!existsSync(src)) continue;
      const dst = join(localProjects, encodePath(localPath));
      if (dryRun) {
        wouldPull.push(logical);
        keptClashes(src, dst);
        grownKept += listGrownLocally(src, dst, isGrown).size;
        emitPreview(
          opts.onPreview,
          { kind: 'overwrite', dst, src },
          `would overwrite: ${dst} (from ${src})`,
        );
        const mine = changedHere(
          keptHere(
            src,
            dst,
            attempt(() => ownCopies(src, compareWithHead), []),
          ),
        );
        if (mine.length > 0) {
          const text = `but keep ${fileCount(mine.length)} you changed here: ${nameList(mine)}`;
          emitPreview(opts.onPreview, { kind: 'note', text }, text);
        }
        continue;
      }
      const copies = ownCopies(src, compareWithHead);
      // Snapshot prior encoded-path-dir state BEFORE the overlay overwrites any
      // repo-tracked file (defense-in-depth; retain-merge means local-only
      // entries survive, so this backup is a safety net, not the primary guard).
      backupBeforeWrite(dst, ts);
      linked.push(...ownLinks(dst, src).map((rel) => join(dst, rel)));
      // Retain-merge overlay (never mirror-replace): local-only transcripts,
      // subagents/ dirs, and memory/ files absent from the repo survive the pull.
      overlaySessionDir(src, dst, kept, looks, isGrown, keptHere(src, dst, copies));
      pulled.push(logical);
      dirs.set(logical, dst);
    }
    isComplete = true;
  } finally {
    // Also after a failure: the projects before it have their files.
    if (!dryRun) recordPulled(repo, { dirs, looks, kept, linked, isComplete }, opts.missing);
  }
  return { unmapped, pulled, wouldPull, grownKept: grownKept + kept.length };
}

/**
 * Build the encoded-key to logical-name reverse map for the current host,
 * failing closed on any `path-map.json` shape that would silently lose session
 * data on push. Both failure modes `die()` (throw `NomadFatal`) before the
 * caller writes anything:
 *
 * - Encoded-path collision: two distinct host paths that `encodePath` maps to
 *   the same key (every `/` becomes `-`), which would clobber each other under
 *   one repo directory.
 * - Duplicate path: two logical names mapping to the same host path, where only
 *   one logical could be pushed and the other's `shared/projects/` copy would
 *   be orphaned.
 *
 * @param map - the parsed `path-map.json`
 * @returns reverse lookup from encoded local dir name to logical project name
 */
function buildReverseMap(map: PathMap): Map<string, string> {
  const reverse = new Map<string, string>();
  const encodedPaths = new Map<string, string>();
  for (const [logical, hosts] of Object.entries(map.projects)) {
    assertSafeLogical(logical);
    const p = hosts[HOST];
    if (!p || p === 'TBD') continue;
    const encoded = encodePath(p);
    const prior = encodedPaths.get(encoded);
    if (prior !== undefined) {
      if (prior !== p) {
        die(
          `encoded-path collision in path-map.json: "${prior}" and "${p}" both encode to` +
            ` "${encoded}" (encodePath replaces every / with -).` +
            ` Edit path-map.json so the two paths do not encode identically.` +
            ` Run nomad doctor for the full list of collisions.`,
        );
      }
      die(
        `duplicate path in path-map.json: logical names "${reverse.get(encoded)}" and "${logical}"` +
          ` both map to "${p}" for ${HOST}, so only one could be pushed and the other's` +
          ` shared/projects/ copy would be orphaned.` +
          ` Edit path-map.json so each host path maps to a single logical name.`,
      );
    }
    encodedPaths.set(encoded, p);
    reverse.set(encoded, logical);
  }
  return reverse;
}

/** Back up and write each project in turn; returns the names of those that staged anything. */
function writeProjects(projects: ProjectPush[], backup: (repoDst: string) => void): string[] {
  const staged: string[] = [];
  for (const p of projects) {
    backup(p.repoDst);
    if (p.write()) staged.push(p.logical);
  }
  return staged;
}

/** What `remapPush` did, or would do. */
type RemapPushResult = {
  unmapped: number;
  collisions: number;
  pushed: string[];
  wouldPush: string[];
  /** Absolute local paths that are not copied: the sync repo has a newer version, or they link to it. */
  withheld?: ReadonlySet<string>;
  /** Repo paths of what changed in the sync repo through such links (`changedBehind`). */
  linked?: readonly string[];
  /** Those that push deletes in the sync repo, as they are gone here. */
  removed?: ReadonlySet<string>;
  /** Make the new manifest say what really went out (`settleManifest`). */
  settle?: (next: Manifest, rewrites: Rewrites) => void;
  /** Remember what Redact changed when the push stops after it (`recordRedacted`). */
  recordRedacted?: (rewrites: Rewrites, ts: string) => void;
  /** Name the versions this machine's replace (`replacedReporter`). */
  reportReplaced?: (isSent: boolean) => void;
};

/**
 * Push: copy local path-encoded dirs back to repo under logical names.
 *
 * Returns `{ unmapped: N, collisions: M }` where `unmapped` is the count of
 * `~/.claude/projects/<dir>/` entries that have no path-map reverse-lookup
 * for this host. `collisions` is always `0` on the success path: any
 * `path-map.json` shape that would silently lose data (an encoded-path
 * collision between two distinct host paths, or two logical names mapping to
 * the same host path) makes `buildReverseMap` `die()` (throw `NomadFatal`) to
 * refuse the push before any `shared/projects/` content is written. Detection
 * runs during the reverse-map build, so it fires under `dryRun` too.
 *
 * `opts.dryRun` (default `false`): when `true`, collect `wouldPush` without
 * writing. Both modes decide every project first (`planProject`), so the two
 * lists agree and a refusal in any project stops the push before its first write.
 *
 * `opts.selection` (optional): a `ManifestDiff` from `diffManifest`. When
 * provided, only files in `selection.changed` are copied and only files in
 * `selection.deleted` are removed from the repo; unchanged files are left
 * untouched so their destination inode and mtime remain valid for git's
 * stat-cache. When absent (cold start or full rescan), or when a project's repo
 * path holds a symlink, a file where a directory goes, or a directory where a
 * file goes (`selectionNeedsMirror`), the entire project dir is copied again.
 * That removes a repo file only when `opts.deleted` names it, its local copy is
 * over the size cap, or git HEAD does not have it (a stopped push left it).
 * Other files only the repo has stay with HEAD's content (another machine may
 * have added them), and are counted in a log line when there is no record.
 * A project dir that is a link or a file refuses a full copy.
 * A memory folder that links to its own synced copy stays as it is on both sides (`ownLinks`).
 * A `shared/` or `shared/projects/` that is not a real directory refuses the
 * push (`assertPlainProjectsRoot`), in dry runs too.
 *
 * Returns `pushed` (logical names of projects that were copied, or changed in the
 * sync repo itself through a link, wet mode) and `wouldPush` (the same under `dryRun`) alongside the counts so cmdPush can render a
 * grouped tree. Both lists leave out a project the size cap leaves nothing to
 * stage. A fully copied project is listed when any file is copied or removed,
 * even if the bytes come out identical (git status decides what commits).
 * This function no longer logs per-project `pushed X -> Y` / `skip ... not in path-map` / `would push:` lines inline; the
 * `copyDirJsonlOnly` extension-skip log is a separate file-filter concern and
 * is preserved, as are the degenerate early-return `log(...)` lines.
 *
 * @param ts - backup timestamp namespace.
 * @param opts.dryRun - when `true`, collect `wouldPush` without mutating.
 * @param opts.selection - manifest delta; when absent the full dir is copied.
 * @param opts.deleted - local paths the old manifest has and this machine no
 *   longer has; taken from `selection` when there is one, `undefined` with no manifest.
 * @param opts.old - the old manifest, to tell what this machine sent itself.
 * @param opts.synced - what the other machines have; read when absent.
 */
export function remapPush(
  ts: string,
  opts: {
    dryRun?: boolean;
    selection?: ManifestDiff;
    deleted?: readonly string[];
    old?: Manifest | null;
    synced?: SyncedState;
  } = {},
): RemapPushResult {
  const dryRun = opts.dryRun === true;
  let unmapped = 0;
  const pushed: string[] = [];
  const wouldPush: string[] = [];
  const repo = repoHome();
  const claude = claudeHome();
  const mapPath = join(repo, 'path-map.json');
  if (!existsSync(mapPath)) {
    log('no path-map.json; skipping session export');
    return { unmapped: 0, collisions: 0, pushed, wouldPush };
  }

  const map = readPathMap(mapPath);
  const localProjects = join(claude, 'projects');
  const repoProjects = join(repo, 'shared', 'projects');

  const reverse = buildReverseMap(map);
  assertPlainProjectsRoot(repo);
  if (!existsSync(localProjects)) {
    if (!dryRun) clearStrayCopies(repoProjects, map);
    return { unmapped, collisions: 0, pushed, wouldPush };
  }

  const deleted = opts.selection?.deleted ?? opts.deleted;
  const synced = opts.synced ?? readSynced(repo);
  const theirs = openTheirs(synced, opts.old);
  try {
    const projects: ProjectPush[] = [];
    const links: string[] = [];
    const linked: string[] = [];
    const ctx: PushContext = {
      repo,
      map,
      selection: opts.selection,
      deleted,
      compareWithHead: headReader(repo),
      theirs,
      copyLocal: (from, to, leave) => copyDirJsonlOnly(from, to, undefined, leave),
    };
    for (const dir of readdirSync(localProjects)) {
      // Ignore staging dirs left by a copy interrupted before its rename swap;
      // they are not projects and a later remap of the real dir cleans them up.
      if (dir.endsWith(TMP_SUFFIX)) continue;
      const logical = reverse.get(dir);
      if (!logical) {
        unmapped++;
        continue;
      }
      const localDir = join(localProjects, dir);
      const repoDst = join(repoProjects, logical);
      const own = ownLinks(localDir, repoDst);
      links.push(...own.map((rel) => join(localDir, rel)));
      linked.push(...changedBehind(theirs, `shared/projects/${logical}`, own));
      // With a selection, skip logicals that have no changed or deleted files.
      if (skipForSelection(opts.selection, localDir)) continue;
      projects.push(planProject(logical, localDir, repoDst, ctx, own));
    }
    const edited = linked.map((path) => path.split('/')[2]);
    if (dryRun) {
      const staged = projects.filter((p) => p.wouldStage()).map((p) => p.logical);
      wouldPush.push(...new Set([...staged, ...edited]));
    } else {
      // Created only now, so a refused push leaves no empty shared/projects/ behind.
      mkdirSync(repoProjects, { recursive: true });
      clearStrayCopies(repoProjects, map);
      const staged = writeProjects(projects, (dst) => backupRepoWrite(dst, ts, repo));
      pushed.push(...new Set([...staged, ...edited]));
    }
    reportSessions(projects, deleted === undefined, dryRun);
    const reportReplaced = replacedReporter(repo, projects, dryRun);
    if (dryRun) reportReplaced(false);
    return {
      unmapped,
      collisions: 0,
      pushed,
      wouldPush,
      withheld: new Set([
        ...links,
        ...projects.flatMap((p) => [...p.judged.keep.keys()].map((rel) => join(p.localDir, rel))),
      ]),
      linked,
      removed: new Set(
        projects.flatMap((p) =>
          p.gone.filter((rel) => !p.judged.spared.has(rel)).map((rel) => join(p.localDir, rel)),
        ),
      ),
      settle: (next, rewrites) => settleManifest(next, projects, theirs, rewrites),
      recordRedacted: (rewrites, at) => recordRedacted(projects, theirs, rewrites, at),
      reportReplaced,
    };
  } finally {
    closeTheirs(theirs);
  }
}

/**
 * When a project is the home folder, `shared/extras/<logical>/.claude` holds a second copy of what
 * nomad keeps in `shared/<name>`. Older versions pull that copy and send it back, so an outdated one
 * would undo changes. This module makes it follow `shared/<name>`.
 */

import { lstatSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import { allSharedLinks, type PathMap } from '../../core/config.ts';
import { lexists } from '../../core/fs-presence.ts';
import { gitCaptureRaw } from '../../core/utils.ts';
import { claudeExtraRoot, eachExtrasTarget, loadValidatedExtras } from '../../sync/extras/core.ts';
import { pruneEmptyDirs } from '../../sync/remap.mirror.ts';
import { obstruction } from '../../sync/remap.selective.ts';
import { listFiles } from '../../sync/remap.size.ts';
import { isRootSkillExcluded } from '../../sync/skills-sync.ts';
import { isStarterContent, isStarterUpstream } from '../../sync/starter-content.ts';
import { copyEntry } from '../../sync/synced-apply.ts';
import { backUp, isSameContent } from '../../sync/synced-clean.ts';
import { blobsEver } from '../../sync/synced-history.ts';
import { recordKey, upstreamFiles, type SyncedRoot } from '../../sync/synced-roots.ts';
import { orStop, type SyncedState } from '../../sync/synced-state.ts';
import { readPushStatus } from '../held-files.ts';

/** What this push commits under `folder`, as paths below it that start with `/`. */
function committed(repo: string, folder: string, held: ReadonlySet<string>): string[] {
  const list = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', folder];
  const out = orStop(repo, () => gitCaptureRaw(['--literal-pathspecs', ...list], repo));
  // Git still lists the old files of a folder that is a link now, and the link may lead anywhere.
  const isThere = (path: string): boolean =>
    lexists(join(repo, path)) && obstruction(join(repo, 'shared'), join(repo, path)) === undefined;
  return out
    .split('\0')
    .filter((path) => path !== '' && isThere(path) && !held.has(path))
    .map((path) => path.slice(folder.length));
}

/**
 * Bring the copy of one name in `root` to what `shared/<name>` has now. A file whose content
 * `shared/<name>` never had stays: a machine where the project is an ordinary folder changed it.
 */
function followOne(
  root: SyncedRoot,
  name: string,
  state: SyncedState,
  held: Set<string>,
  ts: string,
): void {
  const { repo } = state;
  const [from, to] = [`shared/${name}`, `${root.repo}/${name}`];
  const [source, target] = [join(repo, from), join(repo, to)];
  // Nobody shared this name yet, so the copy may have the only version of the user's own files.
  const isUnused = isStarterUpstream(name, state);
  if (isUnused && (!lexists(source) || isStarterContent(source))) return;
  const st = lstatSync(target, { throwIfNoEntry: false });
  // Shared folders are links on macOS and Linux, so there the copy can be one, or is not made here.
  if (st?.isSymbolicLink()) return;
  if (st === undefined && name !== 'skills' && process.platform !== 'win32') return;
  // Skills that nomad does not sync by itself are only in the copy.
  const isOther = (rest: string): boolean =>
    root.isExcluded(`${name}${rest}`.replaceAll('/', sep)) ||
    (name === 'skills' && isRootSkillExcluded(rest.slice(1).split('/')[0]));
  const here = new Set(committed(repo, from, held).filter((rest) => !isOther(rest)));
  const copied = new Set(
    listFiles(target)
      .map((rel) => (rel === '' ? '' : `/${rel.split(sep).join('/')}`))
      .filter((rest) => !isOther(rest)),
  );
  const extra = [...copied].filter((rest) => !here.has(rest));
  const changed = [...here].filter(
    (rest) => !copied.has(rest) || !isSameContent(join(repo, from + rest), join(repo, to + rest)),
  );
  const known = [...extra, ...changed].filter((rest) => state.theirs.has(to + rest));
  const paths = known.map((rest) => from + rest);
  const ever = new Set(
    paths.length > 0 ? blobsEver(repo, '@{u}', paths, from).map((pair) => pair.join(' ')) : [],
  );
  // What the copy had before `nomad adopt` was never in `shared/<name>`, but this machine had it.
  const wasHere = (rest: string): boolean => {
    const abs = join(root.local, `${name}${rest}`);
    const entry = state.record?.[recordKey({ repoPath: to + rest, abs })];
    return entry?.hash === state.theirs.get(to + rest) && entry?.mine === undefined;
  };
  const foreign = new Set(
    known.filter(
      (rest) =>
        !ever.has(`${from}${rest} ${state.theirs.get(to + rest)!.split(' ')[1]}`) &&
        !(isUnused && wasHere(rest)),
    ),
  );
  const old = extra.filter((rest) => !foreign.has(rest));
  const next = changed.filter((rest) => !foreign.has(rest));
  for (const rest of [...old, ...next.filter((r) => copied.has(r))])
    backUp(join(repo, to + rest), ts, repo);
  for (const rest of old) rmSync(join(repo, to + rest));
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(target);
  for (const rest of next) {
    const dst = join(repo, to + rest);
    if (obstruction(join(repo, root.repo), dst) === undefined) {
      copyEntry(join(repo, from + rest), join(repo, root.repo), dst);
    }
  }
}

/**
 * Update the second copies in the sync repo folder. Call it once `shared/` is as this push commits
 * it, and before anything looks at the repo's status.
 *
 * @param map - Parsed `path-map.json`.
 * @param ts - Backup timestamp; a file is saved under it before it is replaced or removed.
 */
export function updateHomeCopies(map: PathMap | null, state: SyncedState, ts: string): void {
  const extras = map === null ? null : loadValidatedExtras({});
  if (extras === null) return;
  const roots = [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })]
    .filter((t) => t.dirname === '.claude')
    .map((t) => claudeExtraRoot(t.logical, t.localRoot, extras.map))
    .filter((root) => root.isOwned('skills'));
  if (roots.length === 0) return;
  const held = new Set(readPushStatus(state.repo).paths);
  const names = ['skills', ...allSharedLinks(extras.map, { quiet: true })];
  for (const root of roots) {
    // Stops at a link in place of a folder above the copy.
    upstreamFiles(root, state);
    for (const name of names) followOne(root, name, state, held, ts);
  }
}

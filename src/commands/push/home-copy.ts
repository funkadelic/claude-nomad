/**
 * When a project is the home folder, `shared/extras/<logical>/.claude` holds a second copy of what
 * nomad keeps in `shared/<name>`. Older versions pull that copy and send it back, so an outdated one
 * would undo changes. This module makes it follow `shared/<name>`.
 */

import { lstatSync, rmSync } from 'node:fs';
import { join, sep } from 'node:path';

import { allSharedLinks, type PathMap } from '../../core/config.ts';
import { lexists } from '../../core/fs-presence.ts';
import { backUp } from '../../core/utils.fs.ts';
import { gitCaptureRaw } from '../../core/utils.ts';
import { claudeExtraRoot, eachExtrasTarget, loadValidatedExtras } from '../../sync/extras/core.ts';
import { pruneEmptyDirs } from '../../sync/remap.mirror.ts';
import { obstruction } from '../../sync/remap.selective.ts';
import { listFiles } from '../../sync/remap.size.ts';
import { isRootSkillExcluded } from '../../sync/skills-sync.ts';
import { isStarterContent, isStarterUpstream } from '../../sync/starter-content.ts';
import { copyEntry } from '../../sync/synced-apply.ts';
import { isSameContent } from '../../sync/synced-clean.ts';
import { blobsEver } from '../../sync/synced-history.ts';
import { recordKey, upstreamFiles, type SyncedRoot } from '../../sync/synced-roots.ts';
import { orStop, type SyncedState } from '../../sync/synced-state.ts';
import { readPushStatus } from '../held-files.ts';

/**
 * What the copies are compared with. `pending` has, by repo path, the files a dry run staged
 * elsewhere, and is empty in a real push.
 */
type View = {
  state: SyncedState;
  held: ReadonlySet<string>;
  pending: ReadonlyMap<string, string>;
};

/** The pending files of `folder`, as paths below it that start with `/`. */
const pendingIn = ({ pending }: View, folder: string): string[] =>
  [...pending.keys()]
    .filter((path) => path === folder || path.startsWith(`${folder}/`))
    .map((path) => path.slice(folder.length));

/** What this push commits under `folder`, as paths below it that start with `/`. */
function committed(view: View, folder: string): string[] {
  const { repo } = view.state;
  const list = ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', folder];
  const out = orStop(repo, () => gitCaptureRaw(['--literal-pathspecs', ...list], repo));
  // Git still lists the old files of a folder that is a link now, and the link may lead anywhere.
  const isThere = (path: string): boolean =>
    lexists(join(repo, path)) && obstruction(join(repo, 'shared'), join(repo, path)) === undefined;
  return out
    .split('\0')
    .filter((path) => path !== '' && isThere(path) && !view.held.has(path))
    .map((path) => path.slice(folder.length))
    .concat(pendingIn(view, folder));
}

/** What brings the copy of one name up to date, as paths below it that start with `/`. */
type Changes = { remove: string[]; copy: string[]; replaced: string[] };

/**
 * Compare the copy of one name in `root` with what `shared/<name>` has now. An upstream file whose
 * content `shared/<name>` never had stays: a machine where the project is an ordinary folder
 * changed it. `undefined` when there is no copy to update.
 */
function changesOf(root: SyncedRoot, name: string, view: View): Changes | undefined {
  const { state } = view;
  const { repo } = state;
  const [from, to] = [`shared/${name}`, `${root.repo}/${name}`];
  const [source, target] = [join(repo, from), join(repo, to)];
  const fileAt = (path: string): string => view.pending.get(path) ?? join(repo, path);
  // Nobody shared this name yet, so the copy may have the only version of the user's own files.
  const isUnused = isStarterUpstream(name, state);
  const isStarter = !lexists(source) || isStarterContent(source);
  if (isUnused && isStarter && pendingIn(view, from).length === 0) return undefined;
  const st = lstatSync(target, { throwIfNoEntry: false });
  // Shared folders are links on macOS and Linux, so there the copy can be one, or is not made here.
  if (st?.isSymbolicLink()) return undefined;
  const isMissing = st === undefined && pendingIn(view, to).length === 0;
  if (isMissing && name !== 'skills' && process.platform !== 'win32') return undefined;
  // Skills that nomad does not sync by itself are only in the copy.
  const isOther = (rest: string): boolean =>
    root.isExcluded(`${name}${rest}`.replaceAll('/', sep)) ||
    (name === 'skills' && isRootSkillExcluded(rest.slice(1).split('/')[0]));
  const here = new Set(committed(view, from).filter((rest) => !isOther(rest)));
  const copied = new Set(
    listFiles(target)
      .map((rel) => (rel === '' ? '' : `/${rel.split(sep).join('/')}`))
      .concat(pendingIn(view, to))
      .filter((rest) => !isOther(rest)),
  );
  const extra = [...copied].filter((rest) => !here.has(rest));
  const changed = [...here].filter(
    (rest) => !copied.has(rest) || !isSameContent(fileAt(from + rest), fileAt(to + rest)),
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
  const remove = extra.filter((rest) => !foreign.has(rest));
  const staying = [...copied].filter((rest) => !remove.includes(rest));
  const isInTheWay = (path: string, rest: string): boolean =>
    path.startsWith(`${rest}/`) || rest.startsWith(`${path}/`);
  const copy = changed.filter(
    (rest) => !foreign.has(rest) && !staying.some((path) => isInTheWay(path, rest)),
  );
  return {
    remove,
    copy,
    replaced: copy.filter((rest) => copied.has(rest)),
  };
}

/** Bring the copy of one name in `root` to what `shared/<name>` has now. */
function followOne(root: SyncedRoot, name: string, view: View, ts: string): void {
  const { repo } = view.state;
  const [source, target] = [join(repo, `shared/${name}`), join(repo, `${root.repo}/${name}`)];
  const changes = changesOf(root, name, view);
  if (changes === undefined) return;
  for (const rest of [...changes.remove, ...changes.replaced]) backUp(target + rest, ts, repo);
  for (const rest of changes.remove) rmSync(target + rest);
  if (lstatSync(target, { throwIfNoEntry: false })?.isDirectory()) pruneEmptyDirs(target);
  for (const rest of changes.copy) {
    copyEntry(source + rest, join(repo, root.repo), target + rest);
  }
}

/** The copies to update: each project whose `.claude` is `~/.claude`, with every shared name. */
function homeCopies(map: PathMap | null, state: SyncedState): { root: SyncedRoot; name: string }[] {
  const extras = map === null ? null : loadValidatedExtras({});
  if (extras === null) return [];
  const names = ['skills', ...allSharedLinks(extras.map, { quiet: true })];
  const roots = [...eachExtrasTarget(extras, { unmapped: 0, skipped: 0 })]
    .filter((t) => t.dirname === '.claude')
    .map((t) => claudeExtraRoot(t.logical, t.localRoot, extras.map))
    .filter((root) => root.isOwned('skills'));
  // Stops at a link in place of a folder above the copy.
  for (const root of roots) upstreamFiles(root, state);
  return roots.flatMap((root) => names.map((name) => ({ root, name })));
}

/**
 * Update the second copies in the sync repo folder. Call it once `shared/` is as this push commits
 * it, and before anything looks at the repo's status.
 *
 * @param map - Parsed `path-map.json`.
 * @param ts - Backup timestamp; a file is saved under it before it is replaced or removed.
 */
export function updateHomeCopies(map: PathMap | null, state: SyncedState, ts: string): void {
  const copies = homeCopies(map, state);
  if (copies.length === 0) return;
  const view = { state, held: new Set(readPushStatus(state.repo).paths), pending: new Map() };
  for (const { root, name } of copies) followOne(root, name, view, ts);
}

/**
 * For a dry run: do in the throwaway tree `tmpRoot` what `updateHomeCopies` would do in the sync
 * repo. Call it once `tmpRoot` has every other file push would send. Returns how many it added.
 *
 * @param taken - Staged files that push would take out first, by repo path.
 */
export function stageHomeCopies(
  map: PathMap,
  state: SyncedState,
  tmpRoot: string,
  taken: ReadonlySet<string> = new Set(),
): number {
  const copies = homeCopies(map, state);
  if (copies.length === 0) return 0;
  const pending = new Map(
    listFiles(tmpRoot).map((rel) => [rel.split(sep).join('/'), join(tmpRoot, rel)]),
  );
  const view = { state, held: new Set([...readPushStatus(state.repo).paths, ...taken]), pending };
  let staged = 0;
  for (const { root, name } of copies) {
    const { remove, copy } = changesOf(root, name, view) ?? { remove: [], copy: [] };
    const target = `${root.repo}/${name}`;
    for (const rest of remove) rmSync(join(tmpRoot, target + rest), { force: true });
    for (const rest of copy) {
      const path = `shared/${name}${rest}`;
      const src = pending.get(path) ?? join(state.repo, path);
      copyEntry(src, join(tmpRoot, root.repo), join(tmpRoot, target + rest));
    }
    staged += copy.length;
  }
  return staged;
}

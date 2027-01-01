/**
 * What a pull must leave alone in one synced folder: files a local `.gitignore` hides, and the
 * `.gitignore` files themselves while another machine's version would stop hiding such a file.
 * `planPrivate` adds the `keptEdits`.
 */

import { lstatSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { die } from '../core/utils.ts';
import { type KeptPaths } from './extras/collision.ts';
import { parentsOf } from './remap.mirror.ts';
import { obstruction } from './remap.selective.ts';
import { isOneFile, looseKey } from './remap.head.ts';
import { listFiles } from './remap.size.ts';
import { blockedBy, noteBlocked, unsentFiles } from './synced-blocked.ts';
import { localFiles, repoPathOf, treeFiles, type SyncedRoot } from './synced-roots.ts';
import { rename, respelledFolders } from './synced-spelling.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';
import { hiddenBy } from './synced-ignore.ts';
import { findLost, hiddenWith, ignoreIn, type Lost } from './synced-lost.ts';
import { escapeUnsafe } from './settings-classify.ts';

/** The private files of one synced folder, as relative paths. */
export type Private = {
  files: Set<string>;
  /** `false` when git could not answer; `files` then holds every file that may be private. */
  isSure: boolean;
  /** What missing `.gitignore` files mean here. The pull puts some of them back. */
  lost: Lost;
};

/** What a pull keeps in one synced folder. */
export type Kept = {
  files: Set<string>;
  /** How many private files each kept `.gitignore` hides, by its relative path. */
  ignores: Map<string, number>;
  isSure: boolean;
};

const isIgnoreFile = (rel: string): boolean => basename(rel) === '.gitignore';

/**
 * The local files that the folder's own `.gitignore` files hide, unless the sync repo has the same.
 * A missing `.gitignore` counts as if it was here.
 * Never-sync names count too, except at the top level, where a pull never touches them.
 */
export function findPrivate(root: SyncedRoot, state: SyncedState): Private {
  const theirs = treeFiles(root, state).filter((rel) => !root.isExcluded(rel));
  const isRootExcluded = (rel: string): boolean => !rel.includes(sep) && root.isExcluded(rel);
  const local = localFiles({ ...root, isExcluded: isRootExcluded }, state, theirs);
  const lost = findLost(root, state);
  const ignores = new Set([...local, ...lost.rules.keys()].filter(isIgnoreFile).map(looseKey));
  const beside = [...local].filter((rel) =>
    parentsOf(looseKey(rel)).some((dir) => ignores.has(ignoreIn(dir))),
  );
  const inGit = beside
    .map((rel) => ({ rel, repoPath: repoPathOf(root, rel), abs: join(root.local, rel) }))
    .map((f) => ({ ...f, wanted: [state.theirs.get(f.repoPath)] }))
    .filter((f) => f.wanted[0] !== undefined);
  const ids = idsOnDisk(state, inGit);
  const shared = new Set(inGit.filter((f, i) => ids[i].includes(f.wanted[0]!)).map((f) => f.rel));
  const mayBe = beside.filter((rel) => !shared.has(rel));
  if (mayBe.length === 0) return { files: new Set(), isSure: true, lost };
  const isAnswered = !state.isFailed && lost.isSure;
  const files = isAnswered ? hiddenWith(root, state, lost.texts, mayBe) : undefined;
  if (files !== undefined) {
    const names = new Set([...lost.files].map(looseKey));
    const freed = mayBe.filter((rel) => names.has(looseKey(rel)));
    return { files: new Set([...files, ...freed]), isSure: true, lost };
  }
  // A file the sync repo has is most likely a shared one, and the pull saves a copy.
  const synced = new Set(inGit.map((f) => f.rel));
  return {
    files: new Set(mayBe.filter((rel) => !synced.has(rel))),
    isSure: false,
    lost,
  };
}

/** Text of `rel` in `base`; git reads no rules from a missing `.gitignore`, a link or a folder. */
function rulesAt(base: string, rel: string): string | undefined {
  const path = join(base, rel);
  if (obstruction(base, path) !== undefined) return undefined;
  if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return undefined;
  return readFileSync(path, 'latin1');
}

/**
 * Tells whether a `.gitignore` in the sync repo folder is no incoming one: a stopped push left it, or
 * the native Windows mirror copied it there. That is so if the upstream commit has none, or another
 * one that is here already. Never so when that commit was not read.
 */
function leftoverIn(root: SyncedRoot, state: SyncedState): (rel: string) => boolean {
  const base = join(state.repo, root.repo);
  const theirs = treeFiles(root, state).filter(isIgnoreFile);
  return (rel) => {
    if (state.isFailed || !lexists(join(base, rel))) return false;
    // Behind a link it belongs to another folder, and a folder has no rules. The copy step puts either
    // one here, in place of the `.gitignore`.
    if (obstruction(base, join(base, rel)) !== undefined) return false;
    // A disk that ignores case has one file for two spellings.
    const there = theirs.find(
      (name) => looseKey(name) === looseKey(rel) && isOneFile(join(base, name), join(base, rel)),
    );
    if (there === undefined) return true;
    if (rulesAt(root.local, rel) === undefined) return false;
    const repoPath = repoPathOf(root, there);
    const wanted = [state.theirs.get(repoPath)!];
    const places = [join(root.local, rel), join(base, rel)];
    const [here, inFolder] = idsOnDisk(
      state,
      places.map((abs) => ({ abs, repoPath, wanted })),
    );
    return here.includes(wanted[0]) && !inFolder.includes(wanted[0]);
  };
}

/** The `.gitignore` texts above `files`: as they are here, and as the pull would leave them. */
function rulesAbove(
  root: SyncedRoot,
  state: SyncedState,
  files: string[],
  lost: ReadonlyMap<string, string>,
  stays: (rel: string, incoming: string | undefined) => boolean,
): { now: Map<string, string | undefined>; next: Map<string, string | undefined> } {
  const now = new Map<string, string | undefined>();
  const next = new Map<string, string | undefined>();
  const isLeftover = leftoverIn(root, state);
  for (const dir of new Set(files.flatMap(parentsOf))) {
    const rel = ignoreIn(dir);
    const incoming = isLeftover(rel) ? undefined : rulesAt(join(state.repo, root.repo), rel);
    now.set(rel, lost.get(rel) ?? rulesAt(root.local, rel));
    next.set(rel, stays(rel, incoming) ? now.get(rel) : incoming);
  }
  return { now, next };
}

/**
 * Decide what a pull keeps in one synced folder, writing nothing there. Every other incoming
 * `.gitignore` is applied. Call it after the rebase and before the first copy.
 *
 * @param isRemoved - Whether the pull would remove a local file the sync repo lacks.
 * @param priv - The private files, when the caller already has them.
 */
export function planKept(
  root: SyncedRoot,
  state: SyncedState,
  isRemoved: (rel: string) => boolean,
  priv: Private = findPrivate(root, state),
): Kept {
  // A never-sync name is never sent, so no rule has to hide it.
  const open = [...priv.files].filter((rel) => !root.isExcluded(rel));
  const { now, next } = rulesAbove(
    root,
    state,
    open,
    priv.lost.texts,
    (rel, incoming) =>
      priv.files.has(rel) ||
      state.keptEdits.has(join(root.local, rel)) ||
      (incoming === undefined && !isRemoved(rel)),
  );
  const incoming = new Map([...next].filter(([rel, text]) => text !== now.get(rel)));
  const ignores = new Map<string, number>();
  if (incoming.size === 0) return { ...priv, ignores };
  const before = priv.isSure ? hiddenBy(state, now, open) : undefined;
  // One that only a missing `.gitignore` hid stays anyway, until another version takes its place.
  const isUnguarded = (rel: string): boolean =>
    before?.has(rel) === false &&
    !parentsOf(rel).some((dir) => {
      const rule = ignoreIn(dir);
      return priv.lost.rules.has(rule) && next.get(rule) !== undefined;
    });
  /** How many private files the rules in `next` would no longer hide. */
  const countShown = (): number => {
    const hidden = priv.isSure ? hiddenBy(state, next, open) : undefined;
    return open.filter((rel) => hidden?.has(rel) !== true && !isUnguarded(rel)).length;
  };
  if (countShown() === 0) return { ...priv, ignores };
  // Go back to the old rules, then take each incoming file that shows nothing. A rule can move from
  // one file to another, so taking one can make the next one safe: go round until nothing changes.
  for (const rel of incoming.keys()) next.set(rel, now.get(rel));
  let left: number;
  do {
    left = incoming.size;
    for (const [rel, text] of incoming) {
      next.set(rel, text);
      const shown = countShown();
      if (shown === 0) {
        incoming.delete(rel);
        ignores.delete(rel);
      } else {
        next.set(rel, now.get(rel));
        ignores.set(rel, shown);
      }
    }
  } while (incoming.size < left);
  return { ...priv, ignores };
}

/** `kept` in the form the copy steps take. */
export function keptPaths(kept: Kept): KeptPaths {
  const files = new Set([...kept.files, ...kept.ignores.keys()]);
  return { files, dirs: new Set([...files].flatMap(parentsOf)) };
}

/** Remember what one folder kept, for `reportPull`. */
export function noteKept(root: SyncedRoot, state: SyncedState, kept: Kept): void {
  if (!kept.isSure) {
    state.unsure.add(root.local);
    return;
  }
  for (const [rel, count] of kept.ignores) state.keptIgnores.set(join(root.local, rel), count);
}

/**
 * Plan what a pull keeps in one synced folder, and remember it for `reportPull`. Stops the pull when
 * a file cannot be read: it could then replace a private file.
 */
export function keepPrivate(...args: Parameters<typeof planPrivate>): KeptPaths {
  try {
    return planPrivate(...args);
  } catch (err) {
    return die(
      `could not tell which files in ${escapeUnsafe(args[0].local)} are private (${escapeUnsafe(errorText(err))}). Fix that, then pull again.`,
    );
  }
}

/** `keepPrivate` for a caller that handles the errors itself, by skipping the folder. */
export function planPrivate(
  root: SyncedRoot,
  state: SyncedState,
  isRemoved: (rel: string) => boolean = () => true,
): KeptPaths {
  // The copy step leaves these as they are here. What upstream deleted goes later, in `removeGone`.
  const isLeftover = leftoverIn(root, state);
  const isLeft = (rel: string): boolean => isIgnoreFile(rel) && isLeftover(rel);
  const base = join(state.repo, root.repo);
  const left = listFiles(base).filter(isLeft);
  // The copy step puts a link or a folder in place of a file also in a skill it removes nothing from.
  const isReplaced = (rel: string): boolean =>
    [undefined, join(base, rel)].includes(obstruction(base, join(base, rel))) &&
    lexists(join(base, rel));
  const kept = planKept(
    root,
    state,
    (rel) => !isLeftover(rel) && (isReplaced(rel) || isRemoved(rel)),
  );
  noteKept(root, state, kept);
  const blockAt = blockedBy(root, state);
  const own = [...kept.files, ...left, ...unsentFiles(root, blockAt, isRemoved)];
  const { files } = keptPaths({ ...kept, files: new Set(own) });
  const edits = [...state.keptEdits.keys()]
    .filter((abs) => abs.startsWith(root.local + sep))
    .map((abs) => relative(root.local, abs));
  const { files: all, dirs } = keptPaths({ ...kept, files: new Set([...own, ...edits]) });
  if (all.size === 0) return { files, dirs };
  const theirs = new Set(treeFiles(root, state).map(looseKey));
  // The pull leaves the kept files here, and in a skill it removes nothing from what the sync repo lacks.
  const isLeftHere = (rel: string): boolean =>
    all.has(rel) || (!isRemoved(rel) && !theirs.has(looseKey(rel)));
  const isHidden = (rel: string): boolean => kept.isSure && kept.files.has(rel);
  noteBlocked(root, state, blockAt, files, (rel) => isLeftHere(rel) && !isHidden(rel));
  // The copy step goes by the sync repo's spelling, which on a disk that ignores case may differ.
  const respelled = respelledFolders(root, all, treeFiles(root, state));
  const names = new Map([...respelled].map(([there, here]) => [here, there]));
  const both = (paths: ReadonlySet<string>): Set<string> =>
    new Set([...paths, ...[...paths].map((path) => rename(path, names))]);
  return { files: both(all), dirs: both(dirs) };
}

/**
 * `keepPrivate` for a preview or a comparison, which must not fail on a folder it cannot read. The
 * real pull stops or skips there, so nothing is claimed about it.
 */
export function previewPrivate(...args: Parameters<typeof keepPrivate>): KeptPaths {
  try {
    return keepPrivate(...args);
  } catch {
    return keptPaths({ files: new Set(), ignores: new Map(), isSure: true });
  }
}

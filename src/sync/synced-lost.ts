/**
 * Finds synced `.gitignore` files that are missing in the skills or in a project's `.claude`. One can be
 * lost with its folder, so it does not count as deleted, and the files it hid stay private.
 */

import { rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { errorText } from '../core/error-text.ts';
import { lexists } from '../core/fs-presence.ts';
import { renameAtomicRetry } from '../core/utils.fs.ts';
import { die, gitCaptureBuffer, log } from '../core/utils.ts';
import { temporaryFor } from './extras/collision.ts';
import type { ManifestEntry } from './manifest.ts';
import { parentsOf } from './remap.mirror.ts';
import { listFiles } from './remap.size.ts';
import { escapeUnsafe } from './settings-classify.ts';
import { hiddenBy, ignoredIn, rulesOnDisk, upstreamRules } from './synced-ignore.ts';
import { ABSENT } from './synced-decide.ts';
import {
  folderKey,
  hasRealFolder,
  recordKey,
  repoPathOf,
  treeFiles,
  type SyncedRoot,
} from './synced-roots.ts';
import { fileCount, nameList } from './synced-report.ts';
import { entriesOf, rename, respelledFolders } from './synced-spelling.ts';
import { idsOnDisk, type SyncedState } from './synced-state.ts';

/** One missing `.gitignore`. */
type Missing = {
  /** Its text at the last sync here, or else in the upstream commit. As latin1, so that no byte is lost. */
  text: string;
  /** Whether git does not have the version that was here, so that `text` hides everything. */
  isUnknown: boolean;
  key: string;
  /** What the record keeps of it. As `linked`, so that its absence is no deletion. */
  entry: ManifestEntry;
};

/** What the missing `.gitignore` files of one folder mean for its files. All paths are relative. */
export type Lost = {
  /** Every missing one in a folder that still has files. */
  rules: ReadonlyMap<string, Missing>;
  /** The local files that nothing hides now, but those do. All below them when git cannot tell. */
  files: ReadonlySet<string>;
  isSure: boolean;
  /** Texts of those above `files`, without any that would show a file another one here hides. */
  texts: ReadonlyMap<string, string>;
};

/** Relative path of the `.gitignore` in `dir`. */
export const ignoreIn = (dir: string): string => join(dir, '.gitignore');

/** The `.gitignore` files above `files`. */
const rulesAbove = (files: string[]): Set<string> =>
  new Set(files.flatMap(parentsOf).map(ignoreIn));

/** Text of a `.gitignore` as the record has it for this machine, `undefined` when that is not known. */
export function recordedRules(repo: string, entry: ManifestEntry | undefined): Buffer | undefined {
  // `mine` is set where a pull left another version here. Git reads no rules from a link.
  const [, blob] = /^100\d{3} ([\da-f]{40,64})$/.exec(String(entry?.mine ?? entry?.hash)) ?? [];
  if (blob === undefined) return undefined;
  try {
    return gitCaptureBuffer(['cat-file', 'blob', blob], repo);
  } catch {
    // A version that was never in the sync repo.
    return undefined;
  }
}

/** The missing `.gitignore` files that were synced here, in folders that still have one of `local`. */
function missingRules(root: SyncedRoot, state: SyncedState, local: string[]): Map<string, Missing> {
  const above = rulesAbove(local);
  const isMissing = (rel: string): boolean => above.has(rel) && !lexists(join(root.local, rel));
  const found = new Map<string, Missing>();
  const add = (rel: string, repoPath: string, old?: ManifestEntry): void => {
    const theirs = state.theirs.get(repoPath);
    const bytes = recordedRules(state.repo, old);
    // Such as one of this machine alone, which a pull kept. Git reads no rules from a link.
    const isUnknown = bytes === undefined && String(old?.mine ?? old?.hash).startsWith('100');
    const entry = { size: 0, mtime: 0, hash: theirs ?? ABSENT, linked: true as const };
    found.set(rel, {
      text: isUnknown ? '*' : ((bytes ?? upstreamRules(state, repoPath))?.toString('latin1') ?? ''),
      isUnknown,
      key: recordKey({ repoPath, abs: join(root.local, rel) }),
      entry: { ...entry, mine: old?.mine ?? old?.hash ?? theirs },
    });
  };
  // By the local path alone, for a renamed project.
  for (const [key, entry] of Object.entries(state.record ?? {})) {
    const rel = key.endsWith('.gitignore') ? relative(root.local, key.split('\0')[1]) : '';
    if (isMissing(rel)) add(rel, repoPathOf(root, rel), entry);
  }
  // Without a record, nobody can tell whether the ones the sync repo has were here.
  const hasRecord = state.record?.[folderKey(root)] !== undefined;
  const upstream = treeFiles(root, state);
  const respelled = respelledFolders(root, local, upstream);
  const entryFor = entriesOf(root, state);
  for (const there of upstream) {
    const rel = rename(there, respelled);
    if (!isMissing(rel)) continue;
    const repoPath = repoPathOf(root, there);
    const { hash, mine } = entryFor({ repoPath, abs: join(root.local, rel) });
    // A renamed project has its entry under the old repo path.
    const own =
      typeof hash === 'string' ? ({ hash, mine } as ManifestEntry) : found.get(rel)?.entry;
    if (own !== undefined || !hasRecord) add(rel, repoPath, own);
  }
  return found;
}

/** Whether nobody edited a file here: it is as the sync repo has it, or had it at the last sync. */
function isUnedited(root: SyncedRoot, state: SyncedState, rel: string): boolean {
  const at = { abs: join(root.local, rel), repoPath: repoPathOf(root, rel) };
  const entry = state.record?.[recordKey(at)];
  const wanted = [state.theirs.get(at.repoPath), entry?.mine ?? entry?.hash];
  if (wanted[0] === undefined) return false;
  return idsOnDisk(state, [{ ...at, wanted }])[0].some((id) => wanted.includes(id));
}

/**
 * Which of `files` the rules here hide together with `others`, or `undefined` when git cannot tell.
 *
 * @param others - Texts of `.gitignore` files that are missing here, by relative path.
 */
export function hiddenWith(
  root: SyncedRoot,
  state: SyncedState,
  others: ReadonlyMap<string, string>,
  files: string[],
): Set<string> | undefined {
  if (others.size === 0) return ignoredIn(state.repo, root.local, files, true);
  const textAt = (rel: string): string | undefined =>
    others.get(rel) ?? rulesOnDisk(join(root.local, rel))?.toString('latin1');
  return hiddenBy(state, new Map([...rulesAbove(files)].map((rel) => [rel, textAt(rel)])), files);
}

/** Find what the missing `.gitignore` files of one folder hid. They only ever hide more files. */
export function findLost(root: SyncedRoot, state: SyncedState): Lost {
  const isUsed = root.skills !== undefined && hasRealFolder(root);
  const local = isUsed ? listFiles(root.local, root.isExcluded) : [];
  const rules = missingRules(root, state, local);
  if (rules.size === 0) return { rules, files: new Set(), isSure: true, texts: new Map() };
  const texts = new Map([...rules].map(([rel, { text }]) => [rel, text]));
  const beside = local.filter((rel) => [...rulesAbove([rel])].some((rule) => rules.has(rule)));
  const now = ignoredIn(state.repo, root.local, beside, true);
  const all = hiddenWith(root, state, texts, beside);
  if (now === undefined || all === undefined) {
    return { rules, files: new Set(beside), isSure: false, texts: new Map() };
  }
  const files = beside.filter(
    (rel) => all.has(rel) && !now.has(rel) && !isUnedited(root, state, rel),
  );
  const needed = rulesAbove(files);
  const clashing = rulesAbove([...now].filter((rel) => !all.has(rel)));
  for (const [rel, { isUnknown }] of rules) {
    if (!needed.has(rel) || clashing.has(rel) || isUnknown) texts.delete(rel);
  }
  return { rules, files: new Set(files), isSure: true, texts };
}

/** Record entries that keep the missing ones known: another than the sync repo's only while it hides files. */
export function lostEntries(root: SyncedRoot, state: SyncedState): Record<string, ManifestEntry> {
  const { rules, files } = findLost(root, state);
  const needed = rulesAbove([...files]);
  const kept = [...rules].filter(([rel, { entry }]) => entry.hash !== ABSENT || needed.has(rel));
  return Object.fromEntries(kept.map(([, { key, entry }]) => [key, entry]));
}

/** Write a missing `.gitignore`, whole or not at all. Returns `false` when there is one by now. */
function putBack(abs: string, text: string): boolean {
  const tmp = temporaryFor(abs);
  try {
    writeFileSync(tmp, text, { encoding: 'latin1', flag: 'wx' });
    if (lexists(abs)) return false;
    renameAtomicRetry(tmp, abs);
    return true;
  } finally {
    rmSync(tmp, { force: true });
  }
}

/**
 * Put back the missing `.gitignore` files that hide files which are here. Call it before a pull copies
 * anything, which then treats them like any other.
 */
export function restoreRules(roots: SyncedRoot[], state: SyncedState, dryRun: boolean): void {
  for (const root of roots) {
    for (const [rel, text] of findLost(root, state).texts) {
      const abs = join(root.local, rel);
      try {
        if (!dryRun && !putBack(abs, text)) continue;
      } catch (err) {
        die(
          `could not put back ${escapeUnsafe(abs)} (${escapeUnsafe(errorText(err))}). Nothing was copied to this machine. Check the free disk space and the permissions, then run \`nomad pull\` again.`,
        );
      }
      state.putBack.add(abs);
    }
  }
  if (state.putBack.size === 0) return;
  log(
    `${dryRun ? 'would put back' : 'put back'} ${fileCount(state.putBack.size)} that went missing, so that private files stay hidden: ${nameList([...state.putBack])}`,
  );
}

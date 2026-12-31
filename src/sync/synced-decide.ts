/** Decides what push does with one synced file, or with one skill as a whole. Reads and writes nothing. */

import { basename, sep } from 'node:path';

import type { ManifestEntry } from './manifest.ts';
import { looseKey } from './remap.head.ts';

/** What to do with one file. `keep` is a file only the sync repo has, `hold` one that stays private. */
export type Verdict = 'same' | 'leave' | 'copy' | 'replace' | 'delete' | 'keep' | 'hold';

/** One file of a synced folder. `rel` has the platform's separator. */
export type SyncedRow = {
  rel: string;
  repoPath: string;
  /** Absolute local path, whether or not the file is there. */
  abs: string;
  /** The local file's possible git ids; empty when it is gone. */
  ids: string[];
  /** Its id in the upstream commit. */
  theirs: string | undefined;
  /** Its id in the sync repo at the last sync, or `UNKNOWN`. */
  base: string | undefined;
  /** Its id here at the last sync. Not `base` where a pull knowingly left a difference. */
  mine: string | undefined;
  /** The record entry of a file that is missing here and was last seen through a link to its synced copy. */
  linked?: ManifestEntry;
  verdict: Verdict;
  /** Content the sync repo once had at this place in the skill. Set only where that decides something. */
  isOld?: boolean;
  /** Whether the record is about the file as it was after the last pull stopped. */
  isSettled?: boolean;
  /** Whether a stopped pull may have removed this file, or cut it off. */
  isLost?: boolean;
  /** Whether its skill lacks a file that such a pull may not have brought. */
  isPart?: boolean;
  /** Whether it can be a file of this machine alone, which a pull must not remove. */
  isMaybeOwn?: boolean;
  /** Whether push would send or delete the file, but for a pull that was stopped here. */
  isUndecided?: boolean;
};

/** `base` of a file that is known to be an old copy, with nothing known about the other side. */
export const UNKNOWN = '?';

/** Recorded in place of an id when the sync repo has no such file and a pull knowingly left it here. */
export const ABSENT = '-';

/** What push tells the user about one skill: relative paths. */
export type SkillNotes = {
  /** The changed files of a skill sent again after another machine deleted it. */
  resent?: string[];
  /** A file another machine changed in a skill that was deleted here, and so stays. */
  spared?: string;
  /** The files of a skill that was never in sync here, and that the sync repo lacks. */
  added?: string[];
  /** The changes in a skill deleted elsewhere, of which a stopped pull may have left only a part. */
  dropped?: string[];
  /** Changes here that are not sent, as the other copy stays. */
  unsent: string[];
};

/** The content part of a git id, without the mode. */
export const contentOf = (id: string | undefined): string | undefined => id?.split(' ')[1];

/** Whether a missing file was synced here, and not only kept in a version of its own. */
const wasRemoved = (r: Pick<SyncedRow, 'ids' | 'base' | 'mine'>): boolean =>
  r.ids.length === 0 && r.mine !== undefined && contentOf(r.mine) === contentOf(r.base);

/** Whether theirs is what this machine last took over. Not where a pull kept an old `.gitignore`. */
export const isTaken = (r: Pick<SyncedRow, 'theirs' | 'base' | 'mine'>): boolean =>
  r.theirs === r.base && contentOf(r.mine) === contentOf(r.base);

/** The verdict that sends a file changed here. */
const send = (r: Pick<SyncedRow, 'theirs' | 'base' | 'mine'>): Verdict =>
  r.theirs === undefined || isTaken(r) ? 'copy' : 'replace';

/** Decide one file on its own. */
export function decide(r: Pick<SyncedRow, 'ids' | 'theirs' | 'base' | 'mine'>): Verdict {
  if (r.ids.length === 0) return wasRemoved(r) && r.theirs === r.base ? 'delete' : 'keep';
  if (r.theirs !== undefined && r.ids.includes(r.theirs)) return 'same';
  if (r.mine !== undefined && r.ids.includes(r.mine)) return 'leave';
  return send(r);
}

/** Files that running a skill or opening its folder makes. They go along, but are no change to it. */
export const isCache = (rel: string): boolean =>
  rel.split(sep).slice(0, -1).includes('__pycache__') ||
  /^(\.ds_store|thumbs\.db|desktop\.ini)$/i.test(basename(rel));

const isHere = (r: SyncedRow): boolean => r.ids.length > 0;

/** Whether this machine changed or removed the file since the last sync. */
export const isChangedHere = (r: SyncedRow): boolean =>
  isHere(r)
    ? r.mine === undefined || !r.ids.includes(r.mine)
    : r.mine !== undefined && (r.base === UNKNOWN || wasRemoved(r));

const isChangedThere = (r: SyncedRow): boolean => r.theirs !== r.base;

/** Whether another machine removed this file. */
const isRemovedThere = (r: SyncedRow): boolean =>
  isHere(r) &&
  r.theirs === undefined &&
  (r.mine === undefined ? r.isOld === true : r.base !== undefined);

/** Leave all of the other copy as it is. */
function stay(rows: SyncedRow[]): void {
  for (const r of rows) r.verdict = isHere(r) ? 'leave' : 'keep';
}

/** Send the changes made here, and leave the rest of the other copy. */
function combine(rows: SyncedRow[], isNew: (r: SyncedRow) => boolean): void {
  for (const r of rows) {
    if (!isHere(r)) r.verdict = 'keep';
    else if (!isNew(r)) r.verdict = 'leave';
    else r.verdict = send(r);
  }
}

/** Make the other copy the same as this one, but for files neither side changed. */
function replaceWhole(rows: SyncedRow[]): void {
  for (const r of rows) {
    const [isMine, isTheirs] = [isChangedHere(r), isChangedThere(r)];
    // On neither side: something that is no file or link, such as a pipe.
    if (!isHere(r)) r.verdict = r.theirs === undefined || r.linked ? 'keep' : 'delete';
    else if (!isMine && !isTheirs) r.verdict = 'leave';
    // A file only the other machine deleted comes back, which counts as replacing its change.
    else r.verdict = isMine ? send(r) : 'replace';
  }
}

const isSkillMd = (rel: string): boolean => looseKey(basename(rel)) === 'skill.md';

/** Whether a stopped pull may have left the skill incomplete. Such a copy never goes out whole. */
const isPartOnly = (rows: SyncedRow[]): boolean =>
  rows.some((r) => r.isLost === true || r.isPart === true);

/** Whether theirs is the one to keep of two copies that cannot be combined. */
function isTheirsBetter(
  folder: string,
  rows: SyncedRow[],
  isNew: (r: SyncedRow) => boolean,
): boolean {
  if (isPartOnly(rows)) return true;
  // A link or a file in place of the folder needs no SKILL.md.
  if (rows.some((r) => r.rel === folder && isHere(r))) return false;
  const mds = rows.filter((r) => isSkillMd(r.rel));
  if (!mds.some((r) => r.theirs !== undefined)) return false;
  if (!mds.some(isHere)) return true;
  // Another machine rewrote or moved the skill, and here only other files changed.
  const top = mds.find((r) => looseKey(r.rel) === looseKey(`${folder}${sep}SKILL.md`));
  return top !== undefined && isHere(top) && top.verdict !== 'same' && !isNew(top);
}

/** Remove the cache files of a skill that has no other file left in the sync repo. */
function dropCache(folder: string, rows: SyncedRow[]): void {
  // A `.DS_Store` next to the skills is in none.
  if (isCache(folder)) return;
  const isLeft = (r: SyncedRow): boolean =>
    r.verdict === 'copy' ||
    r.verdict === 'replace' ||
    (r.theirs !== undefined && r.verdict !== 'delete');
  if (rows.some((r) => !isCache(r.rel) && isLeft(r))) return;
  for (const r of rows) {
    if (isCache(r.rel)) r.verdict = r.theirs === undefined ? 'leave' : 'delete';
  }
}

/**
 * Decide one skill, so that no push leaves part of one. `rows` come with what `decide` says of each
 * file; that stands when only this machine changed the skill. Otherwise the verdicts are changed here.
 *
 * @param folder - The skill's path, as the start of each `rel`. A row for the path itself is a link
 *   or a file in place of the folder.
 * @param rows - Its files on either side, without private ones and those git would not commit.
 * @param hasRecord - Whether this machine has a record of the skills folder.
 * @param wasSynced - Whether the sync repo ever had this content at this place in the skill.
 */
export function decideSkill(
  folder: string,
  rows: SyncedRow[],
  hasRecord: boolean,
  wasSynced: (r: SyncedRow) => boolean,
): SkillNotes {
  const notes = decideFiles(folder, rows, hasRecord, wasSynced);
  dropCache(folder, rows);
  return notes;
}

/** Send all of a skill the sync repo does not have, also a .gitignore a pull kept for private files. */
function sendAll(rows: SyncedRow[]): SkillNotes {
  for (const r of rows.filter(isHere)) r.verdict = 'copy';
  return { unsent: [] };
}

/** `sendAll` for a skill only this machine changed. One that was never here counts as added. */
const sendAgain = (rows: SyncedRow[], changed: SyncedRow[], wasHere: boolean): SkillNotes => ({
  ...sendAll(rows),
  ...(!wasHere && { added: changed.map((r) => r.rel) }),
});

/** Leave the other copy as it is, and say what that means for this one. */
function theirsStays(
  rows: SyncedRow[],
  counted: SyncedRow[],
  isNew: (r: SyncedRow) => boolean,
): SkillNotes {
  const changed = counted.filter(isChangedHere);
  const known = changed.filter((r) => r.mine !== undefined);
  // Nothing that was synced is left here, so the skill was deleted.
  const isLeft = rows.some((r) => !isCache(r.rel) && isHere(r) && r.mine !== undefined);
  const isDeleted = known.length > 0 && !isLeft;
  const lost = isDeleted ? changed.filter(isNew) : changed.filter((r) => isNew(r) || r.mine);
  stay(rows.filter((r) => r.verdict !== 'same'));
  return {
    spared: isDeleted ? counted.find(isChangedThere)?.rel : undefined,
    unsent: lost.map((r) => r.rel),
  };
}

/** Whether both changes can be kept: both copies are folders, and neither machine removed a file. */
const canCombine = (folder: string, rows: SyncedRow[]): boolean =>
  rows
    .filter((r) => r.verdict !== 'same' && !isCache(r.rel))
    .every((r) => r.rel !== folder && !wasRemoved(r) && !isRemovedThere(r));

/** An older text put back here can be a restored copy. It is sent, but counts as replacing theirs. */
function nameNewer(changed: SyncedRow[], wasSynced: (r: SyncedRow) => boolean): void {
  for (const r of changed) {
    const isMode = r.ids.some((id) => contentOf(id) === contentOf(r.theirs));
    if (r.verdict === 'copy' && r.theirs !== undefined && !isMode && wasSynced(r)) {
      r.verdict = 'replace';
    }
  }
}

/** `decideSkill`, but for cache files that would be all that is left. */
function decideFiles(
  folder: string,
  rows: SyncedRow[],
  hasRecord: boolean,
  wasSynced: (r: SyncedRow) => boolean,
): SkillNotes {
  const differing = rows.filter((r) => r.verdict !== 'same');
  const counted = differing.filter((r) => !isCache(r.rel));
  const changed = counted.filter(isChangedHere);
  if (changed.length === 0) {
    stay(differing);
    return { unsent: [] };
  }
  const real = rows.filter((r) => !isCache(r.rel));
  const isGoneThere = real.every((r) => r.theirs === undefined);
  const wasHere = rows.some((r) => r.mine !== undefined);
  // Another machine deleted the skill, and a stopped pull may have left a part of it here.
  const isPartOfGone = isGoneThere && isPartOnly(rows);
  if (hasRecord && !isPartOfGone && !counted.some(isChangedThere)) {
    if (isGoneThere) return sendAgain(differing, changed, wasHere);
    nameNewer(changed, wasSynced);
    return { unsent: [] };
  }

  // With a record, a file that neither it nor the other copy knows was put here on purpose.
  const isAdded = (r: SyncedRow): boolean =>
    hasRecord && r.mine === undefined && r.theirs === undefined;
  for (const r of changed) r.isOld = isHere(r) && !isAdded(r) && wasSynced(r);
  const isNew = (r: SyncedRow): boolean => isHere(r) && isChangedHere(r) && r.isOld !== true;
  const fresh = changed.filter(isNew);
  const known = changed.filter((r) => r.mine !== undefined);

  const keepTheirs = (): SkillNotes => theirsStays(rows, counted, isNew);
  if (isPartOfGone) {
    const notes = keepTheirs();
    return { ...notes, dropped: notes.unsent };
  }
  if (fresh.length === 0) return keepTheirs();
  if (isGoneThere) {
    const isKnown = wasHere || changed.some((r) => r.isOld === true);
    return { ...sendAll(differing), [isKnown ? 'resent' : 'added']: fresh.map((r) => r.rel) };
  }
  if (canCombine(folder, rows)) {
    combine(differing, isNew);
    return { unsent: known.filter((r) => !isNew(r)).map((r) => r.rel) };
  }
  if (isTheirsBetter(folder, real, isNew)) return keepTheirs();
  replaceWhole(differing);
  return { unsent: [] };
}

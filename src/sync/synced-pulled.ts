/** What the pull of a sync leaves of your own skills, for the preview of the push after it. */

import { sep } from 'node:path';

import { UNKNOWN, type SyncedRow } from './synced-decide.ts';
import type { SyncedState } from './synced-state.ts';

type Read = Omit<SyncedRow, 'verdict'>;

/** Whether the pull kept this file as an edit, in a skill the sync repo has. */
export const isEdit = (state: SyncedState, { abs }: Pick<SyncedRow, 'abs'>): boolean =>
  /here|both|hidden/.test(state.keptEdits.get(abs) ?? '');

/**
 * The row of such a file as the record has it after the pull, which named both versions: the synced
 * one is known here, so the next push sends the one here without deciding the skill as a whole.
 * `UNKNOWN` says that another machine had changed the file too, so that push names what it replaces.
 */
export const asKept = <T extends Read>(row: T): T => ({
  ...row,
  base: row.theirs,
  mine: row.theirs === row.base ? row.mine : UNKNOWN,
});

/** `rows` of the skills folder as they are after the pull that `state` has the plan of. */
export function rowsAfterPull(state: SyncedState, rows: Read[]): Read[] {
  const nameOf = (rel: string): string => rel.split(sep)[0];
  // A skill that only this machine ever had stays as it is, and so does one kept for its edits.
  const known = rows.filter((r) => (r.theirs ?? r.mine) !== undefined).map((r) => nameOf(r.rel));
  const synced = new Set(known.filter((name) => !state.keptSkills.has(name)));
  return rows.map((row) => {
    const { rel, abs, theirs } = row;
    // Push says nothing of a file that a .gitignore here hides.
    const isHidden = state.keptEdits.get(abs) === 'hidden';
    if (isEdit(state, row) && !isHidden) return asKept(row);
    if (state.keptIgnores.has(abs) || !synced.has(nameOf(rel))) return row;
    return { ...row, ids: theirs === undefined ? [] : [theirs], base: theirs, mine: theirs };
  });
}

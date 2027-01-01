/** What push and pull tell the user about synced files. */

import { join } from 'node:path';

import { backupBase } from '../core/config.ts';
import { lexists } from '../core/fs-presence.ts';
import { log, warn } from '../core/utils.ts';
import { shQuotePrintable } from './resume.ts';
import { escapeUnsafe } from './settings-classify.ts';
import type { SyncedState } from './synced-state.ts';

/** Most file names one message lists. */
const MAX_NAMES = 10;

/** File names for one message, made safe to print, the rest as a count. */
export function nameList(paths: readonly string[]): string {
  const names = paths.slice(0, MAX_NAMES).map(escapeUnsafe).join(', ');
  const more = paths.length - MAX_NAMES;
  return more > 0 ? `${names} and ${more} more` : names;
}

/** `1 file`, `2 files`. */
export const fileCount = (n: number): string => `${n} ${n === 1 ? 'file' : 'files'}`;

/** Tell the user about files that did not go out because of a `.gitignore`. */
function reportNotSent(state: SyncedState, dryRun: boolean): void {
  if (state.unchecked.length > 0) {
    warn(
      `${dryRun ? 'would not send' : 'did not send'} ${fileCount(state.unchecked.length)}: ${nameList(state.unchecked)}. There is a .gitignore above, and git could not say whether it keeps them private. Check that git works in ${escapeUnsafe(state.repo)}, then push again`,
    );
  }
  // The pull of a sync puts them back.
  if (state.freed.length > 0 && state.isPulledFirst !== true) {
    // A project that is the home folder has the skills too.
    const files = [...new Set(state.freed.map(({ abs }) => abs))];
    warn(
      `${dryRun ? 'would not send' : 'did not send'} ${fileCount(files.length)} because the .gitignore that hid them is missing here: ${nameList(files)}. ` +
        'To keep them private without this message, run `nomad pull`, which puts it back where it can. If it is still missing after that, write a .gitignore there yourself. ' +
        `To share the files, empty or edit it after that. Then push: ${nameList([...state.lostRules])}`,
    );
  }
  if (state.hidden.length > 0) {
    warn(
      `${dryRun ? 'would not send' : 'did not send'} ${fileCount(state.hidden.length)}: ${nameList(state.hidden)}. Another machine's .gitignore hides them. To send them, run \`nomad pull\`, change that .gitignore, then push again`,
    );
  }
}

/** Tell the user about skills that stay although one machine deleted them, and changes not sent. */
function reportSkills({ resent, spared, unsent }: SyncedState, dryRun: boolean): void {
  const count = (paths: string[]): string =>
    `${paths.length} ${paths.length === 1 ? 'skill' : 'skills'}`;
  if (resent.length > 0) {
    log(
      `${dryRun ? 'would send' : 'sent'} ${count(resent)} again that another machine had deleted, because of a change on this machine: ${nameList(resent)}. To delete a skill for good, delete it here and push`,
    );
  }
  if (spared.length > 0) {
    log(
      `${dryRun ? 'would keep' : 'kept'} ${count(spared)} in the sync repo that you deleted here, because of a change on another machine: ${nameList(spared)}. The next pull brings back what you deleted. To delete a skill for good, delete it again after that and push`,
    );
  }
  if (unsent.length > 0) {
    warn(
      `${dryRun ? 'would not send' : 'did not send'} your version of ${fileCount(unsent.length)}, because another machine changed the skill too: ${nameList(unsent)}. To send it, run \`nomad pull\`, make your change again if the pull replaced or removed it, then push. The pull saves a copy first`,
    );
  }
}

/** Tell the user about files that stay as nothing is left here, and how to delete or restore them. */
function reportEmptied({ emptied, lostSessions, repo }: SyncedState, dryRun: boolean): void {
  const verb = dryRun ? 'would keep' : 'kept';
  const next = (from: string, what: string): string =>
    `To get them back, run \`nomad pull\`. To delete them ${from}, delete ${what} too, then run \`nomad push\``;
  for (const { local, repo: folder, count } of emptied) {
    warn(
      `nothing you sync is left in ${escapeUnsafe(local)}, so push ${verb} ${fileCount(count)} in the sync repo. ` +
        next('on all your machines', `the folder ${escapeUnsafe(join(repo, folder))}`),
    );
  }
  if (lostSessions > 0) {
    warn(
      `none of the sessions you synced from this machine are left here, so push ${verb} ${lostSessions} session ${lostSessions === 1 ? 'file' : 'files'} in the sync repo. ` +
        next('from the sync repo', `them in ${escapeUnsafe(join(repo, 'shared', 'projects'))}`) +
        '. Your other machines keep their copies and can send them again',
    );
  }
}

/** Tell the user about files push left alone because a pull was stopped, unless a pull comes first. */
function reportUndecided({ undecided, isPulledFirst }: SyncedState, dryRun: boolean): void {
  if (undecided.length === 0 || isPulledFirst === true) return;
  warn(
    `${dryRun ? 'would not send or delete' : 'did not send or delete'} ${fileCount(undecided.length)}, because the last pull on this machine did not finish or its record is damaged, and nomad cannot tell your changes there from what is missing or old: ${nameList(undecided)}. Run \`nomad pull\` to get the synced versions and end this. It saves a copy of your files first. If one of these was your own change, make it again after that and push`,
  );
}

/** Tell the user what push replaced, left alone, kept or held back, and what to do next. */
export function reportPush(state: SyncedState, dryRun = false): void {
  if (state.replaced.length > 0) {
    const git = `git -C ${shQuotePrintable(state.repo)} log -p -- ${shQuotePrintable(state.replaced[0])}`;
    warn(
      `this machine's copy ${dryRun ? 'would replace' : 'replaced'} ${fileCount(state.replaced.length)} that another machine may have changed: ${nameList(state.replaced)}. ` +
        `To see earlier versions, run for example \`${git}\``,
    );
  }
  reportUndecided(state, dryRun);
  reportOlder(state, dryRun ? 'would send' : 'sent');
  reportEmptied(state, dryRun);
  reportNotSent(state, dryRun);
  reportSkills(state, dryRun);
  // In a sync, the pull that follows gets them.
  if (state.left > 0 && state.isBeforePull !== true) {
    // A pull replaces edits that were not sent yet, so a dry run must not suggest it first.
    const next = dryRun ? 'push first, then run `nomad pull`' : 'run `nomad pull`';
    log(
      `${dryRun ? 'would keep' : 'kept'} another machine's changes to ${fileCount(state.left)}; ${next} to get them`,
    );
  }
  if (state.kept > 0 && state.firstCommit !== '' && state.record === undefined) {
    log(
      `${dryRun ? 'would keep' : 'kept'} ${fileCount(state.kept)} found in the sync repo but not on this machine. ` +
        'nomad has no record yet of what this machine had, so it cannot tell a file you deleted from one another machine added. ' +
        'Anything you did delete comes back on the next pull; delete it again then.',
    );
  }
}

/** Name a file of each skill `findUnsent` found, once the pull is done: one still there was kept. */
export function reportRemovals(found: string[][], ts: string): void {
  const files = found.flatMap((own) => own.find((file) => !lexists(file)) ?? []);
  if (files.length === 0) return;
  warn(
    `removed ${files.length} ${files.length === 1 ? 'skill' : 'skills'} the sync repo does not have, with changes here that were never sent: ${nameList(files)}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}. To keep such a skill, push before you pull`,
  );
}

/** Name other files with changes never sent that a pull removed or replaced. */
export function reportReplaced(files: string[], ts: string): void {
  if (files.length === 0) return;
  warn(
    `removed or replaced ${fileCount(files.length)} with changes here that were never sent: ${nameList(files)}. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}. To keep such changes, push before you pull`,
  );
}

/** Say that a pull could not tell which files in `folder` had changes never sent. */
export function reportUnchecked(folder: string, ts: string): void {
  warn(
    `could not check ${escapeUnsafe(folder)} for changes that were never sent, so this pull may have removed or replaced some without naming them. ` +
      `Copies are in ${escapeUnsafe(join(backupBase(), ts))}`,
  );
}

/**
 * Tell the user which project files, such as those in `.planning`, a pull updated or removed here.
 *
 * @param ts - The pull's backup timestamp. Absent for a dry run.
 */
export function reportFromOthers(updated: string[], removed: string[], ts?: string): void {
  const copies =
    ts === undefined ? '' : `. Copies are in ${escapeUnsafe(join(backupBase(), ts, 'extras'))}`;
  const say = (verb: string, paths: string[], what: string): void => {
    if (paths.length === 0) return;
    const did = ts === undefined ? `would ${verb}` : `${verb}d`;
    log(
      `${did} ${fileCount(paths.length)} ${what} and you did not edit: ${nameList(paths)}${copies}`,
    );
  };
  say('update', updated, 'another machine changed');
  const were = removed.length === 1 ? 'was' : 'were';
  say('remove', removed, `that ${were} deleted from the sync repo`);
}

/** The command that repeats a pull, with its flag. */
export const pullAgain = ({ takeSynced }: SyncedState): string =>
  takeSynced === true ? '`nomad pull --take-synced`' : '`nomad pull`';

/** Warn about `.planning` and root files that a pull could not update or remove because of `why`. */
export function reportStuck(files: string[], why: string, again = '`nomad pull`'): void {
  if (files.length === 0) return;
  warn(
    `could not update ${fileCount(files.length)}: ${nameList(files)} (${escapeUnsafe(why)}). What you have there stays. Check the free disk space and the permissions, then run ${again} again`,
  );
}

/**
 * Tell the user which `.planning` and root files the sync repo has in an earlier version again, on
 * either of the two machines: each sees the version of the other as the earlier one.
 *
 * @param verb - What push does with the version here. Absent for a pull.
 */
export function reportOlder({ older }: SyncedState, verb?: string): void {
  if (older.size === 0) return;
  const next =
    verb === undefined
      ? 'What you have here stays, and your next push sends it'
      : `Push ${verb} the version here`;
  warn(
    `the sync repo went back from the version here to an earlier one for ${fileCount(older.size)}: ${nameList([...older])}. Two machines probably have different versions, which replace each other in the sync repo. ${next}. To end this, make a small change to such a file on the machine whose text you want to keep, and run \`nomad push\` there. All your machines need this version of nomad or a newer one for that`,
  );
}

/** Tell the user which changes in skills a pull kept, as they were never sent. */
function reportEdits({ keptEdits, keptSkills }: SyncedState, verb: string): void {
  const [here, both, hidden] = (['here', 'both', 'hidden'] as const).map((how) =>
    [...keptEdits].filter(([, own]) => own === how).map(([path]) => path),
  );
  if (here.length > 0) {
    log(
      `${verb} ${fileCount(here.length)} you changed here and did not send yet: ${nameList(here)}. The next push sends them, except files nomad keeps private`,
    );
  }
  if (both.length > 0) {
    warn(
      `${verb} your version of ${fileCount(both.length)} that another machine changed or deleted too: ${nameList(both)}. The next push sends yours, except files nomad keeps private. The other version stays in the Git history of the sync repo. To take it instead, move your file out of the skill and run \`nomad pull\` before you push`,
    );
  }
  if (hidden.length > 0) {
    warn(
      `${verb} ${fileCount(hidden.length)} here that another machine's .gitignore hides now: ${nameList(hidden)}. Push does not send such a file. To share one, change that .gitignore after the pull, then push`,
    );
  }
  if (keptSkills.size > 0) {
    warn(
      `${verb} ${keptSkills.size} ${keptSkills.size === 1 ? 'skill' : 'skills'} that another machine deleted, because of a change here that was never sent: ${nameList([...keptSkills.values()])}. The next push sends the whole skill again. To delete it here too, delete its folder and push`,
    );
  }
}

/** Tell the user what a pull kept here instead of taking the synced version, and how to move on. */
export function reportPull(state: SyncedState, dryRun = false): void {
  const verb = dryRun ? 'would keep' : 'kept';
  reportEdits(state, verb);
  if (state.keptIgnores.size > 0) {
    const isHere = (path: string): boolean => state.putBack.has(path) || lexists(path);
    const names = [...state.keptIgnores].map(
      ([path, n]) =>
        `${path} (${isHere(path) ? 'hides' : 'missing here, would show'} ${fileCount(n)})`,
    );
    const what = names.length === 1 ? 'this .gitignore' : `these ${names.length} .gitignore files`;
    warn(
      `${dryRun ? 'would not change' : 'did not change'} ${what}: ${nameList(names)}. ` +
        'The sync repo has a different version or none. Taking that over would stop hiding those files, and your next push would send them. ' +
        'To take the synced version, move or delete those files, then run `nomad pull` again',
    );
  }
  for (const [folder, { files }] of state.keptFolders) {
    warn(
      `${verb} the folder ${escapeUnsafe(folder)}. The sync repo has a link or a file in its place, but a pull does not remove files that are or may be private: ${nameList(files)}. ` +
        'To take the synced version, move or delete those files, then run `nomad pull`. If the folder has other files, do that before your next push, which can replace the synced version with them',
    );
  }
  if (state.unsure.size > 0) {
    warn(
      `${verb} every file next to a .gitignore that is only on this machine, in ${nameList([...state.unsure])}: git could not say which of them are private. Check that git works in ${escapeUnsafe(state.repo)}, then run \`nomad pull\` again`,
    );
  }
}

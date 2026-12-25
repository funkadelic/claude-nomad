/** What push tells the user about session files that another machine changed too. */

import { extname, sep } from 'node:path';

import { gitCaptureRaw, log, warn } from '../core/utils.ts';
import type { ProjectPush } from './remap.mirror.ts';
import { shQuotePrintable } from './resume.ts';
import { nameList } from './synced-report.ts';
import { orStop } from './synced-state.ts';

const files = (n: number): string => `${n} session ${n === 1 ? 'file' : 'files'}`;

/** Say how many files only the repo has were kept because there is no record to tell deletions by. */
export function reportKept(count: number, dryRun: boolean): void {
  if (count === 0) return;
  log(
    `${dryRun ? 'would keep' : 'kept'} ${count} session ${count === 1 ? 'file' : 'files'} found in the sync repo but not among the sessions on this machine. ` +
      'nomad has no record of what this machine had at an earlier push, so it cannot tell a session you deleted from one another machine added. ' +
      'Anything you did delete comes back on the next pull.',
  );
}

/**
 * Say which session files are not sent, or stay in the sync repo although deleted here.
 *
 * @param hasNoRecord - Whether nomad cannot tell what was deleted here.
 */
export function reportSessions(
  projects: readonly ProjectPush[],
  hasNoRecord: boolean,
  dryRun: boolean,
): void {
  const verb = dryRun ? 'would keep' : 'kept';
  const pathsOf = (p: ProjectPush, rels: Iterable<string>): string[] =>
    [...rels].map((rel) => `shared/projects/${p.logical}/${rel.split(sep).join('/')}`);
  const isBig = (p: ProjectPush, is: boolean): string[] =>
    [...p.judged.keep.keys()].filter((rel) => p.judged.tooBig.has(rel) === is);
  const older = projects.flatMap((p) =>
    pathsOf(
      p,
      isBig(p, false).filter((rel) => !p.judged.clashes.has(rel)),
    ),
  );
  // Where a changed file in the same folder replaces the synced version, that is reported instead.
  const clashes = projects.flatMap(({ judged }) =>
    [...new Set(judged.clashes.values())].filter((path) => !judged.replaced.has(path)),
  );
  const tooBig = projects.flatMap((p) => pathsOf(p, isBig(p, true)));
  const spared = projects.flatMap((p) => [...p.judged.spared.values()]);
  if (older.length > 0) {
    log(
      `${verb} ${files(older.length)} in the sync repo that ${older.length === 1 ? 'is' : 'are'} different here: ${nameList(older)}. ` +
        'As far as nomad can tell, what is here has not changed since the last sync, so push does not send it. ' +
        'The next pull replaces it, after a backup. If you did change it, change it again after the pull.',
    );
  }
  if (clashes.length > 0) {
    log(
      `${verb} ${clashes.length} ${clashes.length === 1 ? 'path in the sync repo that is' : 'paths in the sync repo that are'} another kind here (file, folder or link): ${nameList(clashes)}. ` +
        'As far as nomad can tell, what is here has not changed since the last sync, so push does not send it. ' +
        'To take the synced version, move yours aside and run `nomad pull`.',
    );
  }
  if (tooBig.length > 0) {
    log(
      `${verb} another machine's version of ${files(tooBig.length)} in the sync repo, as the version here is too large to send: ${nameList(tooBig)}.`,
    );
  }
  if (spared.length > 0) {
    log(
      `${verb} ${files(spared.length)} in the sync repo that you deleted here, because another machine changed ${spared.length === 1 ? 'it' : 'them'} too: ${nameList(spared)}. ` +
        'The next pull brings back what you deleted. To delete it for good, delete it again after that and push.',
    );
  }
  if (hasNoRecord) {
    reportKept(
      projects.reduce((n, p) => n + p.kept, 0),
      dryRun,
    );
  }
}

/**
 * Prepare to name the versions this machine's replace. Call it before the push adds its commit, and
 * the result with whether that commit reached the remote.
 */
export function replacedReporter(
  repo: string,
  projects: readonly ProjectPush[],
  dryRun: boolean,
): (isSent: boolean) => void {
  const all = projects.flatMap((p) => [...p.judged.replaced]);
  if (all.length === 0) return () => undefined;
  const commit = gitCaptureRaw(['rev-parse', '@{u}'], repo).trim();
  return (isSent) => {
    // Drop puts the other version back, and then neither path differs from it.
    const diff = ['diff', '--name-only', '--no-renames', '-z', commit, 'HEAD', '--'];
    const changed = (): string => gitCaptureRaw([...diff, 'shared/projects'], repo);
    const sent = dryRun ? [] : orStop(repo, changed).split('\0');
    const replaced = all
      .filter((paths) => dryRun || paths.some((path) => sent.includes(path)))
      .map(([p]) => p);
    if (replaced.length === 0) return;
    const [first] = replaced;
    const version = shQuotePrintable(`${commit}:${first}`);
    const file = shQuotePrintable(`other-version${extname(first)}`);
    warn(
      `this machine's copy ${isSent ? 'replaced' : 'would replace'} ${files(replaced.length)} that another machine may have changed too: ${nameList(replaced)}. ` +
        `The other ${replaced.length === 1 ? 'version stays' : 'versions stay'} in the sync repo's Git history. ` +
        `To save the other version of the first one to a file, run \`git -C ${shQuotePrintable(repo)} show ${version} > ${file}\``,
    );
  };
}

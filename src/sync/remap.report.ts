/** What push tells the user about session files that another machine changed too. */

import { extname } from 'node:path';

import { gitCaptureRaw, log, warn } from '../core/utils.ts';
import type { ProjectPush } from './remap.mirror.ts';
import { shQuotePrintable } from './resume.ts';
import { nameList } from './synced-report.ts';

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
 * Say which session files are not sent, stay although deleted here, or replace another version.
 *
 * @param hasNoRecord - Whether there is no manifest, so nomad cannot tell what was deleted here.
 */
export function reportSessions(
  repo: string,
  projects: readonly ProjectPush[],
  hasNoRecord: boolean,
  dryRun: boolean,
): void {
  const kept = projects.reduce((n, p) => n + p.judged.keep.size, 0);
  const spared = projects.flatMap((p) => [...p.judged.spared.values()]);
  const replaced = projects.flatMap((p) => [...p.judged.replaced]);
  const verb = dryRun ? 'would keep' : 'kept';
  if (kept > 0) {
    log(
      `${verb} ${files(kept)} in the sync repo that ${kept === 1 ? 'is' : 'are'} newer than here. ` +
        `The next pull brings the newer ${kept === 1 ? 'version' : 'versions'} to this machine. ` +
        'If you cut lines from the end of a session here yourself, they are still in the sync repo.',
    );
  }
  if (spared.length > 0) {
    log(
      `${verb} ${files(spared.length)} in the sync repo that you deleted here, because another machine changed ${spared.length === 1 ? 'it' : 'them'} too: ${nameList(spared)}. ` +
        'The next pull brings back what you deleted. To delete it for good, delete it again after that and push.',
    );
  }
  if (replaced.length > 0) {
    // Read before this push adds its commit, so it is the one with the other versions.
    const commit = gitCaptureRaw(['rev-parse', '@{u}'], repo).trim();
    const [first] = replaced;
    const version = shQuotePrintable(`${commit}:${first}`);
    const show = `show ${version} > other-version${extname(first)}`;
    warn(
      `this machine's copy ${dryRun ? 'would replace' : 'replaces'} ${files(replaced.length)} that another machine may have changed too: ${nameList(replaced)}. ` +
        `The other ${replaced.length === 1 ? 'version stays' : 'versions stay'} in the sync repo's Git history. ` +
        `To save the other version of the first one to a file, run \`git -C ${shQuotePrintable(repo)} ${show}\``,
    );
  }
  if (hasNoRecord) {
    reportKept(
      projects.reduce((n, p) => n + p.kept, 0),
      dryRun,
    );
  }
}

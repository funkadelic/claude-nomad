import { execFileSync } from 'node:child_process';

import type { SpawnSyncFn } from '../../core/spawn-sync.ts';
import { die, fail } from '../../core/utils.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { type NextPush, pushUrls, remotePrivacy } from '../init/gh-onboard.ts';

/**
 * Refuse to push or sync when GitHub says any address the push goes to is not private.
 * Silent when that cannot be checked; `nomad doctor` reports that case.
 *
 * @param repo - Sync repo root.
 * @param dryRun - Report the refusal and set the exit code, but let the preview run.
 * @param run - Injectable subprocess runner.
 */
export function assertPushPrivate(
  repo: string,
  dryRun: boolean,
  run: SpawnSyncFn = execFileSync,
): void {
  refusePublic(pushUrls(repo, run), dryRun, run);
}

/**
 * The same check for a first push, which switches the repo to another branch
 * and remote. Runs before the switch, and only asks when the addresses differ
 * from the ones `assertPushPrivate` looked at.
 *
 * @param repo - Sync repo root.
 * @param dryRun - As for `assertPushPrivate`.
 * @param next - The branch and remote the first push is about to use.
 */
export function assertFirstPushPrivate(repo: string, dryRun: boolean, next: NextPush): void {
  const checked = pushUrls(repo, execFileSync);
  const urls = pushUrls(repo, execFileSync, next).filter((url) => !checked.includes(url));
  refusePublic(urls, dryRun, execFileSync);
}

/** Refuse (or, on a dry run, report) when GitHub says one of `urls` is not private. */
function refusePublic(urls: string[], dryRun: boolean, run: SpawnSyncFn): void {
  const exposed = remotePrivacy(urls, run).find((r) => r.isPrivate === false);
  if (exposed === undefined) return;
  const why = `${exposed.name} is not private, so your session transcripts could be exposed. Make it private on GitHub and retry.`;
  if (!dryRun) die(`stopped before changing anything: ${why}`);
  fail(`a real run would be refused: ${why}`);
  process.exitCode = EXIT.GENERIC_FAILURE;
}

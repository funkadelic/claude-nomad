import { execFileSync } from 'node:child_process';

import type { SpawnSyncFn } from '../../core/spawn-sync.ts';
import { die, fail } from '../../core/utils.ts';
import { EXIT } from '../../core/exit-codes.ts';
import { pushUrls, remotePrivacy } from '../init/gh-onboard.ts';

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
  const exposed = remotePrivacy(pushUrls(repo, run), run).find((r) => r.isPrivate === false);
  if (exposed === undefined) return;
  const why = `${exposed.name} is not private, so your session transcripts could be exposed. Make it private on GitHub and retry.`;
  if (!dryRun) die(`stopped before changing anything: ${why}`);
  fail(`a real push would be refused: ${why}`);
  process.exitCode = EXIT.GENERIC_FAILURE;
}

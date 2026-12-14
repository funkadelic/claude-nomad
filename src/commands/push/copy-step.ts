import { NomadFatal } from '../../core/utils.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';

/**
 * Run one push copy step, turning a system error (EACCES, ENOSPC) into a
 * `NomadFatal` that names the step. An error with no `code` (a bug) still
 * reaches the crash report.
 *
 * The wet message warns against pulling first: extras and skills are cleared
 * before they are copied, so a pull could apply a partial copy to this host.
 *
 * @param what - What is being copied, as shown to the user (e.g. `extras`).
 * @param dryRun - When `true`, nothing was written, so the recovery text is left out.
 * @param fn - The copy step.
 * @returns Whatever `fn` returns.
 */
export function copyStep<T>(what: string, dryRun: boolean, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof NomadFatal || (err as NodeJS.ErrnoException).code === undefined) throw err;
    const reason = `could not copy ${what}: ${escapeUnsafe((err as Error).message)}`;
    if (dryRun) throw new NomadFatal(reason);
    throw new NomadFatal(
      `${reason}\n` +
        'Nothing was committed or pushed, but the sync repo may hold a partial copy. ' +
        'Fix the cause, then run `nomad push` again before any `nomad pull` or `nomad sync`, ' +
        'which could apply the partial copy to this machine.',
    );
  }
}

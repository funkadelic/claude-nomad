import { errorText } from '../../core/error-text.ts';
import { NomadFatal } from '../../core/utils.ts';
import { escapeUnsafe } from '../../sync/settings-classify.ts';

/**
 * Whether `err` is a filesystem or system error (EACCES, ENOSPC, a `cpSync`
 * `ERR_FS_*`), not a bug such as `ERR_INVALID_ARG_TYPE`.
 *
 * @param err - The caught value.
 */
export function isSystemError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === 'string' && (/^E[A-Z0-9]+$/.test(code) || code.startsWith('ERR_FS_'));
}

/**
 * Run one push copy step, turning a system error into a `NomadFatal` that
 * names the step. Anything else (a bug, a `NomadFatal`) is rethrown unchanged.
 *
 * The wet message recommends `--full-scan` because a failed copy can leave any of
 * these folders partly updated. For sessions only a full re-copy finishes that;
 * the other steps go over every file on each push.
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
    if (err instanceof NomadFatal || !isSystemError(err)) throw err;
    const verb = dryRun ? 'check' : 'copy';
    const reason = `could not ${verb} ${what}: ${escapeUnsafe(errorText(err))}`;
    if (dryRun) throw new NomadFatal(reason);
    throw new NomadFatal(
      `${reason}. Nothing was committed or pushed, but the sync repo may now hold a partial copy. ` +
        'Fix the cause, then run `nomad push --full-scan` before any `nomad pull` or `nomad sync`, ' +
        'which could copy the partial files back to this machine.',
    );
  }
}

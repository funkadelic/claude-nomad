/**
 * Progress line for the Redact step of push-time leak recovery. Scanning every
 * file of a session can take tens of seconds, so the step shows a file count
 * beside its label.
 */

import { withSpinner } from '../../../render/spinner.ts';
import type { ScanFn } from '../gitleaks.scan.ts';

/**
 * Run `run` behind a `Redacting secrets` spinner. `run` gets a scan function that
 * counts each file and shows `scanning file N/TOTAL` (no file names), then
 * delegates to `scan`. When `applied` rejects the result, the line is cleared
 * with no check mark, so a refused redact never looks like a success.
 *
 * @param scan The real scan function to count and delegate to.
 * @param total Number of files the run is expected to scan.
 * @param run The work to run; it must scan through the function it is given.
 * @param applied Whether the result means the redaction went through.
 * @returns Whatever `run` returns.
 */
export function withRedactProgress<T>(
  scan: ScanFn,
  total: number,
  run: (counted: ScanFn) => T,
  applied: (result: T) => boolean,
): T {
  return withSpinner('Redacting secrets', (sp) => {
    let seen = 0;
    const counted: ScanFn = (file, opts) => {
      seen += 1;
      sp.update(`scanning file ${seen}/${total}`);
      return scan(file, opts);
    };
    const result = run(counted);
    if (!applied(result)) sp.stop();
    return result;
  });
}

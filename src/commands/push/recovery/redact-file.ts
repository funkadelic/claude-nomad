/**
 * The one-file Redact shared by memory and skill findings: scan the local file,
 * rewrite it in place, and copy it back to the staged tree.
 */

import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { repoHome } from '../../../core/config.ts';
import { backupBeforeWrite } from '../../../core/utils.fs.ts';
import { warn } from '../../../core/utils.ts';
import { escapeUnsafe } from '../../../sync/settings-classify.ts';
import { applyRedactions } from '../../redact/core.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { withRedactProgress } from './progress.ts';

/**
 * Redact `localPath` behind the progress line and stage the cleaned copy.
 * Nothing is written when the scan fails or finds nothing.
 *
 * @param localPath Absolute path of the local file, already checked by the caller.
 * @param stagedRel Repo-relative path of its staged copy.
 * @param label Short name for the warning text.
 * @param ts Backup timestamp for `backupBeforeWrite`.
 * @param scan Scan function for the local file.
 * @returns The findings, or `null` when the scan failed.
 */
export function redactLocalFile(
  localPath: string,
  stagedRel: string,
  label: string,
  ts: string,
  scan: ScanFn,
): Finding[] | null {
  return withRedactProgress(
    scan,
    1,
    (counted, later) => {
      const findings = counted(localPath, { stagedRel });
      if (findings === null || findings.length === 0) return findings;

      backupBeforeWrite(localPath, ts);
      const before = readFileSync(localPath, 'utf8');
      const after = applyRedactions(before, findings);
      // A `Match` the scanner truncated or normalized is not found in the file, so
      // nothing changes. Say so; the staged-tree re-scan still blocks a real leak.
      if (after === before) {
        later(() =>
          warn(
            `no redaction applied to ${escapeUnsafe(label)}: finding match values were not located in the ` +
              `file. Inspect it manually; the push re-scan still blocks a real leak.`,
          ),
        );
      }
      writeFileSync(localPath, after, 'utf8');

      const dest = join(repoHome(), stagedRel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(localPath, dest, { force: true });
      return findings;
    },
    (findings) => findings !== null && findings.length > 0,
  );
}

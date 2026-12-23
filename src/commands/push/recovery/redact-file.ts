/**
 * The one-file Redact shared by memory, skill and project file findings: scan the local file,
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
 * One character per byte, so a file that is not valid UTF-8 keeps every other byte.
 *
 * @param text - Text from the scan report.
 */
const asBytes = (text: string): string => Buffer.from(text).toString('latin1');

/** What `redactLocalFile` does around the rewrite. */
type RedactFileOptions = {
  /** Saves the original (default: `backupBeforeWrite`, which only covers `~/.claude`). */
  backup?: () => void;
  /** Whether to replace the staged copy with the cleaned file (default: `true`). */
  copy?: boolean;
};

/**
 * Redact `localPath` behind the progress line and stage the cleaned copy.
 * Nothing is written when the scan fails or finds nothing.
 *
 * @param localPath Absolute path of the local file, already checked by the caller.
 * @param stagedRel Repo-relative path of its staged copy.
 * @param label Short name for the warning text.
 * @param ts Backup timestamp for `backupBeforeWrite`.
 * @param scan Scan function for the local file.
 * @param opts Backup and copy steps; see `RedactFileOptions`.
 * @returns The findings, or `null` when the scan failed.
 */
export function redactLocalFile(
  localPath: string,
  stagedRel: string,
  label: string,
  ts: string,
  scan: ScanFn,
  opts: RedactFileOptions = {},
): Finding[] | null {
  const { backup = () => backupBeforeWrite(localPath, ts), copy = true } = opts;
  return withRedactProgress(
    scan,
    1,
    (counted, later) => {
      const findings = counted(localPath, { stagedRel });
      if (findings === null || findings.length === 0) return findings;

      backup();
      const before = readFileSync(localPath, 'latin1');
      const after = applyRedactions(
        before,
        findings.map((f) => ({
          ...f,
          Match: asBytes(f.Match),
          Secret: asBytes(f.Secret ?? ''),
          RuleID: asBytes(f.RuleID),
        })),
      );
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
      writeFileSync(localPath, after, 'latin1');
      if (!copy) return findings;

      const dest = join(repoHome(), stagedRel);
      mkdirSync(dirname(dest), { recursive: true });
      cpSync(localPath, dest, { force: true });
      return findings;
    },
    (findings) => findings !== null && findings.length > 0,
  );
}

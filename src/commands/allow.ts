import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { repoHome } from '../core/config.ts';
import { escapeUnsafe } from '../core/escape-unsafe.ts';
import { EXIT } from '../core/exit-codes.ts';
import { die, fail, item, log, NomadFatal, warn } from '../core/utils.ts';
import { acquireLock, releaseLock } from '../core/utils.lockfile.ts';
import { textsInGit } from './push/allow-entries.ts';
import { gitleaksInstallHint } from './push/checks.ts';
import { type Finding, scanStagedTree } from './push/gitleaks.scan.ts';
import { groupFindingsForPrompt, renderFindingBlock } from './push/recovery/display.ts';
import { appendGitleaksIgnore, isValidFingerprint } from './redact/core.ts';

/** What the last push would ask about now, scanned as push does. Throws when it cannot be scanned. */
function lastFindings(repo: string): Finding[] {
  let findings: Finding[] | null;
  try {
    findings = scanStagedTree(repo, true, true);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    throw new NomadFatal(gitleaksInstallHint());
  }
  if (findings !== null) return findings;
  throw new NomadFatal(
    'the scan failed, so nothing was allowed. Fix the problem named above and try again',
  );
}

/** Print each allowed secret as the push menu shows it, from the text that was staged. */
function printAllowed(found: Finding[], findings: Finding[], repo: string): void {
  const texts = new Map<string, string[]>();
  textsInGit(repo, ':0')([...new Set(found.map((f) => f.File))], (file, text) =>
    texts.set(file, text.toString().split(/\r?\n/)),
  );
  const readLine = (file: string, line: number): string | null =>
    texts.get(file)?.[line - 1] ?? null;
  for (const group of groupFindingsForPrompt(found, readLine)) {
    const [f] = group;
    const others = findings.filter(
      (o) => o.File === f.File && o.StartLine === f.StartLine && !group.includes(o),
    );
    item(`allowed: ${escapeUnsafe(f.RuleID)}`);
    for (const line of renderFindingBlock(f, readLine, others)) item(line);
  }
}

/** Whether `.gitleaksignore` has the entry. */
function hasEntry(repo: string, entry: string): boolean {
  try {
    return readFileSync(join(repo, '.gitleaksignore'), 'utf8').split(/\r?\n/).includes(entry);
  } catch {
    return false;
  }
}

/** Write the entries, and say which text each one covers. */
function allowEach(fingerprints: string[], repo: string): void {
  const findings = lastFindings(repo);
  const found = findings.filter((f) => fingerprints.includes(f.Fingerprint));
  const others = [...new Set(fingerprints)].filter(
    (fp) => !found.some((f) => f.Fingerprint === fp),
  );
  const added = others.filter((fp) => !hasEntry(repo, fp));
  appendGitleaksIgnore([...found, ...added.map((Fingerprint) => ({ Fingerprint }))], repo);
  printAllowed(found, findings, repo);
  if (found.length > 0) {
    log('this is the text that the last push scanned. Edits and dry runs since then do not count');
  }
  for (const fp of others) {
    if (added.includes(fp)) continue;
    item(
      `already in .gitleaksignore: ${escapeUnsafe(fp)}. It covers only the text that was allowed. If the next push asks, run this command again after it`,
    );
  }
  for (const fp of added) {
    warn(
      `added ${escapeUnsafe(fp)}, but the last push did not ask about it. It counts only for a line that is already in the sync repo. If the next push asks, run this command again after it`,
    );
  }
}

/**
 * Validate each fingerprint with `isValidFingerprint`, then add an entry for each
 * to `REPO_HOME/.gitleaksignore`. Validation is applied to every fingerprint
 * before any write; the first invalid value triggers a FATAL and nothing is
 * written for it or any subsequent entry.
 *
 * Each entry is tied to the text the last push staged, not to a file edited since. When that push did
 * not ask about it, the entry counts only for text that is already in the sync repo.
 *
 * Dies early when `REPO_HOME` is not present (mirrors `cmdPush`), and writes nothing when the scan fails.
 *
 * @param fingerprints One or more fingerprint strings (already extracted from
 *   argv by `parseAllowArgs`).
 */
export function cmdAllow(fingerprints: string[]): void {
  const repo = repoHome();
  if (!existsSync(repo)) die(`repo not cloned at ${repo}`);

  for (const fp of fingerprints) {
    if (!isValidFingerprint(fp)) {
      // Escape CR/LF so an invalid multi-line value cannot split the diagnostic
      // across lines (the value is rejected, never written).
      const shown = fp.replaceAll('\r', String.raw`\r`).replaceAll('\n', String.raw`\n`);
      fail(`invalid fingerprint: ${shown}`);
      process.exit(EXIT.USAGE);
    }
  }
  // The scan changes the repo's git attributes for a moment, as push does.
  const handle = acquireLock('allow');
  if (handle === null) {
    warn('nothing was allowed. Run this command again when the other nomad is done');
    process.exit(EXIT.SUCCESS);
  }
  try {
    allowEach(fingerprints, repo);
  } finally {
    releaseLock(handle);
  }
}

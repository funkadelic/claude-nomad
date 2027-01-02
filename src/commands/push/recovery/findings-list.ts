/** What a push that cannot ask says about each finding, and how to answer without the menu. */

import type { PathMap } from '../../../core/config.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { quoteForWindows } from '../../../sync/resume.ts';
import { isValidFingerprint } from '../../redact/core.ts';
import type { Finding } from '../gitleaks.scan.ts';
import type { LeakVerdict } from '../leak-verdict.ts';
import { makeDefaultReadLine } from './actions.ts';
import {
  describeGroup,
  groupFindingsForPrompt,
  othersOnLine,
  sharedFingerprintPeers,
} from './display.ts';
import { redactAllPreflightOne } from './redact-all.ts';

/** How many findings are listed. */
const MAX_LISTED = 20;

/**
 * What stopped: a plain push, one whose Redact left a secret, or one whose allow entries were taken
 * back.
 */
export type StoppedAfter = 'scan' | 'redact' | 'allow';

/**
 * The command that allows a finding, none for a name that `nomad allow` does not take. An entry
 * covers the whole line, so with other secrets there the command comes with a condition.
 */
function allowRow({ Fingerprint }: Finding, peers: number): string[] {
  if (!isValidFingerprint(Fingerprint)) return [];
  const condition = peers > 0 ? 'only if no secret on this line is real: ' : '';
  return [`  allow: ${condition}nomad allow ${quoteForWindows(Fingerprint)}`];
}

/** What to do about a real secret. Suggests Redact only when it would not refuse. */
function forRealSecret(
  findings: Finding[],
  map: PathMap,
  nowMs: () => number,
  after: StoppedAfter,
): string[] {
  const start = '  A real secret: replace it at its provider';
  if (after === 'redact') {
    return [
      '  One that you allowed before: redacting changed its line, so run its nomad allow command again.',
      `${start}, and remove it from the file yourself. nomad could not redact it.`,
    ];
  }
  const reasons = new Set(findings.map((f) => redactAllPreflightOne(f, map, nowMs)));
  reasons.delete(null);
  if (reasons.size === 0) {
    return [
      `${start}, then run nomad push --redact-all. That redacts everything you did not allow, listed here or not.`,
    ];
  }
  return [
    `${start}, and remove it from the file yourself. nomad push --redact-all would stop now:`,
    ...[...reasons].map((reason) => `    - ${escapeUnsafe(String(reason))}`),
  ];
}

/**
 * The message of a verdict, and below it each finding as the push menu shows it, so never the whole
 * secret. Without findings, as when the scan failed, it is only the message.
 *
 * @param verdict - What the scan found. After `allow`, the scan from before the entries: a secret it
 *   does not know about is not blanked out of the text next to another one.
 * @param map - Parsed `path-map.json`.
 * @param repo - Sync repo root.
 * @param nowMs - Clock for the check whether a session is in use.
 * @param after - What stopped.
 */
export function withFindings(
  verdict: LeakVerdict,
  map: PathMap,
  repo: string,
  nowMs: () => number,
  after: StoppedAfter,
): string | null {
  const { findings, recovery } = verdict;
  if (findings.length === 0) return recovery;
  const readLine = makeDefaultReadLine(repo);
  const groups = groupFindingsForPrompt(findings, readLine);
  const rows = groups.slice(0, MAX_LISTED).flatMap((group, i) => {
    const peers = sharedFingerprintPeers(groups, i);
    const others = othersOnLine(findings, group);
    const about = describeGroup(group, i + 1, groups.length, readLine, peers, others);
    return ['', ...about, ...allowRow(group[0], peers)];
  });
  const more = groups.length - MAX_LISTED;
  if (more > 0) {
    rows.push(
      '',
      `And ${more} more that are not listed. To see them, allow or remove some of the ones above and run nomad push again.`,
    );
  }
  if (after === 'allow') {
    rows.push('', 'Findings were left, so nothing was sent, and nothing from this run is allowed.');
  }
  return [
    recovery,
    ...rows,
    '',
    'To answer without the menu:',
    '  A false positive: run its nomad allow command, before you redact anything.',
    ...forRealSecret(findings, map, nowMs, after),
  ].join('\n');
}

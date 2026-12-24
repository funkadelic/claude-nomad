/**
 * Gate for the Allow action's `.gitleaksignore` write.
 *
 * A gitleaks fingerprint is `file:rule:line` with no column, so every finding
 * matching one rule on one line shares it. An entry covers all of them while the
 * line stays the same, including a DIFFERENT secret the user triaged separately.
 *
 * So the entry is written only when every finding sharing the fingerprint was
 * allowed, and the staged file is still what the push scanned. Otherwise the
 * next scan asks about what is left.
 */

import { appendGitleaksIgnore } from '../../redact/core.ts';
import type { Finding } from '../gitleaks.scan.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { gitCaptureRaw, warn } from '../../../core/utils.ts';
import { type FindingAction, findingKey, sessionIdFromFinding } from './seams.ts';

/** The subset of the dispatch context this gate reads: the answers, and the dropped sessions. */
export type ClearedState = {
  actions: Map<string, FindingAction>;
  droppedSids: Set<string>;
};

/** Lists the repo paths whose file is not what the push scanned; `null` when git cannot tell. */
export type ChangedFiles = () => Set<string> | null;

/**
 * Note what git has staged. Call it right after a scan, before any prompt: a file can be changed and
 * staged again while the menu is open.
 *
 * @param repo - Sync repo root.
 */
export function noteScanned(repo: string): ChangedFiles {
  const ask = (...args: string[]): string | null => {
    try {
      return gitCaptureRaw(args, repo);
    } catch {
      return null;
    }
  };
  const tree = ask('write-tree');
  return () => {
    const names = tree && ask('diff', '--no-renames', '--name-only', '-z', tree.trim());
    return names === null ? null : new Set(names.split('\0').filter(Boolean));
  };
}

/**
 * Group findings by fingerprint so the gate can ask, for one Allow, what else
 * that same ignore entry would suppress.
 *
 * @param findings All findings from the current verdict.
 * @returns Findings keyed by their gitleaks fingerprint.
 */
function byFingerprint(findings: Finding[]): Map<string, Finding[]> {
  const groups = new Map<string, Finding[]>();
  for (const f of findings) {
    // An empty fingerprint identifies nothing, so grouping on it would lump
    // unrelated findings together and put a blank id in the held-back notice.
    // appendGitleaksIgnore already refuses to write one, so this is precision
    // rather than a second guard on the write.
    if (f.Fingerprint.length === 0) continue;
    const existing = groups.get(f.Fingerprint);
    if (existing === undefined) groups.set(f.Fingerprint, [f]);
    else existing.push(f);
  }
  return groups;
}

/**
 * Write the `.gitleaksignore` entry for every fingerprint whose findings were
 * all allowed in a file that did not change, and report the ones held back.
 *
 * A held-back Allow is not a failure: the finding it covers stays in the tree,
 * so the next scan asks about it again. A file that Redact rewrote has changed.
 *
 * @param findings All findings from the current verdict.
 * @param state The dispatch pass's action map and dropped sessions.
 * @param repo Repo root resolved once by the calling command.
 * @param changedFiles Lists the files that changed since the push scan, or `null` when unknown.
 */
export function applyDeferredAllows(
  findings: Finding[],
  state: ClearedState,
  repo: string,
  changedFiles: ChangedFiles,
): void {
  const isAllowed = (f: Finding): boolean => state.actions.get(findingKey(f)) === 'allow';
  if (!findings.some(isAllowed)) return;
  const changed = changedFiles();
  const cleared: Finding[] = [];
  for (const [fingerprint, peers] of byFingerprint(findings)) {
    // Drop leaves the session out of the push, so an entry would be for nothing.
    const sid = sessionIdFromFinding(peers[0]);
    if ((sid !== null && state.droppedSids.has(sid)) || !peers.some(isAllowed)) continue;
    const name = escapeUnsafe(fingerprint);
    if (!peers.every(isAllowed)) {
      warn(
        `not allowing ${name} yet: you did not allow every secret on that line, and the entry would cover them all. The next scan asks about what is left`,
      );
    } else if (changed === null) {
      warn(
        `not allowing ${name} yet: git could not check whether the file changed since nomad scanned it. The next scan asks about it again`,
      );
    } else if (changed.has(peers[0].File)) {
      warn(
        `not allowing ${name} yet: the file has changed since nomad scanned it. The next scan asks about what is left`,
      );
    } else {
      cleared.push(...peers);
    }
  }
  appendGitleaksIgnore(cleared, repo);
}

/**
 * I/O action dispatchers for the push-time recovery menu: `applyAllow`,
 * `collectActions`, `dispatchActions`, `allowAllFindings`,
 * `allowFindingsByRule`.
 * Pure seams live in `commands/push/recovery/seams.ts`; lock-free drop
 * helper in `commands/push/recovery/drop.ts`; the `--redact-all` batch half
 * lives in `commands/push/recovery/redact-all.ts`.
 */

import { readFileSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';

import type { PathMap } from '../../../core/config.ts';
import { repoHome } from '../../../core/config.ts';
import { appendGitleaksIgnore } from '../../redact/core.ts';
import { applyDeferredAllows, type ChangedFiles, noteScanned } from './allow-gate.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import { applyRedact } from './redact.ts';
import { dropSessionFromStaged } from './drop.ts';
import { applyMemoryRedact, isMemoryFindingPath, memoryFileFromFinding } from './memory.ts';
import { applySkillRedact, isSkillFindingPath } from './skills.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { log } from '../../../core/utils.ts';
import { applyExtraRedact, isExtraFindingPath } from './extras.ts';
import {
  buildPromptHeader,
  groupFindingsForPrompt,
  offeredActions,
  sharedFingerprintPeers,
} from './display.ts';
import {
  type FindingAction,
  type PromptFn,
  findingKey,
  parseAction,
  sessionIdFromFinding,
} from './seams.ts';

export type { FindingAction, PromptFn };
export { findingKey, parseAction };

/**
 * Batch-allow all findings non-interactively (the `--allow-all` path). Appends
 * every finding's `Fingerprint` to `.gitleaksignore` via the idempotent
 * `appendGitleaksIgnore`. Duplicate fingerprints across findings collapse to one
 * line because `appendGitleaksIgnore` skips fingerprints already present.
 * Does not require a TTY. No re-scan: the caller is responsible for re-staging
 * and re-scanning after this call.
 *
 * @param findings All findings from the current verdict.
 * @param repo Repo root resolved once by the calling command.
 */
export function allowAllFindings(findings: Finding[], repo: string): void {
  appendGitleaksIgnore(findings, repo);
}

/**
 * Batch-allow findings whose `RuleID` matches `ruleId` (the `--allow <rule>`
 * path). Appends matching fingerprints to `.gitleaksignore` via the idempotent
 * `appendGitleaksIgnore`. Non-matching findings are untouched. Returns the
 * count of findings matched so the caller can emit a no-op notice when zero
 * findings matched. Because `appendGitleaksIgnore` is idempotent, the matched
 * count may exceed the number of new lines actually written (duplicates are
 * skipped). No re-scan: the caller is responsible for re-staging and re-scanning
 * after this call.
 *
 * @param findings All findings from the current verdict.
 * @param ruleId The gitleaks rule id to match against `Finding.RuleID`.
 * @param repo Repo root resolved once by the calling command.
 * @returns Number of findings matched (0 when no findings matched).
 */
export function allowFindingsByRule(findings: Finding[], ruleId: string, repo: string): number {
  const matched = findings.filter((f) => f.RuleID === ruleId);
  appendGitleaksIgnore(matched, repo);
  return matched.length;
}

/**
 * Build the real line reader for `collectActions`. Resolves `repoHome()` once
 * per call, joins with the finding's repo-relative `File`, reads the file, and
 * returns the 1-indexed line. Returns null on any error (missing file, out-of-
 * range line index, or a thrown read exception). Confines reads to the repo
 * root: an absolute `file` or one whose resolved path escapes `repo` (via
 * `..`) returns null rather than reading an unintended local file.
 */
function makeDefaultReadLine(repo: string): (file: string, line: number) => string | null {
  // Memoized per reader instance: grouping resolves every finding and
  // rendering then resolves every group, so one transcript would otherwise be
  // read and split once per finding AND once per group. The grouping pass runs
  // before any prompt, so on a large transcript with many findings that read
  // amplification is visible as a stall rather than absorbed by user think
  // time. Scoped to one collectActions call, so nothing is cached across runs.
  const cache = new Map<string, string[]>();
  return (file: string, line: number): string | null => {
    try {
      const repoRoot = resolve(repo);
      const target = resolve(repoRoot, file);
      if (isAbsolute(file) || (target !== repoRoot && !target.startsWith(repoRoot + sep))) {
        return null;
      }
      let lines = cache.get(target);
      if (lines === undefined) {
        lines = readFileSync(target, 'utf8').split(/\r?\n/);
        cache.set(target, lines);
      }
      // 1-indexed; an out-of-range line (including 0 or negative) reads undefined.
      return lines[line - 1] ?? null;
    } catch {
      return null;
    }
  };
}

/**
 * Ask until the answer is one of `offered`. An answer is never repeated on screen, as it could be a
 * pasted secret.
 */
async function askAction(
  prompt: PromptFn,
  header: string,
  offered: FindingAction[],
): Promise<FindingAction> {
  let action = parseAction(await prompt(header + '> '));
  while (action === null || !offered.includes(action)) {
    const keys = offered.map((a) => a[0].toUpperCase()).join(', ');
    action = parseAction(await prompt(`  That is not a choice here. Type one of: ${keys}\n> `));
  }
  return action;
}

/** What to say about Redact before the user chooses: why it is missing, or what else it replaces. */
function redactNote(group: Finding[], findings: Finding[], blocker: string | null): string {
  if (blocker !== null) return `Redact is not offered: ${blocker}`;
  const placeOf = (f: Finding): string => sessionIdFromFinding(f) ?? f.File;
  const isAlone = findings.every((f) => group.includes(f) || placeOf(f) !== placeOf(group[0]));
  const place = sessionIdFromFinding(group[0]) === null ? 'file' : 'session';
  // The push scans only changed lines, but Redact scans whole files, so it can find more.
  const others = isAlone ? 'also older ones this push does not ask about' : 'also ones you allow';
  return `Redact replaces every secret gitleaks finds in this ${place}, ${others}`;
}

/**
 * Walk all findings, grouped by fingerprint AND resolved secret value via
 * `groupFindingsForPrompt`, and prompt the user for one action per
 * group. The chosen action is applied to every finding in the group, so N
 * occurrences of the same secret on one line ask one question and the
 * returned map still carries one entry per finding (never per group):
 * `dispatchActions` and the `unresolved` filter in
 * `commands/push/recovery/recovery.ts` both look up by `findingKey`. Defaults to
 * `'skip'` on empty input. Delegates the entire prompt text to
 * `buildPromptHeader`, so the user can distinguish a real secret from a
 * documented fixture without ever seeing the raw value.
 *
 * @param findings The findings to present.
 * @param prompt An injectable prompt function (one question per group).
 * @param readLine Optional injectable line reader seam. Defaults to a real
 *   reader that resolves `repoHome()` once and reads the repo-relative file.
 * @param blockerOf Why Redact cannot be offered for a finding, or null when it can.
 * @returns Populated actions map, one entry per finding.
 */
export async function collectActions(
  findings: Finding[],
  prompt: PromptFn,
  readLine?: (file: string, line: number) => string | null,
  blockerOf: (f: Finding) => string | null = () => null,
): Promise<Map<string, FindingAction>> {
  const reader = readLine ?? makeDefaultReadLine(repoHome());
  const groups = groupFindingsForPrompt(findings, reader);
  const actions = new Map<string, FindingAction>();
  for (let i = 0; i < groups.length; i++) {
    const group = groups[i];
    const peers = sharedFingerprintPeers(groups, i);
    // Other findings sharing this one's line: their values are excised from
    // the label context so triaging one secret never displays another.
    const siblings = findings.filter(
      (o) => o.File === group[0].File && o.StartLine === group[0].StartLine && !group.includes(o),
    );
    const blocker = blockerOf(group[0]);
    const redact = { isOffered: blocker === null, note: redactNote(group, findings, blocker) };
    const header = buildPromptHeader(group, i + 1, groups.length, reader, peers, siblings, redact);
    const action = await askAction(prompt, header, offeredActions(group[0], redact.isOffered));
    for (const f of group) {
      actions.set(findingKey(f), action);
    }
  }
  return actions;
}

/**
 * Loop-invariant context for `dispatchOne`, built once by `dispatchActions`
 * before iterating findings. Bundling these keeps `dispatchOne` to two
 * parameters. The sets are mutated in place: each session or file is acted on
 * once per round, also when that fails.
 */
type DispatchCtx = {
  actions: Map<string, FindingAction>;
  ts: string;
  map: PathMap;
  nowMs: () => number;
  repo: string;
  scan: ScanFn;
  drop: (sid: string, map: PathMap) => boolean;
  rewrites?: Rewrites;
  redactedSids: Set<string>;
  droppedSids: Set<string>;
  redactedFiles: Set<string>;
};

/**
 * Redact the file of a project-level `memory/` finding
 * (any file type, arbitrarily nested), reached from `dispatchOne` when
 * `sessionIdFromFinding` returns null (a session id cannot be resolved).
 * `memoryFileFromFinding` matches any file under `memory/` (flat or nested,
 * `.md` or not), so a null parse here is a bare `memory/` prefix with no
 * trailing file (not a real finding path); it logs a manual-scrub hint rather
 * than silently no-oping.
 *
 * @param f The finding to act on.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchMemory(f: Finding, ctx: DispatchCtx): void {
  if (memoryFileFromFinding(f) === null) {
    // dispatchNonSession only routes memory-path findings here, so a null parse
    // is a bare `memory/` prefix with no trailing file, not a genuine
    // non-memory finding (those no-op in dispatchNonSession).
    log(`memory path not auto-redactable: ${f.File}; scrub it by hand or choose Skip`);
    return;
  }
  applyMemoryRedact(f, ctx.ts, ctx.map, ctx.scan);
}

/**
 * Redact the file of a finding outside a session, once per file and round. The menu offers neither
 * Drop for these nor Redact for a file nomad does not change, so such an answer is only reported.
 *
 * @param f The finding to act on.
 * @param action The triaged action, not Allow or Skip.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchNonSession(f: Finding, action: FindingAction, ctx: DispatchCtx): void {
  const isKnown = isMemoryFindingPath(f) || isSkillFindingPath(f) || isExtraFindingPath(f);
  if (action !== 'redact' || !isKnown) {
    log(`nomad cannot ${action} ${escapeUnsafe(f.File)}, so it was not changed`);
    return;
  }
  if (ctx.redactedFiles.has(f.File)) return;
  ctx.redactedFiles.add(f.File);
  if (isMemoryFindingPath(f)) dispatchMemory(f, ctx);
  else if (isSkillFindingPath(f)) applySkillRedact(f, ctx.ts, ctx.scan);
  else applyExtraRedact(f, ctx.ts, ctx.map, ctx.scan);
}

/**
 * Apply one finding's triaged action against local state. Extracted from
 * `dispatchActions` so each function stays under the cognitive-complexity gate.
 * Drop wins: once a session id appears in `ctx.droppedSids`, subsequent redact
 * or allow actions for findings in that session are skipped.
 *
 * @param f The finding to act on.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchOne(f: Finding, ctx: DispatchCtx): void {
  const action = ctx.actions.get(findingKey(f)) ?? 'skip';
  // Allow is deferred to applyDeferredAllows, which runs once the redact/drop
  // ledgers are filled in and can tell whether the fingerprint would also
  // suppress a secret that was never cleaned.
  if (action === 'skip' || action === 'allow') return;
  const sid = sessionIdFromFinding(f);
  // Drop wins: a dropped session short-circuits every later action for it, so
  // nothing is rewritten for content that was held back from the push.
  if (sid !== null && ctx.droppedSids.has(sid)) return;
  if (sid === null) {
    dispatchNonSession(f, action, ctx);
    return;
  }
  if (action === 'drop') {
    ctx.droppedSids.add(sid);
    if (ctx.drop(sid, ctx.map)) {
      log(
        `dropped session ${sid} from this push (local transcript kept; the secret remains in your local copy)`,
      );
    }
    return;
  }
  if (action === 'redact' && !ctx.redactedSids.has(sid)) {
    ctx.redactedSids.add(sid);
    applyRedact(f, ctx.ts, ctx.map, ctx.nowMs, ctx.scan, ctx.rewrites);
  }
}

/**
 * The sessions that `dispatchActions` drops without redacting them first.
 *
 * @param findings Full findings list from the current verdict.
 * @param actions The action map returned by `collectActions`.
 */
export function onlyDropped(
  findings: readonly Finding[],
  actions: ReadonlyMap<string, FindingAction>,
): Set<string> {
  const first = new Map<string, FindingAction>();
  for (const f of findings) {
    const sid = sessionIdFromFinding(f);
    const action = actions.get(findingKey(f));
    if (sid === null || first.has(sid)) continue;
    if (action === 'drop' || action === 'redact') first.set(sid, action);
  }
  return new Set([...first].flatMap(([sid, action]) => (action === 'drop' ? [sid] : [])));
}

/**
 * Dispatch all non-skip actions from the triage map against local state.
 * Redacted sessions are de-duplicated: the first finding for a given session
 * triggers the in-place rewrite; subsequent findings for the same session are
 * skipped (the rewrite already covered all findings in one pass).
 *
 * @param findings Full findings list from the current verdict.
 * @param actions The action map returned by `collectActions`.
 * @param opts Loop-invariant inputs for the dispatch pass.
 * @param opts.ts Backup timestamp.
 * @param opts.map Parsed path-map.
 * @param opts.nowMs Injectable clock.
 * @param opts.repo Repo root resolved once by the calling command.
 * @param opts.scan Injectable scan function for `applyRedact` (default: `scanFile`).
 * @param opts.drop Injectable Drop action, which puts the staged copies back to HEAD (default: `dropSessionFromStaged`).
 * @param opts.rewrites Collects the local session files Redact rewrites.
 * @param opts.changedFiles From `noteScanned`, called right after the scan (default: called now).
 */
export function dispatchActions(
  findings: Finding[],
  actions: Map<string, FindingAction>,
  opts: {
    ts: string;
    map: PathMap;
    nowMs: () => number;
    repo: string;
    scan?: ScanFn;
    drop?: (sid: string, map: PathMap) => boolean;
    rewrites?: Rewrites;
    changedFiles?: ChangedFiles;
  },
): void {
  const { ts, map, nowMs, repo, scan = scanFile, drop = dropSessionFromStaged, rewrites } = opts;
  const { changedFiles = noteScanned(repo) } = opts;
  const ctx: DispatchCtx = {
    actions,
    ts,
    map,
    nowMs,
    repo,
    scan,
    drop,
    rewrites,
    redactedSids: new Set<string>(),
    droppedSids: new Set<string>(),
    redactedFiles: new Set<string>(),
  };
  for (const f of findings) {
    dispatchOne(f, ctx);
  }
  applyDeferredAllows(findings, ctx, repo, changedFiles);
}

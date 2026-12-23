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
import { applyDeferredAllows } from './allow-gate.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import { applyRedact } from './redact.ts';
import { dropSessionFromStaged } from './drop.ts';
import { applyMemoryRedact, isMemoryFindingPath, memoryFileFromFinding } from './memory.ts';
import { applySkillRedact, isSkillFindingPath, skillFileFromFinding } from './skills.ts';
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
  for (const f of findings) {
    appendGitleaksIgnore(f.Fingerprint, repo);
  }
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
  let count = 0;
  for (const f of findings) {
    if (f.RuleID === ruleId) {
      appendGitleaksIgnore(f.Fingerprint, repo);
      count++;
    }
  }
  return count;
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
    const header = buildPromptHeader(group, i + 1, groups.length, reader, peers, siblings, blocker);
    const action = await askAction(prompt, header, offeredActions(group[0], blocker));
    for (const f of group) {
      actions.set(findingKey(f), action);
    }
  }
  return actions;
}

/**
 * Loop-invariant context for `dispatchOne`, built once by `dispatchActions`
 * before iterating findings. Bundling these keeps `dispatchOne` to two
 * parameters. The `redactedSids` and `droppedSids` sets are mutated in place so
 * per-session de-duplication is maintained across the caller's loop.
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
  redactedMemory: Set<string>;
  redactedSkills: Set<string>;
  redactedExtras: Set<string>;
};

/**
 * Apply one finding's triaged action for a project-level `memory/` finding
 * (any file type, arbitrarily nested), reached from `dispatchOne` when
 * `sessionIdFromFinding` returns null (a session id cannot be resolved).
 * `'allow'` and `'skip'` are handled by the caller before this function is
 * reached, so only `'redact'` and `'drop'` are meaningful here.
 * `memoryFileFromFinding` matches any file under `memory/` (flat or nested,
 * `.md` or not), so a null parse here is a bare `memory/` prefix with no
 * trailing file (not a real finding path); it logs a manual-scrub hint rather
 * than silently no-oping.
 *
 * @param f The finding to act on.
 * @param action The triaged action.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchMemory(f: Finding, action: FindingAction, ctx: DispatchCtx): void {
  const parsed = memoryFileFromFinding(f);
  if (parsed === null) {
    // dispatchNonSession only routes memory-path findings here, so a null parse
    // is a bare `memory/` prefix with no trailing file, not a genuine
    // non-memory finding (those no-op in dispatchNonSession).
    log(`memory path not auto-redactable: ${f.File}; scrub it by hand or choose Skip`);
    return;
  }
  if (action === 'drop') {
    log('memory files cannot be dropped; use Redact or Skip');
    return;
  }
  // Only 'redact' can reach here: dispatchOne handles 'skip' and 'allow'
  // before calling this function, and 'drop' returned just above.
  const memKey = `${parsed.logical}/${parsed.relPath}`;
  if (ctx.redactedMemory.has(memKey)) return;
  if (applyMemoryRedact(f, ctx.ts, ctx.map, ctx.scan)) ctx.redactedMemory.add(memKey);
}

/**
 * Apply one finding's triaged action for a `shared/skills/<name>/<relPath>`
 * finding, reached from `dispatchNonSession` when the finding is not a
 * project-level memory file. `'allow'` and `'skip'` are handled by the caller
 * before this function is reached, so only `'redact'` and `'drop'` are
 * meaningful here. A skill is a host-uniform global artifact (no `PathMap`
 * lookup), so unlike `dispatchMemory`, `skillFileFromFinding` returning null
 * here is a genuine no-op: `dispatchNonSession` only calls this function when
 * `isSkillFindingPath` already matched, so a null parse means the shape
 * matched the directory prefix but not the full `<name>/<relPath>` pattern.
 *
 * @param f The finding to act on.
 * @param action The triaged action.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchSkill(f: Finding, action: FindingAction, ctx: DispatchCtx): void {
  const parsed = skillFileFromFinding(f);
  if (parsed === null) return;
  if (action === 'drop') {
    log('skill files cannot be dropped; use Redact or Skip');
    return;
  }
  // Only 'redact' can reach here: dispatchOne handles 'skip' and 'allow'
  // before calling this function, and 'drop' returned just above.
  const skillKey = `${parsed.name}/${parsed.relPath}`;
  if (ctx.redactedSkills.has(skillKey)) return;
  if (applySkillRedact(f, ctx.ts, ctx.scan)) ctx.redactedSkills.add(skillKey);
}

/**
 * Route a `sid === null` finding (no resolvable session id) to the correct
 * non-session dispatcher, extracted so `dispatchOne` stays under the
 * cognitive-complexity gate. Tries project-level memory first, then a
 * global skill file, then a project file. The menu offers neither Redact nor
 * Drop for any other file, so one that gets here is reported as not changed.
 *
 * @param f The finding to act on.
 * @param action The triaged action.
 * @param ctx Loop-invariant dispatch context (see `DispatchCtx`).
 */
function dispatchNonSession(f: Finding, action: FindingAction, ctx: DispatchCtx): void {
  if (isMemoryFindingPath(f)) {
    dispatchMemory(f, action, ctx);
    return;
  }
  if (isSkillFindingPath(f)) {
    dispatchSkill(f, action, ctx);
    return;
  }
  if (action === 'redact' && isExtraFindingPath(f)) {
    if (ctx.redactedExtras.has(f.File)) return;
    if (applyExtraRedact(f, ctx.ts, ctx.map, ctx.scan)) ctx.redactedExtras.add(f.File);
    return;
  }
  log(`nomad cannot ${action} ${escapeUnsafe(f.File)}, so it was not changed`);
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
    if (applyRedact(f, ctx.ts, ctx.map, ctx.nowMs, ctx.scan, ctx.rewrites))
      ctx.redactedSids.add(sid);
  }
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
  },
): void {
  const { ts, map, nowMs, repo, scan = scanFile, drop = dropSessionFromStaged, rewrites } = opts;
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
    redactedMemory: new Set<string>(),
    redactedSkills: new Set<string>(),
    redactedExtras: new Set<string>(),
  };
  for (const f of findings) {
    dispatchOne(f, ctx);
  }
  applyDeferredAllows(findings, ctx, repo);
}

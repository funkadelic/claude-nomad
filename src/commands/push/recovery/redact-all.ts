/**
 * Non-interactive `--redact-all` batch redaction for the push-time recovery
 * menu: `redactAllFindings`, plus its private preflight and dedupe helpers.
 * Pure seams live in `commands/push/recovery/seams.ts`; the interactive
 * Allow-dispatch half lives in `commands/push/recovery/actions.ts`.
 */

import type { PathMap } from '../../../core/config.ts';
import { escapeUnsafe } from '../../../core/escape-unsafe.ts';
import { redactBlocker } from './by-hand.ts';
import { applyExtraRedact, isExtraFindingPath } from './extras.ts';
import { applyRedact, preflightRedactable } from './redact.ts';
import { applyMemoryRedact, memoryFileFromFinding, preflightMemoryRedactable } from './memory.ts';
import { applySkillRedact, preflightSkillRedactable, skillFileFromFinding } from './skills.ts';
import type { Finding, ScanFn } from '../gitleaks.scan.ts';
import { scanFile } from '../gitleaks.scan.ts';
import type { Rewrites } from '../../../sync/remap.base.ts';
import { NomadFatal } from '../../../core/utils.ts';
import { findingKey, sessionIdFromFinding } from './seams.ts';

/**
 * Deterministic dedupe key for one finding in the `--redact-all` preflight
 * and redact loops: the session id when resolvable, else the memory file's
 * `logical/filename` when the finding is a project-level `memory/*.md`
 * finding, else the skill's `skill:name/relPath` when the finding is a
 * `shared/skills/<name>/<relPath>` finding, else the path of a project file,
 * else the finding's own `findingKey` (any other file, refused individually by
 * `redactBlocker`).
 *
 * @param f The finding to key.
 * @returns The dedupe key.
 */
function redactAllDedupeKey(f: Finding): string {
  const sid = sessionIdFromFinding(f);
  if (sid !== null) return sid;
  const memParsed = memoryFileFromFinding(f);
  if (memParsed !== null) return `${memParsed.logical}/${memParsed.relPath}`;
  const skillParsed = skillFileFromFinding(f);
  if (skillParsed !== null) return `skill:${skillParsed.name}/${skillParsed.relPath}`;
  return isExtraFindingPath(f) ? f.File : findingKey(f);
}

/**
 * No-mutation preflight for one finding in the `--redact-all` batch. Routes a
 * project-level memory finding (`sid === null` and `memoryFileFromFinding`
 * matches) to `preflightMemoryRedactable`, a skill finding (`sid === null`,
 * not a memory file, `skillFileFromFinding` matches) to
 * `preflightSkillRedactable`, any other file outside a session to
 * `redactBlocker`, and a session finding to `preflightRedactable`.
 *
 * @param f Finding to preflight.
 * @param map Parsed path-map.
 * @param nowMs Injectable clock for the live-session mtime check.
 * @returns A refusal reason string, or null when the finding would proceed.
 */
function redactAllPreflightOne(f: Finding, map: PathMap, nowMs: () => number): string | null {
  if (sessionIdFromFinding(f) === null) {
    if (memoryFileFromFinding(f) !== null) return preflightMemoryRedactable(f, map);
    if (skillFileFromFinding(f) !== null) return preflightSkillRedactable(f);
    const blocker = redactBlocker(f, map);
    return blocker && `${escapeUnsafe(f.File)}: ${blocker}`;
  }
  return preflightRedactable(f, map, nowMs);
}

/**
 * Apply the redact action for one finding in the `--redact-all` batch. The
 * preflight pass refused every kind but these four.
 *
 * @param f The finding to redact.
 * @param ts Backup timestamp.
 * @param map Parsed path-map.
 * @param nowMs Injectable clock.
 * @param scan Injectable scan function.
 * @param rewrites Collects the local session files that were rewritten.
 * @returns True when the redaction was applied.
 */
function redactAllOne(
  f: Finding,
  ts: string,
  map: PathMap,
  nowMs: () => number,
  scan: ScanFn,
  rewrites?: Rewrites,
): boolean {
  if (sessionIdFromFinding(f) !== null) return applyRedact(f, ts, map, nowMs, scan, rewrites);
  if (memoryFileFromFinding(f) !== null) return applyMemoryRedact(f, ts, map, scan);
  if (skillFileFromFinding(f) !== null) return applySkillRedact(f, ts, scan);
  return applyExtraRedact(f, ts, map, scan);
}

/**
 * Batch-redact all findings non-interactively (the `--redact-all` path).
 * Does not require a TTY. Sessions, project-level `memory/*.md` files,
 * `shared/skills/**` files and project files are each de-duplicated: the first
 * finding per session or file triggers the rewrite.
 *
 * All-or-nothing: a no-mutation preflight (`preflightRedactable`,
 * `preflightMemoryRedactable` for a memory finding, `preflightSkillRedactable`
 * for a skill finding, or `redactBlocker` for any other file) runs over every
 * distinct session or file first. If any finding is refused for a
 * deterministic reason (a kind of file nomad does not change,
 * unlocatable transcript, an active session, an unmapped staged copy, or an
 * unresolvable memory, skill or project file), the whole batch throws `NomadFatal`
 * BEFORE any local file is rewritten. Without this, an earlier session,
 * memory file, or skill file would be scrubbed on disk and the push would
 * only abort later on the re-scan, leaving surprising partial local state
 * from a flag the user expects to be all-or-nothing.
 *
 * @param findings All findings from the current verdict.
 * @param ts Backup timestamp.
 * @param map Parsed path-map.
 * @param nowMs Injectable clock.
 * @param scan Injectable scan function for `applyRedact` (default: `scanFile`).
 * @param rewrites Collects the local session files that were rewritten.
 */
export function redactAllFindings(
  findings: Finding[],
  ts: string,
  map: PathMap,
  nowMs: () => number,
  scan: ScanFn = scanFile,
  rewrites?: Rewrites,
): void {
  const refusals: string[] = [];
  const preflighted = new Set<string>();
  for (const f of findings) {
    const dedupeKey = redactAllDedupeKey(f);
    if (preflighted.has(dedupeKey)) continue;
    preflighted.add(dedupeKey);
    const reason = redactAllPreflightOne(f, map, nowMs);
    if (reason !== null) refusals.push(reason);
  }
  if (refusals.length > 0) {
    throw new NomadFatal(
      `--redact-all cannot redact every finding, so no changes were made:\n` +
        refusals.map((r) => `  - ${r}`).join('\n') +
        `\n  Re-run without --redact-all to triage these interactively (Drop session / Skip),` +
        ` or end any active session and retry.`,
    );
  }

  const redacted = new Set<string>();
  for (const f of findings) {
    const dedupeKey = redactAllDedupeKey(f);
    if (redacted.has(dedupeKey)) continue;
    if (redactAllOne(f, ts, map, nowMs, scan, rewrites)) redacted.add(dedupeKey);
  }
}

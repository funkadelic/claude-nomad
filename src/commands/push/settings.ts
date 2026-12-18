import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { claudeHome, HOST } from '../../core/config.ts';
import {
  classifySettingsDrift,
  describeSettings,
  keyLabel,
  keyList,
  partitionByCaptureExclusion,
} from '../../sync/settings-classify.ts';
import { blockedNestedEntries } from '../../sync/settings-guard.ts';
import { readWrittenEntryIds, readWrittenSettingsKeys } from '../../sync/settings-written.ts';
import { baseHasGsdHookEntries, stripGsdHookEntries } from '../../sync/hooks-filter.ts';
import { warn } from '../../core/utils.ts';
import { backupRepoWrite, freshBackupTs, writeJsonAtomic } from '../../core/utils.fs.ts';
import { deepMerge, readJson } from '../../core/utils.json.ts';

/**
 * Idempotent gsd-hook strip for the push write-path. Reads
 * `shared/settings.base.json`, applies `stripGsdHookEntries`, and on a real
 * change backs up via `backupRepoWrite` then writes atomically via
 * `writeJsonAtomic`. If the stripped result deep-equals the original (no gsd
 * entries present) the function returns without writing (no backup, no mtime
 * change). Best-effort: a missing or unparseable base is silently skipped.
 *
 * Must only be called on the REAL-push path (!dryRun). The function is
 * push-only by design: pull is a read-side operation and stays
 * non-destructive, so this strip has no pull-side counterpart.
 *
 * @param repo - Resolved repo root path for this invocation.
 * @param backup - Resolved backup root path for this invocation.
 */
export function stripGsdHooksFromBase(repo: string, backup: string): void {
  const basePath = join(repo, 'shared', 'settings.base.json');
  if (!existsSync(basePath)) return;
  let base: Record<string, unknown>;
  try {
    base = readJson<Record<string, unknown>>(basePath);
  } catch {
    return; // unparseable: skip silently (best-effort)
  }
  // Use the single shared predicate so an empty hooks: {} scaffold is NOT treated
  // as dirty (no gsd entries present means nothing to strip).
  if (!baseHasGsdHookEntries(base)) return;
  const stripped = stripGsdHookEntries(base);
  const ts = freshBackupTs(backup);
  backupRepoWrite(basePath, ts, repo);
  writeJsonAtomic(basePath, stripped);
}

/**
 * The warning for settings the repo does not have yet: one line for a single
 * setting, otherwise one indented line per setting with the fix on its own line.
 * @param labels - Labels already passed through `keyLabel` (non-empty).
 */
function aheadDriftMessage(labels: string[]): string {
  if (labels.length === 1) {
    return (
      `your settings.json has ${describeSettings(labels).phrase} that is not yet in the repo; ` +
      `run 'nomad capture-settings' to save it (or 'nomad capture-settings --host' for host-specific values).`
    );
  }
  return [
    `your settings.json has ${labels.length} settings that are not yet in the repo:`,
    ...labels.map((label) => `    ${keyList([label])}`),
    `  run 'nomad capture-settings' to save them (or 'nomad capture-settings --host' for host-specific values).`,
  ].join('\n');
}

/**
 * Read-only ahead-drift check for the push flow. Loads the repo's base +
 * host settings, computes the expected merge, and compares it against the live
 * `~/.claude/settings.json`. When the live file has keys not present in the
 * merge (the host is AHEAD), emits one `warn` naming the local-only keys and
 * pointing at `nomad capture-settings`.
 *
 * Only keys capture would actually promote are reported: credential- and
 * secret-bearing keys (`CAPTURE_EXCLUDED_KEYS`) are filtered out, so the warning
 * neither advises an action that would no-op nor names a secret-bearing key.
 *
 * Best-effort and tolerant: any missing file or parse error is a silent skip.
 * Never mutates anything; never sets `process.exitCode`.
 *
 * @param repo - Resolved repo root path for this invocation.
 */
export function reportSettingsAheadDrift(repo: string): void {
  const basePath = join(repo, 'shared', 'settings.base.json');
  if (!existsSync(basePath)) return;
  const settingsPath = join(claudeHome(), 'settings.json');
  if (!existsSync(settingsPath)) return;
  try {
    const base = readJson<Record<string, unknown>>(basePath);
    const hostPath = join(repo, 'hosts', `${HOST}.json`);
    const overrides = existsSync(hostPath) ? readJson<Record<string, unknown>>(hostPath) : {};
    const merged = deepMerge(base, overrides);
    const settings = readJson<Record<string, unknown>>(settingsPath);
    const { ahead } = classifySettingsDrift(merged, settings);
    const promotable = [
      ...partitionByCaptureExclusion(ahead).promotable.map(keyLabel),
      ...blockedNestedEntries(
        merged,
        settings,
        {},
        readWrittenSettingsKeys(),
        readWrittenEntryIds(),
      ).map((e) => e.label),
    ];
    if (promotable.length === 0) return;
    warn(aheadDriftMessage(promotable));
  } catch {
    // Malformed JSON or unreadable file: skip silently (best-effort).
  }
}

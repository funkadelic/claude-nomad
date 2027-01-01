/**
 * Pure section-builder helpers shared by `cmdPush` and `cmdPull` for the
 * doctor-style grouped tree. The builders are verb-agnostic: they take the
 * already-selected detail array (the wet `pushed`/`pulled` list or the dry-run
 * `wouldPush`/`wouldPull` list) plus the relevant skip count, so the same code
 * renders both push and pull rows. Row shapes mirror `nomad doctor`: one
 * `${green(okGlyph)} <item>` row per synced item, then a single collapsed
 * `${dim(infoGlyph)} <N> <noun>` count row instead of one row per skip.
 *
 * Sections returned here may be empty; `renderTree` (in `./output-tree.ts`)
 * skips empty sections, so a Sessions/Extras group with zero items and a zero
 * skip count never prints a header.
 */

import {
  dim,
  failGlyph,
  green,
  infoGlyph,
  okGlyph,
  red,
  warnGlyph,
  yellow,
} from '../../render/color.ts';
import { escapeUnsafe } from '../../core/escape-unsafe.ts';
import type { remapExtrasPush } from '../../sync/extras/extras.ts';
import { type DoctorSection, addItem, renderTree, section } from '../../render/output-tree.ts';
import type { LeakVerdict } from './leak-verdict.ts';
import type { GlobalConfigChange } from './global-config.ts';
import type { remapPush } from '../../sync/remap.ts';
import { summaryRow } from '../../render/summary.ts';
import { keyList } from '../../sync/settings-classify.ts';
import type { Merged } from '../taken-back.ts';

/**
 * Build the single collapsed count row, or `null` when `n` is zero. Used for
 * the "not in path-map" session skips and the "extras skipped" extras skips so
 * the noisy per-project skip lines fold into one row that points at
 * `nomad doctor` for the authoritative list.
 *
 * @param n - The skip count (no row is produced when `0`).
 * @param noun - The collapsed-row phrasing after the count (e.g.
 *   `'not in path-map (run nomad doctor -v to list)'` or `'extras skipped'`).
 * @returns The rendered ℹ︎ count row, or `null` when `n` is `0`.
 */
function collapsedSkipRow(n: number, noun: string): string | null {
  if (n <= 0) return null;
  return `${dim(infoGlyph)} ${n} ${noun}`;
}

/**
 * Build the Settings section for `cmdPull`. When `blocked` is empty, a
 * single `${green(okGlyph)} settings.json (base + <label>)` row. When `blocked`
 * is non-empty, a `${red(failGlyph)}` row naming the keys and the recovery
 * command instead (the write was skipped). When `removed` is non-empty, a
 * `${yellow(warnGlyph)}` row names them. Push has no Settings section, so
 * this helper is pull-only.
 *
 * @param label - The override-source tag from `regenerateSettings`.
 * @param blocked - The keys that stopped the settings.json write.
 * @param removed - The keys the write dropped because the repo no longer carries them.
 * @returns A `Settings` `DoctorSection` holding the one settings row.
 */
export function buildSettingsSection(
  label: string,
  blocked: string[],
  removed: string[] = [],
): DoctorSection {
  const s = section('Settings');
  if (blocked.length > 0) {
    addItem(
      s,
      `${red(failGlyph)} settings.json not written (${keyList(blocked)} not in the repo; run 'nomad capture-settings', or delete from ~/.claude/settings.json)`,
    );
    return s;
  }
  if (removed.length > 0) {
    addItem(
      s,
      `${yellow(warnGlyph)} settings.json (base + ${label}); removed ${keyList(removed)}, no longer in the repo`,
    );
    return s;
  }
  addItem(s, `${green(okGlyph)} settings.json (base + ${label})`);
  return s;
}

/**
 * Build the Sessions section: one ✓ row per synced logical name plus, when
 * `unmapped > 0`, a single collapsed `${unmapped} not in path-map` count row.
 * When `localOnly > 0` (pull only), a `⚠︎` WARN row follows the skip row
 * reporting retained-but-unpushed local-only session files. Push callers pass
 * the default `localOnly = 0`, so push output is byte-identical. Verb-agnostic:
 * pass `remapResult.pushed` (or `wouldPush`, or the pull-side `pulled`/
 * `wouldPull`) as `items`.
 *
 * @param items - The logical names synced this run.
 * @param unmapped - Count of path-map entries skipped for this host.
 * @param localOnly - Count of retained local-only session files (pull only).
 * @param grownKept - Count of transcripts kept because they grew locally (pull only).
 * @returns A `Sessions` `DoctorSection` (possibly empty).
 */
export function buildSessionsSection(
  items: string[],
  unmapped: number,
  localOnly = 0,
  grownKept = 0,
): DoctorSection {
  const s = section('Sessions');
  for (const logical of items) addItem(s, `${green(okGlyph)} ${logical}`);
  const skip = collapsedSkipRow(unmapped, 'not in path-map (run nomad doctor -v to list)');
  if (skip !== null) addItem(s, skip);
  if (localOnly > 0) {
    addItem(
      s,
      `${yellow(warnGlyph)} ${localOnly} local-only present, not in repo (push to reconcile)`,
    );
  }
  if (grownKept > 0) {
    addItem(
      s,
      `${yellow(warnGlyph)} ${grownKept} grew locally since last push, kept (push to reconcile)`,
    );
  }
  return s;
}

/**
 * Build the Extras section: one ✓ row per synced `<logical>/<dirname>` entry
 * plus, when `extrasSkipped > 0`, a single collapsed `${extrasSkipped} extras
 * skipped` count row. Verb-agnostic: pass the wet or dry detail array as
 * `items`.
 *
 * @param items - The `<logical>/<dirname>` entries synced this run.
 * @param extrasSkipped - Count of dirnames the whitelist declined to sync.
 * @returns An `Extras` `DoctorSection` (possibly empty).
 */
export function buildExtrasSection(items: string[], extrasSkipped: number): DoctorSection {
  const s = section('Extras');
  for (const entry of items) addItem(s, `${green(okGlyph)} ${entry}`);
  const skip = collapsedSkipRow(extrasSkipped, 'extras skipped');
  if (skip !== null) addItem(s, skip);
  return s;
}

/**
 * Build the Global config section: one `${green(okGlyph)} <label> <path>` row
 * per changed shared-config file. An empty `rows` array produces a zero-item
 * section, which `renderTree` skips (matching the Sessions/Extras empty
 * handling), so no "Global config" header prints when nothing changed.
 *
 * @param rows - Shared-config changes collected by `collectGlobalConfigChanges`.
 * @returns A `Global config` `DoctorSection` (possibly empty).
 */
export function buildGlobalConfigSection(rows: GlobalConfigChange[]): DoctorSection {
  const s = section('Global config');
  for (const row of rows) {
    addItem(s, `${green(okGlyph)} ${row.label} ${escapeUnsafe(row.path)}`);
  }
  return s;
}

/**
 * Collected per-run push state threaded through `cmdPush` so the grouped tree
 * can be assembled once at the end. `remap`/`extras` carry the detail arrays +
 * counts; `dryRun` selects the wet (`pushed`) vs would-* (`wouldPush`) arrays.
 * `globalConfig` carries the shared-config changes for the "Global config" section.
 */
export type PushState = {
  dryRun: boolean;
  remap: ReturnType<typeof remapPush>;
  extras: ReturnType<typeof remapExtrasPush>;
  globalConfig: GlobalConfigChange[];
  /** See `mergedSince`. */
  merged?: Merged;
  /** Whether the manifest says what went out. */
  isSettled?: boolean;
};

/**
 * Assemble the Global config / Sessions / Extras sections shared by the real
 * and dry-run push paths. Global config leads (empty sections are dropped by
 * `renderTree`); Sessions and Extras follow, selecting the wet `pushed` detail
 * arrays or the `wouldPush` arrays under `dryRun`. The Leak scan and Push
 * summary sections are appended by the caller in path-specific order.
 *
 * @param st - The collected push state.
 * @returns The ordered `[Global config, Sessions, Extras]` sections (any may be empty).
 */
function syncedSections(st: PushState): DoctorSection[] {
  const sessions = st.dryRun ? st.remap.wouldPush : st.remap.pushed;
  const extras = st.dryRun ? st.extras.wouldPush : st.extras.pushed;
  return [
    buildGlobalConfigSection(st.globalConfig),
    buildSessionsSection(sessions, st.remap.unmapped),
    buildExtrasSection(extras, st.extras.skipped),
  ];
}

/**
 * Build the single-row Push summary section from the combined unmapped count
 * (sessions + extras), the collision count, and the extras-skipped count.
 * Phrasing is delegated to `summaryRow` so it matches `emitSummary` exactly.
 *
 * @param st - The collected push state.
 * @returns A `Push summary` `DoctorSection` holding the one summary row.
 */
function summarySection(st: PushState): DoctorSection {
  const s = section('Push summary');
  const unmapped = st.remap.unmapped + st.extras.unmapped;
  addItem(s, summaryRow('push', unmapped, st.remap.collisions, st.extras.skipped));
  return s;
}

/**
 * Build the ordered push tree sections (Global config / Sessions / Extras /
 * Leak scan / Push summary) that `renderPushTree` renders. Pulled out as a
 * pure builder so a composing caller (e.g. `nomad sync`'s compose mode) can
 * get the same sections back without `renderPushTree` printing anything.
 *
 * @param st - The collected push state.
 * @param verdict - The leak verdict for the Leak scan section.
 * @returns The ordered sections `renderPushTree` renders unchanged.
 */
export function buildPushTreeSections(st: PushState, verdict: LeakVerdict): DoctorSection[] {
  const leakScan = section('Leak scan');
  addItem(leakScan, verdict.verdictRow);
  return [...syncedSections(st), leakScan, summarySection(st)];
}

/**
 * Render the grouped push tree with a Leak scan section (carrying `verdict`'s
 * row) between Extras and Push summary. The caller throws the recovery body as a
 * `NomadFatal` AFTER this returns (real-push leak) or prints it via `fail`
 * (dry-run) so the recovery block follows the tree.
 *
 * @param st - The collected push state.
 * @param verdict - The leak verdict for the Leak scan section.
 */
export function renderPushTree(st: PushState, verdict: LeakVerdict): void {
  renderTree(buildPushTreeSections(st, verdict));
}

/**
 * Build the ordered no-Leak-scan push tree sections (optional `Path map` hint,
 * Global config / Sessions / Extras, Push summary) that `renderNoScanTree`
 * renders. Pulled out as a pure builder so a composing caller (e.g.
 * `nomad sync`'s compose mode) can get the same sections back without
 * `renderNoScanTree` printing anything.
 *
 * @param st - The collected push state.
 * @param opts.noMapHint - When `true`, prepend the no-path-map hint section.
 * @returns The ordered sections `renderNoScanTree` renders unchanged.
 */
export function buildNoScanSections(
  st: PushState,
  opts: { noMapHint?: boolean } = {},
): DoctorSection[] {
  const sections: DoctorSection[] = [];
  if (opts.noMapHint === true) {
    const pathMap = section('Path map');
    addItem(pathMap, `${dim(infoGlyph)} no path-map.json (nothing to preview)`);
    sections.push(pathMap);
  }
  return [...sections, ...syncedSections(st), summarySection(st)];
}

/**
 * Render the no-Leak-scan push tree: the Sessions/Extras rows (if any) plus the
 * Push summary row. `renderTree` skips empty sections, so an empty push prints only
 * the Push summary. Two callers: the real-push nothing-to-commit early return
 * (`noMapHint` omitted) and the dry-run no-`path-map.json` case
 * (`noMapHint: true`), which prepends a `Path map` section carrying a single
 * `${dim(infoGlyph)} no path-map.json (nothing to preview)` row so a dry-run
 * user sees WHY no Leak scan section rendered (no map means nothing to stage).
 *
 * @param st - The collected push state.
 * @param opts.noMapHint - When `true`, prepend the no-path-map hint section.
 * @returns Nothing; renders to stdout.
 */
export function renderNoScanTree(st: PushState, opts: { noMapHint?: boolean } = {}): void {
  renderTree(buildNoScanSections(st, opts));
}

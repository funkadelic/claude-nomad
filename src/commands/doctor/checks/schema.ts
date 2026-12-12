import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { dim, green, infoGlyph, okGlyph, warnGlyph, yellow } from '../../../render/color.ts';
import { keyLabel, keyList } from '../../../sync/settings-classify.ts';
import { addItem, readJsonSafe, type DoctorSection } from '../format.ts';
import { claudeHome, SETTINGS_DOCS_URL, SETTINGS_SCHEMA_URL } from '../../../core/config.ts';
import { fetchUrl } from '../../../core/http-fetch.ts';
import { docsKeysOrNull } from '../../../core/settings-docs.ts';

/**
 * Opt-in `nomad doctor --check-schema` reporter. Fetches the live Claude Code
 * settings JSON schema and settings reference docs and lists any top-level key
 * in this host's `~/.claude/settings.json` that neither documents, i.e.
 * candidates for the hand-maintained `APP_ONLY_KEYS` list. Offline-tolerant by
 * design (mirrors the release version check): curl or wget missing, a network
 * failure, or a malformed schema all degrade to a single `⚠︎` skip line; a docs
 * page that is unreachable or no longer parses falls back to the schema alone. Never
 * sets `process.exitCode`; this is informational discovery, not a gate.
 */

/**
 * Fetch the live settings schema via the shared HTTP fetcher (curl or wget)
 * and return its top-level property names. The fetcher is optional (matches the
 * version check): a missing binary, non-2xx response, or malformed payload all
 * surface as `null` so the caller skips cleanly. 3s timeout per binary.
 */
function fetchSchemaKeys(): string[] | null {
  try {
    const raw = fetchUrl(SETTINGS_SCHEMA_URL);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { properties?: Record<string, unknown> };
    if (typeof parsed.properties !== 'object' || parsed.properties === null) return null;
    return Object.keys(parsed.properties);
  } catch {
    return null;
  }
}

/** Fetch the settings reference docs and return its index-table keys, or `null` if unreachable or unparseable. */
function fetchDocsKeys(): string[] | null {
  const raw = fetchUrl(SETTINGS_DOCS_URL);
  return raw === null ? null : docsKeysOrNull(raw);
}

/**
 * Append the `--check-schema` result to the supplied section: an info line when
 * there is no local settings.json, a `⚠︎` skip when the schema cannot be fetched,
 * an info line when the docs are unavailable (schema-only check), then an OK
 * line when every key is documented or a `⚠︎` line naming the keys neither
 * source documents (APP_ONLY_KEYS candidates).
 */
export function reportCheckSchema(section: DoctorSection): void {
  const settingsPath = join(claudeHome(), 'settings.json');
  if (!existsSync(settingsPath)) {
    addItem(section, `${dim(infoGlyph)} no ~/.claude/settings.json to check`);
    return;
  }
  const settings = readJsonSafe<Record<string, unknown>>(settingsPath, settingsPath, section);
  if (settings === null) return;

  const schemaKeys = fetchSchemaKeys();
  if (schemaKeys === null) {
    addItem(
      section,
      `${yellow(warnGlyph)} schema check skipped (offline, curl or wget missing, or schema unreachable)`,
    );
    return;
  }
  const docsKeys = fetchDocsKeys();
  if (docsKeys === null) {
    addItem(
      section,
      `${dim(infoGlyph)} settings docs unreachable or unparseable; checked against the schema only`,
    );
  }

  const liveSet = new Set([...schemaKeys, ...(docsKeys ?? [])]);
  // Name only the sources actually checked, so a docs outage never claims a key is undocumented there.
  const checkedDocs = docsKeys !== null;
  const candidates = Object.keys(settings).filter((k) => !liveSet.has(k));
  if (candidates.length === 0) {
    addItem(
      section,
      `${green(okGlyph)} settings.json keys all documented in the published schema${checkedDocs ? ' or settings docs' : ''}`,
    );
  } else {
    addItem(
      section,
      `${yellow(warnGlyph)} settings.json keys absent from the published schema${checkedDocs ? ' and settings docs' : ''} (APP_ONLY_KEYS candidates): ${keyList(candidates.map(keyLabel))}`,
    );
  }
}

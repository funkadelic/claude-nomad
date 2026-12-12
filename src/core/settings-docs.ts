/**
 * Parser for the settings index table in the Claude Code settings reference
 * docs (`SETTINGS_DOCS_URL`). Shared by `scripts/sync-settings-keys.ts` and
 * `nomad doctor --check-schema`, so both read the docs the same way.
 */

/** Floor for a parse (194 keys today): a format change that drops rows reads as unusable, not as removed keys. */
export const MIN_DOCS_KEYS = 100;

/**
 * Extract the key names from the settings index table rows
 * (`| [\`key\`](#anchor) | ... | <scope> |`), skipping `Global config` rows,
 * which live in `~/.claude.json` rather than settings.json.
 */
export function parseDocsKeys(markdown: string): string[] {
  return [...markdown.matchAll(/^\|\s*\[`(\w+)`\]\(#.*$/gm)]
    .filter((m) => !/\|\s*Global config\s*\|\s*$/.test(m[0]))
    .map((m) => m[1]);
}

/** Parse the docs and enforce `MIN_DOCS_KEYS`; `null` when the table no longer parses. */
export function docsKeysOrNull(markdown: string): string[] | null {
  const keys = parseDocsKeys(markdown);
  return keys.length < MIN_DOCS_KEYS ? null : keys;
}

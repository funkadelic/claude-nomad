/**
 * Parser for the settings index table in the Claude Code settings reference
 * docs (`SETTINGS_DOCS_URL`). Shared by `scripts/sync-settings-keys.ts` and
 * `nomad doctor --check-schema`, so both read the docs the same way.
 */

/** Minimum key count for a usable parse (183 today). A format change that drops rows fails the parse instead of deleting keys. */
export const MIN_DOCS_KEYS = 100;

/** Heading of the one table the parser reads; rows elsewhere on the page are ignored. */
const INDEX_HEADING = '## Settings index';

/**
 * Extract the top-level key names from the settings index table rows
 * (`| [\`key\`](#anchor) | ... | <scope> |`). A dotted row (`remote.defaultEnvironmentId`)
 * documents its parent (`remote`). `Global config` rows are skipped, since those
 * keys live in `~/.claude.json` rather than settings.json.
 */
export function parseDocsKeys(markdown: string): string[] {
  const start = markdown.indexOf(INDEX_HEADING);
  if (start === -1) return [];
  const rest = markdown.slice(start + INDEX_HEADING.length);
  const end = rest.search(/^## /m);
  const section = end === -1 ? rest : rest.slice(0, end);
  const keys = [...section.matchAll(/^\|[ \t]*\[`([\w.]+)`\]\(#.*$/gm)]
    .filter((m) => String(m[0].split('|').at(-2)).trim() !== 'Global config')
    .map((m) => m[1].split('.')[0]);
  return [...new Set(keys)];
}

/** Parse the docs and enforce `MIN_DOCS_KEYS`; `null` when the table no longer parses. */
export function docsKeysOrNull(markdown: string): string[] | null {
  const keys = parseDocsKeys(markdown);
  return keys.length < MIN_DOCS_KEYS ? null : keys;
}

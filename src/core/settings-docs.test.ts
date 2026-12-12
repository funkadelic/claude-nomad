import { describe, expect, it } from 'vitest';

import { docsKeysOrNull, parseDocsKeys } from './settings-docs.ts';

/** Wrap table rows in the settings index section, followed by a later section with its own row. */
function page(...lines: string[]): string {
  return [
    '# All settings',
    '## Settings index',
    ...lines,
    '## Model and responses',
    '| [`later`](#later) | x | y | Any file |',
  ].join('\n');
}

/** Build `n` well-formed index rows named `key0`..`key<n-1>`, wrapped in the index section. */
function rows(n: number): string {
  return page(
    ...Array.from({ length: n }, (_, i) => `| [\`key${i}\`](#key${i}) | x | y | Any file |`),
  );
}

describe('parseDocsKeys', () => {
  it('extracts keys from index rows, tolerating spacing and CRLF', () => {
    const md = page(
      '| Key | What it does |',
      '| [`idleCompaction`](#idlecompaction) | Stop compacting | Memory | Any file |',
      '|  [`modelSettings`](#modelsettings) | Per-model | Model | Any file |\r',
      'See [`model`](#model) in prose.',
      '### `model`',
    );
    expect(parseDocsKeys(md)).toEqual(['idleCompaction', 'modelSettings']);
  });

  it('skips Global config rows, which belong to ~/.claude.json', () => {
    const md = page(
      '| [`copyOnSelect`](#copyonselect) | Copy | Global config settings | Global config |',
      '| [`timeFormat`](#timeformat) | Clock | Global config settings | Global config |\r',
      '| [`theme`](#theme) | Colors | Global config settings | Global config',
    );
    expect(parseDocsKeys(md)).toEqual([]);
  });

  it('counts a dotted row as documenting its parent, once', () => {
    const md = page(
      '| [`sandbox.enabled`](#sandbox-enabled) | On | Sandbox | Any file |',
      '| [`sandbox.network.allow`](#sandbox-network-allow) | Net | Sandbox | Any file |',
    );
    expect(parseDocsKeys(md)).toEqual(['sandbox']);
  });

  it('ignores rows outside the settings index section', () => {
    expect(parseDocsKeys(page())).toEqual([]);
  });

  it('returns nothing when the settings index heading is gone', () => {
    expect(parseDocsKeys('| [`model`](#model) | x | y | Any file |')).toEqual([]);
  });

  it('reads to the end of the page when no section follows the index', () => {
    expect(parseDocsKeys('## Settings index\n| [`model`](#model) | x | y | Any file |')).toEqual([
      'model',
    ]);
  });

  it('returns nothing when the row format changes', () => {
    expect(parseDocsKeys(page('| `idleCompaction` | Stop compacting |'))).toEqual([]);
  });
});

describe('docsKeysOrNull', () => {
  it('returns the keys at the 150-key floor', () => {
    expect(docsKeysOrNull(rows(150))).toHaveLength(150);
  });

  it('returns null at 149 keys, one under the floor', () => {
    expect(docsKeysOrNull(rows(149))).toBeNull();
  });
});

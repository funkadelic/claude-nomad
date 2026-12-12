import { describe, expect, it } from 'vitest';

import { docsKeysOrNull, MIN_DOCS_KEYS, parseDocsKeys } from './settings-docs.ts';

/** Build `n` well-formed index rows named `key0`..`key<n-1>`. */
function rows(n: number): string {
  return Array.from({ length: n }, (_, i) => `| [\`key${i}\`](#key${i}) | x | y | Any file |`).join(
    '\n',
  );
}

describe('parseDocsKeys', () => {
  it('extracts keys from index rows, tolerating spacing and CRLF', () => {
    const md = [
      '| Key | What it does |',
      '| [`idleCompaction`](#idlecompaction) | Stop compacting | Memory | Any file |',
      '|  [`modelSettings`](#modelsettings) | Per-model | Model | Any file |\r',
      'See [`model`](#model) in prose.',
      '### `model`',
    ].join('\n');
    expect(parseDocsKeys(md)).toEqual(['idleCompaction', 'modelSettings']);
  });

  it('skips Global config rows, which belong to ~/.claude.json', () => {
    const md =
      '| [`copyOnSelect`](#copyonselect) | Copy | Global config settings | Global config |';
    expect(parseDocsKeys(md)).toEqual([]);
  });

  it('returns nothing when the row format changes', () => {
    expect(parseDocsKeys('| `idleCompaction` | Stop compacting |')).toEqual([]);
  });
});

describe('docsKeysOrNull', () => {
  it('returns the keys at the floor', () => {
    expect(docsKeysOrNull(rows(MIN_DOCS_KEYS))).toHaveLength(MIN_DOCS_KEYS);
  });

  it('returns null one key under the floor', () => {
    expect(docsKeysOrNull(rows(MIN_DOCS_KEYS - 1))).toBeNull();
  });
});

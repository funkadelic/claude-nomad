import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

const MARKETPLACE = '.claude-plugin/marketplace.json';
const MANIFEST = '.claude-plugin/nomad-plugin/.claude-plugin/plugin.json';

describe('plugin release', () => {
  it('installs the plugin from the release tag of its own version', () => {
    const { version } = read(MANIFEST) as { version: string };
    const { plugins } = read(MARKETPLACE) as { plugins: { source: { ref?: string } }[] };
    expect(read('.release-please-manifest.json')).toEqual({ '.': version });
    expect(plugins.map(({ source }) => source.ref)).toEqual([`v${version}`]);
  });

  it('has release-please set both', () => {
    const config = read('release-please-config.json') as {
      packages: Record<string, { 'extra-files': unknown[] }>;
    };
    expect(config.packages['.']['extra-files']).toEqual([
      { type: 'json', path: MANIFEST, jsonpath: '$.version' },
      { type: 'json', path: MARKETPLACE, jsonpath: '$.plugins[0].source.ref' },
    ]);
  });
});

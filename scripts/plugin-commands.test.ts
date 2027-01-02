import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const DIR = '.claude-plugin/nomad-plugin/commands';

describe('plugin commands', () => {
  it.each(readdirSync(DIR))(
    '%s runs its nomad command, and only when the user types it',
    (file) => {
      const [, header, body] = readFileSync(`${DIR}/${file}`, 'utf8')
        .replaceAll('\r\n', '\n')
        .split(/^---$/m);
      const name = file.replace(/\.md$/, '');
      const command = name === 'clean' ? 'clean --backups' : name;
      expect(header).toContain('\ndisable-model-invocation: true\n');
      expect(body.trim()).toBe(`!\`nomad ${command} $ARGUMENTS\``);
    },
  );
});

import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { pushUpstreamChange, pushUpstreamChanges } from '../test-support/git.ts';
import {
  a,
  both,
  canPush,
  change,
  CLAUDE,
  inOrigin,
  nomad,
  origin,
  read,
  SKILLS,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

/** Whether the disk of the temp folder ignores case, as on native Windows and macOS. */
const ignoresCase = ((): boolean => {
  const dir = mkdtempSync(join(tmpdir(), 'nomad-case-'));
  try {
    writeFileSync(join(dir, 'a'), '');
    return existsSync(join(dir, 'A'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
})();

describe.skipIf(!canPush || !ignoresCase)('a private file on a disk that ignores case', () => {
  useTwoHosts(() => {
    pushUpstreamChange(origin, tmp, '.gitignore', '*.private\n', 'rule');
    nomad(a, ['pull']);
    change(a, { 'Cafe.private': 'mine\n' });
    const files = Object.fromEntries(
      [`${SKILLS}/tool`, `${CLAUDE}/commands`].map((dir) => [`${dir}/cafe.private`, 'theirs\n']),
    );
    // Git would not add them while the rule is there.
    pushUpstreamChanges(origin, tmp, { '.gitignore': '# none\n', ...files }, 'share');
  });

  it.each(['*.private\n', '# still none\n'])(
    'stops every command at the other spelling until the user chooses (%j)',
    (rules) => {
      pushUpstreamChange(origin, tmp, '.gitignore', rules, 'rule');
      for (const command of ['pull', 'push', 'sync']) {
        for (const flags of [['--dry-run'], []]) {
          const said = nomad(a, [command, ...flags], 1);
          expect(said).toContain('2 private files here');
          expect(said).toContain('Cafe.private');
          expect(said).toContain(`${SKILLS}/tool/cafe.private`);
        }
      }
      expect(read(a, 'Cafe.private')).toEqual(both('mine\n'));
      expect(inOrigin('cafe.private')).toEqual(both('theirs\n'));

      change(a, { 'Cafe.private': null });
      nomad(a, ['pull']);
      nomad(a, ['push']);
      expect(read(a, 'cafe.private')).toEqual(both('theirs\n'));
      expect(inOrigin('cafe.private')).toEqual(both('theirs\n'));
    },
  );
});

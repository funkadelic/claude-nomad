import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { applyFiles } from '../test-support/synced.ts';
import {
  CLAUDE,
  SKILLS,
  a,
  both,
  canPush,
  change,
  inOrigin,
  nomad,
  projOf,
  read,
  refusePushes,
  skillsOf,
  useTwoHosts,
} from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const FILES = [`${SKILLS}/tool/edit.md`, `${CLAUDE}/commands/edit.md`];
const editRepo = (): void =>
  applyFiles(a.repo, Object.fromEntries(FILES.map((f) => [f, 'hand\n'])));
const inRepo = (): string[] => FILES.map((f) => readFileSync(join(a.repo, f), 'utf8'));

describe.skipIf(!canPush)('edits made by hand in the sync repo', () => {
  useTwoHosts();

  it('are saved and named by a push, which sends what this machine has', () => {
    editRepo();
    const dry = nomad(a, ['push', '--dry-run']);
    expect(inRepo()).toEqual(both('hand\n'));
    const said = nomad(a, ['push']);
    const backups = join(a.home, '.cache', 'claude-nomad', 'backup');
    const run = readdirSync(backups).find((ts) => existsSync(join(backups, ts, 'repo', FILES[0])))!;
    const copies = join(backups, run, 'repo');
    for (const [i, local] of [skillsOf(a), join(projOf(a), '.claude')].entries()) {
      const what = `file versions from the sync repo that were never sent: ${FILES[i]}. An earlier run of nomad left them there, or someone edited the sync repo by hand. `;
      const next = `${local} stays as it is. To send a change, make it there`;
      expect(dry).toContain(`would clear ${what}${next}`);
      expect(said).toContain(`cleared ${what}Copies are in ${copies}. ${next}`);
      expect(readFileSync(join(copies, FILES[i]), 'utf8')).toBe('hand\n');
    }
    expect(inRepo()).toEqual(both('1\n'));
    expect(inOrigin('edit.md')).toEqual(both('1\n'));
    expect(nomad(a, ['push'])).not.toContain('cleared');
  });

  it('are sent by a sync, whose preview does not say it would clear them', () => {
    editRepo();
    expect(nomad(a, ['sync', '--dry-run'])).not.toContain('would clear');
    expect(nomad(a, ['sync'])).not.toContain('cleared');
    expect(read(a, 'edit.md')).toEqual(both('hand\n'));
    expect(inOrigin('edit.md')).toEqual(both('hand\n'));
  });

  it('are not what a refused push left, which the next one sends without a word', () => {
    change(a, { 'edit.md': 'mine\n', 'new.md': 'mine\n' });
    const accept = refusePushes();
    nomad(a, ['push'], 1);
    accept();
    change(a, { 'edit.md': 'again\n', 'new.md': null });
    expect(nomad(a, ['push'])).not.toContain('cleared');
    expect([inOrigin('edit.md'), inOrigin('new.md')]).toEqual([both('again\n'), both(undefined)]);
  });
});

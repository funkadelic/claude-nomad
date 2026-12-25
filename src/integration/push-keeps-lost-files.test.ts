import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  CLAUDE,
  SKILLS,
  a,
  b,
  both,
  canPush,
  change,
  inOrigin,
  nomad,
  origin,
  projOf,
  read,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const FILES = ['edit.md', 'gone.md', 'same.md'];
const sessionsOf = (h: Host): string => join(h.claudeHome, 'projects', encodePath(projOf(h)));
const sessionsInOrigin = (): string[] =>
  gitOut(['ls-tree', '-r', '--name-only', 'main', '--', 'shared/projects/p'], origin)
    .split('\n')
    .filter(Boolean)
    .map((path) => path.slice('shared/projects/p/'.length));
/** Take a folder away and make it again, with nothing in it. */
const empty = (dir: string): void => {
  rmSync(dir, { recursive: true });
  mkdirSync(dir);
};
const emptyAll = (h: Host): void => {
  for (const dir of [skillsOf(h), join(projOf(h), '.claude'), sessionsOf(h)]) empty(dir);
};
/** Make a pull stop after it began to change files here, or repair that. */
const damageSettings = (text: string): void =>
  pushUpstreamChange(origin, tmp, 'hosts/host-a.json', text, 'host');

describe.skipIf(!canPush)('push does not take lost files for deleted ones', () => {
  useTwoHosts();
  beforeEach(() => {
    applyFiles(sessionsOf(a), { 'one.jsonl': '{"n":1}\n', 'two.jsonl': '{"n":2}\n' });
    nomad(a, ['push']);
  });

  it('keeps the files of folders that something made again empty, and says so once', () => {
    emptyAll(a);
    const dry = nomad(a, ['push', '--dry-run']);
    const said = nomad(a, ['push']);
    const local = [join(projOf(a), '.claude'), skillsOf(a)];
    for (const [i, folder] of [CLAUDE, SKILLS].entries()) {
      const start = `nothing you sync is left in ${local[i]}, so push`;
      expect(dry).toContain(`${start} would keep 3 files in the sync repo. `);
      expect(said).toContain(
        `${start} kept 3 files in the sync repo. To get them back, run \`nomad pull\`. To delete them on all your machines, delete the folder ${join(a.repo, folder)} too, then run \`nomad push\``,
      );
    }
    expect(said).toContain(
      `none of the sessions you synced from this machine are left here, so push kept 2 session files in the sync repo. To get them back, run \`nomad pull\`. To delete them from the sync repo, delete them in ${join(a.repo, 'shared', 'projects')} too, then run \`nomad push\`. Your other machines keep their copies and can send them again`,
    );
    expect(nomad(a, ['push'])).not.toContain('left');

    // With new files in the folders, the old ones are still not deleted ones.
    change(a, { 'new.md': 'a\n' });
    applyFiles(sessionsOf(a), { 'new.jsonl': '{"n":3}\n' });
    for (const text of ['b\n', 'c\n']) {
      expect(nomad(a, ['push'])).not.toContain('left');
      change(a, { 'new.md': text });
    }
    for (const file of FILES) expect(inOrigin(file)).toEqual(both('1\n'));
    expect(sessionsInOrigin()).toEqual(['new.jsonl', 'one.jsonl', 'two.jsonl']);

    nomad(a, ['pull']);
    for (const file of FILES) expect(read(a, file)).toEqual(both('1\n'));
    expect(readFileSync(join(sessionsOf(a), 'one.jsonl'), 'utf8')).toBe('{"n":1}\n');
    change(a, { 'gone.md': null });
    nomad(a, ['push']);
    expect(inOrigin('gone.md')).toEqual(both(undefined));
    expect(inOrigin('same.md')).toEqual(both('1\n'));
  });

  it.each([[['push']], [['sync']]])('deletes them once that is done as told, with %s', (args) => {
    emptyAll(a);
    nomad(a, ['push']);
    for (const folder of [SKILLS, CLAUDE]) rmSync(join(a.repo, folder), { recursive: true });
    applyFiles(join(a.repo, 'shared/projects/p'), { 'one.jsonl': null, 'two.jsonl': null });
    const said = nomad(a, args);
    expect(said).not.toContain('left');
    expect(said).not.toContain('replaced');
    for (const file of FILES) expect(inOrigin(file)).toEqual(both(undefined));
    expect(sessionsInOrigin()).toEqual([]);
    nomad(b, ['pull']);
    for (const file of FILES) expect(read(b, file)).toEqual(both(undefined));
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'a pull stops with a clear message at a skill or session folder it cannot read',
    () => {
      applyFiles(sessionsOf(a), { 's/sub.jsonl': '{}\n' });
      nomad(a, ['push']);
      for (const dir of [join(skillsOf(a), 'tool'), join(sessionsOf(a), 's')]) {
        chmodSync(dir, 0);
        try {
          expect(nomad(a, ['pull'], 1)).toContain('could not read a folder that nomad syncs');
        } finally {
          chmodSync(dir, 0o755);
        }
      }
      nomad(a, ['push']);
      expect(inOrigin('same.md')).toEqual(both('1\n'));
      expect(sessionsInOrigin()).toEqual(['one.jsonl', 's/sub.jsonl', 'two.jsonl']);
    },
  );

  it('nomad sync brings them back', () => {
    emptyAll(a);
    nomad(a, ['sync']);
    for (const file of FILES) expect(read(a, file)).toEqual(both('1\n'));
    expect(inOrigin('same.md')).toEqual(both('1\n'));
    expect(sessionsInOrigin()).toEqual(['one.jsonl', 'two.jsonl']);
  });

  it('deletes nothing after a pull that stopped, and says nothing', () => {
    change(a, { 'gone.md': null });
    applyFiles(sessionsOf(a), { 'one.jsonl': null });
    damageSettings('{bad');
    nomad(a, ['pull'], 1);
    expect(nomad(a, ['push'])).not.toContain('left');
    expect(inOrigin('gone.md')).toEqual(both('1\n'));
    expect(sessionsInOrigin()).toEqual(['one.jsonl', 'two.jsonl']);

    damageSettings('{}');
    nomad(a, ['pull']);
    expect(read(a, 'gone.md')).toEqual(both('1\n'));
    change(a, { 'gone.md': null });
    nomad(a, ['push']);
    expect(inOrigin('gone.md')).toEqual(both(undefined));
  });

  it('sends a session deleted again after a pull brought it back', () => {
    applyFiles(sessionsOf(a), { 'one.jsonl': null });
    nomad(a, ['pull']);
    applyFiles(sessionsOf(a), { 'one.jsonl': null });
    nomad(a, ['push']);
    expect(sessionsInOrigin()).toEqual(['two.jsonl']);
  });

  it('still sends a deletion after a dry run, or a pull that changed nothing here', () => {
    change(a, { 'gone.md': null });
    applyFiles(sessionsOf(a), { 'one.jsonl': null });
    nomad(a, ['pull', '--dry-run']);
    const url = gitOut(['remote', 'get-url', 'origin'], a.repo);
    gitOut(['remote', 'set-url', 'origin', join(tmp, 'nowhere')], a.repo);
    nomad(a, ['pull'], 1);
    gitOut(['remote', 'set-url', 'origin', url], a.repo);
    nomad(a, ['push']);
    expect(inOrigin('gone.md')).toEqual(both(undefined));
    expect(sessionsInOrigin()).toEqual(['two.jsonl']);
  });
});

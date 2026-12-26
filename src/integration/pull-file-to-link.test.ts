import { lstatSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  asWindows,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const filesOf = (h: Host): string[] => [
  join(skillsOf(h), 'tool', 'edit.md'),
  join(projOf(h), '.claude', 'commands', 'edit.md'),
];
/** Put a relative link in place of `file`. */
const toLink = (file: string, target = 'same.md'): void => {
  rmSync(file);
  symlinkSync(target, file);
};

// Git on native Windows may check links out as plain files.
describe.skipIf(!canPush || process.platform === 'win32')(
  'a file another machine made a link',
  () => {
    useTwoHosts();

    it('arrives as a link, and a push from here leaves it one', () => {
      filesOf(a).forEach((file) => toLink(file));
      nomad(a, ['push']);
      const sent = gitOut(['ls-tree', '-r', 'main'], origin);
      nomad(b, ['pull']);
      expect(filesOf(b).map((file) => readlinkSync(file))).toEqual(['same.md', 'same.md']);
      nomad(b, ['push']);
      expect(gitOut(['ls-tree', '-r', 'main'], origin)).toBe(sent);
    });

    it('replaces the copies native Windows keeps of shared names', () => {
      pushUpstreamChange(origin, tmp, 'shared/commands/x/f.md', 'f\n', 'add');
      pushUpstreamChange(origin, tmp, 'shared/CLAUDE.md', 'c\n', 'add');
      asWindows(b, 'pull');
      const names = [join('commands', 'x', 'f.md'), 'CLAUDE.md'];
      nomad(a, ['pull']);
      toLink(join(a.repo, 'shared', names[0]), 'gone.md');
      toLink(join(a.repo, 'shared', names[1]), 'settings.base.json');
      nomad(a, ['push']);

      expect(asWindows(b, 'pull')).not.toContain('could not');

      const local = names.map((name) => join(b.claudeHome, name));
      expect(local.map((file) => readlinkSync(file))).toEqual(['gone.md', 'settings.base.json']);
      pushUpstreamChange(origin, tmp, 'shared/commands/x/g.md', 'g\n', 'other');
      writeFileSync(join(b.claudeHome, 'commands', 'mine.md'), 'mine\n');
      asWindows(b, 'pull');
      expect(lstatSync(local[0]).isSymbolicLink()).toBe(true);
      expect(readFileSync(join(b.claudeHome, 'commands', 'x', 'g.md'), 'utf8')).toBe('g\n');
    });

    it.each([
      ['a folder', 'dir', 1],
      ['a link', 'link', 0],
    ])(
      "never puts %s from here over another machine's new .planning file",
      (_kind, name, status) => {
        const inRepo = 'shared/extras/p/.planning';
        const there = (edit: (planning: string) => void): void => {
          g(['pull', '-q', '--rebase'], a.repo);
          edit(join(a.repo, inRepo));
          g(['add', '-A'], a.repo);
          g(['commit', '-q', '-m', 'edit'], a.repo);
          g(['push', '-q'], a.repo);
        };
        const map = JSON.stringify({
          projects: { p: { 'host-a': projOf(a), 'host-b': projOf(b) } },
          extras: { p: ['.planning'] },
        });
        there((planning) => {
          applyFiles(a.repo, { 'path-map.json': map });
          applyFiles(planning, { 'dir/x.md': 'x\n', 'y.md': 'y\n' });
          symlinkSync('y.md', join(planning, 'link'));
        });
        nomad(b, ['pull']);
        applyFiles(projOf(b), { '.planning/dir/own.md': 'own\n' });
        there((planning) => applyFiles(planning, { [name]: 'new\n' }));

        nomad(b, ['push'], status);

        expect(gitOut(['show', `main:${inRepo}/${name}`], origin)).toBe('new');
      },
    );
  },
);

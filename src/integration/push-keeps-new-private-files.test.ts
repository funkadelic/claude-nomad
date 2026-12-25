import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a private file made after the last push', () => {
  useTwoHosts();

  const FILES = [
    'shared/extras/p/.claude/n.private',
    'shared/extras/p/.planning/n.private',
    'shared/projects/p/memory/n.private',
    'shared/skills/tool/n.private',
  ];
  const listOf = (): string => join(a.repo, '.git', 'info', 'nomad-private');
  const privateInOrigin = (): string[] =>
    gitOut(['ls-tree', '-r', '--name-only', 'main'], origin)
      .split('\n')
      .filter((path) => path.endsWith('.private'));
  const upstream = (path: string, text: string): void =>
    pushUpstreamChange(origin, tmp, path, text, 'change');
  const write = (): void => {
    const sessions = join(a.claudeHome, 'projects', encodePath(projOf(a)));
    applyFiles(projOf(a), { '.claude/n.private': 'x\n', '.planning/n.private': 'x\n' });
    applyFiles(sessions, { 'memory/n.private': 'x\n' });
    applyFiles(join(skillsOf(a), 'tool'), { 'n.private': 'x\n' });
  };

  beforeEach(() => {
    const projects = { p: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const extras = { p: ['.claude', '.planning'] };
    upstream('path-map.json', JSON.stringify({ projects, extras }));
    upstream('.gitignore', '*.private\n');
    g(['pull', '-q', '--rebase'], a.repo);
    write();
    upstream('.gitignore', '# none\n');
  });

  it('stays here on every push and is named, until its line is deleted', () => {
    const preview = nomad(a, ['push', '--dry-run']);
    expect(preview).toContain('would not send 4 private files or folders');
    for (const said of [nomad(a, ['push']), nomad(a, ['push'])]) {
      expect(said).toContain('did not send 4 private files or folders');
      for (const path of [...FILES, 'delete its line in']) expect(said).toContain(path);
    }
    expect(privateInOrigin()).toEqual([]);

    writeFileSync(listOf(), '');
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual(FILES);
  });

  it.each([['push'], ['sync']])('stays here when %s is what brings the change', (cmd) => {
    nomad(a, [cmd]);
    expect(privateInOrigin()).toEqual([]);
    expect(readFileSync(listOf(), 'utf8').split('\n').filter(Boolean).sort()).toEqual(FILES);
  });

  it('stays here when a pull brings the change first', () => {
    nomad(a, ['pull']);
    // The pull took away those in folders it mirrors, and saved them.
    write();
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual([]);
  });

  it('is sent when the rule went before it was made', () => {
    applyFiles(projOf(a), { '.planning/n.private': null });
    nomad(a, ['push']);
    applyFiles(projOf(a), { '.planning/n.private': 'x\n' });
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual([FILES[1]]);
    expect(existsSync(join(projOf(a), '.planning', 'n.private'))).toBe(true);
  });

  it.each([['push'], ['pull'], ['sync']])(
    'leaves another machine its own file of that name, brought by %s',
    (cmd) => {
      for (const path of FILES) upstream(path, 'theirs\n');
      const first = nomad(a, [cmd]);
      const said = nomad(a, ['push']);
      for (const path of FILES) expect(gitOut(['show', `main:${path}`], origin)).toBe('theirs');

      // A pull keeps the file in .planning, and replaces and names the others.
      const n = cmd === 'push' ? '4 private files or folders' : '1 private file or folder';
      expect(said).toContain(`did not send ${n} because another machine shared a file`);
      expect(readFileSync(join(projOf(a), '.planning', 'n.private'), 'utf8')).toBe('x\n');
      if (cmd !== 'push') expect(first).toContain('replaced 3 files that only this machine had');

      writeFileSync(listOf(), '');
      nomad(a, ['push']);
      expect(gitOut(['show', `main:${FILES[1]}`], origin)).toBe('x');
    },
  );

  it('goes on when another machine shares a file of that name later', () => {
    nomad(a, ['push']);
    for (const path of FILES) upstream(path, 'theirs\n');
    expect(nomad(a, ['push'])).toContain('did not send 4 private files or folders because');
    for (const path of FILES) expect(gitOut(['show', `main:${path}`], origin)).toBe('theirs');
    expect(nomad(a, ['pull'])).toContain('replaced 3 files');
  });
});

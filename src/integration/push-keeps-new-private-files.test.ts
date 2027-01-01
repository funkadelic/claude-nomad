import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange, pushUpstreamChanges } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  runAsWindows,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a private file made after the last push', () => {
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
  /** Another machine shares its own version of these files. */
  const theirs = (paths: string[]): void => {
    const files = Object.fromEntries(paths.map((path) => [path, 'theirs\n']));
    pushUpstreamChanges(origin, tmp, files, 'change');
  };
  const write = (): void => {
    const sessions = join(a.claudeHome, 'projects', encodePath(projOf(a)));
    applyFiles(projOf(a), { '.claude/n.private': 'x\n', '.planning/n.private': 'x\n' });
    applyFiles(sessions, { 'memory/n.private': 'x\n' });
    applyFiles(join(skillsOf(a), 'tool'), { 'n.private': 'x\n' });
  };

  useTwoHosts(() => {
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

  it.each(fewerOnWindows([['push'], ['sync']], 1))(
    'stays here when %s is what brings the change',
    (cmd) => {
      nomad(a, [cmd]);
      expect(privateInOrigin()).toEqual([]);
      expect(readFileSync(listOf(), 'utf8').split('\n').filter(Boolean).sort()).toEqual(FILES);
    },
  );

  itOffWindows('stays here when a pull brings the change first', () => {
    nomad(a, ['pull']);
    // The pull took away those in folders it mirrors, and saved them.
    write();
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual([]);
  });

  itOffWindows('is sent when the rule went before it was made', () => {
    applyFiles(projOf(a), { '.planning/n.private': null });
    nomad(a, ['push']);
    applyFiles(projOf(a), { '.planning/n.private': 'x\n' });
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual([FILES[1]]);
    expect(existsSync(join(projOf(a), '.planning', 'n.private'))).toBe(true);
  });

  const inOrigin = (path: string): string => gitOut(['show', `main:${path}`], origin);
  const here = (path: string): string => {
    const sessions = join(a.claudeHome, 'projects', encodePath(projOf(a)));
    const [, , , ...rest] = path.split('/');
    if (path.startsWith('shared/skills')) return join(skillsOf(a), 'tool', 'n.private');
    return join(path.startsWith('shared/projects') ? sessions : projOf(a), ...rest);
  };

  it.each(
    fewerOnWindows([['push'], ['pull'], ['sync'], ['push', '--dry-run'], ['pull', '--dry-run']], 2),
  )('stops %s %s and changes nothing when another machine shares files of that name', (...args) => {
    theirs(FILES);
    // Also when the clash is there from the start.
    for (const said of [nomad(a, args, 1), nomad(a, args, 1)]) {
      expect(said).toContain('shared something with the same name as 4 private files here');
      for (const path of FILES) expect(said).toContain(here(path));
    }
    for (const path of FILES) {
      expect(inOrigin(path)).toBe('theirs');
      expect(readFileSync(here(path), 'utf8')).toBe('x\n');
      const copy = join(a.repo, path);
      if (existsSync(copy)) expect(readFileSync(copy, 'utf8')).toBe('theirs\n');
    }
  });

  itOffWindows('finds a clash that is there already before it brings or copies anything', () => {
    theirs(FILES);
    const shared = 'shared/commands/n.private';
    upstream(shared, 'theirs\n');
    applyFiles(a.claudeHome, { 'commands/n.private': 'x\n' });
    runAsWindows(a, ['push'], 1);
    upstream('shared/later.md', 'x\n');
    const head = gitOut(['rev-parse', 'HEAD'], a.repo);
    for (const args of [['push'], ['pull'], ['sync']]) {
      expect(runAsWindows(a, args, 1)).toContain('same name as 5 private files here');
      expect(gitOut(['rev-parse', 'HEAD'], a.repo)).toBe(head);
      expect(readFileSync(join(a.repo, shared), 'utf8')).toBe('theirs\n');
    }
  });

  it.each(fewerOnWindows([false, true], 1))(
    'goes on once the files are moved away (pushed before: %s)',
    (isLater) => {
      if (isLater) nomad(a, ['push']);
      theirs(FILES);
      nomad(a, ['push'], 1);
      for (const path of FILES) renameSync(here(path), join(tmp, encodePath(path)));
      nomad(a, ['pull']);
      for (const path of FILES) expect(readFileSync(here(path), 'utf8')).toBe('theirs\n');
      // They are ordinary shared files now.
      for (const path of FILES) writeFileSync(here(path), 'mine\n');
      nomad(a, ['push']);
      for (const path of FILES) expect(inOrigin(path)).toBe('mine');
    },
  );

  itOffWindows('replaces the other version once the lines are deleted', () => {
    theirs(FILES);
    nomad(a, ['push'], 1);
    writeFileSync(listOf(), '');
    nomad(a, ['push']);
    for (const path of FILES) expect(inOrigin(path)).toBe('x');
  });

  itOffWindows('replaces the other version also when an earlier push sent something else', () => {
    nomad(a, ['push']);
    applyFiles(projOf(a), { '.planning/open.md': 'x\n' });
    applyFiles(join(a.claudeHome, 'projects', encodePath(projOf(a))), { 'memory/open.md': 'x\n' });
    nomad(a, ['push']);
    theirs(FILES);
    nomad(a, ['push'], 1);
    writeFileSync(listOf(), '');
    nomad(a, ['push']);
    for (const path of FILES) expect(inOrigin(path)).toBe('x');
  });

  itOffWindows.each(['push', 'sync'])(
    'is not sent by %s from the sync repo once deleted here',
    (cmd) => {
      nomad(a, ['push']);
      const sessions = join(a.claudeHome, 'projects', encodePath(projOf(a)));
      for (const text of ['x\n', 'y\n']) {
        applyFiles(sessions, { 'memory/open.md': text });
        nomad(a, ['push']);
      }
      for (const path of FILES) rmSync(here(path));
      writeFileSync(listOf(), '');
      applyFiles(sessions, { 'memory/open.md': 'z\n' });
      nomad(a, [cmd]);
      // A pull would remove the files of the other folders here without the copy in the sync repo.
      const left = cmd === 'sync' ? [FILES[0], FILES[3]] : [];
      expect(privateInOrigin()).toEqual(left);
      expect(FILES.filter((path) => existsSync(here(path)))).toEqual(left);
    },
  );

  itOffWindows.each([['push'], ['pull'], ['sync']])(
    'names the file here, not its older copy, when %s stops, and one step is enough',
    (cmd) => {
      nomad(a, ['push']);
      for (const path of FILES) writeFileSync(here(path), 'edited\n');
      theirs(FILES);
      const said = nomad(a, [cmd], 1);
      for (const path of FILES) expect(said).toContain(here(path));
      expect(said).not.toContain(join(a.repo, 'shared'));
      for (const path of FILES) rmSync(here(path));
      nomad(a, ['pull']);
      for (const path of FILES) expect(readFileSync(here(path), 'utf8')).toBe('theirs\n');
    },
  );

  itOffWindows('sends the edited file, not its older copy, once the lines are deleted', () => {
    nomad(a, ['push']);
    for (const path of FILES) writeFileSync(here(path), 'edited\n');
    theirs(FILES);
    nomad(a, ['push'], 1);
    writeFileSync(listOf(), '');
    nomad(a, ['push']);
    for (const path of FILES) expect(inOrigin(path)).toBe('edited');
  });

  it.each([
    [['pull'], true],
    [['sync'], true],
    [['push'], true],
    [['pull', '--force-remote'], true],
    [['pull'], false],
  ])(
    'on native Windows, %j first ends the check a conflict cut short (takes theirs: %s)',
    (args, isTheirs) => {
      const file = join(a.claudeHome, 'commands', 'n.private');
      const shared = 'shared/commands/n.private';
      applyFiles(a.repo, { 'shared/settings.base.json': '{"a":1}\n' });
      g(['commit', '-q', '-am', 'mine'], a.repo);
      upstream('shared/settings.base.json', '{"b":1}\n');
      upstream(shared, 'theirs\n');
      for (const path of FILES) rmSync(here(path));
      runAsWindows(a, ['push'], 1);
      applyFiles(a.repo, { 'shared/settings.base.json': '{"c":1}\n' });
      g(['add', '-A'], a.repo);
      g(['-c', 'core.editor=true', 'rebase', '--continue'], a.repo);
      applyFiles(a.claudeHome, { 'commands/n.private': 'x\n' });

      expect(runAsWindows(a, args, 1)).toContain(file);
      expect(readFileSync(join(a.repo, shared), 'utf8')).toBe('theirs\n');
      if (isTheirs) {
        rmSync(file);
        runAsWindows(a, ['pull']);
      } else {
        writeFileSync(listOf(), '');
        runAsWindows(a, ['push']);
      }
      expect(readFileSync(file, 'utf8')).toBe(isTheirs ? 'theirs\n' : 'x\n');
      expect(inOrigin(shared)).toBe(isTheirs ? 'theirs' : 'x');
    },
  );

  itOffWindows('stops after a conflict was resolved by hand, for what that rebase brought', () => {
    applyFiles(a.repo, { 'shared/settings.base.json': '{"a":1}\n' });
    g(['commit', '-q', '-am', 'mine'], a.repo);
    upstream('shared/settings.base.json', '{"b":1}\n');
    theirs(FILES);
    // Made between the two runs, so on no list yet.
    for (const path of FILES) rmSync(here(path));
    nomad(a, ['push'], 1);
    applyFiles(a.repo, { 'shared/settings.base.json': '{"c":1}\n' });
    g(['add', '-A'], a.repo);
    g(['-c', 'core.editor=true', 'rebase', '--continue'], a.repo);
    write();
    expect(nomad(a, ['push'], 1)).toContain('same name as 4 private files here');
    for (const path of FILES) expect(inOrigin(path)).toBe('theirs');
  });

  itOffWindows.each([['push'], ['pull']])(
    'does not stop %s for files a local rule still hides',
    (cmd) => {
      const [claude, , , skill] = FILES;
      for (const path of FILES) rmSync(here(path));
      for (const path of [claude, skill]) {
        const dir = path.replace('/n.private', '');
        upstream(`${dir}/.gitignore`, '*.private\n');
      }
      nomad(a, ['pull']);
      for (const path of [claude, skill]) writeFileSync(here(path), 'x\n');
      for (const path of [claude, skill]) {
        upstream(path.replace('n.private', '.gitignore'), '# none\n');
        upstream(path, 'theirs\n');
      }
      nomad(a, [cmd]);
      nomad(a, ['push']);
      for (const path of [claude, skill]) {
        expect(readFileSync(here(path), 'utf8')).toBe('x\n');
        expect(inOrigin(path)).toBe('theirs');
      }
    },
  );

  it('names a file put into the sync repo by hand that a pull saves and moves away', () => {
    const path = 'shared/skills/tool/h.md';
    applyFiles(join(skillsOf(a), 'tool'), { 'h.md': 'here\n' });
    applyFiles(join(a.repo, 'shared', 'skills', 'tool'), { 'h.md': 'by hand\n' });
    upstream(path, 'theirs\n');
    const said = nomad(a, ['pull']);
    expect(said).toContain(`moved 1 file out of the way in the sync repo, as another machine`);
    const [, dir] = /What was there is saved in (\S+)/.exec(said)!;
    expect(readFileSync(join(dir, path), 'utf8')).toBe('by hand\n');
  });

  it('names what a pull removes from a .claude folder, and keeps and never sends one in a skill', () => {
    const said = nomad(a, ['pull']);
    expect(said).toContain('removed 1 file that nomad keeps private');
    expect(said).toContain('kept 1 file you changed here');
    for (const path of [FILES[0], FILES[3]]) expect(said).toContain(here(path));
    expect(readFileSync(here(FILES[3]), 'utf8')).toBe('x\n');
    nomad(a, ['push']);
    expect(privateInOrigin()).toEqual([]);
  });
});

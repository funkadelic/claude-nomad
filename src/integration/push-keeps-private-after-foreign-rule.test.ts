import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange, pushUpstreamChanges } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  CLAUDE,
  origin,
  projOf,
  runAsWindows,
  SKILLS,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 120_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a private file that only a rule of another machine hid', () => {
  // As on native Windows, where the shared folders are copies too.
  const FOLDERS = ['shared/commands', `${CLAUDE}/commands`, `${SKILLS}/tool`];
  const FILES = FOLDERS.map((folder) => `${folder}/n.private`);
  const RULE = '*.private\n';
  const run = (args: string[], status = 0): string => runAsWindows(a, args, status);
  const listOf = (): string => join(a.repo, '.git', 'info', 'nomad-private');
  /** Write a file in all three folders of this machine. */
  const here = (file: string, text: string | null): void => {
    const dirs = [
      join(projOf(a), '.claude', 'commands'),
      join(a.claudeHome, 'commands'),
      join(skillsOf(a), 'tool'),
    ];
    for (const dir of dirs) applyFiles(dir, { [file]: text });
  };
  /** Push a file in all three folders from another machine. */
  const there = (file: string, text: string): void => {
    const files = Object.fromEntries(FOLDERS.map((folder) => [`${folder}/${file}`, text]));
    pushUpstreamChanges(origin, tmp, files, 'change');
  };
  const privateInOrigin = (): string[] =>
    gitOut(['ls-tree', '-r', '--name-only', 'main'], origin)
      .split('\n')
      .filter((path) => path.endsWith('.private'));

  useTwoHosts(() => {
    here('open.md', 'x\n');
    run(['push']);
  });

  it.each<[string, string[][]]>(
    fewerOnWindows(
      [
        ['made before the rule came, after one push', [['push']]],
        ['made before the rule came, after two pushes', [['push'], ['push']]],
        ['made after the rule came', [['push']]],
      ],
      2,
    ),
  )('stays here once that rule goes: %s', (when, before) => {
    if (when.startsWith('made before')) here('n.private', 'x\n');
    there('.gitignore', RULE);
    if (when.startsWith('made after')) {
      run(['push']);
      here('n.private', 'x\n');
    }
    for (const args of before) {
      expect(run(args)).toContain("Another machine's .gitignore hides them");
    }
    there('.gitignore', '# none\n');
    expect(run(['push', '--dry-run'])).toContain('would not send 3 private files or folders');
    for (const args of [['push'], ['push'], ['sync']]) {
      const said = run(args);
      expect(said).toContain('did not send 3 private files or folders');
      for (const path of FILES) expect(said).toContain(path);
      expect(privateInOrigin()).toEqual([]);
    }

    writeFileSync(listOf(), '');
    run(['push']);
    expect(privateInOrigin()).toEqual(FILES);
  });

  it.each(
    fewerOnWindows<[string[]]>(
      [
        [['push']],
        [['sync']],
        [['pull']],
        [['push', '--dry-run']],
        [['sync', '--dry-run']],
        [['pull', '--dry-run']],
      ],
      1,
    ),
  )('stays here when %j brings the removal', (args) => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    there('.gitignore', '# none\n');
    run(args);
    run(['push']);
    expect(privateInOrigin()).toEqual([]);
    expect(readFileSync(listOf(), 'utf8').split('\n').filter(Boolean).sort()).toEqual(FILES);
    expect(readFileSync(join(a.claudeHome, 'commands', 'n.private'), 'utf8')).toBe('x\n');
  });

  itOffWindows(
    'stays here when the other machine only changed a .gitignore that is here too',
    () => {
      here('.gitignore', '*.log\n');
      run(['push']);
      here('n.private', 'x\n');
      there('.gitignore', `*.log\n${RULE}`);
      run(['push']);
      there('.gitignore', '*.log\n');
      for (const args of [['push'], ['push']]) {
        expect(run(args)).toContain('did not send 3 private files or folders');
        expect(privateInOrigin()).toEqual([]);
      }
    },
  );

  itOffWindows(
    'is no reason to name a new rule here that the other machines do not have yet',
    () => {
      there('b.md', 'x\n');
      run(['pull']);
      applyFiles(join(a.claudeHome, 'commands'), { '.gitignore': RULE, 'n.private': 'x\n' });
      expect(run(['pull'])).not.toContain('did not change this .gitignore');
      run(['push']);
      expect(privateInOrigin()).toEqual([]);
    },
  );

  it('stops when the other machine also shares files of that name', () => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    there('.gitignore', '# none\n');
    there('n.private', 'theirs\n');
    for (const cmd of ['push', 'pull']) {
      expect(run([cmd], 1)).toContain('same name as 3 private files here');
    }
    for (const path of FILES) expect(gitOut(['show', `main:${path}`], origin)).toBe('theirs');
    here('n.private', null);
    run(['pull']);
    expect(readFileSync(join(a.claudeHome, 'commands', 'n.private'), 'utf8')).toBe('theirs\n');
    run(['push']);
  });

  itOffWindows.each(['push', 'pull'])(
    '%s goes on when only the fetch can bring back the remote branch',
    (cmd) => {
      here('n.private', 'x\n');
      there('.gitignore', RULE);
      run(['push']);
      there('.gitignore', '# none\n');
      g(['update-ref', 'refs/remotes/origin/other', 'HEAD'], a.repo);
      g(['update-ref', '-d', 'refs/remotes/origin/main'], a.repo);
      run([cmd]);
      expect(run(['push'])).toContain('did not send 3 private files or folders');
      expect(privateInOrigin()).toEqual([]);
    },
  );

  it('stays here when the same change renames the project', () => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    const projects = { q: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const map = JSON.stringify({ projects, extras: { q: ['.claude'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'rename');
    there('.gitignore', '# none\n');
    // The first push still has the old map for its check of what may be sent, and stops.
    for (const status of [1, 0, 0]) {
      const said = run(['push'], status);
      if (status === 0) expect(said).toContain('shared/extras/q/.claude/commands/n.private');
      expect(privateInOrigin()).toEqual([]);
    }
  });

  itOffWindows('is sent when the user empties the rule here', () => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    run(['pull']);
    run(['push']);
    expect(privateInOrigin()).toEqual([]);
    here('.gitignore', '');
    run(['push']);
    expect(privateInOrigin()).toEqual(FILES);
  });

  itOffWindows('is sent when the user removed the rule here before the other machine did', () => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    run(['pull']);
    here('.gitignore', '# mine\n');
    // Another change there keeps the rule in place for one more push.
    there('.gitignore', `${RULE}*.log\n`);
    expect(run(['push'])).toContain("Another machine's .gitignore hides them");
    there('.gitignore', '# none\n');
    run(['push']);
    expect(privateInOrigin()).toEqual(FILES);
  });

  itOffWindows('stays here while a rule here hides it', () => {
    here('n.private', 'x\n');
    there('.gitignore', RULE);
    run(['push']);
    run(['pull']);
    there('.gitignore', '# none\n');
    for (const args of [['push'], ['push']]) {
      run(args);
      expect(privateInOrigin()).toEqual([]);
    }
  });
});

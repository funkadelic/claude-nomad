import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  both,
  canPush,
  change,
  CLAUDE,
  inOrigin,
  nomad,
  origin,
  projOf,
  read,
  refusePushes,
  SKILLS,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a commit that an earlier push could not send', () => {
  useTwoHosts();

  const PLACES = [`${CLAUDE}/commands/edit.md`, `${SKILLS}/tool/edit.md`];
  const WAITS = 'an earlier push could not send its commit';
  const waiting = (): string => gitOut(['rev-list', '--count', '@{u}..HEAD'], a.repo);
  const sessions = (files: Record<string, string | null>): void =>
    applyFiles(join(a.claudeHome, 'projects', encodePath(projOf(a))), files);
  /** Push while origin refuses it, `times` times. */
  const refused = (times = 1): void => {
    const accept = refusePushes();
    for (let i = 0; i < times; i++) {
      const said = nomad(a, ['push'], 1);
      expect(said).toContain(
        'git push failed. See what git says above, fix the cause, then run `nomad push`',
      );
      expect(said).not.toContain('no leaks');
      expect(waiting()).toBe('1');
    }
    accept();
  };

  it.each(fewerOnWindows(['push', 'sync'], 1))(
    'goes out with the next %s, names what it replaces, and is recorded',
    (cmd) => {
      change(b, { 'edit.md': 'theirs\n' });
      nomad(b, ['push']);
      change(a, { 'edit.md': 'mine\n' });
      refused(2);
      const dry = nomad(a, [cmd, '--dry-run']);
      expect(dry).toContain(
        `${WAITS}, so this one would send what is left of its changes to 2 files`,
      );
      expect(dry).toContain(`modify ${PLACES[1]}`);
      expect(dry).toContain(
        `would replace 2 files that another machine may have changed: ${PLACES[0]}`,
      );
      expect(waiting()).toBe('1');
      const said = nomad(a, [cmd]);
      expect(said).toContain(
        `replaced 2 files that another machine may have changed: ${PLACES.join(', ')}`,
      );
      expect(said).not.toContain('nothing to commit');
      expect(said).not.toContain('already in sync');
      expect(inOrigin('edit.md')).toEqual(both('mine\n'));
      expect(waiting()).toBe('0');
      expect(nomad(a, ['sync'])).toContain('already in sync');
      nomad(b, ['pull']);
      expect(read(b, 'edit.md')).toEqual(both('mine\n'));
    },
  );

  itOffWindows('goes out as one commit with later changes, on top of what others sent', () => {
    change(a, { 'edit.md': 'mine\n' });
    refused();
    change(b, { 'theirs.md': 'theirs\n' });
    nomad(b, ['push']);
    change(a, { 'later.md': 'later\n' });
    refused();
    nomad(a, ['push']);
    expect(['edit.md', 'later.md', 'theirs.md'].map((file) => inOrigin(file)[0])).toEqual([
      'mine\n',
      'later\n',
      'theirs\n',
    ]);
    expect(waiting()).toBe('0');
  });

  // Killing a process from a hook does not work the same there.
  itOffWindows('is not sent again when it arrived but the answer was lost', () => {
    change(a, { 'edit.md': 'mine\n' });
    const hook = join(origin, 'hooks', 'post-receive');
    writeFileSync(hook, '#!/bin/sh\nkill -9 $PPID\n');
    chmodSync(hook, 0o755);
    nomad(a, ['push'], 1);
    applyFiles(join(origin, 'hooks'), { 'post-receive': null });
    const sent = gitOut(['rev-parse', 'main'], origin);
    expect(inOrigin('edit.md')).toEqual(both('mine\n'));
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    expect(gitOut(['rev-parse', 'main'], origin)).toBe(sent);
  });

  itOffWindows('goes out without a file that is private by now', () => {
    change(a, { 'edit.md': 'mine\n', 'late.md': 'x\n' });
    refused();
    change(a, { '.gitignore': 'late.md\n' });
    const dry = nomad(a, ['push', '--dry-run']);
    expect(dry).toContain('would take 2 files that an ignore rule hides now');
    expect(dry).not.toContain(`add ${SKILLS}/tool/late.md`);
    nomad(a, ['push']);
    expect([inOrigin('edit.md'), inOrigin('late.md')]).toEqual([both('mine\n'), both(undefined)]);
    expect(gitOut(['log', '--format=%h', 'main', '--', `${SKILLS}/tool/late.md`], origin)).toBe('');
    expect(read(a, 'late.md')).toEqual(both('x\n'));
  });

  it('does not go out with a session file that was changed back here', () => {
    const before = { 's.jsonl': '{"n":1}\n', 'memory/m.md': '1\n', 'memory/gone.md': '1\n' };
    sessions({ ...before, 'memory/.gitignore': '*.log\n' });
    nomad(a, ['push']);
    sessions({ 's.jsonl': '{"n":2}\n', 'memory/m.md': '2\n', 'memory/gone.md': null });
    refused();
    sessions(before);
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    expect(waiting()).toBe('0');
    expect(gitOut(['log', '--format=%h', 'main', '--', 'shared/projects'], origin)).toMatch(
      /^\w+$/,
    );
    expect(readFileSync(join(a.repo, 'shared/projects/p/memory/m.md'), 'utf8')).toBe('1\n');
  });

  itOffWindows('keeps a rule in a memory folder that hides more than the one here now', () => {
    sessions({ 'memory/.gitignore': '*.log\n', 'memory/m.md': '1\n' });
    nomad(a, ['push']);
    sessions({ 'memory/.gitignore': '*.log\n*.tmp\n' });
    refused();
    sessions({ 'memory/.gitignore': '*.log\n' });
    nomad(a, ['push']);
    const rules = gitOut(['show', 'main:shared/projects/p/memory/.gitignore'], origin);
    expect(rules).toBe('*.log\n*.tmp');
  });

  itOffWindows('is stopped, in a dry run too, by a file in it that must never be sent', () => {
    const path = `${CLAUDE}/settings.local.json`;
    applyFiles(a.repo, { [path]: '{}\n' });
    g(['add', '-f', path], a.repo);
    g(['commit', '-q', '-m', 'chore: sync from host-a'], a.repo);
    for (const args of [['push', '--dry-run'], ['sync', '--dry-run'], ['push'], ['sync']]) {
      expect(nomad(a, args, 1)).toContain(`${path} is in NEVER_SYNC`);
    }
    expect(gitOut(['ls-tree', 'main', '--', path], origin)).toBe('');
  });

  it('waits with a commit made by hand until there is something else to send', () => {
    sessions({ 's.jsonl': '{}\n', 'memory/m.md': '1\n' });
    nomad(a, ['push']);
    applyFiles(a.repo, { 'shared/projects/p/memory/m.md': 'by hand\n' });
    g(['add', '-A'], a.repo);
    g(['commit', '-q', '-m', 'by hand'], a.repo);
    const said = nomad(a, ['push']);
    expect(said).toContain('this push did not send them, as you may have made one by hand');
    expect(nomad(a, ['push', '--dry-run'])).not.toContain(WAITS);
    expect(nomad(a, ['sync'])).toContain('sync repo has unpushed commits');
    expect(waiting()).toBe('1');
    change(a, { 'edit.md': 'mine\n' });
    nomad(a, ['push']);
    expect(waiting()).toBe('0');
    expect(gitOut(['show', 'main:shared/projects/p/memory/m.md'], origin)).toBe('by hand');
  });

  itOffWindows(
    'goes out through another address of the same repo, and stops when that is silent',
    () => {
      change(a, { 'edit.md': 'mine\n' });
      refused();
      const address = (url: string): void => g(['config', 'remote.origin.pushurl', url], a.repo);
      address(join(tmp, 'nowhere.git'));
      for (const args of [['push', '--dry-run'], ['push'], ['sync']]) {
        expect(nomad(a, args, 1)).toContain('could not ask git where it pushes');
      }
      expect(waiting()).toBe('1');
      address(`file://${origin}`);
      nomad(a, ['push']);
      expect(inOrigin('edit.md')).toEqual(both('mine\n'));
    },
  );

  it('goes out without the files of a project that left path-map.json', () => {
    sessions({ 's.jsonl': '{"n":1}\n' });
    change(a, { 'edit.md': 'mine\n', 'new.md': 'mine\n' });
    refused();
    applyFiles(a.repo, { 'path-map.json': '{"projects":{}}' });
    const dry = nomad(a, ['push', '--dry-run']);
    expect(dry).toContain('would leave out 3 files');
    expect(dry).toContain(`to 2 files: ${PLACES[1]}, ${SKILLS}/tool/new.md`);
    const said = nomad(a, ['push']);
    expect(said).toContain('left out 3 files that path-map.json has no place for any more');
    expect(said).toContain(join('claude-nomad', 'backup'));
    expect(inOrigin('edit.md')).toEqual(['mine\n', '1\n']);
    expect(inOrigin('new.md')).toEqual(['mine\n', undefined]);
    expect(gitOut(['ls-tree', '-r', 'main', '--', 'shared/projects'], origin)).toBe('');
    expect(nomad(a, ['push'])).toContain('nothing to commit');
  });

  it('goes out without a new session that was dropped and deleted here', () => {
    const files = { 's9.jsonl': '{"n":9}\n', 's9/subagents/agent-1.jsonl': '{"n":9}\n' };
    sessions(files);
    change(a, { 'edit.md': 'mine\n' });
    refused();
    sessions({ 's9.jsonl': null, 's9/subagents/agent-1.jsonl': null });
    for (let run = 0; run < 2; run++) {
      const said = nomad(a, ['drop-session', 's9']);
      expect(said).toMatch(/dropped shared.projects.p.s9\.jsonl/);
      expect(said).toMatch(/dropped shared.projects.p.s9.subagents.agent-1\.jsonl/);
    }
    nomad(a, ['push']);
    expect(inOrigin('edit.md')).toEqual(both('mine\n'));
    expect(gitOut(['log', '--format=%h', 'main', '--', 'shared/projects'], origin)).toBe('');
  });

  itOffWindows('goes out with a dropped session that is still here', () => {
    sessions({ 's9.jsonl': '{"n":9}\n' });
    refused();
    expect(nomad(a, ['drop-session', 's9'])).toContain('nomad push re-stages it');
    nomad(a, ['push']);
    expect(gitOut(['show', 'main:shared/projects/p/s9.jsonl'], origin)).toBe('{"n":9}');
  });

  itOffWindows('is named by a dry run only as far as the push then sends it', () => {
    change(a, { 'edit.md': 'mine\n', 'new.md': 'mine\n', 'same.md': 'mine\n' });
    refused();
    // Only in the sync repo, in nomad's own commit: the push takes it out again.
    applyFiles(a.repo, { [`${SKILLS}/hand/SKILL.md`]: 'x\n', 'shared/priv.txt': 'x\n' });
    g(['add', `${SKILLS}/hand`], a.repo);
    g(['commit', '-q', '--amend', '--no-edit'], a.repo);
    // Held back from every push, so it must not stop the dry run either.
    g(['add', 'shared/priv.txt'], a.repo);
    applyFiles(join(a.repo, '.git', 'info'), { 'nomad-private': 'shared/priv.txt\n' });
    change(a, { 'edit.md': '1\n', 'new.md': null });
    const dry = nomad(a, ['push', '--dry-run']);
    expect(dry).toContain(`to 2 files: ${CLAUDE}/commands/same.md, ${SKILLS}/tool/same.md`);
    expect(dry).not.toMatch(/(add|modify) shared\/skills\/(hand|tool\/(edit|new))/);
    const before = gitOut(['rev-parse', 'main'], origin);
    nomad(a, ['push']);
    expect(gitOut(['diff', '--name-only', before, 'main'], origin).split('\n')).toEqual([
      `${CLAUDE}/commands/same.md`,
      `${SKILLS}/tool/same.md`,
    ]);
  });

  it('is named by a pull, which can go back to it', () => {
    const WARNS = 'an earlier push did not go out: ';
    expect(nomad(a, ['pull'])).not.toContain(WARNS);
    change(a, { 'edit.md': 'mine\n' });
    refused();
    for (const args of [['pull', '--dry-run'], ['pull']]) {
      expect(nomad(a, args).split(WARNS)).toHaveLength(2);
    }
    expect(nomad(a, ['sync', '--dry-run'])).not.toContain(WARNS);
    expect(nomad(a, ['sync'])).not.toContain(WARNS);
  });

  itOffWindows('goes to a fork that has earlier ones and refused only this one', () => {
    const fork = join(tmp, 'fork.git');
    g(['clone', '-q', '--bare', origin, fork], tmp);
    g(['remote', 'add', 'fork', fork], a.repo);
    g(['config', 'branch.main.pushRemote', 'fork'], a.repo);
    change(a, { 'edit.md': '2\n' });
    nomad(a, ['push']);
    change(a, { 'edit.md': '3\n' });
    const hook = join(fork, 'hooks', 'pre-receive');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    nomad(a, ['push'], 1);
    applyFiles(join(fork, 'hooks'), { 'pre-receive': null });
    nomad(a, ['push']);
    expect(gitOut(['show', `main:${PLACES[1]}`], fork)).toBe('3');
    const quiet = nomad(a, ['push']);
    expect(quiet).toContain('nothing to commit');
    expect(quiet).not.toContain('the sync repo has commits');
  });

  itOffWindows('stays, with the true reason, when a push address refuses it for good', () => {
    const fork = join(tmp, 'fork.git');
    g(['clone', '-q', '--bare', origin, fork], tmp);
    g(['config', 'remote.origin.pushurl', fork], a.repo);
    change(a, { 'edit.md': '2\n' });
    nomad(a, ['push']);
    change(a, { 'edit.md': '3\n' });
    nomad(a, ['push'], 1);
    const said = nomad(a, ['push']);
    expect(said).toContain('that place does not take them');
    expect(said).not.toContain('by hand');
    g(['config', '--unset', 'remote.origin.pushurl'], a.repo);
    nomad(a, ['push']);
    expect(inOrigin('edit.md')).toEqual(both('3\n'));
    expect(nomad(a, ['push'])).not.toContain('does not take them');
  });

  itOffWindows('stays when a fork that git pushes to has it', () => {
    const fork = join(tmp, 'fork.git');
    g(['clone', '-q', '--bare', origin, fork], tmp);
    g(['remote', 'add', 'fork', fork], a.repo);
    g(['config', 'branch.main.pushRemote', 'fork'], a.repo);
    change(a, { 'edit.md': '2\n' });
    nomad(a, ['push']);
    expect(nomad(a, ['push', '--dry-run'])).not.toContain(WAITS);
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    change(a, { 'edit.md': '3\n' });
    nomad(a, ['push']);
    expect(gitOut(['show', `main:${PLACES[1]}`], fork)).toBe('3');
    expect(existsSync(join(a.repo, '.git', 'rebase-merge'))).toBe(false);
  });

  itOffWindows('stops at a conflict with what another machine sent since', () => {
    change(a, { 'edit.md': 'mine\n' });
    refused();
    pushUpstreamChange(origin, tmp, PLACES[1], 'theirs\n', 'other machine');
    expect(nomad(a, ['push'], 1)).toContain('rebase failed; if a conflict was reported');
    expect(gitOut(['show', `main:${PLACES[1]}`], origin)).toBe('theirs');
  });
});

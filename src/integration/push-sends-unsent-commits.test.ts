import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  recordOf,
  refusePushes,
  SKILLS,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';
import { runNomad, type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a commit that an earlier push could not send', () => {
  useTwoHosts();

  const PLACES = [`${CLAUDE}/commands/edit.md`, `${SKILLS}/tool/edit.md`];
  const WAITS = 'an earlier push could not send its commit';
  /** What nomad remembers in the sync repo about commits that did not go out. */
  const notes = (): string =>
    gitOut(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/nomad'], a.repo).replace(
      /\n?synced$/,
      '',
    );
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
    expect(notes()).toBe('here');
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    expect(waiting()).toBe('0');
    // Nor does the next command bring the commit back.
    nomad(a, ['push']);
    expect([waiting(), notes()]).toEqual(['0', 'here']);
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

  it.each(fewerOnWindows(['push', 'sync'], 1))(
    "keeps another machine's edits, deletions and new files that git merged (%s)",
    (cmd) => {
      const text = (mine = '', theirs = ''): string =>
        `a${mine}\n${'line\n'.repeat(20)}z${theirs}\n`;
      const memory = (h: Host, body: string): void =>
        applyFiles(join(h.claudeHome, 'projects', encodePath(projOf(h)), 'memory'), {
          'm.md': body,
        });
      const sent = (): string => gitOut(['show', 'main:shared/projects/p/memory/m.md'], origin);
      change(a, { 'edit.md': text() });
      memory(a, text());
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(a, { 'edit.md': text(' mine') });
      memory(a, text(' mine'));
      refused();
      change(b, { 'edit.md': text('', ' theirs'), 'gone.md': null, 'new.md': 'theirs\n' });
      memory(b, text('', ' theirs'));
      nomad(b, ['push']);
      // The dry run rebases too, and a second refusal commits the merged text.
      expect(nomad(a, [cmd, '--dry-run'])).not.toContain(UNSURE);
      refused();
      const check = (): void => {
        expect(inOrigin('edit.md')).toEqual(both(text(' mine', ' theirs')));
        expect([inOrigin('gone.md'), inOrigin('new.md')]).toEqual([
          both(undefined),
          both('theirs\n'),
        ]);
        expect(`${sent()}\n`).toBe(text(' mine', ' theirs'));
      };
      const said = nomad(a, [cmd]);
      expect(said).not.toContain("this machine's copy replaced");
      expect(said).not.toContain('cleared file versions');
      check();
      // An old copy here does not undo it later either.
      nomad(a, ['push']);
      check();
      nomad(a, ['sync']);
      check();
      expect(read(a, 'edit.md')).toEqual(both(text(' mine', ' theirs')));
      expect(read(a, 'gone.md')).toEqual(both(undefined));
    },
  );

  itOffWindows.each(['push', 'sync'])(
    'keeps merged files when a %s follows one that could not be recorded',
    (cmd) => {
      const lines = (mine: string, theirs: string): string =>
        `a${mine}\n${'line\n'.repeat(9)}z${theirs}\n`;
      change(a, { 'edit.md': lines('', '') });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(a, { 'edit.md': lines(' mine', '') });
      refused();
      change(b, { 'edit.md': lines('', ' theirs') });
      nomad(b, ['push']);
      // A folder in the place of the record: it cannot be written.
      const record = recordOf(a);
      const old = readFileSync(record);
      applyFiles(join(record, '..'), { 'synced-files-host-a.json': null });
      applyFiles(record, { 'in the way': 'x' });
      expect(nomad(a, ['push'])).toContain('could not update the record of synced files');
      rmSync(record, { recursive: true });
      writeFileSync(record, old);
      nomad(a, [cmd]);
      expect(inOrigin('edit.md')).toEqual(both(lines(' mine', ' theirs')));
      expect(read(a, 'edit.md')[0]).toBe(lines(' mine', ''));
      expect(notes()).toBe('here');
      nomad(a, ['sync']);
      expect(notes()).toBe('');
      expect(read(a, 'edit.md')).toEqual(both(lines(' mine', ' theirs')));
      expect(inOrigin('edit.md')).toEqual(both(lines(' mine', ' theirs')));
    },
  );

  /** A file of which each machine changes its own line. */
  const text = (mine = '', theirs = ''): string => `a${mine}\n${'line\n'.repeat(9)}z${theirs}\n`;
  const UNSURE = 'as the sync repo has them, as the commit of an earlier push was changed there: ';
  const inMemory = (): string => gitOut(['show', 'main:shared/projects/p/memory/m.md'], origin);
  /** `a` waits with its line, and `b` has sent the other one. */
  const merging = (): void => {
    change(a, { 'edit.md': text() });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    change(a, { 'edit.md': text(' mine') });
    refused();
    change(b, { 'edit.md': text('', ' theirs') });
    nomad(b, ['push']);
  };

  it.each(fewerOnWindows(['push', 'reset --soft', 'reset --hard'], 1))(
    'is not needed for the same change again once it was undone by %s',
    (undo) => {
      sessions({ 'memory/m.md': '1\n' });
      nomad(a, ['push']);
      const edit = (body: string): void => {
        change(a, { 'edit.md': body, 'new.md': body === '1\n' ? null : body });
        sessions({ 'memory/m.md': body });
      };
      edit('mine\n');
      refused();
      if (undo === 'push') {
        edit('1\n');
        expect(nomad(a, ['push'])).toContain('nothing to commit');
        edit('mine\n');
      } else g([...undo.split(' '), '-q', 'origin/main'], a.repo);
      nomad(a, ['push']);
      expect([inOrigin('edit.md'), inOrigin('new.md')]).toEqual([both('mine\n'), both('mine\n')]);
      expect(inMemory()).toBe('mine');
      expect(nomad(a, ['sync'])).toContain('already in sync');
      expect([read(a, 'edit.md'), read(a, 'new.md')]).toEqual([both('mine\n'), both('mine\n')]);
    },
  );

  it('goes out with what was taken out here after a pull', () => {
    merging();
    nomad(a, ['pull']);
    expect(read(a, 'edit.md')[1]).toBe(text(' mine', ' theirs'));
    change(a, { 'edit.md': text(' mine') });
    nomad(a, ['push']);
    expect(inOrigin('edit.md')[1]).toBe(text(' mine'));
    nomad(a, ['sync']);
    expect(read(a, 'edit.md')[1]).toBe(text(' mine'));
  });

  itOffWindows('keeps what git merged in a rebase by hand, and names it', () => {
    merging();
    g(['pull', '-q', '--rebase'], a.repo);
    for (const args of [['push', '--dry-run'], ['push']]) {
      expect(nomad(a, args)).toContain(`${UNSURE}${PLACES[1]}, ${PLACES[0]}`);
    }
    expect(inOrigin('edit.md')).toEqual(both(text(' mine', ' theirs')));
    expect(nomad(a, ['push'])).not.toContain(UNSURE);
  });

  itOffWindows('keeps what git merged in a pull that only looks, without a word', () => {
    merging();
    nomad(a, ['pull', '--dry-run']);
    expect(nomad(a, ['push'])).not.toContain(UNSURE);
    expect(inOrigin('edit.md')).toEqual(both(text(' mine', ' theirs')));
  });

  itOffWindows('names a change that was taken out of it by hand, and how to send it', () => {
    change(a, { 'edit.md': 'mine\n', 'same.md': 'mine\n' });
    refused();
    g(['restore', '--source=@{u}', '--staged', '--worktree', '--', PLACES[1]], a.repo);
    g(['commit', '-q', '--amend', '--no-edit'], a.repo);
    expect(nomad(a, ['push'])).toContain(`${UNSURE}${PLACES[1]}`);
    expect(inOrigin('edit.md')).toEqual(['1\n', 'mine\n']);
    nomad(a, ['pull']);
    change(a, { 'edit.md': 'mine\n' });
    nomad(a, ['push']);
    expect(inOrigin('edit.md')).toEqual(both('mine\n'));
  });

  itOffWindows('takes what was changed here since over a merged version', () => {
    change(a, { 'edit.md': '1\n2\n3\n4\n5\n6\n7\n8\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    change(a, { 'edit.md': 'refused\n2\n3\n4\n5\n6\n7\n8\n' });
    refused();
    change(b, { 'edit.md': '1\n2\n3\n4\n5\n6\n7\ntheirs\n' });
    nomad(b, ['push']);
    change(a, { 'edit.md': 'third\n' });
    nomad(a, ['push']);
    expect(inOrigin('edit.md')).toEqual(both('third\n'));
    expect(gitOut(['log', '-p', '--format=', 'main'], origin)).not.toContain('+refused');
  });

  itOffWindows.each(['push', 'sync'])(
    'still waits after a %s that took it back and then stopped',
    (cmd) => {
      change(a, { 'edit.md': 'refused text\n' });
      refused();
      // The second one kills nomad, as git runs the hook.
      for (const then of ['exit 1', 'kill -9 $(ps -o ppid= -p $PPID)\nexit 1']) {
        const hooks = join(a.repo, '.git', 'hooks');
        applyFiles(hooks, { 'pre-commit': `#!/bin/sh\n${then}\n` });
        chmodSync(join(hooks, 'pre-commit'), 0o755);
        if (then === 'exit 1') expect(runNomad(a, [cmd]).status).toBe(1);
        else expect(() => runNomad(a, [cmd])).toThrow('SIGKILL');
        applyFiles(hooks, { 'pre-commit': null });
        expect(gitOut(['rev-list', '--count', '@{u}..HEAD'], a.repo)).toBe('0');
        applyFiles(join(a.repo, '.git'), { 'index.lock': null });
      }
      change(a, { 'edit.md': '1\n' });
      // Every command puts it back, and a pull then warns. This one changes nothing here.
      expect(nomad(a, ['pull', '--dry-run'])).toContain('an earlier push did not go out');
      nomad(a, ['sync']);
      expect([read(a, 'edit.md'), inOrigin('edit.md')]).toEqual([both('1\n'), both('1\n')]);
      expect(gitOut(['log', '-p', '--format=', 'main'], origin)).not.toContain('refused text');
    },
  );

  itOffWindows('leaves the files of a folder alone that is no longer in sharedDirs', () => {
    const map = JSON.parse(readFileSync(join(a.repo, 'path-map.json'), 'utf8')) as object;
    const setMap = (sharedDirs: string[]): void =>
      applyFiles(a.repo, { 'path-map.json': JSON.stringify({ ...map, sharedDirs }) });
    const live = join(a.claudeHome, 'foo');
    const lives = (): string[] =>
      ['x.md', 'n.md'].map((name) => readFileSync(join(live, name), 'utf8'));
    setMap(['foo']);
    applyFiles(a.repo, { 'shared/foo/x.md': '1\n' });
    nomad(a, ['push']);
    nomad(a, ['pull']);
    applyFiles(live, { 'x.md': '2\n', 'n.md': 'new\n' });
    refused();
    setMap([]);
    for (const args of [['push', '--dry-run'], ['push']]) {
      expect(nomad(a, args)).toContain('2 files of a folder that is no longer in sharedDirs');
      expect(lives()).toEqual(['2\n', 'new\n']);
    }
    expect(gitOut(['show', 'main:shared/foo/x.md'], origin)).toBe('2');
    // A later change is not sent.
    applyFiles(live, { 'x.md': '3\n' });
    expect(nomad(a, ['push'], 1)).toContain('push allow-list violations');
    expect(lives()).toEqual(['3\n', 'new\n']);
  });

  itOffWindows('is not named by a dry run where another machine changed an undone file', () => {
    change(a, { 'edit.md': '1\n2\n3\n4\n5\n6\n7\n8\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    change(a, { 'edit.md': 'mine\n2\n3\n4\n5\n6\n7\n8\n' });
    refused();
    change(b, { 'edit.md': '1\n2\n3\n4\n5\n6\n7\ntheirs\n' });
    nomad(b, ['push']);
    change(a, { 'edit.md': '1\n2\n3\n4\n5\n6\n7\n8\n' });
    const dry = nomad(a, ['push', '--dry-run']);
    expect(dry).not.toContain(WAITS);
    expect(dry).not.toContain(`modify ${PLACES[1]}`);
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    expect(inOrigin('edit.md')).toEqual(both('1\n2\n3\n4\n5\n6\n7\ntheirs\n'));
  });

  itOffWindows('goes back to what was sent for drop-session, also when a fork is silent', () => {
    g(['remote', 'add', 'fork', join(tmp, 'nowhere.git')], a.repo);
    sessions({ 's9.jsonl': '{"n":9}\n' });
    refused();
    g(['config', 'branch.main.pushRemote', 'fork'], a.repo);
    const said = nomad(a, ['drop-session', 's9']);
    expect(said).toContain('dropped shared/projects/p/s9.jsonl');
    expect(said).not.toContain('nowhere.git');
    expect(existsSync(join(a.repo, 'shared/projects/p/s9.jsonl'))).toBe(false);
  });

  itOffWindows('is named by a dry run only as far as the push then sends it', () => {
    change(a, { 'edit.md': 'mine\n', 'new.md': 'mine\n', 'same.md': 'mine\n' });
    refused();
    // Only in the sync repo, in nomad's own commit: like a change of another machine.
    applyFiles(a.repo, { [`${SKILLS}/hand/SKILL.md`]: 'x\n', 'shared/priv.txt': 'x\n' });
    g(['add', `${SKILLS}/hand`], a.repo);
    g(['commit', '-q', '--amend', '--no-edit'], a.repo);
    // Held back from every push, so it must not stop the dry run either.
    g(['add', 'shared/priv.txt'], a.repo);
    applyFiles(join(a.repo, '.git', 'info'), { 'nomad-private': 'shared/priv.txt\n' });
    change(a, { 'edit.md': '1\n', 'new.md': null });
    const dry = nomad(a, ['push', '--dry-run']);
    const sent = [
      `${CLAUDE}/commands/same.md`,
      `${SKILLS}/hand/SKILL.md`,
      `${SKILLS}/tool/same.md`,
    ];
    expect(dry).toContain(`to 3 files: ${sent.join(', ')}`);
    expect(dry).not.toMatch(/(add|modify) shared\/skills\/tool\/(edit|new)/);
    const before = gitOut(['rev-parse', 'main'], origin);
    nomad(a, ['push']);
    expect(gitOut(['diff', '--name-only', before, 'main'], origin).split('\n')).toEqual(sent);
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

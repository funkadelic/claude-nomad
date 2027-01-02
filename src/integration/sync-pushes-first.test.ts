import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { EXIT } from '../core/exit-codes.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  recordOf,
  refusePushes,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { itOffWindows } from '../test-support/windows-repeats.ts';
import { type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a sync while a commit of an earlier push waits', () => {
  // Every kind of file: where it is on a host, and in the sync repo.
  const KINDS = {
    skill: 'shared/skills/tool/x.md',
    claude: 'shared/extras/p/.claude/commands/x.md',
    planning: 'shared/extras/p/.planning/x.md',
    memory: 'shared/projects/p/memory/x.md',
    session: 'shared/projects/p/x.jsonl',
  };
  type Kind = keyof typeof KINDS;
  const ALL = Object.keys(KINDS) as Kind[];
  const FIRST = 'it does not know to be sent, so sync pushes first';
  const STOPPED = 'sync stopped before its pull';
  /** Assembled here, so that the scan of this repo does not report it. */
  const token = ['gh', 'p_', 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'].join('');

  const sessions = (h: Host): string => join(h.claudeHome, 'projects', encodePath(projOf(h)));
  const placeOf = (h: Host, kind: Kind, name = 'x'): string =>
    ({
      skill: join(skillsOf(h), 'tool', `${name}.md`),
      claude: join(projOf(h), '.claude', 'commands', `${name}.md`),
      planning: join(projOf(h), '.planning', `${name}.md`),
      memory: join(sessions(h), 'memory', `${name}.md`),
      session: join(sessions(h), `${name}.jsonl`),
    })[kind];
  /** A session is one JSON line per text. */
  const textOf = (kind: Kind, text: string): string =>
    kind === 'session' ? `{"t":"start"}\n{"t":"${text}"}\n` : `${text}\n`;
  const put = (h: Host, text: string | null, name = 'x', kinds = ALL): void => {
    for (const kind of kinds) {
      const path = placeOf(h, kind, name);
      applyFiles(join(path, '..'), {
        [path.slice(join(path, '..').length + 1)]: text === null ? null : textOf(kind, text),
      });
    }
  };
  const here = (h: Host, name = 'x'): (string | undefined)[] =>
    ALL.map((kind) => {
      const path = placeOf(h, kind, name);
      return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
    });
  const there = (name = 'x'): (string | undefined)[] =>
    ALL.map((kind) => {
      const path = KINDS[kind].replace(/x(\.\w+)$/, `${name}$1`);
      if (gitOut(['ls-tree', 'main', '--', path], origin) === '') return undefined;
      return gitOut(['show', `main:${path}`], origin) + '\n';
    });
  const all = (text: string): string[] => ALL.map((kind) => textOf(kind, text));
  const history = (): string => gitOut(['log', '-p', '--format=', 'main'], origin);
  const refused = (h: Host, ...flags: string[]): void => {
    const accept = refusePushes();
    nomad(h, ['push', ...flags], 1);
    accept();
  };

  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const map = JSON.stringify({ projects, extras: { p: ['.claude', '.planning'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
    put(a, 'one');
    nomad(a, ['push']);
    nomad(b, ['pull']);
  });

  it('sends what is here now, whatever the refused push had', () => {
    put(a, 'refused text');
    put(a, 'refused text', 'extra');
    refused(a);
    put(a, 'one', 'x', ['skill', 'memory']);
    put(a, 'third', 'x', ['claude', 'planning', 'session']);
    put(a, null, 'extra', ['skill', 'claude']);
    const dry = nomad(a, ['sync', '--dry-run']);
    expect(dry.split(FIRST)).toHaveLength(2);
    expect(dry).toContain('to 6 files: ');
    expect(dry).not.toContain('push preview below');
    const now = here(a);
    const said = nomad(a, ['sync']);
    expect(said).toContain('push of what an earlier push could not send: pushed');
    expect(said).toContain('pull: no upstream changes');
    expect(said).toContain('push: nothing to push');
    expect(here(a)).toEqual(now);
    expect(there()).toEqual(now);
    expect(there('extra').slice(0, 2)).toEqual([undefined, undefined]);
    expect(nomad(a, ['sync'])).toContain('already in sync');
  });

  it('sends nothing that was undone here, also a line of a session or an allowed secret', () => {
    put(a, 'refused text');
    applyFiles(sessions(a), { 'key.jsonl': `{"t":"${token}"}\n` });
    refused(a, '--allow-all');
    put(a, 'one');
    applyFiles(sessions(a), { 'key.jsonl': '{"t":"none"}\n' });
    nomad(a, ['sync']);
    expect(here(a)).toEqual(all('one'));
    expect(there()).toEqual(all('one'));
    expect(history().includes('refused text')).toBe(false);
    expect(history().includes(token)).toBe(false);
  });

  it('leaves out new files that were deleted here, also while the remote refuses them', () => {
    put(a, 'never sent', 'extra');
    const accept = refusePushes();
    nomad(a, ['push'], 1);
    put(a, null, 'extra');
    // Sent before, so the rules for deletions decide: push keeps the synced copy of these three.
    put(a, null, 'x', ['planning']);
    for (const args of [
      ['push', '--dry-run'],
      ['sync', '--dry-run'],
    ]) {
      const dry = nomad(a, args);
      expect(dry).toContain('would leave out 3 files that you deleted here');
      expect(dry).not.toContain('what is left of its changes');
    }
    const said = nomad(a, ['sync']);
    expect(said).toContain(
      'left out 3 files that you deleted here after a push could not send them',
    );
    expect(said).toContain(join('claude-nomad', 'backup'));
    expect(gitOut(['rev-list', '--count', '@{u}..HEAD'], a.repo)).toBe('0');
    expect(here(a, 'extra')).toEqual(ALL.map(() => undefined));
    expect(nomad(a, ['push'])).toContain('nothing to commit');
    accept();
    nomad(a, ['sync']);
    expect(there('extra')).toEqual(ALL.map(() => undefined));
    expect(there()).toEqual(all('one'));
    expect(history().includes('never sent')).toBe(false);
  });

  itOffWindows('does not name an undone .planning file that another machine changed', () => {
    const text = (mine: string, theirs: string): string =>
      `a${mine}\n${'line\n'.repeat(9)}z${theirs}`;
    put(a, text('', ''), 'x', ['planning']);
    nomad(a, ['push']);
    nomad(b, ['pull']);
    put(a, text(' mine', ''), 'x', ['planning']);
    refused(a);
    put(a, text('', ''), 'x', ['planning']);
    put(b, text('', ' theirs'), 'x', ['planning']);
    nomad(b, ['push']);
    expect(nomad(a, ['push', '--dry-run'])).not.toContain('what is left of its changes');
    nomad(a, ['sync']);
    expect(there()[ALL.indexOf('planning')]).toBe(`${text('', ' theirs')}\n`);
  });

  it('changes nothing here while the remote keeps refusing', () => {
    put(b, 'theirs', 'theirs');
    nomad(b, ['push']);
    put(a, 'refused text');
    const accept = refusePushes();
    nomad(a, ['push'], 1);
    put(a, 'fixed');
    for (let run = 0; run < 2; run++) {
      expect(nomad(a, ['sync'], 1)).toContain(STOPPED);
      expect(here(a)).toEqual(all('fixed'));
      expect(here(a, 'theirs')).toEqual(ALL.map(() => undefined));
    }
    accept();
    nomad(a, ['sync']);
    expect(there()).toEqual(all('fixed'));
    expect(here(a, 'theirs')).toEqual(all('theirs'));
    expect(history().includes('refused text')).toBe(false);
  });

  it.each([true, false])(
    'does not send an old copy over a newer version (with a record: %s)',
    (hasRecord) => {
      put(a, 'mine', 'mine');
      refused(a);
      put(b, 'newer');
      nomad(b, ['push']);
      if (!hasRecord) rmSync(recordOf(a));
      // The first push takes the other machine's change in, and the pull half brings it here.
      expect(nomad(a, ['sync'])).toContain('pull: upstream changes applied');
      expect(there('mine')).toEqual(all('mine'));
      const newer = all('newer');
      // Without a record, a copy in `.planning` counts as edited, as in any push.
      if (!hasRecord) newer[ALL.indexOf('planning')] = textOf('planning', 'one');
      expect(there()).toEqual(newer);
      expect(here(a)).toEqual(newer);
    },
  );

  it('stops at a secret once, before the pull', () => {
    put(a, 'mine');
    refused(a);
    applyFiles(join(projOf(a), '.claude'), { 'leak.md': `${token}\n` });
    nomad(a, ['sync', '--dry-run'], EXIT.LEAK_BLOCKED);
    const said = nomad(a, ['sync'], EXIT.LEAK_BLOCKED);
    expect(said).toContain(STOPPED);
    expect(said.split('leak.md:1  ')).toHaveLength(2);
    expect(said.split('Finding 1/1')).toHaveLength(2);
    expect(there()).toEqual(all('one'));
  });

  itOffWindows('stops at a conflict with what another machine sent', () => {
    put(a, 'mine');
    refused(a);
    put(b, 'theirs');
    nomad(b, ['push']);
    const said = nomad(a, ['sync'], 1);
    expect(said).toContain('rebase failed');
    expect(said).toContain(STOPPED);
    expect(here(a)).toEqual(all('mine'));
    // The next one says how to go on, as without a waiting commit.
    expect(nomad(a, ['sync'], EXIT.CONFLICT)).not.toContain(STOPPED);
  });

  it('goes on when another machine took the project out of path-map.json', () => {
    put(a, 'mine');
    refused(a);
    const map = JSON.stringify({ projects: {} });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'no project');
    // A push reads the map before it takes in the change, so it still sends all of them.
    nomad(a, ['sync']);
    expect([here(a), there()]).toEqual([all('mine'), all('mine')]);
    expect(nomad(a, ['sync'])).toContain('already in sync');
  });

  itOffWindows('keeps a folder with a private file from replacing what is there', () => {
    const z = join(skillsOf(a), 'z');
    applyFiles(skillsOf(a), { 'z/SKILL.md': 'mine\n', 'z/.env': 'K=1\n' });
    refusePushes();
    nomad(a, ['push'], 1);
    rmSync(join(origin, 'hooks', 'pre-receive'));
    // Not in the waiting commit, or git would find the conflict.
    g(['rm', '-q', '-r', 'shared/skills/z'], a.repo);
    applyFiles(a.repo, { 'shared/skills/tool/x.md': 'mine\n' });
    g(['add', '-A'], a.repo);
    g(['commit', '-q', '--amend', '--no-edit'], a.repo);
    put(a, 'mine', 'x', ['skill']);
    applyFiles(skillsOf(b), { z: 'theirs\n' });
    nomad(b, ['push']);
    const sent = (): string => gitOut(['show', 'main:shared/skills/z'], origin);
    for (const args of [['sync', '--dry-run'], ['sync'], ['sync']]) {
      const said = nomad(a, args, 1);
      expect(said).toContain('this push could replace what the sync repo has in place of');
      expect(said).toContain(join(z, '.env'));
      expect(sent()).toBe('theirs');
    }
    // What the message says to do.
    renameSync(z, join(tmp, 'moved'));
    nomad(a, ['sync']);
    expect(sent()).toBe('theirs');
    expect(readFileSync(z, 'utf8')).toBe('theirs\n');
    expect(there()[0]).toBe('mine\n');
  });

  it('keeps the usual order for a commit made by hand', () => {
    applyFiles(a.repo, { 'shared/rules/hand.md': 'x\n' });
    g(['add', '-A'], a.repo);
    g(['commit', '-q', '-m', 'by hand'], a.repo);
    expect(nomad(a, ['sync', '--dry-run'])).toContain('push preview below');
    const said = nomad(a, ['sync']);
    expect(said).toContain('sync repo has unpushed commits');
    expect(said).not.toContain('an earlier push could not send');
  });
});

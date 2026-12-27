import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, projOf, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a private .planning file that is deleted here with its rule', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const COPY = `${PLANNING}/n.private`;
  const RULES = { '.gitignore': '*.log\n*.private\nown/\n' };
  const dir = (): string => join(projOf(a), '.planning');
  const here = (files: Record<string, string | null>): void => applyFiles(dir(), files);
  const sent = (): string[] =>
    gitOut(['ls-tree', '-r', '--name-only', 'main', '--', PLANNING], origin).split('\n');
  const isCopied = (rel = 'n.private'): boolean => existsSync(join(a.repo, PLANNING, rel));
  /** Leave copies in the sync repo folder, as older versions did on every push. */
  const leaveCopies = (files: Record<string, string>): void =>
    applyFiles(join(a.repo, PLANNING), files);

  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a) } };
    const map = JSON.stringify({ projects, extras: { p: ['.claude', '.planning'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    nomad(a, ['pull']);
    here({ ...RULES, 'open.md': 'x\n', 'n.private': 'x\n', 'own/d/f.md': 'x\n' });
    nomad(a, ['push']);
  });

  it('was never copied into the sync repo folder', () => {
    expect([isCopied(), isCopied('own'), isCopied('open.md')]).toEqual([false, false, true]);
  });

  it('does not end the stop at a .gitignore that hides itself, where another one is shared', () => {
    here({ 'n/.gitignore': '*\n', 'n/f.md': 'x\n' });
    nomad(a, ['push']);
    expect([isCopied('n/.gitignore'), isCopied('n/f.md')]).toEqual([true, false]);
    pushUpstreamChange(origin, tmp, `${PLANNING}/n/.gitignore`, '*.log\n', 'rule');
    for (const cmd of ['pull', 'push', 'sync']) {
      expect(nomad(a, [cmd], 1)).toContain(`here: ${join(dir(), 'n', '.gitignore')}.`);
    }
    expect(gitOut(['show', `main:${PLANNING}/n/.gitignore`], origin)).toBe('*.log');
    // As the message says. What the file hid is still not sent.
    here({ 'n/.gitignore': null });
    nomad(a, ['pull']);
    expect(nomad(a, ['push'])).toContain(`did not send 1 private file or folder`);
    expect(sent()).toContain(`${PLANNING}/n/.gitignore`);
    expect(sent()).not.toContain(`${PLANNING}/n/f.md`);
  });

  it.each([['pull'], ['push'], ['sync']])(
    'keeps one here that was shared until another machine deleted it: %s first',
    (cmd) => {
      const read = (): string => readFileSync(join(dir(), 'open.md'), 'utf8');
      here({ '.gitignore': `${RULES['.gitignore']}open.md\n` });
      nomad(a, ['push']);
      const clone = join(tmp, 'clone');
      g(['clone', '-q', origin, clone], tmp);
      g(['rm', '-q', `${PLANNING}/open.md`], clone);
      g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'delete'], clone);
      g(['push', '-q'], clone);
      g(['pull', '-q', '--rebase'], a.repo);
      leaveCopies({ 'open.md': 'x\n' });
      for (const next of [cmd, 'pull', 'push', 'sync']) {
        expect(nomad(a, [next, '--dry-run'])).not.toContain('open.md');
        expect(nomad(a, [next])).not.toContain('open.md');
        expect([read(), isCopied('open.md')]).toEqual(['x\n', false]);
      }
      expect(sent()).toEqual([`${PLANNING}/.gitignore`]);
    },
  );

  it.each([['push'], ['pull'], ['sync']])(
    'is not sent when a stopped push left it staged before it was private: %s next',
    (cmd) => {
      // The leak scan stops the push once everything is staged.
      const secret = ['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_');
      here({ 'late.md': 'x\n', 'leak.md': `token = "${secret}"\n` });
      expect(nomad(a, ['push'], 5)).toContain('gitleaks detected secrets');
      expect(isCopied('late.md')).toBe(true);
      here({ '.gitignore': `${RULES['.gitignore']}late.md\n`, 'late.md': null, 'leak.md': 'x\n' });
      expect(nomad(a, [cmd])).toContain(`sync repo folder: ${PLANNING}/late.md. This machine`);
      nomad(a, ['push']);
      expect(sent()).not.toContain(`${PLANNING}/late.md`);
      expect(isCopied('late.md')).toBe(false);
    },
  );

  describe('with a copy from an older version', () => {
    beforeEach(() => leaveCopies({ 'n.private': 'x\n', 'own/d/f.md': 'x\n' }));

    it.each([['push'], ['pull'], ['sync']])('is not sent and does not come back by %s', (cmd) => {
      here({ '.gitignore': '*.log\n', 'n.private': null, own: null });
      const said = nomad(a, [cmd]);
      expect(said).toContain(`removed 2 files that a .gitignore hides from the sync repo folder`);
      const [, saved] = /Copies are in (\S+)/.exec(said)!;
      expect(readFileSync(join(saved, COPY), 'utf8')).toBe('x\n');
      nomad(a, ['push']);
      nomad(a, ['pull']);
      expect(sent()).toEqual([`${PLANNING}/.gitignore`, `${PLANNING}/open.md`]);
      expect([existsSync(join(dir(), 'n.private')), existsSync(join(dir(), 'own'))]).toEqual([
        false,
        false,
      ]);
    });

    it('is not sent under its old name after it was renamed with its rule', () => {
      here({ '.gitignore': '*.mine\nown/\n', 'n.private': null, 'n.mine': 'x\n' });
      nomad(a, ['push']);
      expect(sent()).toEqual([`${PLANNING}/.gitignore`, `${PLANNING}/open.md`]);
      expect([isCopied(), isCopied('n.mine')]).toEqual([false, false]);
    });

    it('is not sent when another machine removes the rule', () => {
      here({ 'n.private': null });
      pushUpstreamChange(origin, tmp, `${PLANNING}/.gitignore`, '*.log\n', 'rule');
      nomad(a, ['push']);
      here({ '.gitignore': '*.log\n' });
      nomad(a, ['push']);
      expect([sent().includes(COPY), isCopied()]).toEqual([false, false]);
    });

    it('stays as it is here while the rule is here, with an edit or not', () => {
      here({ 'n.private': 'edited\n' });
      // The file under `own` is the same on both sides, so only the edited one is named.
      expect(nomad(a, ['pull'])).toContain(`sync repo folder: ${COPY}. This machine`);
      expect(readFileSync(join(dir(), 'n.private'), 'utf8')).toBe('edited\n');
      expect(readFileSync(join(dir(), 'own', 'd', 'f.md'), 'utf8')).toBe('x\n');
      expect([isCopied(), isCopied('own')]).toEqual([false, false]);
    });

    it('is sent as it is now when only the rule was removed', () => {
      here({ '.gitignore': '*.log\nown/\n', 'n.private': 'now\n' });
      nomad(a, ['push']);
      expect(gitOut(['show', `main:${COPY}`], origin)).toBe('now');
    });

    it('is not sent when the file goes too, after a pull without the rule', () => {
      leaveCopies({ 's/.gitignore': '*\n', 's/f.md': 'x\n' });
      here({ 's/f.md': 'new\n' });
      nomad(a, ['pull']);
      here({ s: null });
      nomad(a, ['push']);
      expect(sent()).toEqual([`${PLANNING}/.gitignore`, `${PLANNING}/open.md`]);
    });

    it.each([
      ['pull', 'the rule is gone here too', { '.gitignore': '*.log\n' }, undefined],
      ['sync', 'the rule is gone here too', { '.gitignore': '*.log\n' }, undefined],
      ['sync', 'the same change removes the rule', {}, '*.log\n'],
    ])('does not come back by a %s that repairs path-map.json, when %s', (cmd, _, mine, rule) => {
      const map = gitOut(['show', 'main:path-map.json'], origin);
      pushUpstreamChange(origin, tmp, 'path-map.json', '{', 'damage');
      g(['pull', '-q', '--rebase'], a.repo);
      here({ ...mine, 'n.private': null, own: null });
      if (rule !== undefined) {
        pushUpstreamChange(origin, tmp, `${PLANNING}/.gitignore`, rule, 'rule');
      }
      expect(nomad(a, ['push'], 1)).toContain('could not parse path-map.json');
      pushUpstreamChange(origin, tmp, 'path-map.json', map, 'repair');
      expect(nomad(a, [cmd])).toContain('removed 2 files that nomad keeps private');
      expect([existsSync(join(dir(), 'n.private')), isCopied()]).toEqual([false, false]);
      nomad(a, ['push']);
      expect(sent()).toEqual([`${PLANNING}/.gitignore`, `${PLANNING}/open.md`]);
    });

    it.each([['pull'], ['push']])(
      'is removed by %s after a dry run took in the end of its rule',
      (cmd) => {
        here({ 'n.private': null });
        pushUpstreamChange(origin, tmp, `${PLANNING}/.gitignore`, '*.log\nown/\n', 'rule');
        nomad(a, ['pull', '--dry-run']);
        expect(isCopied()).toBe(true);
        expect(nomad(a, [cmd])).toContain(`sync repo folder: ${COPY}. This machine`);
        expect([existsSync(join(dir(), 'n.private')), isCopied()]).toEqual([false, false]);
      },
    );

    it('is only named by a dry run, once', () => {
      here({ '.gitignore': '*.log\nown/\n', 'n.private': null });
      for (const cmd of ['push', 'pull', 'sync']) {
        const said = nomad(a, [cmd, '--dry-run']);
        expect(said.split(`and save copies first: ${COPY}. This machine`)).toHaveLength(2);
        expect([isCopied(), isCopied('own/d/f.md')]).toEqual([true, true]);
      }
    });

    it('is not called a difference by a dry run, as the pull does not', () => {
      here({ 'n.private': 'edited\n', 'open.md': 'edited\n' });
      const said = nomad(a, ['pull', '--dry-run']);
      expect(said).toContain('differs from the synced copy in 1 file;');
      const real = nomad(a, ['pull']);
      expect(real).toContain('differs from the synced copy in 1 file;');
    });
  });
});

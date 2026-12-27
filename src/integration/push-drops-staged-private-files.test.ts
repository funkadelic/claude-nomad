import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, projOf, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a file that a stopped push left staged and that is private now', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const LATE = `${PLANNING}/late.md`;
  const TOOK = `that a .gitignore hides now out of what \`nomad push\` sends`;
  const here = (files: Record<string, string | null>): void =>
    applyFiles(join(projOf(a), '.planning'), files);
  const sent = (path: string): string =>
    gitOut(['log', '-p', '--format=', 'main', '--', path], origin);
  const inIndex = (): string[] =>
    gitOut(['diff', '--cached', '--name-only', '--', PLANNING], a.repo).split('\n');

  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a) } };
    const map = JSON.stringify({ projects, extras: { p: ['.claude', '.planning'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    nomad(a, ['pull']);
    // The leak scan stops the push once everything is staged.
    const secret = ['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_');
    here({ 'late.md': 'x\n', 'open.md': `token = "${secret}"\n` });
    expect(nomad(a, ['push'], 5)).toContain('gitleaks detected secrets');
  });

  beforeEach(() => {
    expect(inIndex()).toEqual([LATE, `${PLANNING}/open.md`]);
    here({ 'open.md': 'now\n' });
  });

  it('is not sent by any later push while a * hides it, and another file goes out as it is now', () => {
    here({ '.gitignore': '*\n' });
    for (const cmd of ['push', 'push', 'sync', 'push']) nomad(a, [cmd]);
    expect([sent(PLANNING), inIndex()]).toEqual(['', ['']]);
    here({ '.gitignore': 'late.md\n' });
    nomad(a, ['push']);
    expect(sent(LATE)).toBe('');
    expect(gitOut(['show', `main:${PLANNING}/open.md`], origin)).toBe('now');
    expect(readFileSync(join(projOf(a), '.planning', 'late.md'), 'utf8')).toBe('x\n');
  });

  it.each([['push'], ['pull'], ['sync']])('is saved, not sent, when it is gone here: %s', (cmd) => {
    here({ '.gitignore': 'late.md\n', 'late.md': null });
    const said = nomad(a, [cmd]);
    expect(said.split(TOOK)).toHaveLength(2);
    const [, dir] = /: (?:\S+)\. Copies are in (\S+)\. To share/.exec(said)!;
    expect(readFileSync(join(dir, 'repo', LATE), 'utf8')).toBe('x\n');
    // Its rule goes too.
    here({ '.gitignore': null });
    nomad(a, ['push']);
    expect([sent(LATE), existsSync(join(a.repo, LATE))]).toEqual(['', false]);
    expect(gitOut(['show', `main:${PLANNING}/open.md`], origin)).toBe('now');
  });

  it.each([['push'], ['pull'], ['sync']])('stays staged on a dry run, named once: %s', (cmd) => {
    here({ '.gitignore': 'late.md\n', 'late.md': null });
    const said = nomad(a, [cmd, '--dry-run']);
    expect(said.split(`would take 1 file ${TOOK}`)).toHaveLength(2);
    expect(inIndex()).toContain(LATE);
    expect(existsSync(join(a.repo, LATE))).toBe(true);
  });

  it('is not scanned by a dry run when only another machine has the rule', () => {
    const secret = ['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_');
    here({ 'late.md': `token = "${secret}"\n` });
    nomad(a, ['push', '--dry-run'], 5);
    pushUpstreamChange(origin, tmp, `${PLANNING}/.gitignore`, 'late.md\n', 'rule');
    nomad(a, ['push', '--dry-run']);
    nomad(a, ['push']);
    expect(sent(LATE)).toBe('');
  });

  it('is saved, named and not sent when the user staged it with git add -f', () => {
    here({ '.gitignore': '*.log\n' });
    nomad(a, ['push']);
    applyFiles(join(a.repo, PLANNING), { 'hand.log': 'mine\n' });
    g(['add', '-f', `${PLANNING}/hand.log`], a.repo);
    const said = nomad(a, ['push']);
    expect(said).toContain(`took 1 file ${TOOK}: ${PLANNING}/hand.log. Copies are in`);
    const [, dir] = /Copies are in (\S+)\. To share/.exec(said)!;
    expect(readFileSync(join(dir, 'repo-staged', PLANNING, 'hand.log'), 'utf8')).toBe('mine\n');
    expect(sent(`${PLANNING}/hand.log`)).toBe('');
    // As the message says.
    here({ '.gitignore': null, 'hand.log': 'mine\n' });
    applyFiles(join(a.repo, PLANNING), { '.gitignore': null });
    nomad(a, ['push']);
    expect(sent(`${PLANNING}/hand.log`)).toContain('+mine');
  });
});

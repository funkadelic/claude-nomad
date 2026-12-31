import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  asWindows,
  canPush,
  nomad,
  origin,
  projOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a file that a stopped push left staged and that is private now', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const LATE = `${PLANNING}/late.md`;
  const TOKEN = `token = "${['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_')}"\n`;
  const TOOK = `that an ignore rule hides now out of what \`nomad push\` sends`;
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
    here({ 'late.md': 'x\n', 'open.md': TOKEN });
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

  it.each(fewerOnWindows([['push'], ['pull'], ['sync']], 2))(
    'is saved, not sent, when it is gone here: %s',
    (cmd) => {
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
    },
  );

  itOffWindows.each([['push'], ['pull'], ['sync']])(
    'stays staged on a dry run, named once: %s',
    (cmd) => {
      here({ '.gitignore': 'late.md\n', 'late.md': null });
      const said = nomad(a, [cmd, '--dry-run']);
      expect(said.split(`would take 1 file ${TOOK}`)).toHaveLength(2);
      expect(inIndex()).toContain(LATE);
      expect(existsSync(join(a.repo, LATE))).toBe(true);
    },
  );

  itOffWindows('is not scanned by a dry run when only another machine has the rule', () => {
    here({ 'late.md': TOKEN });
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
    // As the message says. Without the rule here, push goes by the one in the sync repo.
    here({ '.gitignore': '# none\n', 'hand.log': 'mine\n' });
    nomad(a, ['push']);
    expect(sent(`${PLANNING}/hand.log`)).toContain('+mine');
  });

  describe('with a rule in a memory folder', () => {
    const MEMORY = 'shared/projects/p/memory';
    const FILE = `${MEMORY}/late.md`;
    const sessions = (): string => join(a.claudeHome, 'projects', encodePath(projOf(a)));
    const mine = (files: Record<string, string | null>): void =>
      applyFiles(join(sessions(), 'memory'), files);
    const now = (path: string): string => gitOut(['show', `main:${path}`], origin);

    beforeEach(() => {
      mine({ '.gitignore': '*.log\n', 'open.md': 'old\n' });
      nomad(a, ['push']);
    });

    itOffWindows.each([
      ['here', 'x\n'],
      ['gone here', null],
    ])('is not sent when another machine adds its name to that rule, %s', (_, text) => {
      mine({ 'late.md': 'x\n', 'new.md': TOKEN });
      nomad(a, ['push'], 5);
      pushUpstreamChange(origin, tmp, `${MEMORY}/.gitignore`, '*.log\nlate.md\n', 'rule');
      mine({ 'late.md': text, 'new.md': 'now\n' });
      const named = [`would take 1 file ${TOOK}`, `took 1 file ${TOOK}: ${FILE}`];
      expect(nomad(a, ['push', '--dry-run']).includes(named[0])).toBe(text === null);
      expect(nomad(a, ['push']).includes(named[1])).toBe(text === null);
      nomad(a, ['push']);
      expect(sent(FILE)).toBe('');
      expect([now(`${MEMORY}/new.md`), now(`${MEMORY}/.gitignore`)]).toEqual([
        'now',
        '*.log\nlate.md',
      ]);
    });

    it.each(
      fewerOnWindows(
        [
          ['push', 'x\n'],
          ['pull', 'x\n'],
          ['sync', 'x\n'],
          ['push', 'staged by hand\n'],
        ],
        0,
      ),
    )('is not deleted where the folder links to the sync repo: %s first, %j', (cmd, text) => {
      const [local, copy] = [join(sessions(), 'memory'), join(a.repo, MEMORY)];
      rmSync(local, { recursive: true });
      symlinkSync(copy, local, 'junction');
      mine({ 'late.md': 'x\n', 'new.md': TOKEN });
      nomad(a, ['push'], 5);
      expect(gitOut(['ls-files', '--', FILE], a.repo)).toBe(FILE);
      // Through the link, this is the file in the sync repo, and there is no other one.
      mine({ '.gitignore': 'late.md\n', 'late.md': text, 'new.md': 'now\n' });
      g(['add', '-f', FILE], a.repo);
      const read = (): string => readFileSync(join(local, 'late.md'), 'utf8');
      nomad(a, [cmd, '--dry-run']);
      expect([read(), gitOut(['ls-files', '--', FILE], a.repo)]).toEqual([text, FILE]);
      const said = nomad(a, [cmd]);
      expect([read(), gitOut(['ls-files', '--', FILE], a.repo)]).toEqual([text, '']);
      expect(said.includes(`took 1 file ${TOOK}: ${FILE}`)).toBe(text !== 'x\n');
      nomad(a, ['push']);
      expect([read(), sent(FILE), now(`${MEMORY}/new.md`)]).toEqual([text, '', 'now']);
    });

    itOffWindows('is saved when the user staged it, and can be shared as the message says', () => {
      pushUpstreamChange(origin, tmp, `${MEMORY}/.gitignore`, '*.log\nlate.md\n', 'rule');
      applyFiles(a.repo, { [FILE]: 'mine\n' });
      g(['add', '-f', FILE], a.repo);
      const said = nomad(a, ['push']);
      const [, dir] = /Copies are in (\S+)\. To share one, run `nomad pull`/.exec(said)!;
      expect(readFileSync(join(dir, 'repo-staged', FILE), 'utf8')).toBe('mine\n');
      expect(sent(FILE)).toBe('');
      nomad(a, ['pull']);
      mine({ '.gitignore': '*.log\n', 'late.md': 'mine\n' });
      nomad(a, ['push']);
      expect(sent(FILE)).toContain('+mine');
    });

    itOffWindows(
      'is sent, scanned first and not named, when the user emptied the rule here',
      () => {
        mine({ '.gitignore': 'late.md\n' });
        nomad(a, ['push']);
        applyFiles(a.repo, { [FILE]: 'mine\n' });
        g(['add', '-f', FILE], a.repo);
        mine({ '.gitignore': '', 'late.md': TOKEN });
        expect(nomad(a, ['push', '--dry-run'], 5)).not.toContain(TOOK);
        mine({ 'late.md': 'mine\n' });
        expect(nomad(a, ['push'])).not.toContain(TOOK);
        expect(sent(FILE)).toContain('+mine');
      },
    );
  });

  it('does not end the sharing of a folder on native Windows that has nothing else yet', () => {
    const rules = (files: Record<string, string>): void =>
      applyFiles(join(a.claudeHome, 'rules'), files);
    rules({ 'late.md': 'x\n' });
    asWindows(a, 'adopt', 'rules');
    rules({ '.gitignore': 'late.md\n' });
    asWindows(a, 'push');
    expect(gitOut(['ls-files', '--', 'shared/rules'], a.repo)).toBe('shared/rules/.gitignore');
    rules({ 'open.md': 'x\n' });
    asWindows(a, 'push');
    expect([sent('shared/rules/late.md'), sent('shared/rules/open.md')]).toEqual([
      '',
      expect.stringContaining('+x'),
    ]);
  });

  itOffWindows('is scanned by a dry run when the user emptied the rule in .claude here', () => {
    const claude = (files: Record<string, string | null>): void =>
      applyFiles(join(projOf(a), '.claude'), files);
    claude({ '.gitignore': 'hand.md\n', 'open.md': 'x\n' });
    nomad(a, ['push']);
    const path = 'shared/extras/p/.claude/hand.md';
    applyFiles(a.repo, { [path]: 'mine\n' });
    g(['add', '-f', path], a.repo);
    claude({ '.gitignore': '', 'hand.md': TOKEN });
    expect(nomad(a, ['push', '--dry-run'], 5)).not.toContain(TOOK);
    claude({ 'hand.md': 'mine\n' });
    expect(nomad(a, ['push'])).not.toContain(TOOK);
    expect(sent(path)).toContain('+mine');
  });
});

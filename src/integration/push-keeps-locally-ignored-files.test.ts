import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange, pushUpstreamChanges } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  canPush,
  nomad,
  origin,
  projOf,
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Each case chains several real nomad, git and gitleaks subprocesses (as with execFileSync).
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.skipIf(!canPush)('a private file that only a .gitignore on this machine hides', () => {
  const PLANNING = 'shared/extras/p/.planning';
  const MEMORY = 'shared/projects/p/memory';
  const FOLDERS = [PLANNING, MEMORY];
  const FILES = FOLDERS.map((folder) => `${folder}/n.private`);
  const RULE = '*.private\n';
  type Files = Record<string, string | null>;

  const dirOf = (folder: string): string =>
    folder === PLANNING
      ? join(projOf(a), '.planning')
      : join(a.claudeHome, 'projects', encodePath(projOf(a)), 'memory');
  /** Write files in both folders on this machine. */
  const here = (files: Files): void => FOLDERS.forEach((f) => applyFiles(dirOf(f), files));
  /** Push files in both folders from another machine. */
  const there = (files: Record<string, string>): void => {
    const paths = FOLDERS.flatMap((folder) =>
      Object.entries(files).map(([file, text]): [string, string] => [`${folder}/${file}`, text]),
    );
    pushUpstreamChanges(origin, tmp, Object.fromEntries(paths), 'change');
  };
  const read = (file: string): (string | undefined)[] =>
    FOLDERS.map((folder) => join(dirOf(folder), file)).map((path) =>
      existsSync(path) ? readFileSync(path, 'utf8') : undefined,
    );
  const inOrigin = (file: string): (string | undefined)[] =>
    FOLDERS.map((folder) => `${folder}/${file}`).map((path) => {
      const isThere = gitOut(['ls-tree', 'main', '--', path], origin) !== '';
      return isThere ? gitOut(['show', `main:${path}`], origin) + '\n' : undefined;
    });
  const both = (text: string | undefined): (string | undefined)[] => [text, text];
  const listOf = (): string => join(a.repo, '.git', 'info', 'nomad-private');
  const stopped = 'shared something with the same name as 2 private files here';

  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a) } };
    const map = JSON.stringify({ projects, extras: { p: ['.claude', '.planning'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    here({ 'open.md': 'x\n' });
    nomad(a, ['pull']);
    nomad(a, ['push']);
  });

  it.each(
    fewerOnWindows([['push'], ['pull'], ['sync'], ['push', '--dry-run'], ['pull', '--dry-run']], 0),
  )('stops %s %s and changes nothing when another machine shares files of that name', (...args) => {
    here({ '.gitignore': RULE, 'n.private': 'x\n' });
    there({ 'n.private': 'theirs\n' });
    for (const said of [nomad(a, args, 1), nomad(a, args, 1)]) {
      expect(said).toContain(stopped);
      for (const folder of FOLDERS) expect(said).toContain(join(dirOf(folder), 'n.private'));
    }
    expect(read('n.private')).toEqual(both('x\n'));
    expect(inOrigin('n.private')).toEqual(both('theirs\n'));
  });

  itOffWindows.each([['push'], ['pull'], ['sync']])(
    'stops %s when the change that brings the project here also has files of that name',
    (cmd) => {
      const map = gitOut(['show', 'main:path-map.json'], origin);
      const other = JSON.stringify({ projects: { p: { other: '/x' } } });
      pushUpstreamChange(origin, tmp, 'path-map.json', other, 'map');
      nomad(a, ['pull']);
      here({ '.gitignore': RULE, 'n.private': 'x\n' });
      there({ 'n.private': 'theirs\n' });
      pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
      expect(nomad(a, [cmd], 1)).toContain(stopped);
      expect(read('n.private')).toEqual(both('x\n'));
      expect(inOrigin('n.private')).toEqual(both('theirs\n'));
    },
  );

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'stops before the rebase and names a .gitignore in either folder that cannot be read',
    () => {
      here({ '.gitignore': RULE, 'n.private': 'x\n' });
      there({ 'n.private': 'theirs\n' });
      const head = gitOut(['rev-parse', 'HEAD'], a.repo);
      for (const folder of FOLDERS) {
        const rules = join(dirOf(folder), '.gitignore');
        chmodSync(rules, 0);
        for (const args of [['push'], ['pull'], ['push', '--dry-run']]) {
          const said = nomad(a, args, 1);
          expect(said).toContain(rules);
          expect(said).not.toContain('unexpected error');
        }
        chmodSync(rules, 0o644);
      }
      expect(gitOut(['rev-parse', 'HEAD'], a.repo)).toBe(head);
      expect(inOrigin('n.private')).toEqual(both('theirs\n'));
    },
  );

  itOffWindows(
    'gives the other version once the files are moved away, and shares them from then on',
    () => {
      here({ '.gitignore': RULE, 'n.private': 'x\n' });
      there({ 'n.private': 'theirs\n' });
      expect(nomad(a, ['pull'], 1)).toContain('copy yours back over it after that, then push.');
      const move = (from: (f: string) => string, to: (f: string) => string): void =>
        FOLDERS.forEach((folder) => renameSync(from(folder), to(folder)));
      const synced = (folder: string): string => join(dirOf(folder), 'n.private');
      const aside = (folder: string): string => join(tmp, encodePath(folder));
      move(synced, aside);
      nomad(a, ['pull']);
      expect(read('n.private')).toEqual(both('theirs\n'));
      move(aside, synced);
      nomad(a, ['push']);
      expect(inOrigin('n.private')).toEqual(both('x\n'));
    },
  );

  itOffWindows('replaces the other version once the lines are deleted after a push stopped', () => {
    here({ '.gitignore': RULE, 'n.private': 'x\n' });
    there({ 'n.private': 'theirs\n' });
    nomad(a, ['push'], 1);
    expect(readFileSync(listOf(), 'utf8').split('\n').filter(Boolean).sort()).toEqual(FILES);
    writeFileSync(listOf(), '');
    nomad(a, ['push']);
    expect(inOrigin('n.private')).toEqual(both('x\n'));
    nomad(a, ['pull']);
  });

  it('stops on every push where the other machine has a folder of that name', () => {
    here({ '.gitignore': RULE, 'n.private': 'x\n' });
    there({ 'n.private/f': 'theirs\n' });
    expect(nomad(a, ['push'], 1)).toContain(stopped);
    expect(nomad(a, ['push'], 1)).toContain(stopped);
    expect(inOrigin('n.private/f')).toEqual(both('theirs\n'));
  });

  itOffWindows(
    'says nothing without a clash, and shares the files once the user removes the rule',
    () => {
      here({ '.gitignore': RULE, 'n.private': 'x\n' });
      for (const args of [['push', '--dry-run'], ['pull', '--dry-run'], ['pull']]) {
        expect(nomad(a, args)).not.toContain('n.private');
        expect(existsSync(listOf())).toBe(false);
      }
      const allowPushes = refusePushes();
      nomad(a, ['push'], 1);
      expect(existsSync(listOf())).toBe(false);
      allowPushes();
      here({ '.gitignore': null });
      applyFiles(a.repo, Object.fromEntries(FOLDERS.map((f) => [`${f}/.gitignore`, null])));
      nomad(a, ['push']);
      expect(inOrigin('n.private')).toEqual(both('x\n'));
    },
  );

  itOffWindows('still sends changes to a file that was shared from here before the rule', () => {
    here({ 'n.private': '1\n' });
    nomad(a, ['push']);
    here({ '.gitignore': RULE, 'n.private': '2\n' });
    expect(nomad(a, ['push'])).not.toContain('private file');
    expect(inOrigin('n.private')).toEqual(both('2\n'));
  });

  it.each(fewerOnWindows([['pull'], ['sync']], 1))(
    'is not sent after %s replaced the .gitignore here',
    (cmd) => {
      here({ '.gitignore': '*.log\n' });
      nomad(a, ['push']);
      here({ '.gitignore': `*.log\n${RULE}`, 'n.private': 'x\n' });
      nomad(a, [cmd]);
      // A pull keeps an edited file in `.planning`, but not in the session folder.
      expect(read('.gitignore')).toEqual([`*.log\n${RULE}`, '*.log\n']);
      expect(nomad(a, ['push'])).toContain(`did not send 1 private file or folder`);
      expect(inOrigin('n.private')).toEqual(both(undefined));
      expect(read('n.private')).toEqual(both('x\n'));
      expect(readFileSync(listOf(), 'utf8')).toBe(`${FILES[1]}\n`);
    },
  );

  itOffWindows('is not sent, without a message, while push holds back an old .gitignore', () => {
    here({ '.gitignore': RULE });
    nomad(a, ['push']);
    there({ '.gitignore': '# none\n' });
    nomad(a, ['push']);
    here({ 'n.private': 'x\n' });
    for (const args of [['push', '--dry-run'], ['push'], ['push']]) {
      expect(nomad(a, args)).not.toContain('did not send');
    }
    expect(inOrigin('n.private')).toEqual(both(undefined));
    nomad(a, ['pull']);
    expect(nomad(a, ['push'])).toContain(FILES[1]);
    expect(inOrigin('n.private')).toEqual(both(undefined));
  });
});

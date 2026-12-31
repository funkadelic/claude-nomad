import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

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
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

const FOLDER = 'shared/projects/p/memory';

const memory = (): string => join(a.claudeHome, 'projects', encodePath(projOf(a)), 'memory');
const here = (files: Record<string, string | null>): void => applyFiles(memory(), files);
const readHere = (rel: string): string | undefined =>
  existsSync(join(memory(), rel)) ? readFileSync(join(memory(), rel), 'utf8') : undefined;
/** The memory files another machine gets, with their content. */
const sent = (): Record<string, string> => {
  const list = gitOut(['ls-tree', '-r', '--name-only', 'main', '--', `${FOLDER}/`], origin);
  const paths = list.split('\n').filter(Boolean);
  return Object.fromEntries(
    paths.map((path) => [path.slice(FOLDER.length + 1), gitOut(['show', `main:${path}`], origin)]),
  );
};

describe.skipIf(!canPush)('private memory files after a push', () => {
  useTwoHosts(() => {
    applyFiles(dirname(memory()), { 's.jsonl': '{}\n' });
    here({ 'n.md': 'note\n', '.gitignore': 'x.md\n', 'x.md': 'one\n' });
    nomad(a, ['push']);
  });

  it('an edit stays on pull and sync, and goes out as it is once the rule is empty', () => {
    here({ 'x.md': 'two\n' });
    nomad(a, ['pull']);
    expect(readHere('x.md')).toBe('two\n');
    here({ 'x.md': 'three\n' });
    nomad(a, ['sync']);
    expect(readHere('x.md')).toBe('three\n');
    expect(sent()).toEqual({ '.gitignore': 'x.md', 'n.md': 'note' });
    here({ '.gitignore': '' });
    nomad(a, ['push']);
    expect(sent()).toEqual({ '.gitignore': '', 'n.md': 'note', 'x.md': 'three' });
  });

  itOffWindows('an edit stays when another machine opens the file with its rule', () => {
    here({ 'x.md': 'two\n' });
    pushUpstreamChange(origin, tmp, `${FOLDER}/.gitignore`, 'other\n', 'rule');
    nomad(a, ['pull']);
    expect(readHere('.gitignore')).toBe('other\n');
    expect(readHere('x.md')).toBe('two\n');
    nomad(a, ['sync']);
    expect(readHere('x.md')).toBe('two\n');
    expect(Object.keys(sent())).not.toContain('x.md');
  });

  itOffWindows(
    'sends the version here, also when it is the one an earlier push had recorded',
    () => {
      // This push sends nothing, so it records nothing, but it does copy the file.
      here({ 'x.md': 'two\n' });
      nomad(a, ['push']);
      here({ 'x.md': 'one\n', '.gitignore': 'other\n' });
      nomad(a, ['push']);
      expect(sent()).toEqual({ '.gitignore': 'other', 'n.md': 'note', 'x.md': 'one' });
    },
  );

  itOffWindows('a lost memory folder does not open private files', () => {
    here({ '.gitignore': '*\n', 'x.md': 'mine\n' });
    nomad(a, ['push']);
    // The next file Claude writes makes the folder again.
    rmSync(memory(), { recursive: true });
    here({ 'x.md': 'new\n' });
    nomad(a, ['sync']);
    expect(readHere('.gitignore')).toBe('*\n');
    expect(readHere('x.md')).toBe('new\n');
    nomad(a, ['push']);
    expect(Object.keys(sent())).not.toContain('x.md');
  });

  describe('when a .gitignore is missing and push runs first', () => {
    const TOKEN = `token = "${['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_')}"\n`;
    const place = (rel: string): string => join(memory(), rel);
    const only = 'that only a .gitignore in the sync repo hides';
    const lose = (rel: string): void => rmSync(place(rel), { recursive: true });

    beforeEach(() => {
      here({ 'sub/.gitignore': '*.txt\n', 'sub/n.md': 'note\n', 'sub/x.txt': 'one\n' });
      // A project that is not on this machine.
      const other = 'shared/projects/other/memory/.gitignore';
      pushUpstreamChange(origin, tmp, other, '*.txt\n', 'other');
      // Push copies none from this place, so nobody can put one here to share the file.
      pushUpstreamChange(origin, tmp, 'shared/projects/p/.gitignore', 'top.md\n', 'top');
      here({ 'top.md': 'top\n' });
      nomad(a, ['push']);
    });

    it.each(
      fewerOnWindows(
        [
          ['the memory folder', '.', '.gitignore', 'x.md', 'the same file again', 'one\n'],
          ['the memory folder', '.', 'sub/.gitignore', 'sub/new.txt', 'a new file', 'new\n'],
          ['only the file', '.gitignore', '.gitignore', 'x.md', 'the edited file', 'two\n'],
          ['a subfolder', 'sub', 'sub/.gitignore', 'sub/x.txt', 'the edited file', TOKEN],
        ],
        0,
        3,
      ),
    )('keeps files private after losing %s (%#)', (_what, lost, rule, file, _which, text) => {
      lose(lost);
      here({ [file]: text, 'shared.md': 'shared\n' });
      expect(nomad(a, ['sync', '--dry-run'])).not.toContain(only);
      const named = `not send 1 file ${only}: ${place(file)}.`;
      for (const args of [['push', '--dry-run'], ['push'], ['push', '--full-scan'], ['push']]) {
        const said = nomad(a, args);
        expect(said).toContain(named);
        expect(said).toContain(`push: ${place(rule)}\n`);
      }
      expect(Object.keys(sent())).toEqual(
        expect.arrayContaining(['.gitignore', 'sub/.gitignore', 'shared.md']),
      );
      expect(Object.keys(sent())).not.toContain(file);
      nomad(a, ['pull']);
      expect(readHere(rule)).toBe(rule === '.gitignore' ? 'x.md\n' : '*.txt\n');
      expect(readHere(file)).toBe(text);
      expect(nomad(a, ['push'])).not.toContain(only);
      expect(Object.keys(sent())).not.toContain(file);
    });

    itOffWindows.each([
      ['empty', ''],
      ['edited', 'other\n'],
    ])('shares them once an %s one takes its place', (_what, text) => {
      lose('.gitignore');
      nomad(a, ['push']);
      here({ '.gitignore': text });
      for (const args of [['push', '--dry-run'], ['push']]) {
        expect(nomad(a, args)).not.toContain(only);
      }
      expect(sent()).toMatchObject({ '.gitignore': text.trim(), 'x.md': 'one' });
    });

    itOffWindows('sends a rule that is written again after another machine removed it', () => {
      lose('.gitignore');
      nomad(b, ['pull']);
      rmSync(join(b.repo, FOLDER, '.gitignore'));
      g(['commit', '-qam', 'no rule'], b.repo);
      g(['push', '-q'], b.repo);
      here({ 'n.md': 'more\n' });
      nomad(a, ['push']);
      expect(sent()).not.toHaveProperty('.gitignore');
      here({ '.gitignore': 'x.md\n' });
      nomad(a, ['push']);
      expect(sent()).toMatchObject({ '.gitignore': 'x.md', 'n.md': 'more' });
      expect(Object.keys(sent())).not.toContain('x.md');
    });

    itOffWindows.each([
      ['one', false],
      ['no', true],
    ])('shares by an empty .gitignore like an earlier one, with %s record', (_what, isLost) => {
      here({ 'late/.gitignore': '', 'late/n.md': 'note\n' });
      nomad(a, ['push']);
      here({ 'late/.gitignore': 'x.txt\n', 'late/x.txt': 'late\n' });
      nomad(a, ['push']);
      lose('late/.gitignore');
      if (isLost) rmSync(join(a.home, '.cache', 'claude-nomad'), { recursive: true });
      here({ 'n.md': 'more\n' });
      expect(nomad(a, ['push'])).toContain(`${only}: ${place('late/x.txt')}.`);
      // Without the record, only the way out that the message gives works.
      if (isLost) nomad(a, ['pull']);
      here({ 'late/.gitignore': '' });
      nomad(a, ['push']);
      expect(sent()).toMatchObject({ 'late/.gitignore': '', 'late/x.txt': 'late' });
    });

    itOffWindows('names a file once when a stopped push left its rule', () => {
      here({ '.gitignore': 'x.md\nq.md\n', 'q.md': 'mine\n', 'bad.md': TOKEN });
      nomad(a, ['push'], 5);
      lose('.gitignore');
      here({ 'bad.md': 'fine\n' });
      for (const args of [['push', '--dry-run'], ['push']]) {
        const said = nomad(a, args);
        expect(said).toContain(`not send 2 files ${only}`);
        expect(said).not.toContain('no longer hides');
      }
      expect(Object.keys(sent())).not.toContain('q.md');
    });

    itOffWindows('names a file that only the newer version of another machine hides', () => {
      pushUpstreamChange(origin, tmp, `${FOLDER}/.gitignore`, 'x.md\nnew.md\n', 'rule');
      here({ 'new.md': 'new\n' });
      for (const args of [['push', '--dry-run'], ['push']]) {
        expect(nomad(a, args)).toContain(`not send 1 file ${only}: ${place('new.md')}.`);
      }
      expect(Object.keys(sent())).not.toContain('new.md');
    });

    itOffWindows('keeps a rule that hides itself, and shares its files once it is empty', () => {
      here({ 'own/open.md': 'open\n' });
      nomad(a, ['push']);
      here({ 'own/.gitignore': '*\n', 'own/y.md': 'one\n', 'n.md': 'more\n' });
      // The rule above hides this one too.
      here({ 'own/x.md': 'one\n' });
      nomad(a, ['push']);
      lose('own/.gitignore');
      for (const args of [['push'], ['push', '--full-scan']]) {
        expect(nomad(a, args)).toContain(`${only}: ${place('own/y.md')}.`);
      }
      expect(Object.keys(sent())).not.toContain('own/y.md');
      here({ 'own/.gitignore': '' });
      nomad(a, ['push']);
      expect(sent()).toMatchObject({ 'own/.gitignore': '', 'own/y.md': 'one' });
    });
  });
});

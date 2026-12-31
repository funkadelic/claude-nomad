import { existsSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChanges, setTestIdentity } from '../test-support/git.ts';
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
  SKILLS,
  skillsOf,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

const TOKEN = `token = "${['ghp', 'aB3dE5fG7hJ9kL1mN2pQ4rS6tU8vW0xY2zA4'].join('_')}"\n`;
const NONE = both(undefined);

describe.skipIf(!canPush)(
  'private files in a skill and in .claude that lost their .gitignore',
  () => {
    /** The two folders here. */
    const folders = (): string[] => [
      join(skillsOf(a), 'tool'),
      join(projOf(a), '.claude', 'commands'),
    ];
    const lose = (rel: string): void => {
      for (const dir of folders()) rmSync(join(dir, rel), { recursive: true });
    };
    const places = (rel: string): string[] => folders().map((dir) => join(dir, rel));

    useTwoHosts(() => {
      // Other files, so that no folder is empty.
      applyFiles(skillsOf(a), { 'other/SKILL.md': 'o\n' });
      applyFiles(join(projOf(a), '.claude'), { 'top.md': 't\n' });
      change(a, { '.gitignore': 'x.md\n', 'x.md': 'one\n' });
      nomad(a, ['push']);
      nomad(b, ['pull']);
    });

    it.each(
      fewerOnWindows(
        [
          ['the folder', '', 'two\n'],
          ['only the file', '.gitignore', 'one\n'],
          ['the folder, with a secret in the new file', '', TOKEN],
        ],
        0,
      ),
    )('stay here and are named by every push after losing %s', (_what, lost, text) => {
      lose(lost);
      change(a, { 'x.md': text, 'new.md': 'new\n' });
      expect(nomad(a, ['sync', '--dry-run'])).not.toContain('missing here');
      for (const args of [['push', '--dry-run'], ['push'], ['push', '--full-scan'], ['push']]) {
        const said = nomad(a, args);
        expect(said).toContain(
          'not send 2 files because the .gitignore that hid them is missing here',
        );
        for (const path of [...places('x.md'), ...places('.gitignore')])
          expect(said).toContain(path);
        expect(inOrigin('x.md')).toEqual(NONE);
      }
      expect([inOrigin('.gitignore'), inOrigin('new.md')]).toEqual([both('x.md\n'), both('new\n')]);

      nomad(a, ['pull']);
      expect([read(a, '.gitignore'), read(a, 'x.md')]).toEqual([both('x.md\n'), both(text)]);
      expect(nomad(a, ['push'])).not.toContain('missing here');
      expect(inOrigin('x.md')).toEqual(NONE);
    });

    itOffWindows(
      'stay here when a sync or a pull comes first, and go out once the rule is empty',
      () => {
        lose('');
        change(a, { 'x.md': 'two\n' });
        const back = `put back 2 files that went missing, so that private files stay hidden: ${places('.gitignore').join(', ')}`;
        expect(nomad(a, ['pull', '--dry-run'])).toContain(`would ${back}`);
        expect(nomad(a, ['diff'])).toContain(`would ${back}`);
        expect(read(a, '.gitignore')).toEqual(NONE);
        const synced = nomad(a, ['sync']);
        expect(synced).toContain(back);
        expect(synced).not.toContain('did not send');
        expect([read(a, '.gitignore'), read(a, 'x.md')]).toEqual([both('x.md\n'), both('two\n')]);
        // The rest of the folder is back too.
        expect(read(a, 'edit.md')).toEqual(both('1\n'));
        expect(inOrigin('x.md')).toEqual(NONE);
        change(a, { '.gitignore': '' });
        nomad(a, ['push']);
        nomad(b, ['pull']);
        expect(read(b, 'x.md')).toEqual(both('two\n'));
      },
    );

    itOffWindows(
      'do not hold back what another machine shares after the folder was deleted',
      () => {
        lose('');
        nomad(a, ['push']);
        nomad(b, ['pull']);
        expect(existsSync(join(skillsOf(b), 'tool'))).toBe(false);
        nomad(a, ['pull']);
        expect(readdirSync(skillsOf(a))).toEqual(['other']);
        for (const text of ['v1\n', 'v2\n']) {
          change(b, { 'x.md': text });
          nomad(b, ['push']);
          nomad(a, ['sync']);
          expect([read(a, 'x.md'), read(a, '.gitignore')]).toEqual([both(text), NONE]);
        }
        change(a, { 'x.md': 'v3\n' });
        nomad(a, ['push']);
        expect([inOrigin('x.md'), inOrigin('.gitignore')]).toEqual([both('v3\n'), NONE]);
      },
    );

    itOffWindows('are named once when another machine opens the lost rule too', () => {
      lose('.gitignore');
      const theirs = [`${SKILLS}/tool/.gitignore`, `${CLAUDE}/commands/.gitignore`];
      const files = Object.fromEntries(theirs.map((path) => [path, 'other\n']));
      pushUpstreamChanges(origin, tmp, files, 'open');
      for (const args of [['push', '--dry-run'], ['push'], ['push']]) {
        const said = nomad(a, args);
        expect(said).toContain(
          'not send 2 files because the .gitignore that hid them is missing here',
        );
        expect(said).not.toContain('no longer hides');
      }
      nomad(a, ['pull']);
      expect(read(a, '.gitignore')).toEqual(both('x.md\n'));
      expect(inOrigin('x.md')).toEqual(NONE);
    });

    it('stay here with files that never sync when another machine puts a file in their place', () => {
      const place = `${SKILLS}/tool`;
      lose('.gitignore');
      change(a, { '.env': 'K=1\n' });
      rmSync(join(b.repo, place), { recursive: true });
      writeFileSync(join(b.repo, place), 'theirs\n');
      g(['add', '-A'], b.repo);
      g(['commit', '-qm', 'file'], b.repo);
      g(['push', '-q'], b.repo);
      // Git has the change before nomad does, so nomad finds no clash with the names of these files.
      rmSync(a.repo, { recursive: true });
      g(['clone', '-q', origin, a.repo], tmp);
      setTestIdentity(a.repo);
      expect(nomad(a, ['sync', '--dry-run'])).toContain('would put back 2 files');
      for (const args of [['sync'], ['push'], ['sync']]) {
        const said = nomad(a, args);
        expect(said).not.toContain('kept the folder');
        expect(said).not.toContain('did not send');
        expect(read(a, '.gitignore')).toEqual(both('x.md\n'));
        expect([read(a, 'x.md'), read(a, '.env')]).toEqual([both('one\n'), both('K=1\n')]);
        expect(gitOut(['show', `main:${place}`], origin)).toBe('theirs');
      }
    });

    itOffWindows('stay here after a new clone of the sync repo and an unrelated push', () => {
      lose('.gitignore');
      for (const text of ['new\n', 'more\n']) {
        rmSync(a.repo, { recursive: true });
        g(['clone', '-q', origin, a.repo], tmp);
        setTestIdentity(a.repo);
        change(a, { 'new.md': text });
        nomad(a, ['push']);
        expect([inOrigin('x.md'), inOrigin('new.md')]).toEqual([NONE, both(text)]);
      }
    });
  },
);

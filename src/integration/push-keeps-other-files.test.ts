import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  CLAUDE,
  SKILLS,
  a,
  b,
  both,
  change,
  inOrigin,
  nomad,
  origin,
  projOf,
  read,
  skillsOf,
  tmp,
  useTwoHosts,
  canPush,
} from '../test-support/two-hosts.ts';
import { fewerOnWindows, itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

/** Delete the `.gitignore` for good: also from the sync repo folder, or push takes it for lost. */
const dropRule = (h: typeof a): void => {
  change(h, { '.gitignore': null });
  for (const dir of [join(SKILLS, 'tool'), join(CLAUDE, 'commands')]) {
    rmSync(join(h.repo, dir, '.gitignore'));
  }
};

describe.skipIf(!canPush)('two machines that push without pulling first', () => {
  useTwoHosts();

  it("keeps the other machine's new, edited and deleted files, and pull brings them", () => {
    change(b, { 'new.md': 'b\n', 'edit.md': 'b\n', 'gone.md': null });
    nomad(b, ['push']);

    const said = nomad(a, ['push']);

    expect(inOrigin('new.md')).toEqual(both('b\n'));
    expect(inOrigin('edit.md')).toEqual(both('b\n'));
    expect(inOrigin('gone.md')).toEqual(both(undefined));
    expect(said).toContain("kept another machine's changes to 4 files; run `nomad pull`");
    expect(said).not.toContain('replaced');
    nomad(a, ['sync']);
    for (const file of ['new.md', 'edit.md', 'same.md']) {
      expect(read(a, file)).toEqual(read(b, file));
    }
    expect(inOrigin('same.md')).toEqual(both('1\n'));
  });

  it('sends a deletion made here, and the other machine gets it', () => {
    change(a, { 'gone.md': null });
    nomad(a, ['push']);
    expect(inOrigin('gone.md')).toEqual(both(undefined));
    nomad(b, ['pull']);
    expect(read(b, 'gone.md')).toEqual(both(undefined));
    expect(read(b, 'same.md')).toEqual(both('1\n'));
  });

  it('sends and names the file when both machines changed it', () => {
    change(b, { 'edit.md': 'b\n' });
    nomad(b, ['push']);
    change(a, { 'edit.md': 'a\n' });
    const said = nomad(a, ['push']);
    expect(inOrigin('edit.md')).toEqual(both('a\n'));
    expect(said).toContain('replaced 2 files that another machine may have changed');
    expect(said).toContain(`${SKILLS}/tool/edit.md`);
    expect(said).toContain(`${CLAUDE}/commands/edit.md`);
  });

  itOffWindows.each([[['push']], [['pull', 'push']]])(
    'never sends a file it held back once the project is not synced here any more: %s',
    (commands) => {
      const upstream = (path: string, text: string): void => {
        pushUpstreamChange(origin, tmp, path, text, 'change');
      };
      upstream(`${CLAUDE}/.gitignore`, 'secret\n');
      applyFiles(join(projOf(a), '.claude'), { secret: 'private\n' });
      expect(nomad(a, ['push'])).toContain('did not send 1 file');
      const projects = { p: { 'host-b': projOf(b) } };
      upstream('path-map.json', JSON.stringify({ projects, extras: { p: ['.claude'] } }));
      upstream(`${CLAUDE}/.gitignore`, '');
      applyFiles(skillsOf(a), { 'tool/edit.md': 'a\n' });
      for (const command of commands) nomad(a, [command]);
      expect(gitOut(['ls-tree', '-r', '--name-only', 'main', '--', CLAUDE], origin)).not.toContain(
        'secret',
      );
    },
  );

  it('a dry run writes nothing and announces what the real push then does', () => {
    change(b, { 'edit.md': 'b\n', 'same.md': 'b\n' });
    nomad(b, ['push']);
    change(a, { 'edit.md': 'a\n', 'mine.md': 'a\n' });
    const dry = nomad(a, ['push', '--dry-run']);
    expect(gitOut(['status', '--porcelain'], a.repo)).toBe('');
    const real = nomad(a, ['push']);
    const about = (said: string): string[] =>
      said.split('\n').filter((l) => l.includes('another machine'));
    expect(about(real)).toHaveLength(2);
    const would = about(real).map((l) =>
      l
        .replace('copy replaced', 'copy would replace')
        .replace('kept another', 'would keep another')
        .replace('; run', '; push first, then run'),
    );
    expect(about(dry)).toEqual(would);
  });

  itOffWindows('a dry run does not scan a file that would not be sent', () => {
    const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
    change(a, { '.env': `tok=${secret}\n` });
    expect(nomad(a, ['push', '--dry-run'])).toContain('nothing to scan');
    change(a, { 'mine.md': `tok=${secret}\n` });
    nomad(a, ['push', '--dry-run'], 5);
  });

  itOffWindows(
    'never sends what a .gitignore here keeps private after another machine drops it',
    () => {
      const secret = ['gh', 'p_', 'BCcU4rgWmX3aPlSt9bN6yKzD7vH2eF8oG1qZ'].join('');
      change(a, { '.gitignore': 'private.json\n', 'private.json': `tok=${secret}\n` });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      dropRule(b);
      nomad(b, ['push']);
      expect(nomad(a, ['push', '--dry-run'])).toContain('nothing to scan');
      nomad(a, ['push']);
      expect(inOrigin('private.json')).toEqual(both(undefined));
      nomad(a, ['pull']);
      nomad(a, ['push']);
      expect(inOrigin('private.json')).toEqual(both(undefined));
    },
  );

  it.each<[string, Record<string, string | null>, string[], string | undefined]>(
    fewerOnWindows(
      [
        ['drops', { '.gitignore': null }, ['pull', 'push'], undefined],
        ['deletes all with', { '.gitignore': null, 'same.md': null }, ['sync'], undefined],
        ['changes', { '.gitignore': 'other\n' }, ['push', 'pull', 'push'], 'other\n'],
      ],
      2,
    ),
  )(
    'after another machine %s it, private files stay here and private',
    (_n, theirs, steps, rule) => {
      change(a, { '.gitignore': 'private.json\n', 'private.json': 'mine\n' });
      nomad(a, ['push']);
      nomad(b, ['pull']);
      change(b, theirs);
      if (rule === undefined) dropRule(b);
      nomad(b, ['push']);

      const said = steps.map((step) => nomad(a, [step]));

      expect(read(a, 'private.json')).toEqual(both('mine\n'));
      expect(read(a, '.gitignore')).toEqual(both('private.json\n'));
      expect(inOrigin('private.json')).toEqual(both(undefined));
      expect(inOrigin('.gitignore')).toEqual(both(rule));
      const pulled = said[steps.indexOf('pull')] ?? said[0];
      expect(pulled).toContain('did not change these 2 .gitignore files');
      // Push has nothing left to send the user to a pull for.
      expect(nomad(a, ['push'])).not.toContain("another machine's");
    },
  );

  it.each(fewerOnWindows(['pull', 'pull --dry-run', 'push --dry-run'], 0))(
    'a copy of a private file an older nomad left does not come back or go out (%s first)',
    (first) => {
      change(a, { '.gitignore': 'private.json\n' });
      nomad(a, ['push']);
      const old = { 'private.json': '1\n' };
      applyFiles(join(a.repo, SKILLS, 'tool'), old);
      applyFiles(join(a.repo, CLAUDE, 'commands'), old);
      nomad(b, ['pull']);
      dropRule(b);
      nomad(b, ['push']);

      nomad(a, first.split(' '));
      nomad(a, ['sync']);

      expect(read(a, 'private.json')).toEqual(both(undefined));
      expect(inOrigin('private.json')).toEqual(both(undefined));
    },
  );

  it('a skill deleted there and edited here comes back whole on both machines', () => {
    const all = { 'tool/edit.md': 'a\n', 'tool/gone.md': '1\n', 'tool/same.md': '1\n' };
    applyFiles(skillsOf(b), { 'other/SKILL.md': '1\n' });
    nomad(b, ['push']);
    applyFiles(skillsOf(b), { 'tool/edit.md': null, 'tool/gone.md': null, 'tool/same.md': null });
    nomad(b, ['push']);
    applyFiles(skillsOf(a), { 'tool/edit.md': 'a\n' });
    const said = nomad(a, ['push']);
    expect(said).toContain('sent 1 skill again that another machine had deleted');
    expect(said).toContain(`${SKILLS}/tool/edit.md`);
    for (const h of [a, b]) {
      nomad(h, ['pull']);
      for (const [file, text] of Object.entries(all)) {
        expect(readFileSync(join(skillsOf(h), file), 'utf8')).toBe(text);
      }
    }
  });
});

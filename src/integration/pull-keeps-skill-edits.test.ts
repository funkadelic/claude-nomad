import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { gitOut } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  SKILLS,
  skillsOf,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const mine = (h: Host, files: Record<string, string | null>): void =>
  applyFiles(join(skillsOf(h), 'tool'), files);
const here = (h: Host, file: string): string =>
  readFileSync(join(skillsOf(h), 'tool', file), 'utf8');
const sent = (file: string): string =>
  gitOut(['show', `main:${SKILLS}/tool/${file}`], origin) + '\n';
/** What was said about versions this machine kept, replaced or did not send, without the tense. */
const about = (output: string): string[] =>
  output
    .split('\n')
    .filter((line) => /never sent|not send|replaced? \d|your version/.test(line))
    .map((line) => line.replace(/would (keep|replace)/, '$1').replace(/\bkept\b/, 'keep'))
    .map((line) => line.replace(/\breplaced (?=\d)/, 'replace '));

describe.skipIf(!canPush)('a skill edited on two machines', () => {
  useTwoHosts();

  it('reaches the other machine with one sync, and the preview says the same', () => {
    mine(b, { 'edit.md': 'b\n', 'gone.md': 'b\n', 'new.md': 'b\n' });
    // The new SKILL.md and the deletion make a push alone decide for a whole copy.
    mine(a, { 'edit.md': 'a\n', 'gone.md': null, 'SKILL.md': 'a\n' });
    nomad(a, ['push']);
    const preview = nomad(b, ['sync', '--dry-run']);
    const real = nomad(b, ['sync']);
    expect(about(preview)).toEqual(about(real));
    expect(about(real)).toEqual([
      expect.stringContaining('keep 1 file you changed here'),
      expect.stringContaining('keep your version of 2 files that another machine changed'),
      expect.stringContaining(`replace 1 file that another machine may have changed`),
    ]);
    expect(['edit.md', 'gone.md', 'new.md', 'SKILL.md'].map(sent)).toEqual([
      'b\n',
      'b\n',
      'b\n',
      'a\n',
    ]);
    nomad(a, ['sync']);
    expect(['edit.md', 'gone.md', 'new.md'].map((f) => here(a, f))).toEqual(['b\n', 'b\n', 'b\n']);
    expect(gitOut(['log', '--format=%H', '--', `${SKILLS}/tool/edit.md`], origin)).toMatch(
      /\n.*\n/,
    );
  });

  it.each([
    ['pull, pull, push', ['pull', 'pull', 'push']],
    ['pull, push, pull', ['pull', 'push', 'pull']],
  ])('keeps the edit through %s', (_name, steps) => {
    mine(b, { 'edit.md': 'b\n', 'new.md': 'b\n' });
    mine(a, { 'edit.md': 'a\n', 'same.md': 'a\n' });
    nomad(a, ['push']);
    expect(nomad(b, ['diff'])).toContain('would keep 2 files you changed here');
    for (const step of steps) nomad(b, [step]);
    expect(['edit.md', 'new.md', 'same.md'].map((f) => here(b, f))).toEqual(['b\n', 'b\n', 'a\n']);
    expect(['edit.md', 'new.md', 'same.md'].map(sent)).toEqual(['b\n', 'b\n', 'a\n']);
    nomad(a, ['pull']);
    expect(here(a, 'edit.md')).toBe('b\n');
  });
});

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  SKILLS,
  skillsOf,
  tmp,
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

  it('is kept by a pull with --take-synced too, which replaces the .planning file next to it', () => {
    const map = { projects: { p: { 'host-a': projOf(a), 'host-b': projOf(b) } } };
    const text = JSON.stringify({ ...map, extras: { p: ['.planning'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', text, 'map');
    const state = (h: Host): string => join(projOf(h), '.planning', 'STATE.md');
    const plan = (h: Host, content: string): void =>
      applyFiles(projOf(h), { '.planning/STATE.md': content });
    for (const h of [a, b]) nomad(h, ['pull']);
    plan(a, 'first\n');
    nomad(a, ['push']);
    nomad(b, ['pull']);
    plan(a, 'a\n');
    mine(a, { 'edit.md': 'a\n' });
    nomad(a, ['push']);
    plan(b, 'b\n');
    mine(b, { 'edit.md': 'b\n', 'new.md': 'b\n' });

    const flag = ['pull', '--take-synced'];
    for (const [args, planning] of [
      [[...flag, '--dry-run'], 'b\n'],
      [['pull', '--dry-run'], 'b\n'],
      [['pull'], 'b\n'],
      [[...flag, '--dry-run'], 'b\n'],
      [flag, 'a\n'],
    ] as const) {
      const said = nomad(b, [...args]);
      expect(about(said).filter((line) => line.includes(skillsOf(b)))).toEqual([
        expect.stringContaining('keep 1 file you changed here'),
        expect.stringContaining('keep your version of 1 file that another machine changed'),
      ]);
      expect(readFileSync(state(b), 'utf8')).toBe(planning);
      expect([here(b, 'edit.md'), here(b, 'new.md')]).toEqual(['b\n', 'b\n']);
    }
    nomad(b, ['push']);
    expect([sent('edit.md'), sent('new.md')]).toEqual(['b\n', 'b\n']);
    expect(gitOut(['show', 'main:shared/extras/p/.planning/STATE.md'], origin)).toBe('a');
  });
});

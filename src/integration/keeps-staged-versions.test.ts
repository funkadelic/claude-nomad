import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

const DIR = 'hosts';
/** Change files in a folder that no platform copies from this machine into the sync repo. */
const mine = (files: Record<string, string | null>): void => applyFiles(join(a.repo, DIR), files);
const stage = (files: Record<string, string>): void => {
  mine(files);
  const names = Object.keys(files).map((name) => `${DIR}/${name}`);
  g(['--literal-pathspecs', 'add', '--', ...names], a.repo);
};
/** Another machine pushes `name`. */
const theirs = (name: string, text = 'theirs\n'): void =>
  pushUpstreamChange(origin, tmp, `${DIR}/${name}`, text, 'theirs');
const inIndex = (name: string): string => gitOut(['show', `:${DIR}/${name}`], a.repo);

const backups = (): string => join(a.home, '.cache', 'claude-nomad', 'backup');
/** Saved staged versions as name and content, one line per copy. */
const saved = (): string[] =>
  (existsSync(backups()) ? readdirSync(backups()).sort() : [])
    .map((ts) => join(backups(), ts, 'repo-staged', DIR))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) =>
      readdirSync(dir)
        .sort()
        .map((name) => {
          const path = join(dir, name);
          const isLink = lstatSync(path).isSymbolicLink();
          const text = isLink ? `-> ${readlinkSync(path)}` : readFileSync(path, 'utf8').trim();
          return `${name}: ${text}`;
        }),
    );
const DROPPED = 'git dropped what was staged for';
const times = (text: string): number => text.split(DROPPED).length - 1;

describe.skipIf(!canPush)('a staged version that is not on disk', () => {
  useTwoHosts();

  beforeEach(() => {
    for (const name of ['a.json', 'c.json']) theirs(name, 'old\n');
    g(['pull', '-q', '--rebase'], a.repo);
  });

  it.each([['pull'], ['pull', '--dry-run'], ['push'], ['push', '--dry-run'], ['sync']])(
    'is saved and named once when git sets it aside (%s %s)',
    (...args) => {
      theirs('new.json');
      stage({ 'a.json': 'v1\n' });
      mine({ 'a.json': 'v2\n' });
      const said = nomad(a, args.filter(Boolean));
      expect(saved()).toEqual(['a.json: v1']);
      expect(times(said)).toBe(1);
      expect(said).toContain(`${DROPPED} 1 file: ${DIR}/a.json`);
      expect(said).toContain('repo-staged');
      expect(readFileSync(join(a.repo, DIR, 'a.json'), 'utf8')).toBe('v2\n');
    },
  );

  it('stays staged without a word when there is nothing to fetch, until a push', () => {
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    for (const args of [['pull'], ['pull', '--dry-run'], ['push', '--dry-run']]) {
      expect(nomad(a, args)).not.toContain('staged for');
      expect(inIndex('a.json')).toBe('v1');
    }
    expect(saved()).toEqual([]);
    expect(times(nomad(a, ['sync']))).toBe(1);
    expect(saved()).toEqual(['a.json: v1']);
    expect(times(nomad(a, ['push']))).toBe(0);
  });

  it('is not one that is also on disk or in the last commit, or a staged deletion', () => {
    stage({ 'a.json': 'same\n', 'new.json': 'same\n' });
    g(['rm', '-q', '--cached', `${DIR}/c.json`], a.repo);
    for (const args of [['pull'], ['push']]) expect(nomad(a, args)).not.toContain('staged for');
    expect(readFileSync(join(a.repo, DIR, 'c.json'), 'utf8')).toBe('old\n');
    mine({ 'a.json': 'not staged\n' });
    expect(nomad(a, ['push'])).not.toContain('staged for');
    expect(saved()).toEqual([]);
  });

  it('is saved when the file is gone from disk, also under an odd name', () => {
    stage({ 'a.json': 'v1\n', 'new.json': 'v1\n', 'ü [b] c.json': 'v1\n' });
    mine({ 'a.json': null, 'new.json': null, 'ü [b] c.json': null });
    expect(nomad(a, ['push'])).toContain(`${DROPPED} 3 files`);
    expect(saved()).toEqual(['a.json: v1', 'new.json: v1', 'ü [b] c.json: v1']);
  });

  it.skipIf(process.platform === 'win32')('is saved as a link and as a program', () => {
    const out = join(tmp, 'out');
    mkdirSync(out);
    symlinkSync(out, join(a.repo, DIR, 'link.json'));
    mine({ 'run.json': 'v1\n' });
    chmodSync(join(a.repo, DIR, 'run.json'), 0o755);
    g(['add', DIR], a.repo);
    mine({ 'link.json': null, 'run.json': null });
    nomad(a, ['push']);
    expect(saved()).toEqual([`link.json: -> ${out}`, 'run.json: v1']);
    expect(readdirSync(out)).toEqual([]);
    const [ts] = readdirSync(backups()).filter((dir) =>
      existsSync(join(backups(), dir, 'repo-staged')),
    );
    expect(statSync(join(backups(), ts, 'repo-staged', DIR, 'run.json')).mode & 0o100).toBe(0o100);
  });

  it('is not what nomad staged for a push that was refused', () => {
    // Refused before the commit, so that the versions stay in the index.
    const hook = join(a.repo, '.git', 'hooks', 'pre-commit');
    mkdirSync(join(hook, '..'), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    mine({ 'a.json': 'v1\n', 'new.json': 'v1\n' });
    nomad(a, ['push'], 1);
    expect(inIndex('a.json')).toBe('v1');
    mine({ 'a.json': 'v2\n', 'new.json': 'v2\n' });
    expect(nomad(a, ['push'], 1)).not.toContain('staged for');
    // Nor what git staged when a pull put a new file back.
    theirs('b.json');
    nomad(a, ['pull']);
    mine({ 'new.json': 'v3\n' });
    rmSync(hook);
    expect(nomad(a, ['push'])).not.toContain('staged for');
    expect(saved()).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('is not what adopt staged', () => {
    writeFileSync(join(a.claudeHome, 'my-statusline.cjs'), 'v1\n');
    nomad(a, ['adopt', 'my-statusline.cjs']);
    expect(gitOut(['show', ':shared/my-statusline.cjs'], a.repo)).toBe('v1');
    writeFileSync(join(a.claudeHome, 'my-statusline.cjs'), 'v2\n');
    expect(nomad(a, ['push'])).not.toContain('staged for');
  });

  it('is saved also when an earlier push sent the same content', () => {
    mine({ 'a.json': 'v1\n' });
    nomad(a, ['push']);
    // By hand, so that nomad does not look at the index in between.
    mine({ 'a.json': 'other\n' });
    g(['commit', '-q', '-a', '-m', 'other'], a.repo);
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    expect(nomad(a, ['push'])).toContain(`${DROPPED} 1 file: ${DIR}/a.json`);
    expect(saved()).toEqual(['a.json: v1']);
  });

  it('stops a push before it is lost when it cannot be saved', () => {
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    rmSync(backups(), { recursive: true, force: true });
    applyFiles(join(backups(), '..'), { backup: 'not a folder\n' });
    expect(nomad(a, ['push'], 1)).toContain('could not save a copy');
    expect(inIndex('a.json')).toBe('v1');
  });

  it('is kept by git and not named when a push stops before it stages', () => {
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    applyFiles(a.repo, { 'not-allowed.txt': 'x\n' });
    expect(nomad(a, ['push'], 1)).not.toContain('staged for');
    expect(inIndex('a.json')).toBe('v1');
    expect(saved()).toEqual([]);
  });

  it('is saved when a forced pull clears a conflict with nothing in progress', () => {
    theirs('c.json');
    mine({ 'c.json': 'mine\n' });
    // Git exits 0 although it could not put the change back.
    g(['pull', '-q', '--rebase', '--autostash'], a.repo);
    expect(gitOut(['status', '--porcelain'], a.repo)).toContain(`UU ${DIR}/c.json`);
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    const said = nomad(a, ['pull', '--force-remote'], 4);
    expect(said).toContain(`${DROPPED} 1 file: ${DIR}/a.json`);
    expect(saved()).toEqual(['a.json: v1']);
    expect(readFileSync(join(a.repo, DIR, 'a.json'), 'utf8')).toBe('v2\n');
  });

  it.each(['pull', 'push'])('is saved when a %s applies an old note of git', (command) => {
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    g(['update-ref', 'MERGE_AUTOSTASH', gitOut(['stash', 'create'], a.repo)], a.repo);
    g(['checkout', '-q', '-f', 'HEAD', '--', `${DIR}/a.json`], a.repo);
    theirs('new.json');
    const said = nomad(a, [command]);
    const before = readdirSync(backups()).map((ts) =>
      join(backups(), ts, 'repo-staged-before-pull', DIR, 'a.json'),
    );
    expect(before.filter((path) => existsSync(path))).toHaveLength(1);
    expect(said).toContain(`That leaves out what was staged for 1 file: ${DIR}/a.json`);
  });

  it('is saved when the pull stops at a conflict', () => {
    mine({ 'c.json': 'mine\n' });
    g(['commit', '-q', '-m', 'mine', '--', `${DIR}/c.json`], a.repo);
    theirs('c.json');
    stage({ 'a.json': 'v1\n' });
    mine({ 'a.json': 'v2\n' });
    expect(nomad(a, ['pull'], 1)).toContain(`may still have what was staged for 1 file`);
    expect(saved()).toEqual(['a.json: v1']);
  });
});

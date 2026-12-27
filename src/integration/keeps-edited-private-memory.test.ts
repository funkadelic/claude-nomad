import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, projOf, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

// Built here, so that no scanner takes this file for a leak.
const SECRET = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const FOLDER = 'shared/projects/p/memory';

/** A push names what it removes by the path in the sync repo. */
const REMOVES = /remove 1 file from the sync repo folder: shared\/projects\/p\/memory\/x\.md\. /;

const memory = (): string => join(a.claudeHome, 'projects', encodePath(projOf(a)), 'memory');
const here = (files: Record<string, string | null>): void => applyFiles(memory(), files);
const readHere = (rel: string): string | undefined =>
  existsSync(join(memory(), rel)) ? readFileSync(join(memory(), rel), 'utf8') : undefined;
/** The memory files another machine gets, with their content. */
const sent = (): Record<string, string> => {
  const list = gitOut(['ls-tree', '-r', '--name-only', 'main', '--', `${FOLDER}/`], origin);
  return Object.fromEntries(
    list
      .split('\n')
      .filter(Boolean)
      .map((path) => [path.slice(FOLDER.length + 1), gitOut(['show', `main:${path}`], origin)]),
  );
};

describe.skipIf(!canPush)('private memory files after a push', () => {
  useTwoHosts(() => {
    applyFiles(dirname(memory()), { 's.jsonl': '{}\n' });
    here({ 'n.md': 'note\n', '.gitignore': 'x.md\n' });
    nomad(a, ['push']);
    here({ 'x.md': 'one\n' });
    nomad(a, ['push']);
  });

  it('an edit stays on pull and sync, and goes out as it is once the rule is gone', () => {
    here({ 'x.md': 'two\n' });
    nomad(a, ['pull']);
    expect(readHere('x.md')).toBe('two\n');
    here({ 'x.md': 'three\n' });
    nomad(a, ['sync']);
    expect(readHere('x.md')).toBe('three\n');
    expect(sent()).toEqual({ '.gitignore': 'x.md', 'n.md': 'note' });

    here({ '.gitignore': null });
    nomad(a, ['push']);
    expect(sent()).toEqual({ 'n.md': 'note', 'x.md': 'three' });
  });

  it('an edit stays when another machine shares the file with its rule', () => {
    here({ 'x.md': 'two\n' });
    pushUpstreamChange(origin, tmp, `${FOLDER}/.gitignore`, 'other\n', 'rule');
    nomad(a, ['pull']);
    expect(readHere('.gitignore')).toBe('other\n');
    expect(readHere('x.md')).toBe('two\n');
    nomad(a, ['sync']);
    expect(readHere('x.md')).toBe('two\n');
    expect(Object.keys(sent())).not.toContain('x.md');
  });

  it('sends the version here, also when it is the one an earlier push had recorded', () => {
    // The first push here records "one", the second sends nothing and so records nothing.
    here({ 'n.md': 'note 2\n' });
    nomad(a, ['push']);
    here({ 'x.md': 'two\n' });
    nomad(a, ['push']);
    here({ 'x.md': 'one\n', '.gitignore': 'other\n' });
    nomad(a, ['push']);
    expect(sent()).toEqual({ '.gitignore': 'other', 'n.md': 'note 2', 'x.md': 'one' });
  });

  it('sends a shared file also when its copy is gone from the sync repo', () => {
    here({ 'n.md': 'note 2\n' });
    nomad(a, ['push']);
    rmSync(join(a.repo, FOLDER, 'x.md'));
    here({ '.gitignore': 'other\n' });
    nomad(a, ['push']);
    expect(sent()).toMatchObject({ 'x.md': 'one' });
  });

  it.each([[[]], [['--full-scan']]])('deleting a file and its rule sends no copy %s', (scan) => {
    here({ 'x.md': null, '.gitignore': null });
    const [copy, inRepo] = ['x.md', '.gitignore'].map((rel) => join(a.repo, FOLDER, rel));
    if (scan.length === 0) {
      expect(nomad(a, ['push', '--dry-run'])).toMatch(REMOVES);
      expect(existsSync(copy)).toBe(true);
      // The pull of a sync brings both back first.
      expect(nomad(a, ['sync', '--dry-run'])).not.toMatch(REMOVES);
    }

    const out = nomad(a, ['push', ...scan]);
    const [, backup] = /: shared\/projects\/p\/memory\/x\.md\. .* Copies are in (\S+)/.exec(out)!;
    const saved = join(backup, FOLDER, 'x.md');
    expect(readFileSync(saved, 'utf8')).toBe('one\n');
    expect([copy, inRepo].map((path) => existsSync(path))).toEqual([false, false]);
    expect(sent()).toEqual({ 'n.md': 'note' });
  });

  it.each(['push', 'pull'])('a deleted `*` rule shares its files, %s first', (command) => {
    here({ '.gitignore': null, 'x.md': null });
    nomad(a, ['push']);
    here({ '.gitignore': '*\n', 'x.md': 'two\n' });
    nomad(a, ['push']);
    expect(sent()).toEqual({ 'n.md': 'note' });

    here({ '.gitignore': null, 'x.md': 'three\n' });
    nomad(a, [command]);
    expect(readHere('.gitignore')).toBeUndefined();
    expect(readHere('x.md')).toBe('three\n');
    nomad(a, ['push']);
    expect(sent()).toEqual({ 'n.md': 'note', 'x.md': 'three' });
  });

  it('a deleted `*` rule goes together with one of its files, and the others are sent', () => {
    here({ '.gitignore': null, 'x.md': null });
    nomad(a, ['push']);
    here({ '.gitignore': '*\n', 'x.md': 'mine\n', 'y.md': 'gone\n' });
    nomad(a, ['push']);
    here({ '.gitignore': null, 'y.md': null });
    expect(nomad(a, ['push'])).toContain(`${FOLDER}/y.md`);
    expect(sent()).toEqual({ 'n.md': 'note', 'x.md': 'mine' });
  });

  it.each(['push', 'pull'])(
    'a lost memory folder does not open private files, %s first',
    (command) => {
      here({ '.gitignore': null, 'x.md': null });
      nomad(a, ['push']);
      here({ '.gitignore': '*\n', 'x.md': 'mine\n' });
      nomad(a, ['push']);
      // The next file Claude writes makes the folder again.
      rmSync(memory(), { recursive: true });
      here({ 'x.md': 'new\n' });
      nomad(a, [command]);
      nomad(a, ['sync']);
      expect(readHere('.gitignore')).toBe('*\n');
      expect(readHere('x.md')).toBe('new\n');
      expect(Object.keys(sent())).not.toContain('x.md');
    },
  );

  it('a dry run scans a file that is no longer private', () => {
    here({ 'x.md': `token ${SECRET}\n` });
    here({ 'n.md': 'note 2\n' });
    nomad(a, ['push']);
    here({ '.gitignore': 'other\n' });
    // The pull of a sync brings the synced rule back first.
    nomad(a, ['sync', '--dry-run']);
    nomad(a, ['sync']);
    expect(readHere('.gitignore')).toBe('x.md\n');
    here({ '.gitignore': 'other\n' });
    for (const dry of [['--dry-run'], []]) {
      expect(nomad(a, ['push', ...dry], EXIT.LEAK_BLOCKED)).toContain('memory/x.md');
    }
  });

  it('forgets nothing when all session files are gone', () => {
    rmSync(dirname(memory()), { recursive: true });
    here({ 'new.md': 'new\n' });
    expect(nomad(a, ['push'])).not.toContain('removed 1 file');
    expect(readFileSync(join(a.repo, FOLDER, 'x.md'), 'utf8')).toBe('one\n');
    expect(Object.keys(sent())).not.toContain('x.md');
  });
});

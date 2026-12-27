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
    nomad(a, ['pull', '--dry-run']);
    nomad(a, ['pull']);
    expect(readHere('x.md')).toBe('two\n');
    nomad(a, ['sync']);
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

  it('a pull puts a deleted private file back', () => {
    here({ 'x.md': null });
    nomad(a, ['pull']);
    expect(readHere('x.md')).toBe('one\n');
  });

  it('deleting a file and its rule sends no old copy', () => {
    here({ 'x.md': null, '.gitignore': null });
    const [copy, inRepo] = ['x.md', '.gitignore'].map((rel) => join(a.repo, FOLDER, rel));
    expect(nomad(a, ['push', '--dry-run'])).toMatch(/would remove 1 file .*x\.md/);
    expect(existsSync(copy)).toBe(true);
    // The pull of a sync brings both back first.
    expect(nomad(a, ['sync', '--dry-run'])).not.toContain('would remove');

    const out = nomad(a, ['push']);
    const [, backup] = /removed 1 file .*x\.md.* Copies are in (\S+)/.exec(out)!;
    const saved = join(backup.replace('~', a.home), FOLDER, 'x.md');
    expect(readFileSync(saved, 'utf8')).toBe('one\n');
    expect([copy, inRepo].map((path) => existsSync(path))).toEqual([false, false]);
    expect(sent()).toEqual({ 'n.md': 'note' });
  });

  it.each(['push', 'pull', 'sync'])('a deleted `*` rule shares its files, %s first', (command) => {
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

  it('a deleted `*` rule stays while it hides a file that is not here', () => {
    here({ '.gitignore': null, 'x.md': null });
    nomad(a, ['push']);
    here({ '.gitignore': '*\n', 'x.md': 'mine\n', 'y.md': 'gone\n' });
    nomad(a, ['push']);
    here({ '.gitignore': null, 'y.md': null });
    expect(nomad(a, ['push'])).toMatch(/still has .*\.gitignore, which you deleted here/);
    expect(sent()).toEqual({ 'n.md': 'note' });
    // What the message says to do.
    expect(nomad(a, ['push', '--full-scan'])).not.toContain('still has');
    expect(sent()).toEqual({ 'n.md': 'note', 'x.md': 'mine' });
  });

  it('a dry run scans a file that is no longer private', () => {
    here({ 'x.md': `token ${SECRET}\n` });
    here({ 'n.md': 'note 2\n' });
    nomad(a, ['push']);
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

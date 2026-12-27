import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, projOf, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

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

  it('an edit stays when another machine opens the file with its rule', () => {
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
    // This push sends nothing, so it records nothing, but it does copy the file.
    here({ 'x.md': 'two\n' });
    nomad(a, ['push']);
    here({ 'x.md': 'one\n', '.gitignore': 'other\n' });
    nomad(a, ['push']);
    expect(sent()).toEqual({ '.gitignore': 'other', 'n.md': 'note', 'x.md': 'one' });
  });

  it('a lost memory folder does not open private files', () => {
    here({ '.gitignore': null, 'x.md': null });
    nomad(a, ['push']);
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
});

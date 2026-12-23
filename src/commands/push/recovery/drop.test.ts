import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NomadFatal } from '../../../core/utils.ts';
import { g, gitInit, gitOut } from '../../../test-support/git.ts';
import { applyFiles } from '../../../test-support/synced.ts';
import { dropSessionFromStaged } from './drop.ts';

// Runs real git: the word execFileSync keeps this file in the subprocess project.
describe('dropSessionFromStaged in a git repo', () => {
  const LOGICAL = 'p.x';
  const P = `shared/projects/${LOGICAL}`;
  const map = { projects: { [LOGICAL]: {} } };
  let repo: string;

  const put = (files: Record<string, string | null>): void => {
    applyFiles(join(repo, P), files);
    g(['add', '-A'], repo);
  };
  const commit = (files: Record<string, string>): void => {
    put(files);
    g(['commit', '-q', '-m', 'synced'], repo);
  };
  const status = (): string => {
    g(['add', '-A'], repo);
    return gitOut(['status', '--porcelain'], repo);
  };

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'nomad-drop-'));
    gitInit(repo);
    vi.stubEnv('NOMAD_REPO', repo);
    vi.stubEnv('GIT_CONFIG_GLOBAL', '/dev/null');
    vi.stubEnv('GIT_CONFIG_SYSTEM', '/dev/null');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(repo, { recursive: true, force: true });
  });

  it('puts the session back to the last commit and leaves other sessions staged', () => {
    const odd = { "s/ü 'x' [a].txt": 'odd\n', 's/-n.txt': 'dash\n' };
    commit({ 's.jsonl': '1\n', 's/sub/a.jsonl': 'a\n', 's/gone.txt': 'g\n', ...odd });
    put({ 's.jsonl': '1\nsecret\n', 's/sub/a.jsonl': 'mine\n', 's/gone.txt': null });
    put({ "s/ü 'x' [a].txt": 'mine\n', 's/-n.txt': null, 's/new/n.txt': 'new\n' });
    put({ 'other.jsonl': 'o\n', 's2.jsonl': 'o\n' });
    rmSync(join(repo, P, 's/sub'), { recursive: true });

    expect(dropSessionFromStaged('s', map)).toBe(true);

    expect(status().split('\n')).toEqual([`A  ${P}/other.jsonl`, `A  ${P}/s2.jsonl`]);
    expect(readFileSync(join(repo, P, 's.jsonl'), 'utf8')).toBe('1\n');
    expect(existsSync(join(repo, P, 's/new'))).toBe(false);
  });

  it.each<[string, Record<string, string>, Record<string, string | null>]>([
    ['a file in the session folder', { 's/k': 'file\n' }, { 's/k': null, 's/k/deep': 'x\n' }],
    ['a folder in the session folder', { 's/k/deep': 'x\n' }, { 's/k': 'file\n' }],
    ['the transcript', { 's.jsonl': '1\n' }, { 's.jsonl': null, 's.jsonl/deep': 'x\n' }],
    ['the session folder', { 's/a': '1\n' }, { s: 'file\n' }],
  ])('restores %s that changed between file and folder', (_name, before, after) => {
    commit(before);
    put(after);
    dropSessionFromStaged('s', map);
    expect(status()).toBe('');
  });

  it.each([
    ['a file with LF', '1\n', '1\n', undefined],
    ['a file with CRLF', '1\r\n', '1\r\n', undefined],
    ['what .gitattributes asks for', '1\n', '1\r\n', '*.jsonl text eol=crlf\n'],
  ])('restores %s when git converts line endings', (_name, before, after, attributes) => {
    commit({ 's.jsonl': before });
    if (attributes !== undefined) commit({ '../../../.gitattributes': attributes });
    g(['config', 'core.autocrlf', 'true'], repo);
    put({ 's.jsonl': 'secret\n' });
    dropSessionFromStaged('s', map);
    expect(readFileSync(join(repo, P, 's.jsonl'), 'utf8')).toBe(after);
    expect(status()).toBe('');
  });

  it('removes only what the last commit does not have', () => {
    commit({ 's.jsonl': '1\n' });
    put({ 's.jsonl': '2\n', 's/new.txt': 'new\n' });
    dropSessionFromStaged('s', map);
    expect(status()).toBe('');
    expect(existsSync(join(repo, P, 's'))).toBe(false);
  });

  it('restores a file HEAD spells differently, on a disk that ignores case', () => {
    commit({ '../P.X/s.jsonl': '1\n' });
    put({ '../P.X/s.jsonl': '1\nsecret\n' });
    const [head, mine] = ['P.X', LOGICAL].map((p) => join(repo, 'shared/projects', p, 's.jsonl'));
    // A hard link stands in for such a disk.
    if (!existsSync(mine)) {
      mkdirSync(join(repo, P));
      linkSync(head, mine);
    }
    dropSessionFromStaged('s', map);
    expect(readFileSync(head, 'utf8')).toBe('1\n');
  });

  it('restores a file HEAD spells differently when it is gone from the folder', () => {
    commit({ '../P.X/s.jsonl': '1\n' });
    put({ '../P.X/s.jsonl': null });
    dropSessionFromStaged('s', map);
    expect(status()).toBe('');
  });

  it('leaves alone a project whose name differs only by case, where both are on disk', () => {
    commit({ '../P.X/s.jsonl': '1\n' });
    if (existsSync(join(repo, P))) return;
    put({ '../P.X/s.jsonl': '2\n', 's.jsonl': '1\n' });
    dropSessionFromStaged('s', map);
    expect(status()).toBe('M  shared/projects/P.X/s.jsonl');
  });

  it('removes the session in a repo with no commits', () => {
    put({ 's.jsonl': '1\n', 's/a.txt': 'a\n', 'other.jsonl': 'o\n' });
    dropSessionFromStaged('s', map);
    expect(status()).toBe(`A  ${P}/other.jsonl`);
  });

  it.each<[string, () => void]>([
    // Every git command fails on this.
    ['read', () => appendFileSync(join(repo, '.git', 'config'), '[bad')],
    ['resolve', () => writeFileSync(join(repo, '.git', 'refs', 'heads', 'main'), 'damaged\n')],
    ['restore', () => writeFileSync(join(repo, '.git', 'index.lock'), '')],
    [
      'list',
      () => {
        const tree = gitOut(['rev-parse', 'HEAD:shared/projects'], repo);
        rmSync(join(repo, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), { force: true });
      },
    ],
  ])('stops, and removes nothing, when git cannot %s the files', (_name, breakGit) => {
    commit({ 's.jsonl': '1\n' });
    put({ 's.jsonl': '1\nsecret\n', 's/new.txt': 'new\n' });
    breakGit();
    expect(() => dropSessionFromStaged('s', map)).toThrow(NomadFatal);
    expect(readFileSync(join(repo, P, 's.jsonl'), 'utf8')).toBe('1\nsecret\n');
    expect(existsSync(join(repo, P, 's/new.txt'))).toBe(true);
  });
});

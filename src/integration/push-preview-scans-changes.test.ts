import { existsSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, canPush, nomad, origin, projOf, tmp, useTwoHosts } from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

/** Two made-up tokens, put together at run time. */
const [OLD, NEW] = [
  'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5',
  'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8',
].map((body) => ['gh', 'p_', body].join(''));
const line = (token: string): string => `{"text":"${token}"}\n`;

/**
 * What a push or its preview says about secrets, sorted, as gitleaks has no fixed order. Without the
 * list of findings, which only a push has.
 */
const secretsIn = (out: string): string[] =>
  out
    .split('\nFinding 1/')[0]
    .split('\n')
    .filter((l) => /(?:^\s*Session )|github-pat|(?:detected secrets in)/.test(l))
    .sort((x, y) => x.localeCompare(y));

describe.skipIf(!canPush)('the secret scan of push --dry-run', () => {
  useTwoHosts();
  let sessions: string;

  const write = (id: string, text: string): void =>
    writeFileSync(join(sessions, `${id}.jsonl`), text);
  /** Put a session into the sync repo by hand, so that no scan sees it. */
  const sync = (id: string, text: string): void =>
    pushUpstreamChange(origin, tmp, `shared/projects/p/${id}.jsonl`, text, 'session');
  /** What git knows of the sync repo, which a preview must not change. */
  const stateOf = (): string[] => [
    gitOut(['status', '--porcelain'], a.repo),
    gitOut(['rev-parse', 'HEAD'], a.repo),
    gitOut(['count-objects', '-v'], a.repo),
  ];

  beforeEach(() => {
    sessions = join(a.claudeHome, 'projects', encodePath(projOf(a)));
    mkdirSync(sessions, { recursive: true });
  });

  it.each([[[]], [['--full-scan']]])('finds what the real push finds, with %j', (flags) => {
    sync('unchanged', line(OLD));
    sync('changed', line(OLD));
    g(['pull', '-q', '--rebase'], a.repo);
    write('unchanged', line(OLD));
    write('changed', line(OLD) + line(NEW));
    write('new', line(NEW));
    const before = stateOf();
    const preview = nomad(a, ['push', '--dry-run', ...flags], 5);
    expect(stateOf()).toEqual(before);
    for (const id of ['changed', 'new']) expect(preview).toContain(`Session ${id}:`);
    expect(preview).not.toContain('Session unchanged');
    expect(preview).not.toContain('github-pat (2)');
    expect(secretsIn(nomad(a, ['push', ...flags], 5))).toEqual(secretsIn(preview));
    const cache = readdirSync(join(a.home, '.cache', 'claude-nomad'));
    expect(cache.filter((name) => name.startsWith('push-preview-tree'))).toEqual([]);
  });

  it('is clean when all text is synced', () => {
    sync('s', line(OLD));
    write('s', line(OLD));
    expect(nomad(a, ['push', '--dry-run'])).toContain('no leaks');
  });

  it('finds a new secret where git is set to trust its index', () => {
    sync('s', line(OLD));
    // The global setting is what reaches the preview, whose repo is another one.
    const config = join(tmp, 'gitconfig');
    writeFileSync(config, '[core]\n\tignoreStat = true\n');
    a.env.GIT_CONFIG_GLOBAL = config;
    write('s', line(OLD) + line(NEW));
    expect(nomad(a, ['push', '--dry-run'], 5)).toContain('Session s:');
  });

  it.skipIf(process.platform === 'win32')('writes nothing through a linked folder', () => {
    pushUpstreamChange(origin, tmp, 'shared/skills/tool/assets/.gitattributes', '* text\n', 'x');
    const own = join(tmp, 'own-assets');
    mkdirSync(own);
    symlinkSync(own, join(a.claudeHome, 'skills', 'tool', 'assets'));
    write('s', '{}\n');
    expect(nomad(a, ['push', '--dry-run'])).toContain('no leaks');
    expect(readdirSync(own)).toEqual([]);
  });

  /** Lines that git can store in another way than they are on disk. */
  const crlf = line(OLD).replace('\n', '\r\n');
  it.each([
    ['can change its line endings', crlf, '* text eol=lf\n'],
    ['keeps its line endings', crlf, '* -text\n'],
    ['runs it through a filter', line(OLD), '*.jsonl filter=x\n'],
  ])('covers a whole file when git %s', (_what, text, rules) => {
    g(['config', 'core.autocrlf', 'true'], a.repo);
    g(['config', 'filter.x.clean', 'cat'], a.repo);
    sync('s', line(OLD));
    // In no commit, but git goes by it all the same.
    writeFileSync(join(a.repo, '.git', 'info', 'attributes'), rules);
    write('s', text);
    expect(nomad(a, ['push', '--dry-run'], 5)).toContain('Session s:');
  });

  it('finds a secret in a UTF-16 file, as the real push does', () => {
    const planning = join(projOf(a), '.planning');
    const map = {
      projects: { p: { 'host-a': projOf(a) } },
      extras: { p: ['.planning'] },
    };
    pushUpstreamChange(origin, tmp, 'path-map.json', JSON.stringify(map), 'map');
    g(['pull', '-q', '--rebase'], a.repo);
    applyFiles(planning, { '.gitattributes': '*.txt working-tree-encoding=UTF-16LE\n' });
    nomad(a, ['push']);
    writeFileSync(join(planning, 'n.txt'), Buffer.from(`token ${NEW}\n`, 'utf16le'));
    for (const flags of [['--dry-run'], []]) {
      expect(nomad(a, ['push', ...flags], 5)).toContain('n.txt');
    }
  });

  it('covers a secret in a commit that was not sent yet', () => {
    mkdirSync(join(a.repo, 'shared', 'projects', 'p'), { recursive: true });
    writeFileSync(join(a.repo, 'shared', 'projects', 'p', 's.jsonl'), line(OLD));
    g(['add', '-A'], a.repo);
    g(['commit', '-q', '-m', 'by hand'], a.repo);
    write('s', line(OLD));
    expect(nomad(a, ['push', '--dry-run'], 5)).toContain('Session s:');
  });

  it('covers every file when the synced versions cannot be read', () => {
    sync('s', line(OLD));
    g(['pull', '-q', '--rebase'], a.repo);
    write('s', line(OLD));
    const blob = gitOut(['rev-parse', 'HEAD:shared/projects/p/s.jsonl'], a.repo);
    const object = join(a.repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2));
    expect(existsSync(object)).toBe(true);
    rmSync(object, { force: true });
    expect(nomad(a, ['push', '--dry-run'], 5)).toContain('Session s:');
  });
});

import { readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { EXIT } from '../core/exit-codes.ts';
import { encodePath } from '../core/utils.json.ts';
import { gitOut } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, b, canPush, nomad, origin, projOf, useTwoHosts } from '../test-support/two-hosts.ts';
import { type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

// Built here, so that no scanner takes this file for a leak.
const SECRET = ['ghp', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8'].join('_');
const memoryOf = (h: Host): string =>
  join(h.claudeHome, 'projects', encodePath(projOf(h)), 'memory');

// Git on native Windows may check links out as plain files.
describe.skipIf(!canPush || process.platform === 'win32')('links in a memory folder', () => {
  useTwoHosts();

  it('no command crashes on dead links, and the other machine gets the live one', () => {
    applyFiles(memoryOf(a), { 'a.md': 'a\n', 'f.md': 'file\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    symlinkSync('a.md', join(memoryOf(a), 'live.md'));
    symlinkSync('nowhere', join(memoryOf(a), 'dead.md'));
    rmSync(join(memoryOf(a), 'f.md'));
    symlinkSync('f.md', join(memoryOf(a), 'f.md'));

    for (const args of [['push', '--dry-run'], ['push']]) {
      expect(nomad(a, args)).toContain('push does not send 2 session links');
    }
    expect(gitOut(['show', 'main:shared/projects/p/memory/f.md'], origin)).toBe('file');

    for (const args of [['pull'], ['push', '--dry-run'], ['push'], ['sync', '--dry-run'], ['sync']])
      nomad(b, args);
    expect(readlinkSync(join(memoryOf(b), 'live.md'))).toBe('a.md');
    expect(readFileSync(join(memoryOf(b), 'live.md'), 'utf8')).toBe('a\n');
    nomad(a, ['sync', '--dry-run']);
    nomad(a, ['sync']);
  });

  it('a link to the synced copy itself loses nothing, on any machine', () => {
    const own = join(a.repo, 'shared', 'projects', 'p', 'memory');
    const memory = memoryOf(a);
    const inOrigin = (): string[] =>
      gitOut(['ls-tree', '-r', '--name-only', 'main', 'shared/projects/p/'], origin)
        .split('\n')
        .map((path) => path.slice('shared/projects/p/'.length));
    applyFiles(dirname(memory), { 's.jsonl': '{}\n', 'memory/a.md': 'a\n', 'memory/f.md': 'f\n' });
    nomad(a, ['push']);
    rmSync(memory, { recursive: true });
    symlinkSync(own, memory);
    // Nothing to send, and what was sent before must not count as deleted later.
    nomad(a, ['push']);
    rmSync(memory);
    applyFiles(memory, { 'a.md': 'a\n' });
    nomad(a, ['push']);
    expect(inOrigin()).toEqual(['memory/a.md', 'memory/f.md', 's.jsonl']);

    rmSync(memory, { recursive: true });
    symlinkSync(own, memory);
    applyFiles(memory, { 'a.md': 'edit\n', 'new.md': 'new\n', 'f.md': null });
    const dry = nomad(a, ['push', '--full-scan', '--dry-run']);
    expect(dry).toMatch(/Sessions\n.* p\n/);
    expect(dry).toContain('no leaks');
    expect(nomad(a, ['push', '--full-scan'])).toMatch(/Sessions\n.* p\n/);
    expect(readlinkSync(memory)).toBe(own);
    nomad(b, ['pull']);
    expect(readFileSync(join(memoryOf(b), 'a.md'), 'utf8')).toBe('edit\n');
    nomad(b, ['push']);
    expect(inOrigin()).toEqual(['memory/a.md', 'memory/new.md', 's.jsonl']);
  });

  it('a push with nothing to send forgets no other deletion', () => {
    const inOrigin = (): string =>
      gitOut(['ls-tree', '-r', '--name-only', 'main', 'shared/projects/p/'], origin);
    applyFiles(memoryOf(a), { 'a.md': 'a\n', 'q.md': '1\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    applyFiles(memoryOf(b), { 'q.md': '2\n' });
    nomad(b, ['push']);
    applyFiles(memoryOf(a), { 'q.md': null });
    expect(nomad(a, ['push'])).toContain('because another machine changed it too');
    nomad(a, ['pull']);
    applyFiles(memoryOf(a), { 'q.md': null });
    nomad(a, ['push']);
    expect(inOrigin()).not.toContain('q.md');
  });

  it('a dry run finds a secret behind a link to the synced copy, as the push does', () => {
    const own = join(a.repo, 'shared', 'projects', 'p', 'memory');
    const memory = memoryOf(a);
    applyFiles(memory, { 'a.md': 'a\n' });
    nomad(a, ['push']);
    rmSync(memory, { recursive: true });
    symlinkSync(own, memory);
    applyFiles(memory, { 'a.md': `token ${SECRET}\n` });
    for (const scan of [[], ['--full-scan']]) {
      for (const dry of [['--dry-run'], []]) {
        expect(nomad(a, ['push', ...scan, ...dry], EXIT.LEAK_BLOCKED)).toContain('memory/a.md');
      }
    }
    nomad(a, ['push', '--redact-all']);
    expect(readFileSync(join(memory, 'a.md'), 'utf8')).toMatch(/^token .*REDACTED/);
    expect(gitOut(['show', 'main:shared/projects/p/memory/a.md'], origin)).toContain('REDACTED');
    expect(readlinkSync(memory)).toBe(own);
  });
});

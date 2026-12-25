import { readFileSync, readlinkSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { encodePath } from '../core/utils.json.ts';
import { gitOut } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import { a, b, canPush, nomad, origin, projOf, useTwoHosts } from '../test-support/two-hosts.ts';
import { type Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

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
});

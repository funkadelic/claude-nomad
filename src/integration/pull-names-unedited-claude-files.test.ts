import { rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  change,
  nomad,
  projOf,
  read,
  recordOf,
  useTwoHosts,
} from '../test-support/two-hosts.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

/** The lines of `out` that say something about `.claude` files that differ. */
const about = (out: string, what: 'not edited' | 'edited'): string =>
  out
    .split('\n')
    .filter((line) =>
      (what === 'edited' ? /differs from the synced copy/ : /you did not edit/).test(line),
    )
    .join('\n');

describe.skipIf(!canPush)('a pull that brings .claude files of another machine', () => {
  useTwoHosts();
  const pathOf = (file: string): string => join(projOf(b), '.claude', 'commands', file);

  it('does not call a file edited that only the other machine changed', () => {
    change(a, { 'edit.md': '2\n' });
    nomad(a, ['push']);
    // The dry run fetches, so `diff` sees the same.
    for (const args of [['pull', '--dry-run'], ['diff'], ['pull']]) {
      const out = nomad(b, args);
      expect(about(out, 'edited')).toBe('');
      const did = args.length === 1 && args[0] === 'pull' ? 'updated' : 'would update';
      expect(about(out, 'not edited')).toContain(`${did} 1 file another machine changed`);
      expect(about(out, 'not edited')).toContain(pathOf('edit.md'));
    }
    expect(read(b, 'edit.md')).toEqual(['2\n', '2\n']);
    expect(about(nomad(b, ['pull']), 'not edited')).toBe('');
  });

  it('still warns about an edit made here, and names each file once', () => {
    change(a, { 'edit.md': '2\n', 'same.md': '2\n' });
    nomad(a, ['push']);
    change(b, { 'same.md': 'mine\n' });
    for (const args of [['pull', '--dry-run'], ['pull']]) {
      const out = nomad(b, args);
      expect(about(out, 'edited')).toContain('in 1 file;');
      expect(out).toContain(`  ${join('commands', 'same.md')}`);
      expect(about(out, 'not edited')).toContain('1 file another');
      expect(about(out, 'not edited')).not.toContain('same.md');
    }
  });

  it('still warns about a .gitignore that an earlier pull kept for a private file', () => {
    const claude = join(projOf(b), '.claude');
    // As before the first pull here, so that the file kept was never synced.
    for (const path of [claude, recordOf(b)]) rmSync(path, { recursive: true });
    applyFiles(claude, { '.gitignore': 'mine.md\n', 'mine.md': 'x\n' });
    applyFiles(join(projOf(a), '.claude'), { '.gitignore': 'other/\n' });
    nomad(a, ['push']);
    nomad(b, ['pull']);
    rmSync(join(claude, 'mine.md'));
    const out = nomad(b, ['pull']);
    expect(about(out, 'not edited')).toBe('');
    expect(about(out, 'edited')).toContain('in 1 file;');
  });

  it('still warns when there is no record of the last sync', () => {
    change(a, { 'edit.md': '2\n' });
    nomad(a, ['push']);
    rmSync(recordOf(b));
    expect(about(nomad(b, ['pull']), 'edited')).toContain('in 1 file;');
  });
});

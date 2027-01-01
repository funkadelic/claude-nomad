import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { g, gitOut, pushUpstreamChange } from '../test-support/git.ts';
import { applyFiles } from '../test-support/synced.ts';
import {
  a,
  b,
  canPush,
  nomad,
  origin,
  projOf,
  recordOf,
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import { itOffWindows } from '../test-support/windows-repeats.ts';
import type { Host } from '../test-support/world.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

const FILES = ['.planning/STATE.md', 'CLAUDE.md'];
const HINT = 'run `nomad pull --take-synced`';
const write = (h: Host, text: string): void =>
  applyFiles(projOf(h), Object.fromEntries(FILES.map((file) => [file, text])));
const read = (h: Host): (string | undefined)[] =>
  FILES.map((file) => join(projOf(h), file)).map((path) =>
    existsSync(path) ? readFileSync(path, 'utf8') : undefined,
  );
const head = (): string => gitOut(['rev-parse', 'main'], origin);

describe.skipIf(!canPush)('nomad pull --take-synced', () => {
  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const map = JSON.stringify({ projects, extras: { p: ['.planning', 'CLAUDE.md'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
    write(a, 'first\n');
    nomad(a, ['push']);
    nomad(b, ['pull']);
    write(a, 'newer\n');
    nomad(a, ['push']);
  });

  it('ends old copies on a machine without a record, and nothing is sent after it', () => {
    rmSync(recordOf(b));
    const before = head();
    expect(nomad(b, ['pull'])).toContain(HINT);
    expect(nomad(b, ['diff'])).toContain(HINT);
    const dry = nomad(b, ['pull', '--take-synced', '--dry-run']);
    expect(dry).toContain('would replace 1 file with the synced version');
    expect(read(b)).toEqual(['first\n', 'first\n']);
    const said = nomad(b, ['pull', '--take-synced']);
    for (const file of FILES) expect(said).toContain(join(projOf(b), file));
    expect(read(b)).toEqual(['newer\n', 'newer\n']);
    expect(nomad(b, ['push'])).toContain('nothing to commit');
    expect(head()).toBe(before);
    expect(nomad(b, ['pull'])).not.toContain('STATE.md');
    expect(nomad(a, ['sync'])).toContain('already in sync');
  });

  itOffWindows('replaces edits on a machine with a record, and goes with --force-remote', () => {
    write(b, 'mine\n');
    const before = head();
    expect(nomad(b, ['pull'])).not.toContain('--take-synced');
    nomad(b, ['pull', '--take-synced', '--force-remote']);
    expect(read(b)).toEqual(['newer\n', 'newer\n']);
    expect(nomad(b, ['push'])).toContain('nothing to commit');
    expect(head()).toBe(before);
  });

  itOffWindows.each(['push', 'sync'])('is not undone by a commit that waits for a %s', (cmd) => {
    nomad(b, ['pull']);
    write(b, 'mine\n');
    applyFiles(projOf(b), { '.planning/new.md': 'new\n' });
    const accept = refusePushes();
    nomad(b, ['push'], 1);
    accept();
    nomad(b, ['pull', '--take-synced']);
    const dry = nomad(b, ['push', '--dry-run']);
    expect(dry).toContain('to 1 file: shared/extras/p/.planning/new.md');
    expect(nomad(b, [cmd])).not.toContain('replaced');
    expect(read(b)).toEqual(['newer\n', 'newer\n']);
    const sent = gitOut(['log', '-p', '--format=', 'main'], origin);
    expect([sent.includes('+mine'), sent.includes('+new\n')]).toEqual([false, true]);
  });

  itOffWindows('is not a flag of nomad sync, which does not suggest it', () => {
    rmSync(recordOf(b));
    nomad(b, ['sync', '--take-synced'], 2);
    for (const args of [['sync', '--dry-run'], ['sync']]) {
      const said = nomad(b, args);
      expect(said).toContain('will keep your local copy (push to reconcile;');
      expect(said).not.toContain('--take-synced');
    }
  });
});

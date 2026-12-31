import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  refusePushes,
  tmp,
  useTwoHosts,
} from '../test-support/two-hosts.ts';
import type { Host } from '../test-support/world.ts';
import { itOffWindows } from '../test-support/windows-repeats.ts';

// Spawns real nomad, git and gitleaks: the word execFileSync keeps this file in the subprocess project.
// Each case, and the setup before it, chains several of them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 90_000 });

const STATE = '.planning/STATE.md';
const write = (h: Host, file: string, text: string): void =>
  applyFiles(projOf(h), { [file]: text });
const read = (h: Host, file: string): string | undefined => {
  const path = join(projOf(h), file);
  return existsSync(path) ? readFileSync(path, 'utf8') : undefined;
};
const inOrigin = (file: string): string =>
  gitOut(['show', `main:shared/extras/p/${file}`], origin) + '\n';

describe.skipIf(!canPush)('files another machine changed and nobody edited here', () => {
  useTwoHosts(() => {
    const projects = { p: { 'host-a': projOf(a), 'host-b': projOf(b) } };
    const map = JSON.stringify({ projects, extras: { p: ['.planning', 'CLAUDE.md'] } });
    pushUpstreamChange(origin, tmp, 'path-map.json', map, 'map');
    for (const h of [a, b]) g(['pull', '-q', '--rebase'], h.repo);
    for (const file of [STATE, 'CLAUDE.md']) write(a, file, 'first\n');
    nomad(a, ['push']);
    nomad(b, ['pull']);
  });

  it('follow the machine that works, with a sync before and after', () => {
    for (const [i, h] of [a, b, a].entries()) {
      nomad(h, ['sync']);
      const last = i === 0 ? 'first\n' : `day ${i - 1}\n`;
      expect([read(h, STATE), read(h, 'CLAUDE.md')]).toEqual([last, last]);
      for (const file of [STATE, 'CLAUDE.md']) write(h, file, `day ${i}\n`);
      expect(nomad(h, ['sync'])).not.toContain("this machine's copy");
      expect([inOrigin(STATE), inOrigin('CLAUDE.md')]).toEqual([`day ${i}\n`, `day ${i}\n`]);
    }
  });

  itOffWindows('are named by dry runs, which change nothing, and by the sync after them', () => {
    write(a, STATE, 'newer\n');
    nomad(a, ['push']);
    const path = join(projOf(b), '.planning', 'STATE.md');
    const what = `1 file another machine changed and you did not edit: ${path}`;
    for (const args of [['pull', '--dry-run'], ['sync', '--dry-run'], ['diff']]) {
      expect(nomad(b, args)).toContain(`would update ${what}`);
    }
    expect(nomad(b, ['push', '--dry-run'])).toContain(
      "would keep another machine's changes to 1 file",
    );
    expect(nomad(b, ['push'])).toContain("kept another machine's changes to 1 file");
    expect([read(b, STATE), inOrigin(STATE)]).toEqual(['first\n', 'newer\n']);
    const said = nomad(b, ['sync']);
    expect(said).toContain(`updated ${what}. Copies are in `);
    expect(said).not.toContain('already in sync');
    expect(read(b, STATE)).toBe('newer\n');
  });

  itOffWindows('are not what the user went back to after sending a refused push by hand', () => {
    write(b, STATE, 'try\n');
    const allow = refusePushes();
    nomad(b, ['push'], 1);
    allow();
    g(['push', '-q'], b.repo);
    write(b, STATE, 'first\n');
    nomad(b, ['sync']);
    expect([read(b, STATE), inOrigin(STATE)]).toEqual(['first\n', 'first\n']);
  });

  itOffWindows('are called sent by the push after a refused one, which sends them', () => {
    write(a, STATE, 'newer\n');
    nomad(a, ['push']);
    nomad(b, ['pull']);
    write(a, STATE, 'first\n');
    nomad(a, ['push']);
    const allow = refusePushes();
    expect(nomad(b, ['push'], 1)).not.toContain('Push sent the version here');
    allow();
    expect(inOrigin(STATE)).toBe('first\n');
    expect(nomad(b, ['push'])).toContain('Push sent the version here');
    expect(inOrigin(STATE)).toBe('newer\n');
  });

  it('go when the last shared one is deleted, and a private one stays', () => {
    const clone = join(tmp, 'clone');
    g(['clone', '-q', origin, clone], tmp);
    writeFileSync(join(b.repo, '.git', 'info', 'exclude'), 'private.md\n');
    write(b, '.planning/private.md', 'mine\n');
    rmSync(join(projOf(b), 'CLAUDE.md'));
    nomad(b, ['push']);
    g(['rm', '-q', '-r', 'shared/extras'], clone);
    g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'clean up'], clone);
    g(['push', '-q'], clone);
    nomad(b, ['push']);
    expect(gitOut(['ls-tree', '-r', 'main', '--', 'shared/extras'], origin)).toBe('');
    expect(nomad(b, ['pull'])).toContain('removed 1 file that was deleted from the sync repo');
    nomad(b, ['sync']);
    expect([read(b, STATE), read(b, '.planning/private.md')]).toEqual([undefined, 'mine\n']);
    expect(gitOut(['ls-tree', '-r', 'main', '--', 'shared/extras'], origin)).toBe('');
  });
});

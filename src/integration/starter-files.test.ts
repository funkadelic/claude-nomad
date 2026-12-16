import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { gitOut } from '../test-support/git.ts';
import { type Host, makeWorld, runNomad } from '../test-support/world.ts';

/** True when `bin` runs; gates the describe so a bare host skips cleanly. */
function hasBin(bin: string, arg: string): boolean {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

// Native Windows copies local files into the repo before a pull, so a starter file never wins there.
describe.skipIf(
  process.platform === 'win32' || !hasBin('git', '--version') || !hasBin('gitleaks', 'version'),
)('files from `nomad init` against files of the user (real git + real gitleaks)', () => {
  let tmp: string;
  let origin: string;
  let host: Host;
  let makeHost: (name: string) => Host;

  /** Give a host its own `CLAUDE.md`, `commands/` and `rules/`. */
  function addOwnFiles(h: Host): void {
    for (const dir of ['commands', 'rules']) {
      mkdirSync(join(h.claudeHome, dir), { recursive: true });
      writeFileSync(join(h.claudeHome, dir, 'mine.md'), 'mine');
    }
    writeFileSync(join(h.claudeHome, 'CLAUDE.md'), '# mine\n');
  }

  /** Assert none of a host's own files were replaced. */
  function expectOwnFiles(h: Host): void {
    expect(lstatSync(join(h.claudeHome, 'CLAUDE.md')).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(h.claudeHome, 'CLAUDE.md'), 'utf8')).toBe('# mine\n');
    for (const dir of ['commands', 'rules']) {
      expect(readFileSync(join(h.claudeHome, dir, 'mine.md'), 'utf8')).toBe('mine');
    }
  }

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-starter-files-'));
    ({ origin, makeHost } = makeWorld(tmp));
    host = makeHost('host-a');
    addOwnFiles(host);
    expect(runNomad(host, ['init', '--keep-actions']).status).toBe(0);
    expect(runNomad(host, ['push']).status).toBe(0);
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it.each([['sync'], ['pull'], ['pull', '--dry-run']])(
    '%s %s keeps them and says how to share them',
    (...args) => {
      const run = runNomad(host, args);
      expect(run.status, run.stderr).toBe(0);
      for (const name of ['CLAUDE.md', 'commands', 'rules']) {
        expect(run.stderr).toContain(`nomad adopt ${name}`);
      }
      expectOwnFiles(host);
    },
  );

  it('keeps them on a second host too', () => {
    const b = makeHost('host-b');
    addOwnFiles(b);
    expect(runNomad(b, ['sync']).status).toBe(0);
    expectOwnFiles(b);
  });

  it('shares them through the commands it names, after which sync is quiet', () => {
    const doctor = runNomad(host, ['doctor']).stdout;
    expect(doctor).toContain('run `nomad adopt CLAUDE.md` to share it');
    expect(doctor).not.toContain('blocks sync');
    for (const name of ['CLAUDE.md', 'commands', 'rules']) {
      const adopt = runNomad(host, ['adopt', name]);
      expect(adopt.status, adopt.stderr).toBe(0);
    }
    expect(runNomad(host, ['push']).status).toBe(0);
    expect(gitOut(['show', 'main:shared/CLAUDE.md'], origin)).toContain('# mine');
    expect(gitOut(['ls-tree', '--name-only', 'main:shared/commands'], origin).trim()).toBe(
      'mine.md',
    );

    const sync = runNomad(host, ['sync']);
    expect(sync.status, sync.stderr).toBe(0);
    expect(sync.stderr).not.toContain('nomad adopt');
    expect(readFileSync(join(host.claudeHome, 'CLAUDE.md'), 'utf8')).toBe('# mine\n');
  });

  it('still replaces them once another host has shared real content', () => {
    for (const name of ['CLAUDE.md', 'commands', 'rules']) {
      expect(runNomad(host, ['adopt', name]).status).toBe(0);
    }
    expect(runNomad(host, ['push']).status).toBe(0);
    const b = makeHost('host-b');
    mkdirSync(b.claudeHome, { recursive: true });
    writeFileSync(join(b.claudeHome, 'CLAUDE.md'), '# from b\n');
    expect(runNomad(b, ['pull']).status).toBe(0);
    expect(readFileSync(join(b.claudeHome, 'CLAUDE.md'), 'utf8')).toBe('# mine\n');
  });
});

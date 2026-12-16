import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeEmptyOriginHost } from '../test-support/empty-origin.ts';
import { g, gitOut } from '../test-support/git.ts';
import { runNomad } from '../test-support/world.ts';

/** First directory on PATH holding an executable `name`, or null. */
function findOnPath(name: string): string | null {
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir !== '' && existsSync(join(dir, name))) return join(dir, name);
  }
  return null;
}

/** True when `bin` runs with `arg`; gates the describe so a bare host skips cleanly. */
function hasBin(bin: string, arg: string): boolean {
  try {
    execFileSync(bin, [arg], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

// Symlinks stand in for a PATH without gh; native Windows cannot make them cheaply.
describe.skipIf(
  process.platform === 'win32' || !hasBin('git', '--version') || !hasBin('gitleaks', 'version'),
)('nomad init --remote on any Git host (real git, gh absent from PATH)', () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-init-remote-'));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  /** A host on an empty bare origin whose PATH holds only git and gitleaks. */
  function hostWithoutGh(name: string, origin?: string) {
    const made = makeEmptyOriginHost(tmp, name, origin);
    const bin = join(tmp, `${name}-bin`);
    mkdirSync(bin);
    for (const tool of ['git', 'gitleaks']) symlinkSync(findOnPath(tool)!, join(bin, tool));
    made.host.env.PATH = bin;
    // The fresh repo has no local identity and the global config is neutralized.
    Object.assign(made.host.env, {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
    });
    return made;
  }

  it('inits against an empty bare repo, pushes, and a second host clones and pulls', () => {
    const { host: a, origin } = hostWithoutGh('host-a');
    // What a plain `git init --bare` gives on a server whose default is master.
    g(['symbolic-ref', 'HEAD', 'refs/heads/master'], origin);
    const init = runNomad(a, ['init', '--remote', origin, '--keep-actions']);
    expect(init.status, `init failed:\n${init.stderr}`).toBe(0);
    expect(init.stderr).toContain('could not check that your sync repo is private');
    expect(gitOut(['remote', 'get-url', 'origin'], a.repo)).toBe(origin);

    const push = runNomad(a, ['push']);
    expect(push.status, `push failed:\n${push.stderr}`).toBe(0);
    expect(gitOut(['rev-parse', '--verify', 'refs/heads/main'], origin)).toMatch(/^[0-9a-f]{40}$/);

    const { host: b } = hostWithoutGh('host-b', origin);
    g(['clone', '-q', '-b', 'main', origin, b.repo], tmp);
    const pull = runNomad(b, ['pull']);
    expect(pull.status, `pull failed:\n${pull.stderr}`).toBe(0);
  });

  it('runs again with the same URL after a failure, even when git rewrites that URL', () => {
    const { host: a, origin } = hostWithoutGh('host-a');
    const gitconfig = join(tmp, 'gitconfig');
    writeFileSync(gitconfig, `[url "${dirname(origin)}/"]\n\tinsteadOf = "nomadtest:"\n`);
    a.env.GIT_CONFIG_GLOBAL = gitconfig;
    mkdirSync(a.claudeHome, { recursive: true });
    const settings = join(a.claudeHome, 'settings.json');
    writeFileSync(settings, '{ not json');
    const args = ['init', '--snapshot', '--remote', `nomadtest:${basename(origin)}`];
    const first = runNomad(a, args);
    expect(first.status).toBe(1);
    expect(first.stderr).toContain('malformed');

    writeFileSync(settings, '{"theme":"dark"}');
    const rerun = runNomad(a, args);
    expect(rerun.status, rerun.stderr).toBe(0);
    expect(runNomad(a, ['push']).status).toBe(0);
  });

  it('refuses a remote that already has content and leaves no origin', () => {
    const { host: a, origin } = hostWithoutGh('host-a');
    const seed = join(tmp, 'seed');
    mkdirSync(seed);
    g(['init', '-q', '-b', 'main'], seed);
    g(
      ['-c', 'user.name=t', '-c', 'user.email=t@e.i', 'commit', '-q', '--allow-empty', '-m', 's'],
      seed,
    );
    g(['push', '-q', origin, 'main'], seed);

    const init = runNomad(a, ['init', '--remote', origin, '--keep-actions']);
    expect(init.status).not.toBe(0);
    expect(init.stderr).toContain('nomad pull');
    expect(existsSync(join(a.repo, '.git'))).toBe(false);
  });

  it('a bad URL fails with exit 1, no origin, and never prints the credentials', () => {
    const { host: a } = hostWithoutGh('host-a');
    const init = runNomad(a, [
      'init',
      '--remote',
      'https://user:tok3n-s3cret@127.0.0.1:1/x.git',
      '--keep-actions',
    ]);
    expect(init.status).toBe(1);
    expect(init.stdout + init.stderr).not.toContain('tok3n-s3cret');
    expect(existsSync(join(a.repo, '.git'))).toBe(false);
  });

  it('--repo together with --remote is a usage error (exit 2)', () => {
    const { host: a, origin } = hostWithoutGh('host-a');
    const init = runNomad(a, ['init', '--repo', 'x', '--remote', origin]);
    expect(init.status).toBe(2);
    expect(init.stderr).toContain('usage: nomad init');
  });
});

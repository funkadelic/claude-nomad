import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { g, gitOut } from '../test-support/git.ts';
import { applyFiles, makeSyncedWorld, type SyncedWorld } from '../test-support/synced.ts';
import { runNomad } from '../test-support/world.ts';

/** Whether gitleaks, which push needs, is installed. */
function hasGitleaks(): boolean {
  try {
    execFileSync('gitleaks', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!hasGitleaks())('a sync repo that follows an address', () => {
  let tmp: string;
  let w: SyncedWorld;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'nomad-untracked-'));
    w = makeSyncedWorld(tmp);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(tmp, { recursive: true, force: true });
  });

  it('push and sync change nothing, pull still works, and push keeps the files once fixed', () => {
    const claudeHome = join(w.home, '.claude');
    const nomad = (...args: string[]) =>
      runNomad(
        {
          home: w.home,
          claudeHome,
          repo: w.repo,
          hostname: 'test-host',
          env: { ...process.env, NOMAD_REPO: w.repo },
        },
        args,
      );
    applyFiles(claudeHome, { 'skills/mine/SKILL.md': 'mine\n' });
    w.upstream({
      'shared/skills/theirs/SKILL.md': 'theirs\n',
      'shared/extras/p/.claude/theirs.md': 'theirs\n',
    });
    // Git reads the address with a password in it as the local origin.
    const address = 'https://bob:s3cr3t@example.invalid/o.git';
    g(['config', `url.${w.origin}.insteadOf`, address], w.repo);
    g(['config', 'branch.main.remote', address], w.repo);
    const heads = () => [
      gitOut(['rev-parse', 'HEAD'], w.repo),
      gitOut(['rev-parse', 'main'], w.origin),
    ];
    const before = heads();

    for (const args of [['push'], ['push', '--dry-run'], ['sync'], ['sync', '--dry-run']]) {
      const run = nomad(...args);
      expect(run.status, args.join(' ')).toBe(1);
      expect(run.stderr).toContain('git does not keep track of the remote branch');
      expect(run.stdout + run.stderr).not.toContain('s3cr3t');
      expect(heads()).toEqual(before);
      expect(gitOut(['status', '--porcelain'], w.repo)).toBe('');
    }

    g(['config', 'branch.main.remote', 'origin'], w.repo);
    const push = nomad('push');
    expect(push.status, push.stderr).toBe(0);
    expect(w.inOrigin('shared/skills')).toEqual({
      'mine/SKILL.md': 'mine',
      'theirs/SKILL.md': 'theirs',
    });
    expect(w.inOrigin('shared/extras/p/.claude')).toEqual({ 'theirs.md': 'theirs' });

    g(['config', 'branch.main.remote', address], w.repo);
    const pull = nomad('pull');
    expect(pull.status, pull.stderr).toBe(0);
    expect(pull.stdout + pull.stderr).not.toContain('s3cr3t');
    expect(readFileSync(join(claudeHome, 'skills/theirs/SKILL.md'), 'utf8')).toBe('theirs\n');
  });
});
